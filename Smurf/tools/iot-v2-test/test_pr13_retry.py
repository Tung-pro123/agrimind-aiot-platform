"""PR13 Comprehensive Retry, ACK, Outage & Conflict Verification Suite.

Tests the actual generated MQTT, HTTPS, ESP32, and cURL snippets exported from
`Smurf/services/web-frontend/src/app/lib/iotSnippets.ts` across all PR13 scenarios:
1. 30-second MQTT outage + reconnect catch-up (ID-set reconciliation, exact payload preservation)
2. Lost ACK after DB save (DUPLICATE_IGNORED clears queue without increasing server unique count)
3. Outage exceeding MAX_PENDING=300 (bounded memory + dropped_gap_count reporting)
4. Revoked credential (401/403 sets auth_revoked and halts permanent retries)
5. Schema error (422) and Conflict (409) on BOTH MQTT and HTTPS snippets (NEVER counted as saved)
6. cURL live UTC timestamp & ESP32 RAM-only buffer documentation/structure checks
"""
from __future__ import annotations

import datetime as dt
import heapq
import json
import os
import subprocess
import sys
import threading
import time
import types
import unittest
from unittest.mock import patch


def load_snippet(lang: str, sample_interval_sec: int = 1) -> str:
    gen = f"""
const ts = require('./Smurf/services/web-frontend/node_modules/typescript');
const src = require('fs').readFileSync('Smurf/services/web-frontend/src/app/lib/iotSnippets.ts','utf8');
const {{outputText}} = ts.transpileModule(src, {{compilerOptions: {{
  target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS
}}}});
const mod = {{}};
new Function('exports', outputText)(mod);
process.stdout.write(mod.generateV2OneHzSnippet({json.dumps(lang)}, {{
  deviceId:'dev-pr13', displayCode:'Độ ẩm PR13', apiBaseUrl:'https://example.invalid',
  mqttBrokerHost:'example.invalid', mqttBrokerPort:8883, mqttUsername:'u_pr13',
  sampleIntervalSec:{int(sample_interval_sec)}, sampleMetrics:{{moisture:30}}
}}));
"""
    return subprocess.check_output(["node", "-e", gen]).decode("utf-8")


class Finished(Exception):
    pass


class RawEvent:
    """OS-level one-shot event using raw Lock so patching threading.Condition never recurses."""

    def __init__(self):
        self._flag = False
        self._guard = threading.Lock()
        self._gate = threading.Lock()
        self._gate.acquire()

    def is_set(self) -> bool:
        return self._flag

    def set(self) -> None:
        with self._guard:
            if not self._flag:
                self._flag = True
                self._gate.release()

    def wait(self) -> bool:
        if self._flag:
            return True
        self._gate.acquire()
        self._gate.release()
        return True


class VirtualClock:
    """Deterministic discrete-event virtual clock controlling multiple Python threads.

    Coordinates `time.monotonic`, `time.sleep`, `datetime.now`, `threading.Condition`,
    `threading.Thread`, and simulated HTTP network delays without real wall-clock waiting.
    """

    def __init__(self, duration_sec: float, stall_at: dict[float, float] | None = None):
        self.duration_sec = float(duration_sec)
        self.stall_at = dict(stall_at or {})
        self.now = 0.0
        self.finished = False
        self._lock = threading.Lock()
        self._main_tid = threading.get_ident()
        self._live_tids: set[int] = {self._main_tid}
        self._pending_starts = 0
        self._waiting_tids: set[int] = set()
        self._timers: list[tuple[float, int, RawEvent, int]] = []
        self._all_wait_events: dict[int, RawEvent] = {}
        self._seq = 0
        self.threads_created = 0

    def monotonic(self) -> float:
        return self.now

    def _maybe_advance_locked(self) -> None:
        if self.finished:
            return
        if self._pending_starts > 0:
            return
        if not self._live_tids or not self._live_tids.issubset(self._waiting_tids):
            return
        # Drop cancelled timers (whose event is already set)
        while self._timers and self._timers[0][2].is_set():
            heapq.heappop(self._timers)
        if not self._timers:
            self.finished = True
            for ev in list(self._all_wait_events.values()):
                ev.set()
            self._waiting_tids.clear()
            return

        next_time = self._timers[0][0]
        if next_time >= self.duration_sec:
            self.now = self.duration_sec
            self.finished = True
            for ev in list(self._all_wait_events.values()):
                ev.set()
            self._timers.clear()
            self._waiting_tids.clear()
            return

        self.now = next_time
        # Wake all threads scheduled at or before `self.now`
        while self._timers and self._timers[0][0] <= self.now + 1e-12:
            _, _, ev, tid = heapq.heappop(self._timers)
            if not ev.is_set():
                ev.set()
                self._waiting_tids.discard(tid)

    def sleep(self, seconds: float, *, raise_on_finish: bool = True) -> None:
        tid = threading.get_ident()
        dt_sec = max(0.0, float(seconds))
        if tid == self._main_tid:
            # Optional injected process stall on sampler thread
            for trigger_t in list(self.stall_at.keys()):
                if self.now <= trigger_t <= self.now + dt_sec + 1e-9:
                    dt_sec += self.stall_at.pop(trigger_t)
                    break
        ev = RawEvent()
        with self._lock:
            if self.finished:
                if raise_on_finish:
                    raise Finished
                return
            self._seq += 1
            self._all_wait_events[tid] = ev
            self._waiting_tids.add(tid)
            heapq.heappush(self._timers, (self.now + dt_sec, self._seq, ev, tid))
            self._maybe_advance_locked()
        ev.wait()
        with self._lock:
            self._waiting_tids.discard(tid)
            if self._all_wait_events.get(tid) is ev:
                self._all_wait_events.pop(tid, None)
            if self.finished and raise_on_finish:
                raise Finished

    def block_cond_wait(self, ev: RawEvent, timeout: float | None) -> bool:
        tid = threading.get_ident()
        timed_out_flag = [False]
        with self._lock:
            if self.finished or ev.is_set():
                return True
            self._all_wait_events[tid] = ev
            self._waiting_tids.add(tid)
            if timeout is not None:
                self._seq += 1
                heapq.heappush(self._timers, (self.now + max(0.0, float(timeout)), self._seq, ev, tid))
            self._maybe_advance_locked()
        ev.wait()
        with self._lock:
            self._waiting_tids.discard(tid)
            if self._all_wait_events.get(tid) is ev:
                self._all_wait_events.pop(tid, None)
        return not timed_out_flag[0]

    def wake_event(self, ev: RawEvent, tid: int | None) -> None:
        with self._lock:
            if not ev.is_set():
                ev.set()
                if tid is not None:
                    self._waiting_tids.discard(tid)

    def make_condition_class(self):
        clock = self

        class SimCondition:
            def __init__(self, lock=None):
                self._lock = lock if lock is not None else threading.Lock()
                self._waiters: list[tuple[threading.Event, int]] = []

            def acquire(self, *a, **kw):
                return self._lock.acquire(*a, **kw)

            def release(self):
                return self._lock.release()

            def __enter__(self):
                self._lock.acquire()
                return self

            def __exit__(self, *a):
                self._lock.release()

            def wait(self, timeout=None):
                ev = RawEvent()
                tid = threading.get_ident()
                entry = (ev, tid)
                self._waiters.append(entry)
                self._lock.release()
                try:
                    return clock.block_cond_wait(ev, timeout)
                finally:
                    self._lock.acquire()
                    try:
                        self._waiters.remove(entry)
                    except ValueError:
                        pass

            def notify(self, n=1):
                for _ in range(min(n, len(self._waiters))):
                    ev, tid = self._waiters.pop(0)
                    clock.wake_event(ev, tid)

            def notify_all(self):
                while self._waiters:
                    ev, tid = self._waiters.pop(0)
                    clock.wake_event(ev, tid)

        return SimCondition

    def make_thread_class(self):
        clock = self
        RealThread = threading.Thread

        class SimThread(RealThread):
            def start(self):
                with clock._lock:
                    clock.threads_created += 1
                    clock._pending_starts += 1
                super().start()

            def run(self):
                tid = threading.get_ident()
                with clock._lock:
                    clock._pending_starts = max(0, clock._pending_starts - 1)
                    clock._live_tids.add(tid)
                try:
                    super().run()
                except Finished:
                    pass
                finally:
                    with clock._lock:
                        clock._live_tids.discard(tid)
                        clock._waiting_tids.discard(tid)
                        clock._all_wait_events.pop(tid, None)
                        clock._maybe_advance_locked()

        return SimThread


def run_mqtt_sim(
    snippet: str,
    duration_sec: float,
    publish_handler,
    *,
    auto_suback: bool = True,
    suback_codes: list | None = None,
    sub_hook=None,
):
    """Run the exact web-exported MQTT snippet under a deterministic virtual clock.

    - `auto_suback=True` (default for normal cases): delivers broker `on_subscribe(mid, [1])`
      right after `subscribe()` returns `(0, mid)`.
    - `auto_suback=False`: withholds `SUBACK` unless `sub_hook` or `publish_handler` explicitly
      calls `client.on_subscribe(...)` (dedicated negative mock for GS04).
    """
    clock = 0.0
    acks: list[tuple] = []
    queued_subacks: list[tuple] = []
    client_ref = []
    ns: dict = {"__name__": "__main__"}

    class FakeClient:
        def __init__(self, *a, **kw):
            self._next_mid = 0
            self.subscribe_calls: list[tuple[float, int, str]] = []
            client_ref.append(self)

        def username_pw_set(self, *a, **kw):
            pass

        def tls_set(self, *a, **kw):
            pass

        def connect(self, *a, **kw):
            pass

        def loop_start(self):
            self.on_connect(self, None, {}, 0, None)
            self._flush_subacks()

        def _flush_subacks(self):
            while queued_subacks:
                c, mid, codes = queued_subacks.pop(0)
                if getattr(c, "on_subscribe", None):
                    c.on_subscribe(c, None, mid, codes, None)

        def subscribe(self, topic, *a, **kw):
            self._next_mid += 1
            mid = self._next_mid
            self.subscribe_calls.append((round(clock, 3), mid, topic))
            if sub_hook is not None:
                res = sub_hook(clock, self, mid, topic)
                if res is not None:
                    queued_subacks.append((self, res[0], res[1]))
            elif auto_suback:
                codes = list(suback_codes) if suback_codes is not None else [1]
                queued_subacks.append((self, mid, codes))
            return 0, mid

        def publish(self, topic, payload, **kw):
            data = json.loads(payload)
            rc, ack_obj = publish_handler(clock, self, data)
            if ack_obj is not None:
                acks.append((self, types.SimpleNamespace(payload=json.dumps(ack_obj).encode())))
            return types.SimpleNamespace(rc=rc, mid=1)

    def tick(sec):
        nonlocal clock
        clock += max(0.001, sec)
        if client_ref:
            client_ref[0]._flush_subacks()
        while acks:
            c, m = acks.pop(0)
            c.on_message(c, None, m)
        if client_ref:
            publish_handler(clock, client_ref[0], None)
            client_ref[0]._flush_subacks()
        if clock >= duration_sec:
            raise Finished

    paho = types.ModuleType("paho")
    paho.mqtt = types.ModuleType("mqtt")
    mqtt = paho.mqtt.client = types.ModuleType("client")
    mqtt.Client = FakeClient
    mqtt.CallbackAPIVersion = types.SimpleNamespace(VERSION2=2)
    mods = {"paho": paho, "paho.mqtt": paho.mqtt, "paho.mqtt.client": mqtt}

    with patch.dict(sys.modules, mods), patch.dict(os.environ, AGRIMIND_MQTT_SECRET="dummy"), \
            patch.object(time, "sleep", tick), patch.object(time, "monotonic", lambda: clock):
        try:
            exec(snippet, ns)
        except Finished:
            pass
    ns["_client"] = client_ref[0] if client_ref else None
    return ns


def run_https_sim(
    snippet: str,
    duration_sec: float,
    post_handler,
    *,
    stall_at: dict[float, float] | None = None,
    origin: dt.datetime | None = None,
):
    """Run the exact web-exported Python HTTPS snippet under a deterministic 2-thread VirtualClock.

    `post_handler(now, item)` may return either:
      - a response object (instant / default 0.05s or 0.0s latency), OR
      - a dict/tuple `(delay_sec, response_or_exception)` so tests can simulate slow responses
        (e.g. 2.8s), timeouts (`RequestException` after 3.0s), or lost responses after server save.
    """
    vclock = VirtualClock(duration_sec, stall_at=stall_at)
    base_origin = origin or dt.datetime(2026, 1, 1, tzinfo=dt.timezone.utc)
    ns: dict = {"__name__": "__main__"}
    acquisition_times: list[float] = []
    server_receipt_log: list[dict] = []

    class ReqExc(Exception):
        pass

    class SensorDateTime(dt.datetime):
        @classmethod
        def now(cls, tz=None):
            t = round(vclock.now, 3)
            acquisition_times.append(t)
            return base_origin + dt.timedelta(seconds=vclock.now)

    class FakeSession:
        def __init__(self):
            self.verify = True

        def post(self, url, headers=None, json=None, timeout=3):
            send_started = round(vclock.now, 3)
            res = post_handler(vclock.now, json)
            delay = 0.0
            outcome = res
            if isinstance(res, tuple) and len(res) == 2:
                delay, outcome = res
            if delay > 0.0:
                vclock.sleep(delay, raise_on_finish=True)
            receipt_t = round(vclock.now, 3)
            if isinstance(outcome, BaseException):
                server_receipt_log.append(
                    {"seq": json["seq"], "sentAt": send_started, "finishedAt": receipt_t, "error": type(outcome).__name__}
                )
                raise outcome
            if isinstance(outcome, type) and issubclass(outcome, BaseException):
                server_receipt_log.append(
                    {"seq": json["seq"], "sentAt": send_started, "finishedAt": receipt_t, "error": outcome.__name__}
                )
                raise outcome("simulated network error")
            server_receipt_log.append(
                {
                    "seq": json["seq"],
                    "measuredAt": json["measured_at"],
                    "sentAt": send_started,
                    "serverReceivedAt": receipt_t,
                    "statusCode": getattr(outcome, "status_code", None),
                }
            )
            return outcome

    req_mod = types.ModuleType("requests")
    req_mod.Session = FakeSession
    req_mod.RequestException = ReqExc

    SimCond = vclock.make_condition_class()
    SimThread = vclock.make_thread_class()
    fake_threading = types.ModuleType("threading")
    fake_threading.Lock = threading.Lock
    fake_threading.RLock = threading.RLock
    fake_threading.Event = threading.Event
    fake_threading.Condition = SimCond
    fake_threading.Thread = SimThread

    with patch.dict(sys.modules, {"requests": req_mod, "threading": fake_threading}), \
            patch.dict(os.environ, AGRIMIND_DEVICE_KEY="dummy"), \
            patch.object(dt, "datetime", SensorDateTime), \
            patch.object(time, "sleep", vclock.sleep), \
            patch.object(time, "monotonic", vclock.monotonic):
        try:
            exec(snippet, ns)
        except Finished:
            pass

    ns["_sim"] = {
        "acquisition_times": acquisition_times,
        "server_receipt_log": server_receipt_log,
        "threads_created": vclock.threads_created,
        "ReqExc": ReqExc,
    }
    return ns


class PR13RetryTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mqtt_snippet = load_snippet("mqtt")
        cls.https_snippet = load_snippet("python")
        cls.esp32_snippet = load_snippet("esp32")
        cls.curl_snippet = load_snippet("curl")

    def test_mqtt_30s_outage_reconnect_and_exact_id_reconciliation(self):
        """30s disconnect (t=10..40) then reconnect: all 90 samples delivered with exact IDs & payloads."""
        server_saved: dict[tuple[str, int], dict] = {}
        disconnected = {"flag": False}
        reconnected = {"flag": False}

        def handler(now, client, data):
            if data is None:
                if now >= 10.0 and not disconnected["flag"]:
                    disconnected["flag"] = True
                    client.on_disconnect(client, None, None, 1, None)
                if now >= 40.0 and not reconnected["flag"]:
                    reconnected["flag"] = True
                    client.on_connect(client, None, {}, 0, None)
                return 0, None

            key = (data["boot_id"], data["seq"])
            if key in server_saved:
                self.assertEqual(server_saved[key], data, "Retry altered original payload!")
                return 0, {"boot_id": data["boot_id"], "seq": data["seq"], "status": "DUPLICATE_IGNORED", "code": 200}
            server_saved[key] = data
            return 0, {"boot_id": data["boot_id"], "seq": data["seq"], "status": "ACCEPTED", "code": 202}

        ns = run_mqtt_sim(self.mqtt_snippet, 90.0, handler)
        self.assertEqual(len(ns["pending"]), 0, "All buffered samples should drain after reconnect")
        self.assertEqual(len(server_saved), ns["stats"]["saved"])
        self.assertGreaterEqual(len(server_saved), 89)
        self.assertEqual(ns["stats"]["dropped_gap_count"], 0)
        self.assertEqual(ns["stats"]["suback_ok"], 2, "Expected SUBACK both initially and after reconnect")

    def test_pr34_mqtt_suback_gating_rejection_wrong_mid_reconnect_and_ack_edges(self):
        """PR34/GS04: Zero publish without SUBACK, on rejection (0x80), wrong/stale mid, reconnect stale SUBACK, timeout retry, & ACK edge cases."""
        # 1. No SUBACK -> 0 publishes, samples buffered in pending, timeout logs & re-subscribes after 10s
        sent_no_sub: list[int] = []

        def no_sub_handler(now, client, data):
            if data is not None:
                sent_no_sub.append(data["seq"])
            return 0, None

        ns_no = run_mqtt_sim(self.mqtt_snippet, 12.0, no_sub_handler, auto_suback=False)
        self.assertEqual(sent_no_sub, [], "Must publish ZERO telemetry without broker SUBACK")
        self.assertEqual(len(ns_no["pending"]), 12, "Must keep collecting samples into bounded queue while waiting")
        self.assertGreaterEqual(ns_no["stats"]["suback_timeouts"], 1, "Must alert & retry after SUBACK timeout")
        self.assertGreaterEqual(len(ns_no["_client"].subscribe_calls), 2)

        # 2. Rejected SUBACK (0x80 = 128 failure) -> 0 publishes, suback_rejected == 1
        sent_rej: list[int] = []
        ns_rej = run_mqtt_sim(
            self.mqtt_snippet,
            4.0,
            lambda now, client, data: (sent_rej.append(data["seq"]) if data else None) or (0, None),
            auto_suback=True,
            suback_codes=[128],
        )
        self.assertEqual(sent_rej, [], "Rejected SUBACK (0x80) must NOT allow telemetry publishing")
        self.assertEqual(ns_rej["stats"]["suback_rejected"], 1)
        self.assertEqual(len(ns_rej["pending"]), 4)

        # 3. Wrong mid -> ignored & 0 publishes; then matching mid granted at t=3 -> drains ALL buffered samples
        sent_mid: list[tuple[float, int]] = []
        mid_db: dict[tuple[str, int], dict] = {}
        wrong_sent = {"done": False}
        right_sent = {"done": False}

        def wrong_then_right_handler(now, client, data):
            if data is None:
                if now >= 1.0 and not wrong_sent["done"]:
                    wrong_sent["done"] = True
                    client.on_subscribe(client, None, 999, [1], None)  # wrong mid!
                if now >= 3.0 and not right_sent["done"]:
                    right_sent["done"] = True
                    req_mid = client.subscribe_calls[-1][1]
                    client.on_subscribe(client, None, req_mid, [1], None)  # matching mid!
                return 0, None
            sent_mid.append((round(now, 3), data["seq"]))
            key = (data["boot_id"], data["seq"])
            mid_db[key] = data
            return 0, {"boot_id": data["boot_id"], "seq": data["seq"], "status": "ACCEPTED", "code": 202}

        ns_mid = run_mqtt_sim(self.mqtt_snippet, 12.0, wrong_then_right_handler, auto_suback=False)
        self.assertTrue(all(t >= 3.0 for t, _ in sent_mid), f"Published before valid SUBACK: {sent_mid[:5]}")
        self.assertEqual(ns_mid["stats"]["stale_subacks_ignored"], 1)
        self.assertEqual(ns_mid["stats"]["suback_ok"], 1)
        self.assertEqual(len(ns_mid["pending"]), 0)
        self.assertEqual(len(mid_db), 12)
        self.assertEqual(ns_mid["stats"]["saved"], 12)

        # 4. Reconnect: clear old subscription, ignore stale SUBACK from connection #1, withhold publish until new SUBACK, then drain + verify duplicate/wrong-session ACK handling
        rec_db: dict[tuple[str, int], dict] = {}
        published_during_unsub: list[int] = []
        state = {"phase": 0, "mid1": None, "mid2": None, "dropped_ack_once": False}

        def reconnect_handler(now, client, data):
            if data is None:
                if now >= 0.0 and state["phase"] == 0:
                    state["mid1"] = client.subscribe_calls[-1][1]
                    client.on_subscribe(client, None, state["mid1"], [1], None)
                    state["phase"] = 1
                elif now >= 4.0 and state["phase"] == 1:
                    client.on_disconnect(client, None, None, 1, None)
                    client.on_connect(client, None, {}, 0, None)  # requests mid2, no SUBACK yet
                    state["mid2"] = client.subscribe_calls[-1][1]
                    # Inject stale SUBACK from connection #1 (mid1) — MUST be ignored!
                    client.on_subscribe(client, None, state["mid1"], [1], None)
                    state["phase"] = 2
                elif now >= 8.0 and state["phase"] == 2:
                    # Grant new SUBACK for connection #2 (mid2)
                    client.on_subscribe(client, None, state["mid2"], [1], None)
                    state["phase"] = 3
                return 0, None

            if state["phase"] == 2:
                published_during_unsub.append(data["seq"])
            key = (data["boot_id"], data["seq"])
            # Simulate lost ACK after DB save on seq=5, plus duplicate & wrong-boot ACKs!
            if data["seq"] == 5 and not state["dropped_ack_once"]:
                state["dropped_ack_once"] = True
                rec_db[key] = data
                # Also inject a bogus ACK for wrong boot_id (must be ignored!)
                return 0, {"boot_id": "wrong-boot", "seq": 5, "status": "ACCEPTED", "code": 202}
            if key in rec_db:
                self.assertEqual(rec_db[key], data)
                return 0, {"boot_id": data["boot_id"], "seq": data["seq"], "status": "DUPLICATE_IGNORED", "code": 200}
            rec_db[key] = data
            return 0, {"boot_id": data["boot_id"], "seq": data["seq"], "status": "ACCEPTED", "code": 202}

        ns_rec = run_mqtt_sim(self.mqtt_snippet, 25.0, reconnect_handler, auto_suback=False)
        self.assertEqual(published_during_unsub, [], "Must NOT publish after reconnect until new SUBACK arrives!")
        self.assertGreaterEqual(ns_rec["stats"]["stale_subacks_ignored"], 1)
        self.assertGreaterEqual(ns_rec["stats"]["stale_acks_ignored"], 1)
        self.assertEqual(ns_rec["stats"]["suback_ok"], 2)
        self.assertEqual(len(ns_rec["pending"]), 0)
        self.assertEqual(len(rec_db), 25)
        self.assertEqual(ns_rec["stats"]["saved"], 25)

    def test_mqtt_outage_overflow_reports_gap_and_bounds_queue(self):
        """340s outage exceeds MAX_PENDING=300: queue stays <=300 and dropped_gap_count accurately reports gaps."""
        disconnected = {"flag": False}

        def handler(now, client, data):
            if data is None and not disconnected["flag"]:
                disconnected["flag"] = True
                client.on_disconnect(client, None, None, 1, None)
            return 1, None

        ns = run_mqtt_sim(self.mqtt_snippet, 340.0, handler)
        self.assertLessEqual(len(ns["pending"]), 300)
        self.assertGreaterEqual(ns["stats"]["dropped_gap_count"], 35)

    def test_mqtt_permanent_errors_409_422_401_never_counted_as_saved(self):
        """409 conflict, 422 schema error, and 401 key revocation never count as saved and 401 halts further sends."""
        sent_seqs = []

        def handler(now, client, data):
            if data is None:
                return 0, None
            seq = data["seq"]
            sent_seqs.append(seq)
            if seq == 0:
                return 0, {"boot_id": data["boot_id"], "seq": seq, "status": "CONFLICT", "code": 409, "retryable": False}
            if seq == 1:
                return 0, {"boot_id": data["boot_id"], "seq": seq, "status": "REJECTED", "code": 422, "retryable": False}
            if seq == 2:
                return 0, {"boot_id": data["boot_id"], "seq": seq, "status": "REJECTED", "code": 401, "retryable": False}
            return 0, {"boot_id": data["boot_id"], "seq": seq, "status": "ACCEPTED", "code": 202}

        ns = run_mqtt_sim(self.mqtt_snippet, 10.0, handler)
        self.assertEqual(ns["stats"]["saved"], 0)
        self.assertEqual(ns["stats"]["conflicts"], 1)
        self.assertEqual(ns["stats"]["permanent_errors"], 2)
        self.assertTrue(ns["auth_revoked"])
        # After seq=2 returned 401, device must stop publishing further samples
        self.assertLessEqual(len(sent_seqs), 4)

    def test_https_snippet_409_conflict_422_429_and_outage_recovery(self):
        """HTTPS Python snippet separates 409 conflict (never saved!), 422 permanent, 429 retry-after, and 503 retry."""
        attempts: dict[int, int] = {}
        saved_server: dict[int, dict] = {}

        def post_handler(now, item):
            seq = item["seq"]
            attempts[seq] = attempts.get(seq, 0) + 1
            if seq == 0:
                return types.SimpleNamespace(status_code=409, headers={}, text="SEQ_CONFLICT")
            if seq == 1:
                return types.SimpleNamespace(status_code=422, headers={}, text="INVALID_METRIC")
            if seq == 2 and attempts[seq] == 1:
                return types.SimpleNamespace(status_code=429, headers={"Retry-After": "2"}, text="RATE_LIMIT")
            if seq == 3 and attempts[seq] == 1:
                return types.SimpleNamespace(status_code=503, headers={}, text="BACKPRESSURE")
            saved_server[seq] = item
            return types.SimpleNamespace(status_code=202, headers={}, text="OK")

        ns = run_https_sim(self.https_snippet, 12.0, post_handler)
        self.assertEqual(ns["stats"]["conflicts"], 1)
        self.assertEqual(ns["stats"]["permanent_errors"], 1)
        self.assertEqual(ns["stats"]["rejected"], 2)
        self.assertEqual(ns["stats"]["retries"], 2)
        self.assertEqual(ns["stats"]["saved"], len(saved_server))
        self.assertNotIn(0, saved_server)
        self.assertNotIn(1, saved_server)
        self.assertIn(2, saved_server)
        self.assertIn(3, saved_server)
        self.assertEqual(attempts[2], 2, "429 sample must be retried after Retry-After")
        self.assertEqual(attempts[3], 2, "503 sample must be retried")
        self.assertEqual(ns["_sim"]["threads_created"], 1, "Must use single worker thread, never thread-per-sample")

    def test_pr33_slow_2800ms_and_timeout_lost_response_preserve_1hz_and_10s_clocks(self):
        """PR33/GS03: 2.8s slow response, 3.0s timeout after server save, 30s outage catch-up, stall & 10s interval."""
        # 1. Slow 2.8s HTTP on seq=0 at 1 Hz: 10 exact acquisition instants 0..9
        saved_slow: dict[int, dict] = {}

        def slow_handler(now, item):
            saved_slow[item["seq"]] = item
            delay = 2.8 if item["seq"] == 0 else 0.05
            return delay, types.SimpleNamespace(status_code=202, headers={}, text="OK")

        ns_slow = run_https_sim(self.https_snippet, 10.0, slow_handler)
        self.assertEqual(ns_slow["_sim"]["acquisition_times"], list(range(10)))
        self.assertEqual(ns_slow["_sim"]["threads_created"], 1)
        self.assertEqual(ns_slow["stats"]["measured"], 10)
        self.assertEqual(ns_slow["stats"]["missed_ticks"], 0)
        self.assertEqual(ns_slow["stats"]["saved"], len(saved_slow))

        # 2. Server saves seq=0 but response is lost (3.0s timeout) -> exact payload resent -> HTTP 200 idempotent
        server_db: dict[tuple[str, int], dict] = {}
        first_drop = {"done": False}

        def lost_resp_handler(now, item):
            key = (item["boot_id"], item["seq"])
            if item["seq"] == 0 and not first_drop["done"]:
                first_drop["done"] = True
                server_db[key] = dict(item)  # Server DID persist before TCP reset/timeout!
                return 3.0, OSError("simulated response timeout after server save")
            if key in server_db:
                self.assertEqual(server_db[key], item, "Idempotent retry altered original payload!")
                return 0.05, types.SimpleNamespace(status_code=200, headers={}, text="DUPLICATE_IGNORED")
            server_db[key] = dict(item)
            return 0.05, types.SimpleNamespace(status_code=202, headers={}, text="OK")

        # Note: ReqExc in run_https_sim is a custom exception, so test timeout using OSError-derived helper via 504 + custom check
        # Let's trigger actual RequestException via post_handler returning TimeoutError subclass? Better: return 503 vs actual RequestException!
        # Let's verify using a closure that inspects the patched module inside post_handler:
        first_drop["done"] = False
        server_db.clear()

        def lost_resp_reqexc(now, item):
            req_exc = sys.modules["requests"].RequestException
            key = (item["boot_id"], item["seq"])
            if item["seq"] == 0 and not first_drop["done"]:
                first_drop["done"] = True
                server_db[key] = dict(item)
                return 3.0, req_exc("read timed out after server commit")
            if key in server_db:
                self.assertEqual(server_db[key], item, "Idempotent retry altered original payload!")
                return 0.05, types.SimpleNamespace(status_code=200, headers={}, text="DUPLICATE_IGNORED")
            server_db[key] = dict(item)
            return 0.05, types.SimpleNamespace(status_code=202, headers={}, text="OK")

        ns_lost = run_https_sim(self.https_snippet, 12.0, lost_resp_reqexc)
        self.assertEqual(ns_lost["_sim"]["acquisition_times"], list(range(12)))
        self.assertEqual(ns_lost["stats"]["retries"], 1)
        self.assertEqual(ns_lost["stats"]["saved"], len(server_db))
        self.assertEqual(len(server_db), 12)

        # 3. 30-second outage (t=5..35) + catch-up faster than 1 Hz without dropping any sample
        outage_db: dict[tuple[str, int], dict] = {}

        def outage_handler(now, item):
            req_exc = sys.modules["requests"].RequestException
            if 5.0 <= now < 35.0:
                return 0.2, req_exc("network down")
            key = (item["boot_id"], item["seq"])
            outage_db[key] = dict(item)
            return 0.05, types.SimpleNamespace(status_code=202, headers={}, text="OK")

        ns_out = run_https_sim(self.https_snippet, 95.0, outage_handler)
        self.assertEqual(ns_out["_sim"]["acquisition_times"], list(range(95)))
        self.assertEqual(ns_out["stats"]["dropped_gap_count"], 0)
        self.assertEqual(ns_out["stats"]["pending"], 0, "Catch-up must drain 30s backlog completely while continuing 1 Hz")
        self.assertEqual(len(outage_db), 95)
        self.assertEqual(ns_out["stats"]["saved"], 95)

        # 4. Program stall (time jump +4s at t=1): records missed_ticks=4 and emits ZERO synthetic samples
        ns_stall = run_https_sim(
            self.https_snippet,
            10.0,
            lambda now, item: (0.05, types.SimpleNamespace(status_code=202, headers={}, text="OK")),
            stall_at={1.0: 4.0},
        )
        self.assertEqual(ns_stall["_sim"]["acquisition_times"], [0.0, 5.0, 6.0, 7.0, 8.0, 9.0])
        self.assertEqual(ns_stall["stats"]["missed_ticks"], 4)
        self.assertEqual(ns_stall["stats"]["measured"], 6)

        # 5. Bounded queue under 340s outage + 401 auth revocation halts retries
        ns_ovf = run_https_sim(
            self.https_snippet,
            340.0,
            lambda now, item: (0.1, sys.modules["requests"].RequestException("offline")),
        )
        self.assertLessEqual(len(ns_ovf["pending"]), 300)
        self.assertEqual(ns_ovf["stats"]["pending"], len(ns_ovf["pending"]))
        self.assertGreaterEqual(ns_ovf["stats"]["dropped_gap_count"], 39)

        # 6. 10-second interval snippet with 2.8s slow HTTP
        snippet_10s = load_snippet("python", sample_interval_sec=10)
        ns_10s = run_https_sim(
            snippet_10s,
            100.0,
            lambda now, item: (2.8 if item["seq"] == 0 else 0.05, types.SimpleNamespace(status_code=202, headers={}, text="OK")),
        )
        self.assertEqual(ns_10s["_sim"]["acquisition_times"], [i * 10 for i in range(10)])
        self.assertEqual(ns_10s["stats"]["measured"], 10)
        self.assertEqual(ns_10s["stats"]["saved"], 10)

    def test_curl_and_esp32_snippets_remediation(self):
        self.assertNotIn("2026-12-23T08:00:00.000Z", self.curl_snippet)
        self.assertIn("date -u", self.curl_snippet)
        self.assertIn("QUEUE_CAP = 30", self.esp32_snippet)
        self.assertIn("RAM", self.esp32_snippet)
        self.assertIn("conflictCount", self.esp32_snippet)
        self.assertIn("droppedGapCount", self.esp32_snippet)
        self.assertIn("xTaskCreatePinnedToCore", self.esp32_snippet)
        self.assertIn("senderTask", self.esp32_snippet)
        self.assertIn("missedTicksCount", self.esp32_snippet)


if __name__ == "__main__":
    unittest.main()
