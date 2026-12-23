"""PR24 Comprehensive Unit, Parity & Memory Benchmark Tests for R13 (SeqIntervalSet Dedup) and R14 (Idle Hourly Flush)."""
from __future__ import annotations

import json
import os
import sys
import time
import tracemalloc
import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from src import v2_engine as v2

BASE = datetime(2026, 12, 23, 8, 0, 0, tzinfo=timezone.utc)


def _iso(sec: float) -> str:
    return (BASE + timedelta(seconds=sec)).isoformat().replace("+00:00", "Z")


def _ev(
    sec: float,
    *,
    tenant_id: str = "tenant-A",
    device_id: str = "dev-0",
    boot_id: str = "boot-1",
    seq: int | None = None,
    moisture: float = 35.0,
    rain: float = 0.0,
    wind: float = 1.0,
) -> dict:
    s_idx = int(sec) if seq is None else seq
    return {
        "schema_version": 2,
        "event_id": f"evt-{tenant_id}-{device_id}-{boot_id}-{s_idx}",
        "tenant_id": tenant_id,
        "farm_id": f"farm-{tenant_id}",
        "zone_id": f"zone-{tenant_id}",
        "device_id": device_id,
        "display_code": device_id,
        "binding_version": 1,
        "source": "live",
        "transport": "https",
        "boot_id": boot_id,
        "seq": s_idx,
        "event_time": _iso(sec),
        "received_at": _iso(sec),
        "metrics": {"soil_moisture_pct": moisture, "rainfall_mm_h": rain, "wind_speed_m_s": wind},
        "quality": "valid",
    }


class EndOfInput(Exception):
    pass


class PR24DedupAndIdleTests(unittest.TestCase):
    def test_r13_out_of_order_seq_below_max_admitted_and_replays_blocked(self):
        dedup = v2.DeviceBootSeqDedup()
        # Arrive 0, 1, 2, 4, 5 (missing 3)
        for s in (0, 1, 2, 4, 5):
            self.assertTrue(dedup.add_seq("A", "live", "d0", "b1", s, ev_ts=BASE.timestamp() + s))
        b0 = int(BASE.timestamp() // 3600)
        self.assertEqual(dedup._buckets[("A", "live", "d0")][b0]["b1"], [[0, 2], [4, 5]])

        # Out-of-order seq=3 (< max_seq=5) MUST be admitted and merge intervals into [0, 5]
        self.assertTrue(dedup.add_seq("A", "live", "d0", "b1", 3, ev_ts=BASE.timestamp() + 3))
        self.assertEqual(dedup._buckets[("A", "live", "d0")][b0]["b1"], [[0, 5]])

        # Replaying seq=3 or seq=0 MUST be rejected
        self.assertFalse(dedup.add_seq("A", "live", "d0", "b1", 3, ev_ts=BASE.timestamp() + 3))
        self.assertFalse(dedup.add_seq("A", "live", "d0", "b1", 0, ev_ts=BASE.timestamp()))

    def test_r13_replay_after_100_devices_matches_no_replay_control_across_all_windows_and_alerts(self):
        def run_scenario(inject_replays: bool):
            eng = v2.StreamEngineV2(delay_sec=5.0)
            all_alerts, all_wins = [], []
            for t in range(201):
                for d in range(100):
                    # Device 0 has a storm at t=10..12 and recovery at t=13..14
                    rain = 35.0 if (d == 0 and 10 <= t <= 12) else 0.0
                    wind = 18.0 if (d == 0 and 10 <= t <= 12) else 1.0
                    al, w = eng.process_event(
                        _ev(t, device_id=f"dev-{d}", seq=t, moisture=30.0 + (t % 10), rain=rain, wind=wind),
                        now_ts=(BASE + timedelta(seconds=t)).timestamp(),
                    )
                    if d == 0:
                        all_alerts.extend(al)
                        all_wins.extend(w)

            if inject_replays:
                # Replay early events AFTER 20,100 events across 100 devices!
                for replay_t in (0, 10, 11, 12, 50):
                    rain = 35.0 if 10 <= replay_t <= 12 else 0.0
                    wind = 18.0 if 10 <= replay_t <= 12 else 1.0
                    al, w = eng.process_event(
                        _ev(replay_t, device_id="dev-0", seq=replay_t, moisture=30.0 + (replay_t % 10), rain=rain, wind=wind),
                        now_ts=(BASE + timedelta(seconds=201)).timestamp(),
                    )
                    all_alerts.extend(al)
                    all_wins.extend(w)

            for t in range(201, 250):
                al, w = eng.process_event(
                    _ev(t, device_id="dev-0", seq=t, moisture=30.0 + (t % 10)),
                    now_ts=(BASE + timedelta(seconds=t)).timestamp(),
                )
                all_alerts.extend(al)
                all_wins.extend(w)

            al_end, w_end = eng.process_event(
                _ev(3606, device_id="dev-0", seq=3606, moisture=40.0),
                now_ts=(BASE + timedelta(seconds=3606)).timestamp(),
            )
            all_alerts.extend(al_end)
            all_wins.extend(w_end)
            return all_alerts, all_wins

        ctrl_alerts, ctrl_wins = run_scenario(inject_replays=False)
        rep_alerts, rep_wins = run_scenario(inject_replays=True)

        self.assertEqual(
            [(a["action"], a["signal_type"]) for a in rep_alerts],
            [(a["action"], a["signal_type"]) for a in ctrl_alerts],
        )
        self.assertEqual(
            [(w["window_type"], w["window_key"], w["record_count"], w["metrics"]) for w in rep_wins],
            [(w["window_type"], w["window_key"], w["record_count"], w["metrics"]) for w in ctrl_wins],
        )
        hours = [w for w in rep_wins if w["window_type"] == "HOURLY_1H"]
        self.assertEqual([h["record_count"] for h in hours], [250])

    def test_r13_multi_boot_same_device_and_same_named_devices_across_tenants_with_restart(self):
        eng1 = v2.StreamEngineV2(delay_sec=5.0)
        # Same device_id "SOIL-01" in tenant-A and tenant-B; tenant-A also reboots from boot-1 -> boot-2!
        for t in range(10):
            eng1.process_event(_ev(t, tenant_id="tenant-A", device_id="SOIL-01", boot_id="boot-1", seq=t, moisture=30.0), now_ts=(BASE + timedelta(seconds=t)).timestamp())
            eng1.process_event(_ev(t, tenant_id="tenant-B", device_id="SOIL-01", boot_id="boot-1", seq=t, moisture=70.0), now_ts=(BASE + timedelta(seconds=t)).timestamp())

        # Persist v4 checkpoint & restore into new engine
        ckpt = json.loads(json.dumps(eng1.dump_checkpoint(topic="telemetry.raw.v2", partition=0)))
        self.assertEqual(ckpt["version"], 4)
        del eng1

        eng2 = v2.StreamEngineV2(delay_sec=5.0)
        eng2.load_checkpoint(ckpt, expected_topic="telemetry.raw.v2", expected_partition=0)

        # Replay boot-1 seq=0 for tenant-A -> MUST be ignored; boot-2 seq=0..9 -> MUST be accepted!
        eng2.process_event(_ev(0, tenant_id="tenant-A", device_id="SOIL-01", boot_id="boot-1", seq=0, moisture=30.0), now_ts=(BASE + timedelta(seconds=11)).timestamp())
        for i in range(10):
            t = 10 + i
            eng2.process_event(_ev(t, tenant_id="tenant-A", device_id="SOIL-01", boot_id="boot-2", seq=i, moisture=40.0), now_ts=(BASE + timedelta(seconds=t)).timestamp())

        # Close hour for both tenants
        _, w_a = eng2.process_event(_ev(3610, tenant_id="tenant-A", device_id="SOIL-01", boot_id="boot-2", seq=10, moisture=40.0), now_ts=(BASE + timedelta(seconds=3610)).timestamp())
        _, w_b = eng2.process_event(_ev(3610, tenant_id="tenant-B", device_id="SOIL-01", boot_id="boot-1", seq=10, moisture=70.0), now_ts=(BASE + timedelta(seconds=3610)).timestamp())

        h_a = [w for w in w_a if w["window_type"] == "HOURLY_1H"]
        h_b = [w for w in w_b if w["window_type"] == "HOURLY_1H"]
        self.assertEqual([h["record_count"] for h in h_a], [20])
        self.assertEqual(h_a[0]["metrics"]["soil_moisture_pct_avg"], 35.0)
        self.assertEqual([h["record_count"] for h in h_b], [10])
        self.assertEqual(h_b[0]["metrics"]["soil_moisture_pct_avg"], 70.0)

    def test_r13_backward_compatible_v2_checkpoint_upgrade(self):
        legacy_v2_ckpt = {
            "version": 2,
            "partition_scope": {"topic": "telemetry.raw.v2", "partition": 0},
            "watermarks": {"max_seen": {}, "last_wall": {}},
            "signals": {
                "seen_ids": ["tenant-A|live|dev-0|boot-1|0"],
                "device_binding": {},
                "state": {},
            },
            "windows": {
                "fmt": "inc_v1",
                "tumbling": {},
                "hourly": {},
                "sliding_buf": {},
                "last_slide": {},
                "stream_scopes": {},
                "closed_watermark": {},
                "seen_events": ["tenant-A|live|dev-0|evt-tenant-A-dev-0-boot-1-0"],
                "late_dropped_from_closed": 0,
            },
            "future_skew_rejected": 0,
        }
        eng = v2.StreamEngineV2(delay_sec=5.0)
        eng.load_checkpoint(legacy_v2_ckpt, expected_topic="telemetry.raw.v2", expected_partition=0)
        # Replaying the legacy-seen event MUST be rejected in both signals and windows!
        eng.process_event(_ev(0), now_ts=BASE.timestamp())
        # Next seq=1 is accepted
        eng.process_event(_ev(1), now_ts=(BASE + timedelta(seconds=1)).timestamp())
        _, w = eng.process_event(_ev(66), now_ts=(BASE + timedelta(seconds=66)).timestamp())
        m0 = [x for x in w if x["window_type"] == "TUMBLING_1M"]
        self.assertEqual([x["record_count"] for x in m0], [1])
        upgraded = eng.dump_checkpoint(topic="telemetry.raw.v2", partition=0)
        self.assertEqual(upgraded["version"], 4)

    def test_r14_short_disconnect_keeps_hour_open_and_cross_device_clock_isolated(self):
        eng = v2.StreamEngineV2(delay_sec=5.0)
        # Device B sends 10 samples t=0..9 then disconnects briefly
        for t in range(10):
            eng.process_event(_ev(t, device_id="dev-B", moisture=40.0), now_ts=(BASE + timedelta(seconds=t)).timestamp())

        # Device A advances past the hour at t=3610 -> MUST NOT close Device B's hour!
        _, w_a = eng.process_event(_ev(3610, device_id="dev-A", moisture=50.0), now_ts=(BASE + timedelta(seconds=3610)).timestamp())
        self.assertEqual([w for w in w_a if w["device_id"] == "dev-B"], [])

        # Short disconnect idle flush at t=130s closes Device B's minute 0 ONLY, leaving hour 0 OPEN!
        w_short = eng.flush_idle(now_ts=(BASE + timedelta(seconds=130)).timestamp(), idle_timeout_sec=120.0)
        self.assertEqual([w["record_count"] for w in w_short if w["device_id"] == "dev-B" and w["window_type"] == "TUMBLING_1M"], [10])
        self.assertEqual([w for w in w_short if w["device_id"] == "dev-B" and w["window_type"] == "HOURLY_1H"], [])

        # Device B reconnects at t=200..209 -> appends into the SAME hour 0!
        for t in range(200, 210):
            eng.process_event(_ev(t, device_id="dev-B", moisture=60.0), now_ts=(BASE + timedelta(seconds=t)).timestamp())

        # Device B stops permanently; idle flush at t=3720s closes hour 0 ONCE with 20 samples (avg 50.0, missing_data=True)!
        w_hour = eng.flush_idle(now_ts=(BASE + timedelta(seconds=3720)).timestamp(), idle_timeout_sec=120.0)
        h_b = [w for w in w_hour if w["device_id"] == "dev-B" and w["window_type"] == "HOURLY_1H"]
        self.assertEqual(len(h_b), 1)
        self.assertEqual(h_b[0]["record_count"], 20)
        self.assertEqual(h_b[0]["metrics"]["soil_moisture_pct_avg"], 50.0)
        self.assertTrue(h_b[0]["is_partial"])
        self.assertTrue(h_b[0]["missing_data"])

        # Subsequent idle flush a day later emits NOTHING & buffers were pruned!
        w_day = eng.flush_idle(now_ts=(BASE + timedelta(seconds=86400)).timestamp(), idle_timeout_sec=120.0)
        self.assertEqual([w for w in w_day if w["device_id"] == "dev-B"], [])

    def test_r14_idle_hourly_flush_after_restart_with_zero_new_kafka_messages(self):
        """Worker 1 processes 10 samples and restarts. Worker 2 gets ZERO new messages in any partition
        and still closes HOURLY_1H once via eager partition checkpoint restore + idle check + checkpoint save!"""
        tp0 = v2.TopicPartition("telemetry.raw.v2", 0)
        # Seed checkpoint from Worker 1 (t=0..9)
        eng1 = v2.StreamEngineV2(delay_sec=5.0)
        for t in range(10):
            eng1.process_event(_ev(t, device_id="dev-silent"), now_ts=(BASE + timedelta(seconds=t)).timestamp())
        pg_store = {0: (9, json.loads(json.dumps(eng1.dump_checkpoint(topic="telemetry.raw.v2", partition=0))))}

        # Worker 2 restarts with ZERO incoming Kafka messages across polls at t=130s, 3720s, 86400s!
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
        consumer.assignment.return_value = {tp0}
        consumer.poll.side_effect = [{}, {}, {}, EndOfInput()]

        t_init = (BASE + timedelta(seconds=10)).timestamp()
        clock_seq = iter([
            t_init,
            (BASE + timedelta(seconds=130)).timestamp(),
            (BASE + timedelta(seconds=3720)).timestamp(),
            (BASE + timedelta(seconds=86400)).timestamp(),
        ])

        with patch.dict(os.environ, {"STREAM_IDLE_CHECK_SEC": "1", "STREAM_IDLE_TIMEOUT_SEC": "120"}), \
                patch.object(v2.time, "time", side_effect=lambda: next(clock_seq, (BASE + timedelta(seconds=86400)).timestamp())), \
                patch.object(v2, "KafkaProducer", return_value=producer), \
                patch.object(v2, "KafkaConsumer", return_value=consumer), \
                patch.object(v2, "_pg_worker_conn", return_value=db), \
                patch.object(v2, "_build_pg_profile_lookup", return_value=None):
            try:
                v2.run_stream_engine_v2()
            except EndOfInput:
                pass

        emitted_wins = [c.kwargs["value"] for c in producer.send.call_args_list if c.args[0] == "telemetry.windows.v2"]
        mins = [w for w in emitted_wins if w["window_type"] == "TUMBLING_1M"]
        hours = [w for w in emitted_wins if w["window_type"] == "HOURLY_1H"]
        self.assertEqual([w["record_count"] for w in mins], [10])
        self.assertEqual([w["record_count"] for w in hours], [10])
        self.assertTrue(hours[0]["is_partial"])
        self.assertTrue(hours[0]["missing_data"])

        # Saved checkpoint after idle hourly flush MUST have pruned empty stream buffers!
        saved_state = pg_store[0][1]
        self.assertEqual(saved_state["windows"]["hourly"], {})
        self.assertEqual(saved_state["windows"]["tumbling"], {})
        self.assertEqual(saved_state["windows"]["stream_scopes"], {})


def measure_scaling():
    rows = []
    for num_devices in (10, 50, 100):
        tracemalloc.start()
        eng = v2.StreamEngineV2(delay_sec=5.0)
        for t in range(300):
            ts_now = (BASE + timedelta(seconds=t)).timestamp()
            for d in range(num_devices):
                eng.process_event(_ev(t, device_id=f"dev-{d}", seq=t, moisture=35.0 + (t % 5)), now_ts=ts_now)
        t0 = time.perf_counter()
        raw = json.dumps(eng.dump_checkpoint(), separators=(",", ":")).encode("utf-8")
        ser_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        cur_mem, peak_mem = tracemalloc.get_traced_memory()
        tracemalloc.stop()
        rows.append({
            "devices": num_devices,
            "seconds": 300,
            "eventsProcessed": num_devices * 300,
            "checkpointBytes": len(raw),
            "checkpointKB": round(len(raw) / 1024.0, 1),
            "serializeMs": ser_ms,
            "pythonCurrentMB": round(cur_mem / (1024 * 1024), 2),
            "pythonPeakMB": round(peak_mem / (1024 * 1024), 2),
        })
    print(json.dumps(rows, indent=2))


if __name__ == "__main__" and sys.argv[1:] == ["--measure"]:
    measure_scaling()
elif __name__ == "__main__":
    unittest.main(verbosity=2)
