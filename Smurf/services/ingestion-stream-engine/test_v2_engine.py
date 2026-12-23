"""Unit tests for Multi-Tenant Stream Engine v2 (T06, T11, T12, T14)."""
import unittest
from datetime import datetime, timedelta, timezone

from src.v2_engine import StreamEngineV2


def _iso(base: datetime, sec: int) -> str:
    return (base + timedelta(seconds=sec)).isoformat().replace("+00:00", "Z")


class StreamEngineV2Tests(unittest.TestCase):
    def setUp(self):
        self.base = datetime(2026, 12, 23, 8, 0, 0, tzinfo=timezone.utc)
        self.now_ts = (self.base + timedelta(hours=3)).timestamp()
        self.profiles = {
            ("tenant-A", "zone-A"): {
                "crop_name": "Cà chua",
                "stage": "Ra hoa",
                "soil_min": 45.0,
                "soil_max": 65.0,
                "air_temp_min": 20.0,
                "air_temp_max": 32.0,
                "air_hum_min": 55.0,
                "air_hum_max": 80.0,
                "version": 1,
            },
            ("tenant-B", "zone-B"): {
                "crop_name": "Nha đam",
                "stage": "Sinh trưởng",
                "soil_min": 20.0,
                "soil_max": 40.0,
                "air_temp_min": 20.0,
                "air_temp_max": 35.0,
                "air_hum_min": 35.0,
                "air_hum_max": 65.0,
                "version": 1,
            },
        }
        self.engine = StreamEngineV2(
            profile_lookup=lambda t, z, _ts: self.profiles.get((t, z)),
            delay_sec=5.0,
        )

    def _ev(self, tenant, farm, zone, dev, seq, sec, metrics, boot="boot-01", display="Độ ẩm 01"):
        return {
            "schema_version": 2,
            "event_id": f"evt-{dev}-{boot}-{seq}",
            "tenant_id": tenant,
            "farm_id": farm,
            "zone_id": zone,
            "device_id": dev,
            "display_code": display,
            "source": "live",
            "transport": "https",
            "boot_id": boot,
            "seq": seq,
            "event_time": _iso(self.base, sec),
            "received_at": _iso(self.base, sec),
            "metrics": metrics,
            "quality": "valid",
        }

    def test_t11_isolated_windows_and_crop_verdicts_never_mix_a_and_b(self):
        """A=30% (Cà chua 45-65 -> DRY_SOIL), B=70% (Nha đam 20-40 -> WET_SOIL), windows NEVER merge to 50%."""
        all_alerts = []
        all_windows = []
        # Send 66 seconds (triggers TUMBLING_1M and SLIDING_10M) for both A and B
        for s in range(66):
            ts_now = (self.base + timedelta(seconds=s)).timestamp()
            a_alerts, a_wins = self.engine.process_event(
                self._ev("tenant-A", "farm-A", "zone-A", "dev-A", s, s, {"soil_moisture_pct": 30.0, "soil_temperature_c": 39.0}),
                now_ts=ts_now,
            )
            b_alerts, b_wins = self.engine.process_event(
                self._ev("tenant-B", "farm-B", "zone-B", "dev-B", s, s, {"soil_moisture_pct": 70.0, "soil_temperature_c": 25.0}),
                now_ts=ts_now,
            )
            all_alerts.extend(a_alerts + b_alerts)
            all_windows.extend(a_wins + b_wins)

        # Advance 1 hour+ to verify HOURLY_1H isolation
        ts_1h = (self.base + timedelta(seconds=3610)).timestamp()
        _, a_h = self.engine.process_event(
            self._ev("tenant-A", "farm-A", "zone-A", "dev-A", 100, 3610, {"soil_moisture_pct": 30.0}),
            now_ts=ts_1h,
        )
        _, b_h = self.engine.process_event(
            self._ev("tenant-B", "farm-B", "zone-B", "dev-B", 100, 3610, {"soil_moisture_pct": 70.0}),
            now_ts=ts_1h,
        )
        all_windows.extend(a_h + b_h)

        # Alerts: A has DRY_SOIL (NO AIR_TEMP_HIGH despite soil_temperature_c=39°C!), B has WET_SOIL
        a_signals = [a["signal_type"] for a in all_alerts if a["tenant_id"] == "tenant-A"]
        b_signals = [a["signal_type"] for a in all_alerts if a["tenant_id"] == "tenant-B"]
        self.assertEqual(a_signals, ["DRY_SOIL"])
        self.assertEqual(b_signals, ["WET_SOIL"])

        # Windows: EVERY A window has avg=30.0, EVERY B window has avg=70.0 — zero 50.0 mixing!
        a_win_types = {w["window_type"] for w in all_windows if w["tenant_id"] == "tenant-A"}
        b_win_types = {w["window_type"] for w in all_windows if w["tenant_id"] == "tenant-B"}
        self.assertTrue({"TUMBLING_1M", "SLIDING_10M", "HOURLY_1H"}.issubset(a_win_types))
        self.assertTrue({"TUMBLING_1M", "SLIDING_10M", "HOURLY_1H"}.issubset(b_win_types))
        for w in all_windows:
            if w["tenant_id"] == "tenant-A":
                self.assertEqual(w["metrics"]["soil_moisture_pct_avg"], 30.0)
            else:
                self.assertEqual(w["metrics"]["soil_moisture_pct_avg"], 70.0)

    def test_t11_same_30_pct_low_for_tomato_in_range_for_aloe(self):
        alerts = []
        for s in range(4):
            ts_now = (self.base + timedelta(seconds=s)).timestamp()
            a_al, _ = self.engine.process_event(
                self._ev("tenant-A", "farm-A", "zone-A", "dev-A", s, s, {"soil_moisture_pct": 30.0}),
                now_ts=ts_now,
            )
            b_al, _ = self.engine.process_event(
                self._ev("tenant-B", "farm-B", "zone-B", "dev-B", s, s, {"soil_moisture_pct": 30.0}),
                now_ts=ts_now,
            )
            alerts.extend(a_al + b_al)
        self.assertEqual([a["signal_type"] for a in alerts if a["tenant_id"] == "tenant-A"], ["DRY_SOIL"])
        self.assertEqual([a["signal_type"] for a in alerts if a["tenant_id"] == "tenant-B"], [])

    def test_t12_and_t06_wx_b_storm_capability_dedup_and_recovery(self):
        """WX-B without WEATHER_01/simulation_id: 3 replays don't fire; 3 distinct samples fire 1 STORM; normal closes it."""
        # T06: 3 replays of exact same (boot_id, seq=0) must NOT fire STORM
        replay_alerts = []
        for _ in range(3):
            al, _ = self.engine.process_event(
                self._ev("tenant-B", "farm-B", "zone-B", "dev-wx-b", 0, 0, {"rainfall_mm_h": 35.0, "wind_speed_m_s": 18.0}, display="WX-B"),
                now_ts=self.base.timestamp(),
            )
            replay_alerts.extend(al)
        self.assertEqual(replay_alerts, [])

        # Sample #2 (seq=1) still must NOT trigger STORM
        al2, _ = self.engine.process_event(
            self._ev("tenant-B", "farm-B", "zone-B", "dev-wx-b", 1, 1, {"rainfall_mm_h": 35.0, "wind_speed_m_s": 18.0}, display="WX-B"),
            now_ts=(self.base + timedelta(seconds=1)).timestamp(),
        )
        self.assertEqual(al2, [])

        # Sample #3 (seq=2) triggers ONE STORM alert
        al3, _ = self.engine.process_event(
            self._ev("tenant-B", "farm-B", "zone-B", "dev-wx-b", 2, 2, {"rainfall_mm_h": 35.0, "wind_speed_m_s": 18.0}, display="WX-B"),
            now_ts=(self.base + timedelta(seconds=2)).timestamp(),
        )
        self.assertEqual(len(al3), 1)
        self.assertEqual(al3[0]["action"], "OPEN")
        self.assertEqual(al3[0]["signal_type"], "STORM")

        # Sustained storm samples (seq=3..5) do NOT spam duplicate OPEN alerts
        sustained = []
        for s in range(3, 6):
            al, _ = self.engine.process_event(
                self._ev("tenant-B", "farm-B", "zone-B", "dev-wx-b", s, s, {"rainfall_mm_h": 36.0, "wind_speed_m_s": 19.0}, display="WX-B"),
                now_ts=(self.base + timedelta(seconds=s)).timestamp(),
            )
            sustained.extend(al)
        self.assertEqual(sustained, [])

        # Recovery: 2 normal samples close STORM cleanly
        rec = []
        for s in range(6, 8):
            al, _ = self.engine.process_event(
                self._ev("tenant-B", "farm-B", "zone-B", "dev-wx-b", s, s, {"rainfall_mm_h": 2.0, "wind_speed_m_s": 3.0}, display="WX-B"),
                now_ts=(self.base + timedelta(seconds=s)).timestamp(),
            )
            rec.extend(al)
        self.assertEqual(len(rec), 1)
        self.assertEqual(rec[0]["action"], "CLOSE")
        self.assertEqual(rec[0]["signal_type"], "STORM")

    def test_pr11_half_open_boundaries_and_future_clock_skew(self):
        """PR11: [start, end) boundary placement at t=60, 600, 3600 + reject future skew > +5 min."""
        wins = []
        # Minute 0: t=0..59 (60 samples of 30%), Minute 1: t=60..65 (6 samples of 50%)
        for s in range(66):
            val = 30.0 if s < 60 else 50.0
            _, w = self.engine.process_event(
                self._ev("tenant-A", "farm-A", "zone-A", "dev-A", s, s, {"soil_moisture_pct": val}),
                now_ts=(self.base + timedelta(seconds=s)).timestamp(),
            )
            wins.extend(w)

        m0 = [w for w in wins if w["window_type"] == "TUMBLING_1M" and w["window_start"].endswith("08:00:00Z")]
        self.assertEqual(len(m0), 1)
        self.assertEqual(m0[0]["record_count"], 60)
        self.assertEqual(m0[0]["metrics"]["soil_moisture_pct_avg"], 30.0)

        # Future clock skew (+10 min ahead of now_ts) must NOT enter normal windows or alerts
        skew_alerts, skew_wins = self.engine.process_event(
            self._ev("tenant-A", "farm-A", "zone-A", "dev-A", 999, 66 + 600, {"soil_moisture_pct": 99.0}),
            now_ts=(self.base + timedelta(seconds=66)).timestamp(),
        )
        self.assertEqual(skew_alerts, [])
        self.assertEqual(skew_wins, [])
        self.assertEqual(self.engine.future_skew_rejected, 1)

        # Late sample for closed minute 0 (t=20, 90%) does NOT re-emit minute 0, CAN still enter open 1h window
        _, late_wins = self.engine.process_event(
            self._ev("tenant-A", "farm-A", "zone-A", "dev-A", 998, 20, {"soil_moisture_pct": 90.0}),
            now_ts=(self.base + timedelta(seconds=67)).timestamp(),
        )
        self.assertEqual([w for w in late_wins if w["window_type"] == "TUMBLING_1M"], [])
        self.assertGreaterEqual(self.engine.windows.late_dropped_from_closed, 1)

        # Boundary t=3600 belongs strictly to hour 1 [09:00, 10:00), NOT hour 0 [08:00, 09:00)
        _, h_wins = self.engine.process_event(
            self._ev("tenant-A", "farm-A", "zone-A", "dev-A", 3600, 3600, {"soil_moisture_pct": 80.0}),
            now_ts=(self.base + timedelta(seconds=3600)).timestamp(),
        )
        _, h_wins2 = self.engine.process_event(
            self._ev("tenant-A", "farm-A", "zone-A", "dev-A", 3605, 3605, {"soil_moisture_pct": 80.0}),
            now_ts=(self.base + timedelta(seconds=3605)).timestamp(),
        )
        h0 = [w for w in (h_wins + h_wins2) if w["window_type"] == "HOURLY_1H" and w["window_start"].endswith("08:00:00Z")]
        self.assertEqual(len(h0), 1)
        # 66 on-time samples + 1 late sample at t=20 = 67 (NOT 68 — t=3600 belongs to hour 1!)
        self.assertEqual(h0[0]["record_count"], 67)

    def test_pr12_zone_return_binding_changed_close_profile_creation_and_idle_flush(self):
        """PR12: ZA->ZB closes open alert with BINDING_CHANGED, returning to ZA doesn't inherit streak,
        profile None->v1 works immediately, split minute marks is_partial=True while clean next minute is False,
        two same-named devices across tenants never mix, and idle flush isolates per stream."""
        # Profile starts absent (None) before t=5, then v1 is created at t=5
        t_change = self.base + timedelta(seconds=5)

        def dyn_profile(tenant, zone, ts_iso):
            ts = datetime.fromisoformat(ts_iso.replace("Z", "+00:00"))
            if tenant == "tenant-A" and zone == "ZA" and ts >= t_change:
                return {"crop_name": "Cà chua", "stage": "Ra hoa", "soil_min": 45.0, "soil_max": 65.0, "version": 1}
            if tenant == "tenant-A" and zone == "ZB":
                return {"crop_name": "Nha đam", "stage": "Sinh trưởng", "soil_min": 20.0, "soil_max": 40.0, "version": 2}
            return None

        eng = StreamEngineV2(profile_lookup=dyn_profile, delay_sec=5.0)
        # Before t=5: no profile yet -> None; at t=5..7: profile v1 created -> 3 samples of 30% open DRY_SOIL in ZA
        open_alerts = []
        for s in range(8):
            ev = self._ev("tenant-A", "farm-A", "ZA", "dev-1", s, s, {"soil_moisture_pct": 30.0}, display="SOIL-01")
            ev["binding_version"] = 1
            al, _ = eng.process_event(ev, now_ts=(self.base + timedelta(seconds=s)).timestamp())
            open_alerts.extend(al)
        self.assertEqual([(a["action"], a["signal_type"], a["zone_id"]) for a in open_alerts], [("OPEN", "DRY_SOIL", "ZA")])

        # Move device to ZB (binding v2) at t=8 -> closes ZA alert with BINDING_CHANGED (NOT RECOVERED!)
        ev_zb = self._ev("tenant-A", "farm-A", "ZB", "dev-1", 8, 8, {"soil_moisture_pct": 30.0}, display="SOIL-01")
        ev_zb["binding_version"] = 2
        al_move, _ = eng.process_event(ev_zb, now_ts=(self.base + timedelta(seconds=8)).timestamp())
        self.assertEqual(len(al_move), 1)
        self.assertEqual(al_move[0]["action"], "CLOSE")
        self.assertEqual(al_move[0]["close_reason"], "BINDING_CHANGED")
        self.assertEqual(al_move[0]["zone_id"], "ZA")

        # Late sample from old binding v1 (ZA) after moving to ZB must NOT re-open alerts in ZA or ZB
        ev_late_za = self._ev("tenant-A", "farm-A", "ZA", "dev-1", 900, 9, {"soil_moisture_pct": 25.0}, display="SOIL-01")
        ev_late_za["binding_version"] = 1
        al_late, _ = eng.process_event(ev_late_za, now_ts=(self.base + timedelta(seconds=10)).timestamp())
        self.assertEqual(al_late, [])

        # Continue ZB until minute 1 completes (t=9..125) and check is_partial on minute 0 vs minute 1
        all_w = []
        for s in range(9, 126):
            ev = self._ev("tenant-A", "farm-A", "ZB", "dev-1", s, s, {"soil_moisture_pct": 30.0}, display="SOIL-01")
            ev["binding_version"] = 2
            _, w = eng.process_event(ev, now_ts=(self.base + timedelta(seconds=s)).timestamp())
            all_w.extend(w)

        m0_wins = [w for w in all_w if w["window_type"] == "TUMBLING_1M" and w["window_start"].endswith("08:00:00Z")]
        m1_wins = [w for w in all_w if w["window_type"] == "TUMBLING_1M" and w["window_start"].endswith("08:01:00Z")]
        self.assertTrue(all(w["is_partial"] for w in m0_wins))
        self.assertEqual(len(m1_wins), 1)
        self.assertFalse(m1_wins[0]["is_partial"])
        self.assertEqual(m1_wins[0]["record_count"], 60)

        # Return to ZA (binding v3): 1 dry sample must NOT fire immediately (no inherited streak)
        ev_ret = self._ev("tenant-A", "farm-A", "ZA", "dev-1", 200, 130, {"soil_moisture_pct": 30.0}, display="SOIL-01")
        ev_ret["binding_version"] = 3
        al_ret, _ = eng.process_event(ev_ret, now_ts=(self.base + timedelta(seconds=130)).timestamp())
        self.assertEqual(al_ret, [])

        # Same display_code "SOIL-01" in tenant-B stays silent while tenant-A advances -> tenant-A's clock NEVER flushes tenant-B!
        ev_b = self._ev("tenant-B", "farm-B", "ZB", "dev-1", 0, 0, {"soil_moisture_pct": 70.0}, display="SOIL-01")
        _, wb0 = eng.process_event(ev_b, now_ts=self.base.timestamp())
        self.assertEqual(wb0, [])
        # Idle flush at t=150s flushes silent tenant-B (last wall t=0) without touching active tenant-A (last wall t=130)
        idle_flushed = eng.flush_idle(now_ts=(self.base + timedelta(seconds=150)).timestamp(), idle_timeout_sec=120.0)
        self.assertEqual([w["tenant_id"] for w in idle_flushed if w["window_type"] == "TUMBLING_1M"], ["tenant-B"])


if __name__ == "__main__":
    unittest.main()
