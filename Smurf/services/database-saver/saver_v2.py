"""AgriMind v2 Derived-Only Database Saver (PR03 / PR07 / PR11 / PR14).
Consumes ONLY derived topics (telemetry.windows.v2, alerts.v2, ai.results.v2)
and persists idempotently to PostgreSQL alongside consumer_offsets in ONE transaction.
Never writes telemetry_raw a second time (owned exclusively by NestJS durable ingest).

PR11 guarantees:
- Atomic persistence of (record_count, metrics_json, anomalies_json) for telemetry_windows:
  never mixes old record_count with new metrics_json!
- Immutable closed windows: exact replay is a no-op; conflicting partial payload is NOT
  allowed to overwrite a closed window and is recorded as a reconciliation conflict.
- Full recalculation is accepted ONLY when explicit revision increases AND record_count >= existing.
"""
from __future__ import annotations

import json
import logging
import os
import time
from typing import Any

import psycopg2
from kafka import KafkaConsumer
from kafka.structs import OffsetAndMetadata, TopicPartition

logger = logging.getLogger("db_saver_v2")


def _pg_connect():
    for attempt in range(20):
        try:
            conn = psycopg2.connect(
                host=os.getenv("PG_HOST", "postgres-v2"),
                port=int(os.getenv("PG_PORT", "5432")),
                dbname=os.getenv("PG_DATABASE", "agrimind_v2"),
                user=os.getenv("PG_WORKER_USER", "agrimind_worker"),
                password=os.getenv("PG_WORKER_PASSWORD", "agrimind_v2_worker_dev"),
            )
            conn.autocommit = False
            return conn
        except Exception as exc:  # noqa: BLE001
            if attempt == 19:
                raise
            logger.warning("Waiting for PostgreSQL (%d/20): %s", attempt + 1, exc)
            time.sleep(2)


def _record_window_conflict(cur, tenant_id: str, device_id: str | None, window_key: str, detail: str) -> None:
    """Safely logs reconciliation conflict if rejected_events table exists (works in minimal fixtures too)."""
    try:
        cur.execute("SAVEPOINT sp_conflict_log")
        cur.execute(
            """
            INSERT INTO rejected_events (tenant_id, device_id, transport, reason_code, detail, payload_preview)
            VALUES (%s, %s, 'stream_saver', 'WINDOW_CONFLICT', %s, %s)
            """,
            (tenant_id, device_id, detail[:240], window_key[:240]),
        )
        cur.execute("RELEASE SAVEPOINT sp_conflict_log")
    except Exception:  # noqa: BLE001
        cur.execute("ROLLBACK TO SAVEPOINT sp_conflict_log")


def _has_extended_window_cols(cur) -> bool:
    cur.execute(
        """
        SELECT COUNT(*) FROM information_schema.columns
        WHERE table_name = 'telemetry_windows' AND column_name IN ('binding_version', 'revision', 'is_partial')
        """
    )
    row = cur.fetchone()
    return bool(row and int(row[0]) == 3)


def _persist_window_atomic(cur, tenant_id: str, payload: dict[str, Any]) -> str:
    """Atomically inserts or reconciles a window row. Returns 'INSERTED' | 'IDEMPOTENT' | 'UPDATED' | 'CONFLICT_IGNORED'."""
    window_key = payload.get("window_key") or (
        f"{tenant_id}:{payload.get('source', 'live')}:{payload.get('zone_id') or 'none'}:"
        f"{payload.get('device_id')}:b{payload.get('binding_version', 1)}:"
        f"p{payload.get('crop_profile_version') or 0}:{payload.get('window_type', 'TUMBLING_1M')}:{payload.get('window_end')}"
    )
    new_count = int(payload.get("record_count", 0))
    new_metrics = payload.get("metrics", {})
    new_anomalies = payload.get("anomalies", [])
    new_revision = int(payload.get("revision", 1))
    binding_ver = int(payload.get("binding_version", 1))
    is_partial = bool(payload.get("is_partial", False))

    ext_cols = _has_extended_window_cols(cur)

    if ext_cols:
        cur.execute(
            """
            SELECT record_count, metrics_json, anomalies_json, revision
            FROM telemetry_windows
            WHERE window_key = %s
            FOR UPDATE
            """,
            (window_key,),
        )
    else:
        cur.execute(
            """
            SELECT record_count, metrics_json, anomalies_json, 1 AS revision
            FROM telemetry_windows
            WHERE window_key = %s
            FOR UPDATE
            """,
            (window_key,),
        )
    existing = cur.fetchone()

    if existing is None:
        if ext_cols:
            cur.execute(
                """
                INSERT INTO telemetry_windows (
                    window_key, tenant_id, farm_id, zone_id, device_id, source, window_type,
                    window_start, window_end, crop_profile_version, binding_version, revision, is_partial,
                    record_count, metrics_json, anomalies_json
                ) VALUES (%s,%s,%s,%s,%s,%s,%s,%s::timestamptz,%s::timestamptz,%s,%s,%s,%s,%s,%s::jsonb,%s::jsonb)
                """,
                (
                    window_key,
                    tenant_id,
                    payload["farm_id"],
                    payload.get("zone_id"),
                    payload.get("device_id"),
                    payload.get("source", "live"),
                    payload.get("window_type", "TUMBLING_1M"),
                    payload["window_start"],
                    payload["window_end"],
                    payload.get("crop_profile_version"),
                    binding_ver,
                    new_revision,
                    is_partial,
                    new_count,
                    json.dumps(new_metrics, sort_keys=True),
                    json.dumps(new_anomalies, sort_keys=True),
                ),
            )
        else:
            cur.execute(
                """
                INSERT INTO telemetry_windows (
                    window_key, tenant_id, farm_id, zone_id, device_id, source, window_type,
                    window_start, window_end, crop_profile_version, record_count, metrics_json, anomalies_json
                ) VALUES (%s,%s,%s,%s,%s,%s,%s,%s::timestamptz,%s::timestamptz,%s,%s,%s::jsonb,%s::jsonb)
                """,
                (
                    window_key,
                    tenant_id,
                    payload["farm_id"],
                    payload.get("zone_id"),
                    payload.get("device_id"),
                    payload.get("source", "live"),
                    payload.get("window_type", "TUMBLING_1M"),
                    payload["window_start"],
                    payload["window_end"],
                    payload.get("crop_profile_version"),
                    new_count,
                    json.dumps(new_metrics, sort_keys=True),
                    json.dumps(new_anomalies, sort_keys=True),
                ),
            )
        return "INSERTED"

    old_count, old_metrics, old_anomalies, old_revision = int(existing[0]), existing[1], existing[2], int(existing[3])

    # Exact replay (at same or different offset): immutable no-op!
    if old_count == new_count and old_metrics == new_metrics and old_anomalies == new_anomalies:
        return "IDEMPOTENT"

    # Accept replacement ONLY if it is an explicit newer full revision containing at least as many samples
    if new_revision > old_revision and new_count >= old_count:
        if ext_cols:
            cur.execute(
                """
                UPDATE telemetry_windows
                SET record_count = %s, metrics_json = %s::jsonb, anomalies_json = %s::jsonb,
                    revision = %s, is_partial = %s
                WHERE window_key = %s
                """,
                (
                    new_count,
                    json.dumps(new_metrics, sort_keys=True),
                    json.dumps(new_anomalies, sort_keys=True),
                    new_revision,
                    is_partial,
                    window_key,
                ),
            )
        else:
            cur.execute(
                """
                UPDATE telemetry_windows
                SET record_count = %s, metrics_json = %s::jsonb, anomalies_json = %s::jsonb
                WHERE window_key = %s
                """,
                (
                    new_count,
                    json.dumps(new_metrics, sort_keys=True),
                    json.dumps(new_anomalies, sort_keys=True),
                    window_key,
                ),
            )
        return "UPDATED"

    # Conflicting / partial / stale revision: preserve existing cohesive closed window untouched!
    _record_window_conflict(
        cur,
        tenant_id,
        payload.get("device_id"),
        window_key,
        f"Ignored conflicting window update: existing(rev={old_revision},cnt={old_count}) vs incoming(rev={new_revision},cnt={new_count})",
    )
    logger.warning(
        "Ignored conflicting window %s: existing(rev=%d,cnt=%d) vs incoming(rev=%d,cnt=%d)",
        window_key,
        old_revision,
        old_count,
        new_revision,
        new_count,
    )
    return "CONFLICT_IGNORED"


def persist_derived_message(conn, group_id: str, topic: str, partition: int, offset: int, payload: dict[str, Any]) -> bool:
    tenant_id = payload.get("tenant_id")
    if not isinstance(tenant_id, str) or not tenant_id.strip():
        logger.warning("Skipping unscoped derived message on %s:%s:%s", topic, partition, offset)
        return False

    topic_windows = os.getenv("TOPIC_WINDOWS_V2", "telemetry.windows.v2")
    topic_alerts = os.getenv("TOPIC_ALERTS_V2", "alerts.v2")
    topic_ai = os.getenv("TOPIC_AI_RESULTS_V2", "ai.results.v2")

    with conn.cursor() as cur:
        cur.execute(
            "SELECT last_offset FROM consumer_offsets WHERE consumer_group = %s AND topic = %s AND partition_id = %s",
            (group_id, topic, partition),
        )
        row = cur.fetchone()
        if row is not None and int(row[0]) >= offset:
            return False

        if topic == topic_windows:
            _persist_window_atomic(cur, tenant_id, payload)

        elif topic == topic_alerts:
            action = str(payload.get("action", "OPEN")).upper()
            dedup_key = payload["dedup_key"]
            ev_time = payload.get("event_time") or payload.get("last_seen_at")
            if action == "CLOSE":
                # PR23 (R11): Close both OPEN and legacy ACKED alerts while preserving ack_by/ack_at
                # and merging close_reason/close_evidence into evidence_json so transition history stays intact!
                close_patch = {
                    "close_reason": payload.get("close_reason")
                    or (payload.get("evidence") or {}).get("close_reason")
                    or "CLOSED",
                    "closed_event_time": ev_time,
                    "close_evidence": payload.get("evidence", {}),
                }
                if payload.get("replaced_by_signal_type"):
                    close_patch["replaced_by"] = payload["replaced_by_signal_type"]
                cur.execute(
                    """
                    UPDATE alerts
                    SET status = 'CLOSED', resolved_at = %s::timestamptz, last_seen_at = %s::timestamptz,
                        evidence_json = COALESCE(evidence_json, '{}'::jsonb) || %s::jsonb
                    WHERE tenant_id = %s AND dedup_key = %s AND status IN ('OPEN', 'ACKED')
                    """,
                    (
                        ev_time,
                        ev_time,
                        json.dumps(close_patch),
                        tenant_id,
                        dedup_key,
                    ),
                )
            else:
                # PR23 (R11) Defense-in-depth: close any sibling active alert in the SAME
                # (source:device:zone:binding:family) scope before opening the new level so a crash
                # between CLOSE and OPEN can never leave two contradictory alerts OPEN!
                family_prefix = dedup_key.rsplit(":", 1)[0] + ":%" if ":" in dedup_key else None
                if family_prefix:
                    cur.execute(
                        """
                        UPDATE alerts
                        SET status = 'CLOSED', resolved_at = %s::timestamptz, last_seen_at = %s::timestamptz,
                            evidence_json = COALESCE(evidence_json, '{}'::jsonb) || %s::jsonb
                        WHERE tenant_id = %s
                          AND dedup_key LIKE %s
                          AND dedup_key <> %s
                          AND status IN ('OPEN', 'ACKED')
                        """,
                        (
                            ev_time,
                            ev_time,
                            json.dumps({"close_reason": "LEVEL_CHANGED", "replaced_by": payload["signal_type"]}),
                            tenant_id,
                            family_prefix,
                            dedup_key,
                        ),
                    )
                cur.execute(
                    """
                    INSERT INTO alerts (
                        dedup_key, tenant_id, farm_id, zone_id, device_id, source, signal_type, severity,
                        status, title, message_vi, evidence_json, sample_count, started_at, last_seen_at
                    ) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,'OPEN',%s,%s,%s::jsonb,%s,%s::timestamptz,%s::timestamptz)
                    ON CONFLICT (tenant_id, dedup_key) WHERE status = 'OPEN' DO UPDATE SET
                        severity = EXCLUDED.severity,
                        message_vi = EXCLUDED.message_vi,
                        evidence_json = EXCLUDED.evidence_json,
                        sample_count = GREATEST(alerts.sample_count, EXCLUDED.sample_count),
                        last_seen_at = GREATEST(alerts.last_seen_at, EXCLUDED.last_seen_at)
                    """,
                    (
                        dedup_key,
                        tenant_id,
                        payload["farm_id"],
                        payload.get("zone_id"),
                        payload.get("device_id"),
                        payload.get("source", "live"),
                        payload["signal_type"],
                        payload.get("severity", "WARNING"),
                        payload.get("title", payload["signal_type"]),
                        payload.get("message_vi", ""),
                        json.dumps(payload.get("evidence", {})),
                        int(payload.get("sample_count", 1)),
                        payload.get("started_at") or ev_time,
                        payload.get("last_seen_at") or ev_time,
                    ),
                )

        elif topic == topic_ai:
            cur.execute(
                """
                INSERT INTO forecasts (tenant_id, farm_id, zone_id, device_id, source, model_name, payload_json)
                VALUES (%s,%s,%s,%s,%s,%s,%s::jsonb)
                """,
                (
                    tenant_id,
                    payload["farm_id"],
                    payload.get("zone_id"),
                    payload.get("device_id"),
                    payload.get("source", "live"),
                    payload.get("model_name", "agrimind_v2"),
                    json.dumps(payload),
                ),
            )

        cur.execute(
            """
            INSERT INTO consumer_offsets (consumer_group, topic, partition_id, last_offset, updated_at)
            VALUES (%s,%s,%s,%s,now())
            ON CONFLICT (consumer_group, topic, partition_id) DO UPDATE SET
                last_offset = GREATEST(consumer_offsets.last_offset, EXCLUDED.last_offset),
                updated_at = now()
            """,
            (group_id, topic, partition, offset),
        )
    conn.commit()
    return True


def run_v2():
    brokers = [b.strip() for b in os.getenv("KAFKA_BOOTSTRAP_SERVERS", "redpanda-v2:29092").split(",") if b.strip()]
    group_id = os.getenv("KAFKA_DB_GROUP_ID", "agrimind-v2-derived-saver")
    topics = [
        os.getenv("TOPIC_WINDOWS_V2", "telemetry.windows.v2"),
        os.getenv("TOPIC_ALERTS_V2", "alerts.v2"),
        os.getenv("TOPIC_AI_RESULTS_V2", "ai.results.v2"),
    ]

    conn = _pg_connect()
    consumer = None
    for attempt in range(20):
        try:
            consumer = KafkaConsumer(
                *topics,
                bootstrap_servers=brokers,
                group_id=group_id,
                auto_offset_reset="earliest",
                enable_auto_commit=False,
            )
            break
        except Exception as exc:  # noqa: BLE001
            if attempt == 19:
                raise
            logger.warning("Waiting for Redpanda (%d/20): %s", attempt + 1, exc)
            time.sleep(2)

    logger.info("✓ Database Saver v2 (derived-only PG, atomic windows) subscribed to %s", ", ".join(topics))
    try:
        for msg in consumer:
            tp = TopicPartition(msg.topic, msg.partition)
            try:
                payload = json.loads(msg.value)
                if not isinstance(payload, dict):
                    raise ValueError("Payload is not JSON object")
            except (ValueError, TypeError, json.JSONDecodeError) as parse_exc:
                # PR14: Malformed message gets isolated error handling & advances offset so valid messages are never blocked
                logger.warning("Saver v2 dead-lettered malformed message %s:%s:%s: %s", msg.topic, msg.partition, msg.offset, parse_exc)
                consumer.commit({tp: OffsetAndMetadata(msg.offset + 1, "")})
                continue

            try:
                persist_derived_message(conn, group_id, msg.topic, msg.partition, msg.offset, payload)
                consumer.commit({tp: OffsetAndMetadata(msg.offset + 1, "")})
            except (KeyError, ValueError) as schema_exc:
                conn.rollback()
                logger.warning("Saver v2 skipped invalid derived schema %s:%s:%s: %s", msg.topic, msg.partition, msg.offset, schema_exc)
                consumer.commit({tp: OffsetAndMetadata(msg.offset + 1, "")})
            except Exception as exc:  # noqa: BLE001
                conn.rollback()
                logger.warning("Transient error persisting derived message %s:%s:%s (not committed, will retry): %s", msg.topic, msg.partition, msg.offset, exc)
    except KeyboardInterrupt:
        logger.info("Database Saver v2 stopped.")
    finally:
        if consumer:
            consumer.close()
        conn.close()
