"""Offline regressions for the stream engine after PR22. No external services."""

import unittest

from review_pr18_recovery import reading
from review_stream_cases import BASE, StreamEngineV2, iso, sample, step


class StreamContinuationTests(unittest.TestCase):
    def test_rain_then_storm_then_normal_leaves_no_open_weather_alert(self):
        engine = StreamEngineV2()
        active = set()
        opened = set()
        weather = [(35, 10)] * 3 + [(35, 18)] * 3 + [(0, 0)] * 2
        for t, (rain, wind) in enumerate(weather):
            event = sample(t)
            event["metrics"] = {"rainfall_mm_h": rain, "wind_speed_m_s": wind}
            alerts, _ = step(engine, event)
            for alert in alerts:
                if alert["action"] == "OPEN":
                    opened.add(alert["signal_type"])
                    active.add(alert["dedup_key"])
                elif alert["action"] == "CLOSE":
                    active.discard(alert["dedup_key"])
        self.assertIn("STORM", opened)
        self.assertFalse(active, f"Still open after normal weather: {active}")

    def test_stale_backfill_does_not_open_a_live_storm(self):
        engine = StreamEngineV2()
        opened = []
        for t in range(3):
            event = sample(t)
            event["received_at"] = iso(t + 3600)
            alerts, _ = step(engine, event)
            opened.extend(a["signal_type"] for a in alerts if a["action"] == "OPEN")
        self.assertNotIn("STORM", opened, "One-hour-old readings opened a live storm")

    def test_idle_device_completes_its_hour_once(self):
        engine = StreamEngineV2()
        windows = []
        for t in range(10):
            _, emitted = step(engine, sample(t))
            windows.extend(emitted)
        for seconds in (130, 3720, 86400):
            windows.extend(engine.flush_idle(now_ts=BASE.timestamp() + seconds))
        hours = [w["record_count"] for w in windows if w["window_type"] == "HOURLY_1H"]
        self.assertEqual(hours, [10])

    def test_replay_after_other_devices_fill_the_dedup_cache(self):
        engine = StreamEngineV2()
        for t in range(201):
            for device in range(100):
                step(engine, reading(device, t))
        # The exact first event is delivered a second time at the stream consumer.
        engine.process_event(reading(0, 0), now_ts=BASE.timestamp() + 201)
        for t in range(201, 250):
            step(engine, reading(0, t))
        _, windows = step(engine, reading(0, 3606))
        hours = [w["record_count"] for w in windows if w["window_type"] == "HOURLY_1H"]
        self.assertEqual(hours, [250])


if __name__ == "__main__":
    unittest.main(verbosity=2)
