"""Compare a silent consumer replay with a no-replay control, without external services."""

import json
import unittest

from review_stream_cases import BASE, StreamEngineV2, sample, step


def hourly_result(count, replay, *, sparse=False, restart=False):
    engine = StreamEngineV2()
    first = None
    stride = 1 if sparse else 30
    for t in range(count):
        event = sample(t * stride, seq=t * 2 if sparse else 0, moisture=30 if t == 0 else 50)
        event.update(event_id=f"event-{t}", boot_id="sparse" if sparse else f"boot-{t}")
        if first is None:
            first = event.copy()
        step(engine, event)
    if restart:
        checkpoint = json.loads(json.dumps(engine.dump_checkpoint(topic="telemetry.raw.v2", partition=0)))
        engine = StreamEngineV2()
        engine.load_checkpoint(checkpoint, expected_topic="telemetry.raw.v2", expected_partition=0)
    if replay:
        # A consumer sees the same accepted event again, before the hour closes.
        engine.process_event(first, now_ts=BASE.timestamp() + count * stride)
    _, windows = step(engine, sample(3606))
    return [(w["record_count"], w["metrics"]["soil_moisture_pct_avg"])
            for w in windows if w["window_type"] == "HOURLY_1H"]


class ReplayAfterReboots(unittest.TestCase):
    def check_boundary(self, counts, sparse):
        for count in counts:
            for restart in (False, True):
                with self.subTest(count=count, restart=restart):
                    options = dict(sparse=sparse, restart=restart)
                    control = hourly_result(count, False, **options)
                    self.assertEqual(control, [(count, round((30 + (count - 1) * 50) / count, 2))])
                    self.assertEqual(hourly_result(count, True, **options), control)

    def test_no_double_count_across_boot_boundary(self):
        self.check_boundary((2, 64, 65), sparse=False)

    def test_no_double_count_across_sparse_interval_boundary(self):
        # One sample per second, same boot. Even sequence numbers leave gaps.
        self.check_boundary((2048, 2049), sparse=True)


if __name__ == "__main__":
    unittest.main(verbosity=2)
