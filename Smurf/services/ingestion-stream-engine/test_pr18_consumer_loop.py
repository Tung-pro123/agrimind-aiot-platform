"""PR18 Extended Consumer Loop Recovery, Rebalance, DLQ & Idle-Flush Checkpoint Tests."""
from __future__ import annotations

import json
import os
import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from src import v2_engine as v2


class EndOfInput(Exception):
    pass


def _event(partition: int, sec: int, *, moisture: float = 30.0) -> dict:
    base = datetime(2026, 1, 1, tzinfo=timezone.utc)
    iso = (base + timedelta(seconds=sec)).isoformat()
    return {
        "schema_version": 2,
        "source": "live",
        "transport": "https",
        "event_id": f"evt-p{partition}-{sec}",
        "tenant_id": f"tenant-{partition}",
        "farm_id": f"farm-{partition}",
        "device_id": f"dev-{partition}",
        "zone_id": f"zone-{partition}",
        "binding_version": 1,
        "boot_id": f"boot-{partition}",
        "seq": sec,
        "event_time": iso,
        "received_at": iso,
        "quality": "valid",
        "metrics": {"soil_moisture_pct": moisture},
    }


def _batch(partition: int, offsets_and_vals: list[tuple[int, bytes]]):
    tp = v2.TopicPartition("telemetry.raw.v2", partition)
    return {tp: [SimpleNamespace(offset=off, value=val) for off, val in offsets_and_vals]}


class PR18ConsumerLoopTests(unittest.TestCase):
    def test_transient_read_and_save_errors_recover_cleanly_without_losing_samples(self):
        """R07/R08 recovery: 1st SELECT fails, 1st INSERT fails; worker pauses, rewinds, reloads, and reaches 60/60."""
        # Build checkpoint at offset 29 (t=0..29)
        seed_eng = v2.StreamEngineV2()
        for t in range(30):
            seed_eng.process_event(_event(0, t))
        pg_store = {0: (29, json.loads(json.dumps(seed_eng.dump_checkpoint(topic="telemetry.raw.v2", partition=0))))}

        db, producer, consumer = MagicMock(), MagicMock(), MagicMock()
        cur = db.cursor.return_value.__enter__.return_value
        cur.rowcount = 1
        counts = {"SELECT": 0, "INSERT": 0}
        last_row = {"val": None}

        def execute(sql, args):
            op = sql.strip().split()[0]
            counts[op] = counts.get(op, 0) + 1
            if op == "SELECT":
                if counts["SELECT"] == 1:
                    raise OSError("transient SELECT outage")
                last_row["val"] = pg_store.get(args[2])
            elif op == "INSERT":
                if counts["INSERT"] == 1:
                    raise OSError("transient INSERT outage")
                part, off, raw_state = args[2], args[3], args[4]
                if part in pg_store and pg_store[part][0] > off:
                    cur.rowcount = 0
                else:
                    cur.rowcount = 1
                    pg_store[part] = (off, json.loads(raw_state))

        cur.execute.side_effect = execute
        cur.fetchone.side_effect = lambda: last_row["val"]

        b_30_49 = _batch(0, [(t, json.dumps(_event(0, t)).encode()) for t in range(30, 50)])
        b_50_65 = _batch(0, [(t, json.dumps(_event(0, t)).encode()) for t in range(50, 66)])
        # Poll sequence:
        # 1) b_30_49 -> SELECT fails -> pause+seek
        # 2) b_30_49 (after resume) -> SELECT ok, INSERT fails -> evict RAM, pause+seek, NO Kafka commit!
        # 3) b_30_49 (after resume) -> SELECT ok (reloads offset 29!), INSERT ok, commit offset 50!
        # 4) b_50_65 -> completes 60/60 minute!
        consumer.poll.side_effect = [b_30_49, b_30_49, b_30_49, b_50_65, EndOfInput()]

        with patch.dict(os.environ, {"STREAM_DB_RETRY_BACKOFF_SEC": "0", "STREAM_DB_RETRY_MAX": "3"}), \
                patch.object(v2, "KafkaProducer", return_value=producer), \
                patch.object(v2, "KafkaConsumer", return_value=consumer), \
                patch.object(v2, "_pg_worker_conn", return_value=db), \
                patch.object(v2, "_build_pg_profile_lookup", return_value=None):
            try:
                v2.run_stream_engine_v2()
            except EndOfInput:
                pass

        self.assertEqual(counts["SELECT"], 3)
        self.assertEqual(counts["INSERT"], 3)
        self.assertEqual(consumer.commit.call_count, 2)
        wins = [
            c.kwargs["value"]
            for c in producer.send.call_args_list
            if c.args[0] == "telemetry.windows.v2" and c.kwargs["value"]["window_type"] == "TUMBLING_1M"
        ]
        self.assertEqual(len(wins), 1)
        self.assertEqual(wins[0]["record_count"], 60)
        self.assertEqual(pg_store[0][0], 65)

    def test_valid_json_missing_required_fields_routes_to_dlq_without_blocking_valid_records(self):
        """PR18: Valid JSON missing required fields emits structured DLQ with MISSING_REQUIRED_FIELDS while batch continues."""
        db, producer, consumer = MagicMock(), MagicMock(), MagicMock()
        cur = db.cursor.return_value.__enter__.return_value
        cur.rowcount = 1
        cur.fetchone.return_value = None

        bad_missing = json.dumps({"schema_version": 2, "tenant_id": "tenant-0"}).encode()
        bad_json = b"{broken-json"
        good_ev = json.dumps(_event(0, 0)).encode()
        consumer.poll.side_effect = [
            _batch(0, [(0, bad_missing), (1, bad_json), (2, good_ev)]),
            EndOfInput(),
        ]

        with patch.object(v2, "KafkaProducer", return_value=producer), \
                patch.object(v2, "KafkaConsumer", return_value=consumer), \
                patch.object(v2, "_pg_worker_conn", return_value=db), \
                patch.object(v2, "_build_pg_profile_lookup", return_value=None):
            try:
                v2.run_stream_engine_v2()
            except EndOfInput:
                pass

        dlqs = [c.kwargs["value"] for c in producer.send.call_args_list if c.args[0] == "telemetry.dlq.v2"]
        self.assertEqual(len(dlqs), 2)
        self.assertEqual(dlqs[0]["reason_code"], "MISSING_REQUIRED_FIELDS")
        self.assertIn("device_id", dlqs[0]["missing_fields"])
        self.assertEqual(dlqs[1]["reason_code"], "INVALID_JSON")
        self.assertEqual(consumer.commit.call_count, 1)

    def test_stale_worker_cannot_overwrite_newer_checkpoint_and_rebalance_clears_state(self):
        """PR18: Monotonic SQL guard raises StalePartitionCheckpointError on rowcount==0 and listener evicts revoked partition."""
        db = MagicMock()
        cur = db.cursor.return_value.__enter__.return_value
        cur.rowcount = 0
        with self.assertRaises(v2.StalePartitionCheckpointError):
            v2._save_pg_checkpoint(db, "g", "telemetry.raw.v2", 0, 10, {"version": 2})
        self.assertTrue(db.rollback.called)

        tp0 = v2.TopicPartition("telemetry.raw.v2", 0)
        engines = {tp0: v2.StreamEngineV2()}
        offsets = {tp0: 42}
        paused = {tp0: 1.0}
        fails = {tp0: 1}
        listener = v2._PartitionRebalanceListener(engines, offsets, paused, fails)
        listener.on_partitions_revoked([tp0])
        self.assertNotIn(tp0, engines)
        self.assertNotIn(tp0, offsets)
        self.assertNotIn(tp0, paused)
        self.assertNotIn(tp0, fails)

    def test_idle_flush_persists_checkpoint_so_restart_does_not_reemit(self):
        """PR18: Closing silent device window via idle timeout flushes output AND saves updated PG checkpoint."""
        pg_store: dict[int, tuple[int, dict]] = {}
        db, producer, consumer = MagicMock(), MagicMock(), MagicMock()
        cur = db.cursor.return_value.__enter__.return_value
        cur.rowcount = 1
        last_row = {"val": None}

        def execute(sql, args):
            op = sql.strip().split()[0]
            if op == "SELECT":
                last_row["val"] = pg_store.get(args[2])
            elif op == "INSERT":
                pg_store[args[2]] = (args[3], json.loads(args[4]))

        cur.execute.side_effect = execute
        cur.fetchone.side_effect = lambda: last_row["val"]

        # 1st poll: 3 samples for device-0; 2nd poll: empty poll after wall clock advances > idle_timeout -> idle flush + checkpoint!
        consumer.poll.side_effect = [
            _batch(0, [(t, json.dumps(_event(0, t)).encode()) for t in range(3)]),
            {},
            EndOfInput(),
        ]
        # Advance wall clock smoothly: init=1000, batch1 events (now_ts=1000), idle check 1=1001, idle check 2=1200 (>120s!)
        base_wall = datetime(2026, 1, 1, 0, 1, 0, tzinfo=timezone.utc).timestamp()
        times = iter([base_wall, base_wall, base_wall, base_wall, base_wall, base_wall + 200.0, base_wall + 200.0])

        with patch.dict(os.environ, {"STREAM_IDLE_CHECK_SEC": "1", "STREAM_IDLE_TIMEOUT_SEC": "60"}), \
                patch.object(v2.time, "time", side_effect=lambda: next(times, base_wall + 200.0)), \
                patch.object(v2, "KafkaProducer", return_value=producer), \
                patch.object(v2, "KafkaConsumer", return_value=consumer), \
                patch.object(v2, "_pg_worker_conn", return_value=db), \
                patch.object(v2, "_build_pg_profile_lookup", return_value=None):
            try:
                v2.run_stream_engine_v2()
            except EndOfInput:
                pass

        wins = [
            c.kwargs["value"]
            for c in producer.send.call_args_list
            if c.args[0] == "telemetry.windows.v2" and c.kwargs["value"]["window_type"] == "TUMBLING_1M"
        ]
        self.assertEqual(len(wins), 1)
        self.assertEqual(wins[0]["record_count"], 3)
        self.assertTrue(wins[0]["is_partial"])

        # Restore into a fresh engine from saved PG checkpoint: tumbling buffer MUST already be empty!
        restored = v2.StreamEngineV2()
        restored.load_checkpoint(pg_store[0][1], expected_topic="telemetry.raw.v2", expected_partition=0)
        re_flushed = restored.flush_idle(now_ts=base_wall + 500.0, idle_timeout_sec=60.0)
        self.assertEqual([w for w in re_flushed if w["window_type"] == "TUMBLING_1M"], [])


if __name__ == "__main__":
    unittest.main()
