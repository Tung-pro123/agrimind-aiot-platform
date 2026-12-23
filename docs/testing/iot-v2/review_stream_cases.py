"""Independent checks for the v2 stream engine. Run from the repo root in a test image."""

import sys
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "Smurf/services/ingestion-stream-engine"))
from src.v2_engine import StreamEngineV2


BASE = datetime(2026, 1, 1, tzinfo=timezone.utc)


def iso(seconds):
    return (BASE + timedelta(seconds=seconds)).isoformat()


def sample(seconds, zone="ZA", moisture=30, seq=None):
    seq = seconds if seq is None else seq
    return dict(
        schema_version=2, source="live", transport="https", event_id=f"event-{seq}",
        tenant_id="A", farm_id="FA", device_id="D", zone_id=zone,
        binding_version=1 if zone == "ZA" else 2, boot_id="boot-A", seq=seq,
        event_time=iso(seconds), received_at=iso(seconds), quality="valid",
        metrics=dict(soil_moisture_pct=moisture, rainfall_mm_h=35, wind_speed_m_s=18),
    )


def step(engine, event):
    return engine.process_event(event, now_ts=datetime.fromisoformat(event["received_at"]).timestamp())


class ReviewCases(unittest.TestCase):
    def test_zone_switch_does_not_inherit_two_storm_samples(self):
        engine = StreamEngineV2()
        for t, zone in enumerate(["ZA", "ZA", "ZB", "ZB", "ZB"]):
            alerts, _ = step(engine, sample(t, zone))
            storms = [a for a in alerts if a["signal_type"] == "STORM"]
            self.assertEqual(len(storms), int(t == 4), f"t={t}, zone={zone}")

    def test_late_sample_must_not_replace_a_full_minute_with_one_value(self):
        engine = StreamEngineV2()
        windows = []
        for t in range(66):
            _, emitted = step(engine, sample(t, seq=t if t < 45 else t + 1))
            windows.extend(w for w in emitted if w["window_type"] == "TUMBLING_1M")
        self.assertEqual([w["record_count"] for w in windows], [60])
        late = sample(44.5, moisture=90, seq=45)
        late["received_at"] = iso(66)
        _, revisions = step(engine, late)
        # History-only is valid. A full replacement must include the original samples.
        for w in revisions:
            if w["window_key"] == windows[0]["window_key"]:
                self.assertEqual(w["record_count"], 61)
                self.assertAlmostEqual(w["metrics"]["soil_moisture_pct_avg"], 1890 / 61, places=2)

    def test_sliding_10m_one_sample_per_second(self):
        engine = StreamEngineV2()
        slides = []
        for t in range(661):
            _, emitted = step(engine, sample(t))
            slides.extend(w for w in emitted if w["window_type"] == "SLIDING_10M")
        self.assertTrue(slides)
        self.assertEqual(slides[-1]["record_count"], 600)

    def test_profile_changes_inside_15_seconds(self):
        def lookup(tenant, zone, timestamp):
            return {"version": 1 if datetime.fromisoformat(timestamp).second < 5 else 2}

        engine = StreamEngineV2(profile_lookup=lookup)
        versions = [engine._resolve_profile("A", "ZA", iso(i))["version"] for i in (1, 6, 16)]
        self.assertEqual(versions, [1, 2, 2])

    def test_old_zone_minute_finishes_after_reassignment(self):
        engine = StreamEngineV2()
        minutes = []
        for t in range(70):
            _, emitted = step(engine, sample(t, "ZA" if t < 2 else "ZB"))
            minutes.extend((w["zone_id"], w["record_count"]) for w in emitted
                           if w["window_type"] == "TUMBLING_1M")
        self.assertCountEqual(minutes, [("ZA", 2), ("ZB", 58)])


if __name__ == "__main__":
    unittest.main(verbosity=2)
