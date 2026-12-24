"""PR28 Comprehensive Tests: Window-Horizon Exact Dedup, Out-of-Order Gap Backfill, Pruning, v1-v4 Upgrade & Memory Benchmark."""
from __future__ import annotations

import json
import sys
import time
import tracemalloc
import unittest
from datetime import datetime, timedelta, timezone

from src import v2_engine as v2

BASE = datetime(2026, 12, 23, 8, 0, 0, tzinfo=timezone.utc)


def _iso(sec: float) -> str:
    return (BASE + timedelta(seconds=sec)).isoformat().replace("+00:00", "Z")


def _ev(
    sec: float,
    *,
    tenant_id: str = "tenant-A",
    device_id: str = "dev-0",
    boot_id: str = "boot-0",
    seq: int = 0,
    moisture: float = 50.0,
    rain: float = 0.0,
    wind: float = 1.0,
) -> dict:
    return {
        "schema_version": 2,
        "event_id": f"evt-{tenant_id}-{device_id}-{boot_id}-{seq}-{int(sec)}",
        "tenant_id": tenant_id,
        "farm_id": f"farm-{tenant_id}",
        "zone_id": f"zone-{tenant_id}",
        "device_id": device_id,
        "display_code": device_id,
        "binding_version": 1,
        "source": "live",
        "transport": "https",
        "boot_id": boot_id,
        "seq": seq,
        "event_time": _iso(sec),
        "received_at": _iso(sec),
        "metrics": {"soil_moisture_pct": moisture, "rainfall_mm_h": rain, "wind_speed_m_s": wind},
        "quality": "valid",
    }


class PR28ExactDedupTests(unittest.TestCase):
    def test_200_reboots_within_one_hour_never_double_counts_with_or_without_restart(self):
        for restart in (False, True):
            with self.subTest(restart=restart):
                eng = v2.StreamEngineV2(delay_sec=5.0)
                first = None
                for i in range(200):
                    ev = _ev(i * 15, boot_id=f"boot-{i}", seq=0, moisture=30.0 if i == 0 else 50.0)
                    if first is None:
                        first = dict(ev)
                    eng.process_event(ev, now_ts=(BASE + timedelta(seconds=i * 15)).timestamp())
                if restart:
                    ckpt = json.loads(json.dumps(eng.dump_checkpoint(topic="telemetry.raw.v2", partition=0)))
                    self.assertEqual(ckpt["version"], 4)
                    eng = v2.StreamEngineV2(delay_sec=5.0)
                    eng.load_checkpoint(ckpt, expected_topic="telemetry.raw.v2", expected_partition=0)
                # Replay boot-0 before hour closes -> MUST be ignored!
                eng.process_event(first, now_ts=(BASE + timedelta(seconds=3100)).timestamp())
                _, wins = eng.process_event(_ev(3606, boot_id="boot-close", seq=0), now_ts=(BASE + timedelta(seconds=3606)).timestamp())
                hrs = [(w["record_count"], w["metrics"]["soil_moisture_pct_avg"]) for w in wins if w["window_type"] == "HOURLY_1H"]
                self.assertEqual(hrs, [(200, round((30.0 + 199 * 50.0) / 200, 2))])

    def test_sparse_3000_even_seqs_admits_real_odd_gap_backfill_once_and_blocks_second_replay(self):
        eng = v2.StreamEngineV2(delay_sec=5.0)
        for i in range(3000):
            eng.process_event(_ev(i, boot_id="sparse-b1", seq=i * 2, moisture=30.0 if i == 0 else 50.0), now_ts=(BASE + timedelta(seconds=i)).timestamp())

        # Persist & reload checkpoint v4
        ckpt = json.loads(json.dumps(eng.dump_checkpoint(topic="telemetry.raw.v2", partition=0)))
        eng = v2.StreamEngineV2(delay_sec=5.0)
        eng.load_checkpoint(ckpt, expected_topic="telemetry.raw.v2", expected_partition=0)

        # Replay seq=0 (already seen) -> MUST NOT count!
        eng.process_event(_ev(0, boot_id="sparse-b1", seq=0, moisture=30.0), now_ts=(BASE + timedelta(seconds=3005)).timestamp())

        # Genuine first-time backfill into odd gaps (seq=1, 3, 5 at t=1, 3, 5) -> MUST be admitted ONCE into still-open HOURLY_1H!
        for gap_seq in (1, 3, 5):
            eng.process_event(_ev(gap_seq, boot_id="sparse-b1", seq=gap_seq, moisture=70.0), now_ts=(BASE + timedelta(seconds=3010)).timestamp())
        # Second replay of those exact backfilled gaps -> MUST be rejected!
        for gap_seq in (1, 3, 5):
            eng.process_event(_ev(gap_seq, boot_id="sparse-b1", seq=gap_seq, moisture=70.0), now_ts=(BASE + timedelta(seconds=3015)).timestamp())

        _, wins = eng.process_event(_ev(3606, boot_id="sparse-b1", seq=99999), now_ts=(BASE + timedelta(seconds=3606)).timestamp())
        hrs = [w for w in wins if w["window_type"] == "HOURLY_1H"]
        self.assertEqual(len(hrs), 1)
        expected_count = 3003  # 3000 even + 3 genuine odd backfills
        expected_avg = round((30.0 + 2999 * 50.0 + 3 * 70.0) / expected_count, 2)
        self.assertEqual(hrs[0]["record_count"], expected_count)
        self.assertEqual(hrs[0]["metrics"]["soil_moisture_pct_avg"], expected_avg)

    def test_two_devices_same_seq_and_two_tenants_same_name_interleaved(self):
        eng = v2.StreamEngineV2(delay_sec=5.0)
        for i in range(100):
            # Interleaved across tenant-A & tenant-B with identical device_id, boot_id, and seq!
            eng.process_event(_ev(i, tenant_id="tenant-A", device_id="SOIL-01", boot_id="b1", seq=i * 2, moisture=30.0), now_ts=(BASE + timedelta(seconds=i)).timestamp())
            eng.process_event(_ev(i, tenant_id="tenant-B", device_id="SOIL-01", boot_id="b1", seq=i * 2, moisture=70.0), now_ts=(BASE + timedelta(seconds=i)).timestamp())
            eng.process_event(_ev(i, tenant_id="tenant-A", device_id="SOIL-02", boot_id="b1", seq=i * 2, moisture=50.0), now_ts=(BASE + timedelta(seconds=i)).timestamp())
        # Replay seq=0 on all three -> zero double counting
        for t_id, d_id, m in (("tenant-A", "SOIL-01", 30.0), ("tenant-B", "SOIL-01", 70.0), ("tenant-A", "SOIL-02", 50.0)):
            eng.process_event(_ev(0, tenant_id=t_id, device_id=d_id, boot_id="b1", seq=0, moisture=m), now_ts=(BASE + timedelta(seconds=105)).timestamp())

        out = {}
        for t_id, d_id in (("tenant-A", "SOIL-01"), ("tenant-B", "SOIL-01"), ("tenant-A", "SOIL-02")):
            _, wins = eng.process_event(_ev(3610, tenant_id=t_id, device_id=d_id, boot_id="b1", seq=999), now_ts=(BASE + timedelta(seconds=3610)).timestamp())
            h = [w for w in wins if w["window_type"] == "HOURLY_1H"]
            out[(t_id, d_id)] = (h[0]["record_count"], h[0]["metrics"]["soil_moisture_pct_avg"])
        self.assertEqual(out, {
            ("tenant-A", "SOIL-01"): (100, 30.0),
            ("tenant-B", "SOIL-01"): (100, 70.0),
            ("tenant-A", "SOIL-02"): (100, 50.0),
        })

    def test_horizon_pruning_frees_closed_hour_and_late_replay_stays_immutable(self):
        eng = v2.StreamEngineV2(delay_sec=5.0)
        stream_key = ("tenant-A", "live", "dev-prune")
        # 2500 sparse even seqs in hour 0 -> creates 2500 intervals in bucket h0
        for i in range(2500):
            eng.process_event(_ev(i, device_id="dev-prune", boot_id="b0", seq=i * 2), now_ts=(BASE + timedelta(seconds=i)).timestamp())
        h0_bucket = int(BASE.timestamp() // 3600)
        self.assertIn(h0_bucket, eng.windows._seq_dedup._buckets[stream_key])

        # Advance to t=3606 (closes hour 0, but sliding window still touches hour 0 until t=4235!)
        eng.process_event(_ev(3606, device_id="dev-prune", boot_id="b0", seq=10000), now_ts=(BASE + timedelta(seconds=3606)).timestamp())
        self.assertIn(h0_bucket, eng.windows._seq_dedup._buckets[stream_key])

        # Advance past hour 0 + sliding window cutoff (t=4300 -> watermark=4295, sliding_floor=3665 > 3600)
        eng.process_event(_ev(4300, device_id="dev-prune", boot_id="b0", seq=10001), now_ts=(BASE + timedelta(seconds=4300)).timestamp())
        # Hour 0 bucket MUST now be pruned cleanly to 0 bytes!
        self.assertNotIn(h0_bucket, eng.windows._seq_dedup._buckets.get(stream_key, {}))

        # Replaying hour 0's seq=0 after pruning MUST NOT emit any window or re-create bucket h0!
        _, late_wins = eng.process_event(_ev(0, device_id="dev-prune", boot_id="b0", seq=0), now_ts=(BASE + timedelta(seconds=4305)).timestamp())
        self.assertEqual(late_wins, [])
        self.assertNotIn(h0_bucket, eng.windows._seq_dedup._buckets.get(stream_key, {}))

    def test_v1_v2_v3_checkpoint_upgrades_and_corrupt_checkpoint_raises(self):
        # 1. Legacy v3 unbucketed checkpoint migrates cleanly and blocks replay
        v3_ckpt = {
            "version": 3,
            "partition_scope": {"topic": "telemetry.raw.v2", "partition": 0},
            "watermarks": {"max_seen": {}, "last_wall": {}},
            "signals": {
                "seq_dedup": {"devices": {'["tenant-A","live","dev-0"]': {"boot-0": [[0, 0]]}}},
                "device_binding": {},
                "state": {},
            },
            "windows": {
                "fmt": "inc_v2",
                "tumbling": {},
                "hourly": {},
                "sliding_buf": {},
                "last_slide": {},
                "stream_scopes": {},
                "closed_watermark": {},
                "seq_dedup": {"devices": {'["tenant-A","live","dev-0"]': {"boot-0": [[0, 0]]}}},
                "late_dropped_from_closed": 0,
            },
            "future_skew_rejected": 0,
            "stale_alerts_suppressed": 0,
        }
        eng = v2.StreamEngineV2(delay_sec=5.0)
        eng.load_checkpoint(v3_ckpt, expected_topic="telemetry.raw.v2", expected_partition=0)
        # Replaying seq=0 from before v3->v4 upgrade MUST be rejected!
        eng.process_event(_ev(0, boot_id="boot-0", seq=0), now_ts=BASE.timestamp())
        eng.process_event(_ev(1, boot_id="boot-0", seq=1), now_ts=(BASE + timedelta(seconds=1)).timestamp())
        _, wins = eng.process_event(_ev(66, boot_id="boot-0", seq=2), now_ts=(BASE + timedelta(seconds=66)).timestamp())
        mins = [w["record_count"] for w in wins if w["window_type"] == "TUMBLING_1M"]
        self.assertEqual(mins, [1])
        self.assertEqual(eng.dump_checkpoint(topic="telemetry.raw.v2", partition=0)["version"], 4)

        # 2. Unsupported/corrupt version MUST raise ValueError instead of silently starting empty!
        with self.assertRaises(ValueError):
            eng.load_checkpoint({"version": 999}, expected_topic="telemetry.raw.v2", expected_partition=0)

    def test_defensive_memory_cap_fails_closed_instead_of_silent_eviction(self):
        dedup = v2.DeviceBootSeqDedup(bucket_sec=3600, max_active_entries_per_device=5)
        for i in range(5):
            self.assertTrue(dedup.add_seq("A", "live", "d0", "b0", i * 2, ev_ts=BASE.timestamp() + i))
        # 6th disjoint interval hits defensive cap -> fails closed (False) + increments metric, does NOT evict seq=0!
        self.assertFalse(dedup.add_seq("A", "live", "d0", "b0", 10, ev_ts=BASE.timestamp() + 5))
        self.assertEqual(dedup.memory_cap_rejections, 1)
        # Original seq=0 is STILL remembered as duplicate!
        self.assertFalse(dedup.add_seq("A", "live", "d0", "b0", 0, ev_ts=BASE.timestamp() + 6))

    def test_gs01_legacy_v3_and_fallback_retire_only_after_all_open_windows_expire(self):
        """GS01: Pruning hour 0 must NOT drop legacy v3 unbucketed or fallback[-1] keys still belonging
        to an open hour 1 window (both continuous and across v4 checkpoint restart), AND must cleanly
        retire them once hour 1 closes and ages past the sliding retention cutoff (bounded memory)."""
        # Build v3 checkpoint containing hour-0 (s=3599) + hour-1 (s=3601) + fallback event_id (no boot/seq)
        eng0 = v2.StreamEngineV2(delay_sec=5.0)
        eng0.process_event(_ev(3599, tenant_id="A", device_id="D", boot_id="boot-A", seq=1, moisture=50.0), now_ts=BASE.timestamp() + 3599)
        eng0.process_event(_ev(3601, tenant_id="A", device_id="D", boot_id="boot-A", seq=2, moisture=30.0), now_ts=BASE.timestamp() + 3601)
        fb_ev = _ev(3602, tenant_id="A", device_id="D", boot_id=None, seq=None, moisture=40.0)
        fb_ev["event_id"] = "legacy-fb-hour1"
        fb_ev.pop("boot_id", None)
        fb_ev.pop("seq", None)
        eng0.process_event(fb_ev, now_ts=BASE.timestamp() + 3602)

        v3_state = json.loads(json.dumps(eng0.dump_checkpoint()))
        v3_state["version"] = 3
        dk_str = json.dumps(["A", "live", "D"], separators=(",", ":"))
        for part in ("windows", "signals"):
            v3_state[part]["seq_dedup"] = {
                "devices": {dk_str: {"boot-A": [[1, 2]]}},
                "fallback_ids": {dk_str: ["legacy-fb-hour1"]},
            }

        for restart in (False, True):
            eng = v2.StreamEngineV2(delay_sec=5.0)
            eng.load_checkpoint(v3_state)
            # Late hour-0 sample creates post-upgrade bucket 0; s=4250 prunes bucket 0 while hour 1 is still open!
            eng.process_event(_ev(3598, tenant_id="A", device_id="D", boot_id="boot-A", seq=0, moisture=50.0), now_ts=BASE.timestamp() + 3602)
            eng.process_event(_ev(4250, tenant_id="A", device_id="D", boot_id="boot-A", seq=3, moisture=60.0), now_ts=BASE.timestamp() + 4250)
            if restart:
                ckpt_v4 = json.loads(json.dumps(eng.dump_checkpoint()))
                self.assertEqual(ckpt_v4["version"], 4)
                self.assertIn("legacy_retire_after", ckpt_v4["windows"]["seq_dedup"])
                eng = v2.StreamEngineV2(delay_sec=5.0)
                eng.load_checkpoint(ckpt_v4)

            # Both seq-based replay (s=3601, seq=2) AND fallback event_id replay MUST still be rejected!
            eng.process_event(_ev(3601, tenant_id="A", device_id="D", boot_id="boot-A", seq=2, moisture=30.0), now_ts=BASE.timestamp() + 4251)
            eng.process_event(fb_ev, now_ts=BASE.timestamp() + 4252)

            # Close hour 1 (s=7206) -> must have exact 3 unique hour-1 samples: 30, 40, 60 (avg=43.33), NOT 5!
            _, wins = eng.process_event(_ev(7206, tenant_id="A", device_id="D", boot_id="boot-A", seq=4, moisture=50.0), now_ts=BASE.timestamp() + 7206)
            h1 = [(w["record_count"], w["metrics"]["soil_moisture_pct_avg"]) for w in wins if w["window_type"] == "HOURLY_1H"]
            self.assertEqual(h1, [(3, 43.33)], f"restart={restart}: got {h1}")

            # Once watermark advances past hour 1 end + sliding cutoff (s=7900), legacy keys & fallback[-1] MUST retire!
            eng.process_event(_ev(7900, tenant_id="A", device_id="D", boot_id="boot-A", seq=5, moisture=50.0), now_ts=BASE.timestamp() + 7900)
            self.assertFalse(eng.windows._seq_dedup.has_legacy_keys(("A", "live", "D")))
            self.assertEqual(eng.windows._seq_dedup._legacy_retire_after, {})


def measure_pr28():
    results = {}
    # 1. Normal 100 devices x 300s
    tracemalloc.start()
    eng = v2.StreamEngineV2(delay_sec=5.0)
    for t in range(300):
        ts_now = (BASE + timedelta(seconds=t)).timestamp()
        for d in range(100):
            eng.process_event(_ev(t, device_id=f"dev-{d}", boot_id="b0", seq=t), now_ts=ts_now)
    t0 = time.perf_counter()
    raw = json.dumps(eng.dump_checkpoint(topic="telemetry.raw.v2", partition=0), separators=(",", ":")).encode("utf-8")
    dump_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    t1 = time.perf_counter()
    eng2 = v2.StreamEngineV2(delay_sec=5.0)
    eng2.load_checkpoint(json.loads(raw), expected_topic="telemetry.raw.v2", expected_partition=0)
    load_ms = round((time.perf_counter() - t1) * 1000.0, 2)
    cur_m, peak_m = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    results["normal_100dev_300s"] = {
        "checkpointKB": round(len(raw) / 1024.0, 1),
        "dumpMs": dump_ms,
        "loadMs": load_ms,
        "ramCurrentMB": round(cur_m / (1024 * 1024), 2),
        "ramPeakMB": round(peak_m / (1024 * 1024), 2),
    }

    # 2. Pathological 2,500 sparse even seqs inside 1 hour -> before vs after horizon pruning!
    eng_sp = v2.StreamEngineV2(delay_sec=5.0)
    for i in range(2500):
        eng_sp.process_event(_ev(i, device_id="dev-sparse", boot_id="b0", seq=i * 2), now_ts=(BASE + timedelta(seconds=i)).timestamp())
    before_bytes = len(json.dumps(eng_sp.dump_checkpoint(topic="telemetry.raw.v2", partition=0), separators=(",", ":")).encode("utf-8"))
    eng_sp.process_event(_ev(4300, device_id="dev-sparse", boot_id="b0", seq=9999), now_ts=(BASE + timedelta(seconds=4300)).timestamp())
    after_bytes = len(json.dumps(eng_sp.dump_checkpoint(topic="telemetry.raw.v2", partition=0), separators=(",", ":")).encode("utf-8"))
    results["sparse_2500_before_vs_after_horizon_prune"] = {
        "beforePruneBytes": before_bytes,
        "afterPruneBytes": after_bytes,
        "reductionPct": round((1.0 - after_bytes / max(1, before_bytes)) * 100.0, 1),
    }
    print(json.dumps(results, indent=2))


if __name__ == "__main__" and sys.argv[1:] == ["--measure"]:
    measure_pr28()
elif __name__ == "__main__":
    unittest.main(verbosity=2)
