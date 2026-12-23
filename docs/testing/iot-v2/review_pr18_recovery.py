"""Deterministic checks of the actual v2 consumer loop, using local adapters only.

Run inside the stream-engine test image. No Kafka or PostgreSQL service is used.
"""
import json
import sys
import time
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from review_stream_cases import sample
from src import v2_engine as v2


class EndOfInput(Exception):
    pass


def reading(partition, second):
    event = sample(second)
    event.update(device_id=f"device-{partition}", event_id=f"event-{partition}-{second}")
    return event


def batch(partition, seconds):
    tp = v2.TopicPartition("telemetry.raw.v2", partition)
    return {tp: [SimpleNamespace(offset=t, value=json.dumps(reading(partition, t)).encode())
                 for t in seconds]}


class ConsumerLoopTests(unittest.TestCase):
    def run_loop(self, batches, checkpoints=None, fail=None):
        db, producer, consumer = MagicMock(), MagicMock(), MagicMock()
        cur = db.cursor.return_value.__enter__.return_value
        state = {}

        def execute(sql, args):
            operation = sql.strip().split()[0]
            if operation == fail:
                raise OSError(f"simulated {operation} failure")
            if operation == "SELECT":
                state["row"] = (checkpoints or {}).get(args[2])

        cur.execute.side_effect = execute
        cur.fetchone.side_effect = lambda: state["row"]
        consumer.poll.side_effect = [*batches, EndOfInput()]
        with patch.object(v2, "KafkaProducer", return_value=producer), \
                patch.object(v2, "KafkaConsumer", return_value=consumer), \
                patch.object(v2, "_pg_worker_conn", return_value=db), \
                patch.object(v2, "_build_pg_profile_lookup", return_value=None):
            try:
                v2.run_stream_engine_v2()
            except EndOfInput:
                pass
            except OSError:
                if not fail:
                    raise
        return db, consumer, producer

    def test_save_failure_does_not_advance_kafka(self):
        db, consumer, _ = self.run_loop([batch(0, [0])], fail="INSERT")
        self.assertTrue(db.rollback.called)
        self.assertFalse(consumer.commit.called, consumer.commit.call_args_list)

    def test_read_failure_does_not_start_with_empty_state(self):
        db, consumer, _ = self.run_loop([batch(0, [30])], fail="SELECT")
        self.assertTrue(db.rollback.called)
        self.assertFalse(db.commit.called, "overwrote checkpoint after failing to load it")
        self.assertFalse(consumer.commit.called)

    def test_two_partitions_resume_their_own_minute(self):
        checkpoints = {}
        for partition in (0, 1):
            engine = v2.StreamEngineV2()
            for t in range(30):
                engine.process_event(reading(partition, t))
            checkpoints[partition] = (29, json.loads(json.dumps(engine.dump_checkpoint())))
        # The second restore must not replace partition zero's open 1m window.
        batches = [batch(0, range(30, 40)), batch(1, range(30, 66)), batch(0, range(40, 66))]
        _, _, producer = self.run_loop(batches, checkpoints)
        outputs = [call.kwargs["value"] for call in producer.send.call_args_list]
        counts = [(w["device_id"], w["record_count"]) for w in outputs
                  if w.get("window_type") == "TUMBLING_1M"]
        self.assertCountEqual(counts, [("device-0", 60), ("device-1", 60)])


def measure_snapshots():
    """Local serialization costs only. No database or broker operations."""
    engine = v2.StreamEngineV2()
    for t in range(600):
        for d in range(10):
            engine.process_event(reading(d, t))
        if t + 1 in (15, 60, 300, 600):
            started = time.perf_counter()
            snapshot = json.dumps(engine.dump_checkpoint()).encode()
            print(t + 1, "seconds", len(snapshot), "bytes",
                  round((time.perf_counter() - started) * 1000, 2), "ms")


if __name__ == "__main__" and sys.argv[1:] == ["--measure"]:
    measure_snapshots()
elif __name__ == "__main__":
    unittest.main(verbosity=2)
