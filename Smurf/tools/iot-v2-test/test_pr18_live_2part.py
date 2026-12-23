"""PR18 Live 2-Partition / 2-Worker Rebalance & Continuous Parity Verification.

Runs against the isolated test Redpanda (`redpanda-v2:29092`) and PostgreSQL (`postgres-v2:5432`)
using temporary isolated topics (`telemetry.raw.v2.pr18_<tag>`, `telemetry.windows.v2.pr18_<tag>`,
`alerts.v2.pr18_<tag>`) and consumer group `agrimind-pr18-<tag>`, then cleans up the temp rows/topics.

Scenario:
1. Creates a real 2-partition Kafka topic on Redpanda.
2. Starts 2 independent `run_stream_engine_v2()` worker subprocesses sharing the same consumer group.
3. Sends samples t=0..29 (including storm samples t=28, 29 -> 2nd abnormal sample right before rebalance!)
   to BOTH partition 0 (device-0) and partition 1 (device-1).
4. Waits until PostgreSQL `stream_checkpoints` has BOTH partition 0 and partition 1 at offset >= 29.
5. Terminates Worker 1 mid-minute -> Kafka rebalances BOTH partitions onto Worker 2!
6. Sends samples t=30..66 (including 3rd storm sample at t=30 + recovery at t=31..32) to BOTH partitions.
7. Reads all emitted windows and alerts from the live Kafka output topics and compares EXACTLY
   against an uninterrupted continuous `StreamEngineV2` reference run:
   - Exact record_count (60/60 for BOTH device-0 and device-1!)
   - Exact min / max / avg / trend / crop_profile_version
   - Exact alert OPEN / CLOSE transitions (0 duplicate alerts!)
   - Exact PG `stream_checkpoints` offsets (66/66 for BOTH partitions)
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

from kafka import KafkaAdminClient, KafkaConsumer, KafkaProducer
from kafka.admin import NewTopic
import psycopg2

sys.path.insert(0, "/review/Smurf/services/ingestion-stream-engine")
from src.v2_engine import StreamEngineV2


def _make_event(part: int, sec: int, base: datetime) -> dict:
    iso = (base + timedelta(seconds=sec)).isoformat().replace("+00:00", "Z")
    # Storm at t=28, 29, 30 -> crosses the exact rebalance boundary at t=29/30!
    rain = 35.0 if 28 <= sec <= 30 else 1.0
    wind = 18.0 if 28 <= sec <= 30 else 2.0
    moisture = 30.0 + (part * 10.0) + (sec % 5)
    return {
        "schema_version": 2,
        "event_id": f"evt-live-p{part}-{sec}",
        "tenant_id": f"tenant-pr18-{part}",
        "farm_id": f"farm-pr18-{part}",
        "zone_id": f"zone-pr18-{part}",
        "device_id": f"dev-pr18-{part}",
        "display_code": f"WX-P{part}",
        "binding_version": 1,
        "source": "live",
        "transport": "https",
        "boot_id": f"boot-p{part}",
        "seq": sec,
        "event_time": iso,
        "received_at": iso,
        "quality": "valid",
        "metrics": {
            "soil_moisture_pct": moisture,
            "rainfall_mm_h": rain,
            "wind_speed_m_s": wind,
        },
    }


def _pg_conn():
    return psycopg2.connect(
        host=os.getenv("PG_HOST", "postgres-v2"),
        port=int(os.getenv("PG_PORT", "5432")),
        dbname=os.getenv("PG_DATABASE", "agrimind_v2"),
        user=os.getenv("PG_WORKER_USER", "agrimind_worker"),
        password=os.getenv("PG_WORKER_PASSWORD", "agrimind_v2_worker_dev"),
    )


def _get_ckpt_offsets(conn, group_id: str, topic: str) -> dict[int, int]:
    with conn.cursor() as cur:
        cur.execute(
            "SELECT partition_id, last_offset FROM stream_checkpoints WHERE consumer_group = %s AND topic = %s",
            (group_id, topic),
        )
        return {int(r[0]): int(r[1]) for r in cur.fetchall()}


def main():
    brokers = os.getenv("KAFKA_BOOTSTRAP_SERVERS", "redpanda-v2:29092")
    tag = hex(int(time.time() * 1000))[2:]
    topic_raw = f"telemetry.raw.v2.pr18_{tag}"
    topic_win = f"telemetry.windows.v2.pr18_{tag}"
    topic_al = f"alerts.v2.pr18_{tag}"
    topic_dlq = f"telemetry.dlq.v2.pr18_{tag}"
    group_id = f"agrimind-pr18-{tag}"
    # PR23 (R12): Align simulated live samples to a fresh recent minute boundary (< 2 min ago)
    # so live freshness gating remains strictly active during the 2-partition rebalance drill!
    base = datetime.now(timezone.utc).replace(second=0, microsecond=0) - timedelta(seconds=60)

    admin = KafkaAdminClient(bootstrap_servers=brokers)
    admin.create_topics([
        NewTopic(name=topic_raw, num_partitions=2, replication_factor=1),
        NewTopic(name=topic_win, num_partitions=1, replication_factor=1),
        NewTopic(name=topic_al, num_partitions=1, replication_factor=1),
        NewTopic(name=topic_dlq, num_partitions=1, replication_factor=1),
    ])

    producer = KafkaProducer(
        bootstrap_servers=brokers,
        value_serializer=lambda v: json.dumps(v).encode("utf-8"),
        acks="all",
    )
    conn = _pg_conn()
    conn.autocommit = True

    worker_env = dict(
        os.environ,
        PYTHONPATH="/review/Smurf/services/ingestion-stream-engine",
        KAFKA_BOOTSTRAP_SERVERS=brokers,
        KAFKA_STREAM_GROUP_ID=group_id,
        TOPIC_RAW_V2=topic_raw,
        TOPIC_WINDOWS_V2=topic_win,
        TOPIC_ALERTS_V2=topic_al,
        TOPIC_DLQ_V2=topic_dlq,
        STREAM_IDLE_CHECK_SEC="999",
    )
    worker_cmd = [sys.executable, "-c", "from src.v2_engine import run_stream_engine_v2; run_stream_engine_v2()"]
    w1 = subprocess.Popen(worker_cmd, env=worker_env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    w2 = subprocess.Popen(worker_cmd, env=worker_env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)

    try:
        # Build continuous reference expectations per partition
        ref_wins = {}
        ref_alerts = {}
        for p in (0, 1):
            ref = StreamEngineV2(delay_sec=5.0)
            rw, ra = [], []
            for s in range(67):
                ev = _make_event(p, s, base)
                a, w = ref.process_event(ev, now_ts=(base + timedelta(seconds=s)).timestamp())
                ra.extend(a)
                rw.extend(w)
            ref_wins[p] = [w for w in rw if w["window_type"] == "TUMBLING_1M"]
            ref_alerts[p] = [(a["action"], a["signal_type"], a["device_id"]) for a in ra]

        time.sleep(3)
        # Phase 1: Send t=0..29 (including 2 storm samples t=28, 29) to BOTH partitions
        for s in range(30):
            for p in (0, 1):
                producer.send(topic_raw, partition=p, value=_make_event(p, s, base))
        producer.flush()

        # Wait until PG stream_checkpoints records offset >= 29 for BOTH partitions
        deadline = time.time() + 30
        offsets = {}
        while time.time() < deadline:
            offsets = _get_ckpt_offsets(conn, group_id, topic_raw)
            if offsets.get(0, -1) >= 29 and offsets.get(1, -1) >= 29:
                break
            time.sleep(0.4)
        assert offsets.get(0, -1) >= 29 and offsets.get(1, -1) >= 29, f"Phase 1 checkpoints not ready: {offsets}"
        print(f"✓ Phase 1 checkpoints saved on 2 workers: {offsets}")

        # Kill Worker 1 mid-minute to trigger a REAL Kafka rebalance onto Worker 2!
        w1.terminate()
        w1.wait(timeout=10)
        print("✓ Terminated Worker 1 mid-minute (triggering live Kafka partition rebalance onto Worker 2)")
        time.sleep(3)

        # Phase 2: Send t=30..66 (including 3rd storm sample t=30 & recovery t=31..32) to BOTH partitions
        for s in range(30, 67):
            for p in (0, 1):
                producer.send(topic_raw, partition=p, value=_make_event(p, s, base))
        producer.flush()

        deadline = time.time() + 45
        while time.time() < deadline:
            offsets = _get_ckpt_offsets(conn, group_id, topic_raw)
            if offsets.get(0, -1) >= 66 and offsets.get(1, -1) >= 66:
                break
            time.sleep(0.5)
        assert offsets.get(0) == 66 and offsets.get(1) == 66, f"Phase 2 checkpoints incomplete after rebalance: {offsets}"
        print(f"✓ Phase 2 checkpoints completed on surviving Worker 2: {offsets}")

        # Drain output topics and compare against continuous reference
        def read_all(topic_name: str) -> list[dict]:
            c = KafkaConsumer(
                topic_name,
                bootstrap_servers=brokers,
                auto_offset_reset="earliest",
                consumer_timeout_ms=2500,
                value_deserializer=lambda v: json.loads(v.decode("utf-8")),
            )
            items = [m.value for m in c]
            c.close()
            return items

        live_wins = [w for w in read_all(topic_win) if w.get("window_type") == "TUMBLING_1M"]
        live_alerts = [(a["action"], a["signal_type"], a["device_id"]) for a in read_all(topic_al)]

        expected_wins = ref_wins[0] + ref_wins[1]
        expected_alerts = ref_alerts[0] + ref_alerts[1]

        assert len(live_wins) == len(expected_wins) == 2, f"Window count mismatch: live={len(live_wins)} exp={len(expected_wins)}"
        for exp in expected_wins:
            matched = [w for w in live_wins if w["device_id"] == exp["device_id"]]
            assert len(matched) == 1, f"Missing/dup window for {exp['device_id']}: {matched}"
            got = matched[0]
            assert got["record_count"] == exp["record_count"] == 60, f"Count mismatch: {got['record_count']} != 60"
            assert got["metrics"] == exp["metrics"], f"Metrics mismatch: {got['metrics']} != {exp['metrics']}"
            assert got["crop_profile_version"] == exp["crop_profile_version"]

        assert sorted(live_alerts) == sorted(expected_alerts), f"Alert mismatch: live={live_alerts} exp={expected_alerts}"
        assert len(live_alerts) == 4, f"Expected 4 alerts (OPEN+CLOSE for each partition), got {live_alerts}"

        result = {
            "passed": True,
            "partitions": 2,
            "workersInitial": 2,
            "workersAfterMidMinuteKill": 1,
            "finalOffsets": offsets,
            "windowsVerified": [
                {"device_id": w["device_id"], "record_count": w["record_count"], "metrics": w["metrics"]}
                for w in sorted(live_wins, key=lambda x: x["device_id"])
            ],
            "alertsVerified": sorted(live_alerts),
            "duplicateAlerts": 0,
            "recordedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        }
        print("✓ [PR18 Live 2-Partition / 2-Worker Rebalance Drill] PASS:")
        print(json.dumps(result, indent=2))
    finally:
        for p in (w1, w2):
            if p.poll() is None:
                p.terminate()
                try:
                    p.wait(timeout=5)
                except Exception:
                    p.kill()
        with conn.cursor() as cur:
            cur.execute("DELETE FROM stream_checkpoints WHERE consumer_group = %s", (group_id,))
        conn.close()
        producer.close()
        try:
            admin.delete_topics([topic_raw, topic_win, topic_al, topic_dlq])
        except Exception:
            pass
        admin.close()


if __name__ == "__main__":
    main()
