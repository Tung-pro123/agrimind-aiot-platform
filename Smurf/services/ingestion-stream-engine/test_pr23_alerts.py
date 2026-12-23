"""PR23 Comprehensive Unit & Regression Tests for R11 (Alert Level Transitions & ACK) and R12 (Stale Backfill Gating)."""
from __future__ import annotations

import json
import sys
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

from src.v2_engine import StreamEngineV2

SAVER_DIR = Path(__file__).resolve().parents[1] / "database-saver"
if str(SAVER_DIR) not in sys.path:
    sys.path.insert(0, str(SAVER_DIR))
import saver_v2  # noqa: E402


BASE = datetime(2026, 12, 23, 8, 0, 0, tzinfo=timezone.utc)


def _iso(sec: float) -> str:
    return (BASE + timedelta(seconds=sec)).isoformat().replace("+00:00", "Z")


def _ev(
    sec: float,
    metrics: dict,
    *,
    seq: int | None = None,
    received_sec: float | None = None,
    device_id: str = "dev-1",
    zone_id: str = "zone-A",
    binding_version: int = 1,
    sample_interval_sec: int = 1,
    boot_id: str = "boot-1",
) -> dict:
    s_idx = int(sec) if seq is None else seq
    rec = sec if received_sec is None else received_sec
    return {
        "schema_version": 2,
        "event_id": f"evt-{device_id}-{boot_id}-{s_idx}",
        "tenant_id": "tenant-A",
        "farm_id": "farm-A",
        "zone_id": zone_id,
        "device_id": device_id,
        "display_code": "WX-01",
        "binding_version": binding_version,
        "sample_interval_sec": sample_interval_sec,
        "source": "live",
        "transport": "https",
        "boot_id": boot_id,
        "seq": s_idx,
        "event_time": _iso(sec),
        "received_at": _iso(rec),
        "metrics": metrics,
        "quality": "valid",
    }


def _track_active(alerts: list[dict], active: set[str], history: list[tuple]) -> None:
    for a in alerts:
        history.append((a["action"], a["signal_type"], a.get("close_reason")))
        if a["action"] == "OPEN":
            active.add(a["dedup_key"])
        elif a["action"] == "CLOSE":
            active.discard(a["dedup_key"])


class PR23AlertLifecycleTests(unittest.TestCase):
    def test_r11_weather_both_directions_and_insufficient_samples(self):
        # 1. RAIN -> STORM -> NORMAL
        eng = StreamEngineV2(delay_sec=5.0)
        active: set[str] = set()
        hist: list[tuple] = []
        seq = (
            [(35, 10)] * 3  # OPEN RAIN
            + [(35, 18)] * 2  # only 2 STORM samples -> MUST NOT escalate!
            + [(35, 10)] * 1  # back to RAIN
            + [(35, 18)] * 3  # 3 STORM samples -> CLOSE RAIN (LEVEL_CHANGED) + OPEN STORM
            + [(0, 0)] * 2  # CLOSE STORM (RECOVERED)
        )
        for i, (rain, wind) in enumerate(seq):
            al, _ = eng.process_event(
                _ev(i, {"rainfall_mm_h": rain, "wind_speed_m_s": wind}, seq=i),
                now_ts=(BASE + timedelta(seconds=i)).timestamp(),
            )
            _track_active(al, active, hist)
            self.assertLessEqual(len(active), 1, f"Multiple weather alerts open at t={i}: {active}")

        self.assertEqual(
            hist,
            [
                ("OPEN", "RAIN", None),
                ("CLOSE", "RAIN", "LEVEL_CHANGED"),
                ("OPEN", "STORM", None),
                ("CLOSE", "STORM", "RECOVERED"),
            ],
        )
        self.assertEqual(active, set())

        # 2. Reverse direction: STORM -> RAIN -> NORMAL
        eng2 = StreamEngineV2(delay_sec=5.0)
        active2: set[str] = set()
        hist2: list[tuple] = []
        seq2 = [(35, 18)] * 3 + [(35, 10)] * 3 + [(0, 0)] * 2
        for i, (rain, wind) in enumerate(seq2):
            al, _ = eng2.process_event(
                _ev(i, {"rainfall_mm_h": rain, "wind_speed_m_s": wind}, seq=i),
                now_ts=(BASE + timedelta(seconds=i)).timestamp(),
            )
            _track_active(al, active2, hist2)
            self.assertLessEqual(len(active2), 1)
        self.assertEqual(
            hist2,
            [
                ("OPEN", "STORM", None),
                ("CLOSE", "STORM", "LEVEL_CHANGED"),
                ("OPEN", "RAIN", None),
                ("CLOSE", "RAIN", "RECOVERED"),
            ],
        )
        self.assertEqual(active2, set())

    def test_r11_soil_dry_wet_both_directions_and_mid_streak_threshold_change(self):
        # Crop profile switches at t=10 from Tomato (45-65, v1) -> Cactus (10-25, v2)
        def lookup(_t, _z, ts_iso):
            t_sec = (datetime.fromisoformat(ts_iso.replace("Z", "+00:00")) - BASE).total_seconds()
            if t_sec < 10:
                return {"crop_name": "Cà chua", "stage": "Ra hoa", "soil_min": 45.0, "soil_max": 65.0, "version": 1}
            return {"crop_name": "Xương rồng", "stage": "Khô", "soil_min": 10.0, "soil_max": 25.0, "version": 2}

        eng = StreamEngineV2(profile_lookup=lookup, delay_sec=5.0)
        active: set[str] = set()
        hist: list[tuple] = []

        # t=0..2: soil=30% under v1 (45-65) -> OPEN DRY_SOIL
        # t=3..5: soil=75% under v1 (45-65) -> CLOSE DRY_SOIL (LEVEL_CHANGED) + OPEN WET_SOIL
        # t=6..8: soil=30% under v1 (45-65) -> CLOSE WET_SOIL (LEVEL_CHANGED) + OPEN DRY_SOIL
        # t=10..12: threshold switches to v2 (10-25), soil=30% is now WET -> CLOSE DRY_SOIL (LEVEL_CHANGED) + OPEN WET_SOIL
        # t=13..14: soil=20% in v2 range -> CLOSE WET_SOIL (RECOVERED)
        timeline = [
            (0, 30.0), (1, 30.0), (2, 30.0),
            (3, 75.0), (4, 75.0), (5, 75.0),
            (6, 30.0), (7, 30.0), (8, 30.0),
            (10, 30.0), (11, 30.0), (12, 30.0),
            (13, 20.0), (14, 20.0),
        ]
        for idx, (sec, soil) in enumerate(timeline):
            al, _ = eng.process_event(
                _ev(sec, {"soil_moisture_pct": soil}, seq=idx),
                now_ts=(BASE + timedelta(seconds=sec)).timestamp(),
            )
            _track_active(al, active, hist)
            self.assertLessEqual(len(active), 1)

        self.assertEqual(
            hist,
            [
                ("OPEN", "DRY_SOIL", None),
                ("CLOSE", "DRY_SOIL", "LEVEL_CHANGED"),
                ("OPEN", "WET_SOIL", None),
                ("CLOSE", "WET_SOIL", "LEVEL_CHANGED"),
                ("OPEN", "DRY_SOIL", None),
                ("CLOSE", "DRY_SOIL", "LEVEL_CHANGED"),
                ("OPEN", "WET_SOIL", None),
                ("CLOSE", "WET_SOIL", "RECOVERED"),
            ],
        )
        self.assertEqual(active, set())

        # Mid-streak threshold change BEFORE confirmation resets unconfirmed count
        def lookup_shift(_t, _z, ts_iso):
            t_sec = (datetime.fromisoformat(ts_iso.replace("Z", "+00:00")) - BASE).total_seconds()
            ver = 1 if t_sec < 2 else 2
            return {"crop_name": "Cà chua", "stage": "T1", "soil_min": 45.0, "soil_max": 65.0, "version": ver}

        eng_shift = StreamEngineV2(profile_lookup=lookup_shift, delay_sec=5.0)
        emitted_mid = []
        for s in range(3):  # s=0,1 under v1 (count=2); s=2 under v2 resets streak to count=1 -> 0 alerts!
            al, _ = eng_shift.process_event(
                _ev(s, {"soil_moisture_pct": 30.0}, seq=s),
                now_ts=(BASE + timedelta(seconds=s)).timestamp(),
            )
            emitted_mid.extend(al)
        self.assertEqual(emitted_mid, [])

    def test_r11_replay_restart_and_zone_change_consistency(self):
        eng1 = StreamEngineV2(delay_sec=5.0)
        emitted = []
        # 3 RAIN -> OPEN RAIN, then 2 STORM (not yet escalated), then crash & checkpoint!
        samples = [(35, 10)] * 3 + [(35, 18)] * 2
        for i, (r, w) in enumerate(samples):
            al, _ = eng1.process_event(_ev(i, {"rainfall_mm_h": r, "wind_speed_m_s": w}, seq=i), now_ts=(BASE + timedelta(seconds=i)).timestamp())
            emitted.extend(al)
        ckpt = json.dumps(eng1.dump_checkpoint())
        del eng1

        eng2 = StreamEngineV2(delay_sec=5.0)
        eng2.load_checkpoint(json.loads(ckpt))
        # Replay sample #4 (already processed) -> must NOT prematurely escalate
        al_rep, _ = eng2.process_event(_ev(4, {"rainfall_mm_h": 35, "wind_speed_m_s": 18}, seq=4), now_ts=(BASE + timedelta(seconds=4)).timestamp())
        self.assertEqual(al_rep, [])

        # Sample #5 (3rd STORM) -> CLOSE RAIN (LEVEL_CHANGED) + OPEN STORM
        al5, _ = eng2.process_event(_ev(5, {"rainfall_mm_h": 35, "wind_speed_m_s": 18}, seq=5), now_ts=(BASE + timedelta(seconds=5)).timestamp())
        self.assertEqual([(a["action"], a["signal_type"], a.get("close_reason")) for a in al5], [
            ("CLOSE", "RAIN", "LEVEL_CHANGED"),
            ("OPEN", "STORM", None),
        ])

        # Zone change to zone-B (binding v2) -> closes STORM with BINDING_CHANGED
        al_z, _ = eng2.process_event(
            _ev(6, {"rainfall_mm_h": 0, "wind_speed_m_s": 0}, seq=6, zone_id="zone-B", binding_version=2),
            now_ts=(BASE + timedelta(seconds=6)).timestamp(),
        )
        self.assertEqual([(a["action"], a["signal_type"], a.get("close_reason")) for a in al_z], [
            ("CLOSE", "STORM", "BINDING_CHANGED"),
        ])

    def test_r12_stale_backfill_never_mutates_live_alerts_and_fresh_samples_still_fire_once(self):
        # 1. Stale 1-hour backfill BEFORE any live sample -> 0 live alerts, historical stats kept
        fake_now = (BASE + timedelta(seconds=3605)).timestamp()
        eng = StreamEngineV2(delay_sec=5.0, live_alert_max_age_sec=300.0, clock=lambda: fake_now)
        for s in range(3):
            al, _ = eng.process_event(
                _ev(s, {"rainfall_mm_h": 40.0, "wind_speed_m_s": 22.0}, seq=s, received_sec=s + 3600)
            )
            self.assertEqual(al, [])
        self.assertEqual(eng.stale_alerts_suppressed, 3)

        # 2. Fresh storm sample #1 at t=3605, then interleaved 1h-old stale storm samples, then fresh #2 and #3
        al_f1, _ = eng.process_event(
            _ev(3605, {"rainfall_mm_h": 40.0, "wind_speed_m_s": 22.0}, seq=10, received_sec=3605),
            now_ts=(BASE + timedelta(seconds=3605)).timestamp(),
        )
        self.assertEqual(al_f1, [])

        # Interleaved stale normal & storm backfill from 1 hour ago MUST NOT reset or advance live streak!
        for k in range(3):
            al_st, _ = eng.process_event(
                _ev(10 + k, {"rainfall_mm_h": 0.0, "wind_speed_m_s": 0.0}, seq=20 + k, received_sec=3606),
                now_ts=(BASE + timedelta(seconds=3606)).timestamp(),
            )
            self.assertEqual(al_st, [])

        al_f2, _ = eng.process_event(
            _ev(3606, {"rainfall_mm_h": 40.0, "wind_speed_m_s": 22.0}, seq=11, received_sec=3606),
            now_ts=(BASE + timedelta(seconds=3606)).timestamp(),
        )
        self.assertEqual(al_f2, [])

        al_f3, _ = eng.process_event(
            _ev(3607, {"rainfall_mm_h": 40.0, "wind_speed_m_s": 22.0}, seq=12, received_sec=3607),
            now_ts=(BASE + timedelta(seconds=3607)).timestamp(),
        )
        self.assertEqual([(a["action"], a["signal_type"]) for a in al_f3], [("OPEN", "STORM")])

        # 3. Stale normal backfill AFTER live STORM opened MUST NOT close live STORM!
        for k in range(3):
            al_st_norm, _ = eng.process_event(
                _ev(20 + k, {"rainfall_mm_h": 0.0, "wind_speed_m_s": 0.0}, seq=30 + k, received_sec=3608),
                now_ts=(BASE + timedelta(seconds=3608)).timestamp(),
            )
            self.assertEqual(al_st_norm, [])

        # 4. Two fresh normal samples DO close live STORM cleanly
        al_rec = []
        for k in range(2):
            al, _ = eng.process_event(
                _ev(3608 + k, {"rainfall_mm_h": 0.0, "wind_speed_m_s": 0.0}, seq=13 + k, received_sec=3608 + k),
                now_ts=(BASE + timedelta(seconds=3608 + k)).timestamp(),
            )
            al_rec.extend(al)
        self.assertEqual([(a["action"], a["signal_type"], a.get("close_reason")) for a in al_rec], [
            ("CLOSE", "STORM", "RECOVERED"),
        ])

    def test_r12_historical_recovery_rebuilds_windows_without_old_alerts_and_respects_sample_interval(self):
        # Consumer replays 2-hour-old data during recovery: windows rebuilt, 0 stale alerts fired!
        recovery_now = (BASE + timedelta(hours=2)).timestamp()
        eng = StreamEngineV2(delay_sec=5.0, clock=lambda: recovery_now)
        all_alerts, all_wins = [], []
        for s in range(66):
            a, w = eng.process_event(_ev(s, {"rainfall_mm_h": 40.0, "wind_speed_m_s": 22.0}, seq=s))
            all_alerts.extend(a)
            all_wins.extend(w)
        self.assertEqual(all_alerts, [])
        m0 = [w for w in all_wins if w["window_type"] == "TUMBLING_1M"]
        self.assertEqual(len(m0), 1)
        self.assertEqual(m0[0]["record_count"], 60)

        # Device with 60s sample_interval_sec allows age up to max(300, 10*60)=600s
        eng_slow = StreamEngineV2(delay_sec=5.0, live_alert_max_age_sec=300.0)
        opened = []
        for i in range(3):
            t_ev = i * 5
            t_now = t_ev + 450  # 450s > 300s default, but <= 600s (10 * 60s sample interval)!
            al, _ = eng_slow.process_event(
                _ev(t_ev, {"rainfall_mm_h": 40.0, "wind_speed_m_s": 22.0}, seq=i, received_sec=t_now, sample_interval_sec=60),
                now_ts=(BASE + timedelta(seconds=t_now)).timestamp(),
            )
            opened.extend(al)
        self.assertEqual([(a["action"], a["signal_type"]) for a in opened], [("OPEN", "STORM")])


if __name__ == "__main__":
    unittest.main(verbosity=2)
