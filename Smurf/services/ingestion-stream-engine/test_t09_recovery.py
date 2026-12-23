"""PR14 · T09 Stateful Crash Recovery & Saver Reconciliation Tests.

Verifies:
1. Restarting StreamEngineV2 after sample #30 of a minute AND after the 2nd abnormal
   (STORM) sample produces IDENTICAL windows, counts, averages, and alert open/close
   transitions compared to an uninterrupted continuous run — with zero duplicate alerts.
2. Re-delivering already-processed events after a crash (before offset commit) is 100%
   idempotent via OrderedDedupSet.
3. Malformed / non-v2 messages are skipped cleanly without blocking valid samples.
4. saver_v2._persist_window_atomic handles identical replay (NOOP_IDEMPOTENT), stale
   older revision (IGNORED_STALE_REVISION), and conflicting content on same window_key
   (CONFLICT_PRESERVED + logged to rejected_events).
"""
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


def _iso(base: datetime, sec: int) -> str:
    return (base + timedelta(seconds=sec)).isoformat().replace("+00:00", "Z")


def _make_events(base: datetime) -> list[dict]:
    events = []
    for s in range(70):
        # Storm samples at s=29, 30, 31 -> 2nd storm sample is right at restart boundary s=30!
        # Recovery normal samples at s=32..35 -> closes STORM cleanly!
        if 29 <= s <= 31:
            metrics = {"soil_moisture_pct": 30.0, "rainfall_mm_h": 35.0, "wind_speed_m_s": 18.0}
        else:
            metrics = {"soil_moisture_pct": 30.0, "rainfall_mm_h": 1.0, "wind_speed_m_s": 2.0}
        events.append({
            "schema_version": 2,
            "event_id": f"evt-t09-{s}",
            "tenant_id": "tenant-T09",
            "farm_id": "farm-1",
            "zone_id": "zone-A",
            "device_id": "dev-t09",
            "display_code": "WX-T09",
            "binding_version": 1,
            "source": "live",
            "transport": "https",
            "boot_id": "boot-t09",
            "seq": s,
            "event_time": _iso(base, s),
            "received_at": _iso(base, s),
            "metrics": metrics,
            "quality": "valid",
        })
    return events


class _FakeCursor:
    """Minimal in-memory cursor emulating PostgreSQL telemetry_windows + rejected_events."""

    def __init__(self):
        self.rows: dict[str, tuple] = {}
        self.rejected: list[tuple] = []
        self._last = None

    def execute(self, sql: str, params=None):
        q = " ".join(sql.split())
        if "information_schema.columns" in q:
            self._last = [(3,)]
        elif q.startswith("SELECT record_count, metrics_json, anomalies_json, revision FROM telemetry_windows"):
            key = params[0]
            self._last = [self.rows[key]] if key in self.rows else []
        elif q.startswith("INSERT INTO telemetry_windows"):
            key = params[0]
            # params: (window_key, tenant_id, farm_id, zone_id, device_id, source, window_type,
            #          window_start, window_end, crop_profile_version, binding_ver, new_revision,
            #          is_partial, new_count, metrics_json, anomalies_json)
            self.rows[key] = (params[13], json.loads(params[14]), json.loads(params[15]), params[11])
            self._last = []
        elif q.startswith("UPDATE telemetry_windows"):
            # params: (new_count, metrics_json, anomalies_json, new_revision, is_partial, window_key)
            key = params[5]
            self.rows[key] = (params[0], json.loads(params[1]), json.loads(params[2]), params[3])
            self._last = []
        elif q.startswith("INSERT INTO rejected_events"):
            self.rejected.append(params)
            self._last = []
        else:
            self._last = []

    def fetchone(self):
        return self._last[0] if self._last else None

    def fetchall(self):
        return list(self._last or [])


class T09CrashRecoveryTests(unittest.TestCase):
    def setUp(self):
        self.base = datetime(2026, 12, 23, 8, 0, 0, tzinfo=timezone.utc)
        self.events = _make_events(self.base)

    def _event_clock(self, ev: dict) -> float:
        return datetime.fromisoformat(ev["event_time"].replace("Z", "+00:00")).timestamp()

    def test_restart_after_sample_30_and_2nd_storm_matches_continuous_run_exactly(self):
        # 1. Continuous reference run (explicit simulated processing clock aligned with event_time — R12!)
        ref = StreamEngineV2(delay_sec=5.0)
        ref_alerts, ref_wins = [], []
        for ev in self.events:
            a, w = ref.process_event(ev, now_ts=self._event_clock(ev))
            ref_alerts.extend(a)
            ref_wins.extend(w)

        # 2. Crashed-and-restarted run:
        #    - Process s=0..30 (sample #30 of minute AND 2nd storm sample!)
        #    - Persist checkpoint JSON, destroy engine
        #    - Inject malformed/non-v2 messages + re-deliver last 3 events (simulating uncommitted Kafka offsets)
        #    - Continue s=31..69
        eng1 = StreamEngineV2(delay_sec=5.0)
        rec_alerts, rec_wins = [], []
        for ev in self.events[:31]:
            a, w = eng1.process_event(ev, now_ts=self._event_clock(ev))
            rec_alerts.extend(a)
            rec_wins.extend(w)

        # Checkpoint serialized to JSON (exactly as stored in PostgreSQL stream_checkpoints)
        ckpt_json = json.dumps(eng1.dump_checkpoint())
        del eng1

        eng2 = StreamEngineV2(delay_sec=5.0)
        eng2.load_checkpoint(json.loads(ckpt_json))

        # Malformed / non-v2 messages must NOT crash or block valid stream
        crash_ts = self._event_clock(self.events[30])
        for bad in (None, "not-a-dict", {"schema_version": 1, "foo": "bar"}, {"schema_version": 2, "tenant_id": "t"}):
            a_bad, w_bad = eng2.process_event(bad, now_ts=crash_ts)  # type: ignore[arg-type]
            self.assertEqual(a_bad, [])
            self.assertEqual(w_bad, [])

        # Re-deliver uncommitted tail (s=28, 29, 30) BEFORE continuing to s=31..69
        for ev in self.events[28:]:
            a, w = eng2.process_event(ev, now_ts=self._event_clock(ev))
            rec_alerts.extend(a)
            rec_wins.extend(w)

        # Verify EXACT parity between continuous run and crash-recovered run!
        self.assertEqual(
            [(a["action"], a["signal_type"], a["dedup_key"]) for a in rec_alerts],
            [(a["action"], a["signal_type"], a["dedup_key"]) for a in ref_alerts],
        )
        self.assertEqual(
            [(a["action"], a["signal_type"]) for a in rec_alerts],
            [("OPEN", "STORM"), ("CLOSE", "STORM")],
        )
        self.assertEqual(
            [(w["window_key"], w["window_type"], w["record_count"], w["metrics"]) for w in rec_wins],
            [(w["window_key"], w["window_type"], w["record_count"], w["metrics"]) for w in ref_wins],
        )
        m0 = [w for w in rec_wins if w["window_type"] == "TUMBLING_1M"]
        self.assertEqual(len(m0), 1)
        self.assertEqual(m0[0]["record_count"], 60)
        self.assertEqual(m0[0]["metrics"]["soil_moisture_pct_avg"], 30.0)

    def test_saver_v2_replay_stale_revision_and_conflict_reconciliation(self):
        cur = _FakeCursor()
        win_v1 = {
            "window_key": "t1:live:z1:d1:b1:p1:TUMBLING_1M:1798012860",
            "tenant_id": "t1",
            "farm_id": "f1",
            "zone_id": "z1",
            "device_id": "d1",
            "source": "live",
            "window_type": "TUMBLING_1M",
            "window_start": "2026-12-23T08:00:00Z",
            "window_end": "2026-12-23T08:01:00Z",
            "crop_profile_version": 1,
            "binding_version": 1,
            "record_count": 60,
            "metrics": {"soil_moisture_pct_avg": 30.0},
            "anomalies": [],
            "revision": 2,
            "is_partial": False,
        }

        # 1. First insert -> INSERTED
        self.assertEqual(saver_v2._persist_window_atomic(cur, "t1", win_v1), "INSERTED")

        # 2. Exact replay at different offset -> IDEMPOTENT
        self.assertEqual(saver_v2._persist_window_atomic(cur, "t1", dict(win_v1)), "IDEMPOTENT")

        # 3. Older revision (rev=1) arriving after rev=2 -> CONFLICT_IGNORED, data intact
        stale = dict(win_v1, revision=1, record_count=1, metrics={"soil_moisture_pct_avg": 90.0})
        self.assertEqual(saver_v2._persist_window_atomic(cur, "t1", stale), "CONFLICT_IGNORED")
        self.assertEqual(cur.rows[win_v1["window_key"]][0], 60)
        self.assertEqual(cur.rows[win_v1["window_key"]][1], {"soil_moisture_pct_avg": 30.0})

        # 4. Same revision (rev=2) with conflicting content -> CONFLICT_IGNORED + logged to rejected_events
        conflict = dict(win_v1, record_count=1, metrics={"soil_moisture_pct_avg": 90.0})
        self.assertEqual(saver_v2._persist_window_atomic(cur, "t1", conflict), "CONFLICT_IGNORED")
        self.assertEqual(cur.rows[win_v1["window_key"]][0], 60)
        self.assertEqual(cur.rows[win_v1["window_key"]][1], {"soil_moisture_pct_avg": 30.0})
        self.assertGreaterEqual(len(cur.rejected), 1)

        # 5. Strictly newer revision (rev=3) -> UPDATED atomically (both count & metrics together!)
        newer = dict(win_v1, revision=3, record_count=61, metrics={"soil_moisture_pct_avg": 30.98})
        self.assertEqual(saver_v2._persist_window_atomic(cur, "t1", newer), "UPDATED")
        self.assertEqual(cur.rows[win_v1["window_key"]][0], 61)
        self.assertEqual(cur.rows[win_v1["window_key"]][1], {"soil_moisture_pct_avg": 30.98})


if __name__ == "__main__":
    unittest.main()
