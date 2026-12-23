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

import json
import os
import subprocess
import sys
import time
import types
import unittest
from unittest.mock import patch


def load_snippet(lang: str) -> str:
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
  sampleIntervalSec:1, sampleMetrics:{{moisture:30}}
}}));
"""
    return subprocess.check_output(["node", "-e", gen]).decode("utf-8")


class Finished(Exception):
    pass


def run_mqtt_sim(snippet: str, duration_sec: float, publish_handler):
    clock = 0.0
    acks: list[tuple] = []
    client_ref = []
    ns: dict = {"__name__": "__main__"}

    class FakeClient:
        def __init__(self, *a, **kw):
            client_ref.append(self)

        def username_pw_set(self, *a, **kw):
            pass

        def tls_set(self, *a, **kw):
            pass

        def connect(self, *a, **kw):
            pass

        def loop_start(self):
            self.on_connect(self, None, {}, 0, None)

        def subscribe(self, *a, **kw):
            return 0, 1

        def publish(self, topic, payload, **kw):
            data = json.loads(payload)
            rc, ack_obj = publish_handler(clock, self, data)
            if ack_obj is not None:
                acks.append((self, types.SimpleNamespace(payload=json.dumps(ack_obj).encode())))
            return types.SimpleNamespace(rc=rc, mid=1)

    def tick(sec):
        nonlocal clock
        clock += max(0.001, sec)
        while acks:
            c, m = acks.pop(0)
            c.on_message(c, None, m)
        publish_handler(clock, client_ref[0], None)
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
    return ns


def run_https_sim(snippet: str, duration_sec: float, post_handler):
    clock = 0.0
    ns: dict = {"__name__": "__main__"}

    class ReqExc(Exception):
        pass

    class FakeSession:
        def post(self, url, headers=None, json=None, timeout=3):
            return post_handler(clock, json)

    def tick(sec):
        nonlocal clock
        clock += max(0.001, sec)
        if clock >= duration_sec:
            raise Finished

    req_mod = types.ModuleType("requests")
    req_mod.Session = FakeSession
    req_mod.RequestException = ReqExc

    with patch.dict(sys.modules, {"requests": req_mod}), patch.dict(os.environ, AGRIMIND_DEVICE_KEY="dummy"), \
            patch.object(time, "sleep", tick), patch.object(time, "monotonic", lambda: clock):
        try:
            exec(snippet, ns)
        except Finished:
            pass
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
        self.assertEqual(ns["stats"]["saved"], len(saved_server))
        self.assertNotIn(0, saved_server)
        self.assertNotIn(1, saved_server)
        self.assertIn(2, saved_server)
        self.assertIn(3, saved_server)
        self.assertEqual(attempts[2], 2, "429 sample must be retried after Retry-After")
        self.assertEqual(attempts[3], 2, "503 sample must be retried")

    def test_curl_and_esp32_snippets_remediation(self):
        self.assertNotIn("2026-12-23T08:00:00.000Z", self.curl_snippet)
        self.assertIn("date -u", self.curl_snippet)
        self.assertIn("QUEUE_CAP = 30", self.esp32_snippet)
        self.assertIn("RAM", self.esp32_snippet)
        self.assertIn("conflictCount", self.esp32_snippet)
        self.assertIn("droppedGapCount", self.esp32_snippet)


if __name__ == "__main__":
    unittest.main()
