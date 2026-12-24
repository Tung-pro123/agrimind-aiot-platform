"""Offline check of the Python snippet actually exported by the onboarding UI.

Run with Python 3 and Node from the repo root after frontend dependencies are installed.
The MQTT stub withholds the first application ACK and confirms every other publish.
"""
import json
import os
import subprocess
import sys
import time
import types
from collections import Counter
from unittest.mock import patch

GENERATOR = """
const ts = require('./Smurf/services/web-frontend/node_modules/typescript');
const src = require('fs').readFileSync('Smurf/services/web-frontend/src/app/lib/iotSnippets.ts','utf8');
const {outputText} = ts.transpileModule(src, {compilerOptions: {
  target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS
}});
const mod = {};
new Function('exports', outputText)(mod);
process.stdout.write(mod.generateV2OneHzSnippet('mqtt', {
  deviceId:'dev-test', apiBaseUrl:'https://example.invalid',
  mqttBrokerHost:'example.invalid', mqttBrokerPort:8883,
  sampleIntervalSec:1, sampleMetrics:{moisture:30}
}));
"""
snippet = subprocess.check_output(["node", "-e", GENERATOR]).decode("utf8")
sent = []
acks = []
clock = 0.0


class Finished(Exception):
    pass


class Client:
    def __init__(self, *args, **kwargs):
        self._sub_mid = 0

    def username_pw_set(self, *args, **kwargs):
        pass

    def tls_set(self, *args, **kwargs):
        pass

    def connect(self, *args, **kwargs):
        pass

    def loop_start(self):
        self.on_connect(self, None, {}, 0, None)

    def subscribe(self, *args, **kwargs):
        self._sub_mid += 1
        mid = self._sub_mid
        # PR34: Normal broker grants QoS 1 SUBACK via on_subscribe after subscribe() returns (0, mid)
        pending_subacks.append((self, mid, [1]))
        return 0, mid

    def publish(self, topic, payload, **kwargs):
        data = json.loads(payload)
        sent.append(data)
        if len(sent) > 1:
            ack = dict(boot_id=data["boot_id"], seq=data["seq"],
                       status="DUPLICATE_IGNORED" if data["seq"] == sent[0]["seq"] else "ACCEPTED")
            acks.append((self, types.SimpleNamespace(payload=json.dumps(ack).encode())))
        return types.SimpleNamespace(rc=0, mid=len(sent))


pending_subacks = []


def tick(seconds):
    global clock
    while pending_subacks:
        client, mid, rcs = pending_subacks.pop(0)
        if getattr(client, "on_subscribe", None):
            client.on_subscribe(client, None, mid, rcs, None)
    clock += max(0.001, seconds)
    while acks:
        client, message = acks.pop(0)
        client.on_message(client, None, message)
    if clock >= 120:
        raise Finished


paho = types.ModuleType("paho")
paho.mqtt = types.ModuleType("mqtt")
mqtt = paho.mqtt.client = types.ModuleType("client")
mqtt.Client = Client
mqtt.CallbackAPIVersion = types.SimpleNamespace(VERSION2=2)
modules = {"paho": paho, "paho.mqtt": paho.mqtt, "paho.mqtt.client": mqtt}
with patch.dict(sys.modules, modules), patch.dict(os.environ, AGRIMIND_MQTT_SECRET="dummy"), \
        patch.object(time, "sleep", tick), patch.object(time, "monotonic", lambda: clock):
    try:
        exec(snippet, {"__name__": "__main__"})
    except Finished:
        pass

counts = Counter((s["boot_id"], s["seq"]) for s in sent)
first = sent[0]
key = (first["boot_id"], first["seq"])
print("Samples:", len(counts), "publish calls:", len(sent), "attempts for first sample:", counts[key])
assert len(counts) >= 119, "New samples stopped during retry"
assert counts[key] == 2, "Expected one retry after the first application ACK was lost"
assert all(s == first for s in sent if (s["boot_id"], s["seq"]) == key), "Retry changed payload"
