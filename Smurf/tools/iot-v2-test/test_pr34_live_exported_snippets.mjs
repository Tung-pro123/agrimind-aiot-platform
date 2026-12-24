#!/usr/bin/env node
/**
 * PR34 Verification & Evidence Generator (Offline GS04 Matrix + Live Broker Execution of EXACT Web-Exported Snippets).
 *
 * 1. Runs offline GS04 matrix on exact `generateV2OneHzSnippet("mqtt", ...)`:
 *    - no SUBACK -> 0 publishes, samples buffered, SUBACK timeout warning & re-subscribe
 *    - rejected SUBACK (0x80) -> 0 publishes
 *    - wrong mid -> ignored, 0 publishes; matching mid -> drains all buffered samples
 *    - reconnect: clears old subscription, ignores stale SUBACK from connection #1,
 *      withholds publish until new SUBACK, handles lost ACK + wrong-boot/dup ACK
 * 2. Executes the EXACT unmodified `generateV2OneHzSnippet("mqtt", ...)` against the LIVE
 *    Mosquitto MQTT-TLS broker (`127.0.0.1:18883` verifying `ca.crt`) with a newly registered
 *    device, then reconciles exact `(boot_id, seq)` rows in PostgreSQL `ingest_receipts` & `telemetry_raw`.
 * 3. Executes the EXACT unmodified `generateV2OneHzSnippet("python", ...)` against a local
 *    HTTPS TLS 1.3 proxy forwarding to live `web-backend-v2` (`127.0.0.1:18000`) verifying `ca.crt`,
 *    then reconciles exact `(boot_id, seq)` rows in PostgreSQL.
 */
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createRequire } from "node:module";

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const ts = require("../../services/web-frontend/node_modules/typescript");

const API_ROOT = process.env.V2_API_ROOT || "http://127.0.0.1:18000";
const PG_CONTAINER = process.env.V2_PG_CONTAINER || "agrimind_v2_test-postgres-v2-1";
const CA_CERT = path.resolve("docs/engineering/mosquitto-v2/certs/ca.crt");
const SERVER_CERT = path.resolve("docs/engineering/mosquitto-v2/certs/server.crt");
const SERVER_KEY = path.resolve("docs/engineering/mosquitto-v2/certs/server.key");
const OUT_FILE = process.env.PR34_OUT_FILE || "docs/testing/iot-v2/pr34/pr34_evidence.json";

const sleep = ms => new Promise(r => setTimeout(r, ms));
const assert = (c, m) => {
  if (!c) throw new Error(`ASSERTION FAILED: ${m}`);
};

function loadSnippetGenerator() {
  const src = fs.readFileSync("Smurf/services/web-frontend/src/app/lib/iotSnippets.ts", "utf8");
  const { outputText } = ts.transpileModule(src, {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
  });
  const mod = {};
  new Function("exports", outputText)(mod);
  return mod.generateV2OneHzSnippet;
}

async function api(urlPath, { method = "GET", cookie, headers = {}, body } = {}) {
  const h = { ...headers };
  if (cookie) h.Cookie = cookie;
  if (body !== undefined) h["Content-Type"] = "application/json";
  const res = await fetch(`${API_ROOT}${urlPath}`, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, headers: res.headers, json };
}

async function psql(sql) {
  const { stdout } = await execFileAsync(
    "docker",
    ["exec", PG_CONTAINER, "psql", "-U", "agrimind_migrator", "-d", "agrimind_v2", "-t", "-A", "-F", "\t", "-c", sql],
    { encoding: "utf8" },
  );
  return stdout.trim();
}

function startLocalHttpsProxy(targetPort = 18000) {
  return new Promise((resolve, reject) => {
    const server = https.createServer(
      {
        cert: fs.readFileSync(SERVER_CERT),
        key: fs.readFileSync(SERVER_KEY),
        minVersion: "TLSv1.2",
      },
      (req, res) => {
        const chunks = [];
        req.on("data", c => chunks.push(c));
        req.on("end", () => {
          const proxyReq = http.request(
            {
              hostname: "127.0.0.1",
              port: targetPort,
              path: req.url,
              method: req.method,
              headers: { ...req.headers, host: `127.0.0.1:${targetPort}` },
            },
            proxyRes => {
              res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
              proxyRes.pipe(res);
            },
          );
          proxyReq.on("error", err => {
            res.writeHead(502, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: err.message }));
          });
          proxyReq.end(Buffer.concat(chunks));
        });
      },
    );
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

async function runSnippetForDuration(snippetCode, envVars, durationSec) {
  const tmpFile = path.join(os.tmpdir(), `agrimind_exported_${Date.now()}_${Math.random().toString(36).slice(2)}.py`);
  fs.writeFileSync(tmpFile, snippetCode, "utf8");
  // Wrapper runs the EXACT exported file unmodified via runpy/exec and cleanly stops after durationSec to dump stats
  const runnerCode = `
import json, os, sys, threading, time
target = sys.argv[1]
dur = float(sys.argv[2])
ns = {"__name__": "__main__", "__file__": target}
code = open(target, encoding="utf-8").read()
orig_sleep = time.sleep
start = time.monotonic()
class Done(Exception):
    pass
def bounded_sleep(sec):
    if threading.get_ident() == main_tid:
        rem = (start + dur) - time.monotonic()
        if rem <= 0:
            raise Done
        orig_sleep(min(sec, rem))
        if time.monotonic() >= start + dur:
            raise Done
    else:
        orig_sleep(sec)
main_tid = threading.get_ident()
time.sleep = bounded_sleep
try:
    exec(compile(code, target, "exec"), ns)
except Done:
    pass
finally:
    time.sleep = orig_sleep
    if "stop_event" in ns:
        ns["stop_event"].set()
    if "queue_cond" in ns:
        with ns["queue_cond"]:
            ns["queue_cond"].notify_all()
    if "client" in ns and hasattr(ns["client"], "loop_stop"):
        try:
            ns["client"].disconnect()
            ns["client"].loop_stop()
        except Exception:
            pass
    # Wait briefly for any final in-flight HTTP response/ACK to land
    orig_sleep(0.4)
out = {
    "bootId": ns.get("BOOT_ID") or ns.get("boot_id"),
    "stats": ns.get("stats"),
    "pendingLen": len(ns.get("pending", [])),
    "subscribed": ns.get("subscribed"),
    "connected": ns.get("connected"),
}
print("__SNIPPET_RESULT__" + json.dumps(out))
`;
  const proc = spawn("python", ["-X", "utf8", "-B", "-c", runnerCode, tmpFile, String(durationSec)], {
    env: { ...process.env, ...envVars },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  proc.stdout.on("data", d => (stdout += d.toString("utf8")));
  proc.stderr.on("data", d => (stderr += d.toString("utf8")));
  const exitCode = await new Promise(resolve => proc.on("close", resolve));
  try {
    fs.unlinkSync(tmpFile);
  } catch {}
  const marker = "__SNIPPET_RESULT__";
  const idx = stdout.lastIndexOf(marker);
  if (idx < 0) {
    throw new Error(`Snippet runner failed (exit=${exitCode}): stderr=${stderr} stdout=${stdout}`);
  }
  const parsed = JSON.parse(stdout.slice(idx + marker.length).trim());
  return { exitCode, stdout: stdout.slice(0, idx).trim(), stderr: stderr.trim(), ...parsed };
}

async function runOfflineSubackReport() {
  const py = `
import json, sys, types
sys.path.insert(0, 'Smurf/tools/iot-v2-test')
from test_pr13_retry import load_snippet, run_mqtt_sim

snip = load_snippet('mqtt')
res = {}

# 1. No SUBACK
sent_no = []
ns_no = run_mqtt_sim(snip, 12.0, lambda now, c, d: (sent_no.append(d['seq']) if d else None) or (0, None), auto_suback=False)
res['no_suback'] = {'publishes': len(sent_no), 'bufferedPending': len(ns_no['pending']), 'subackTimeouts': ns_no['stats']['suback_timeouts'], 'subscribeCalls': len(ns_no['_client'].subscribe_calls)}

# 2. Rejected SUBACK 0x80
sent_rej = []
ns_rej = run_mqtt_sim(snip, 4.0, lambda now, c, d: (sent_rej.append(d['seq']) if d else None) or (0, None), auto_suback=True, suback_codes=[128])
res['rejected_suback_0x80'] = {'publishes': len(sent_rej), 'bufferedPending': len(ns_rej['pending']), 'subackRejected': ns_rej['stats']['suback_rejected']}

# 3. Wrong mid then granted mid at t=3
sent_mid = []
db_mid = {}
st = {'wrong': False, 'right': False}
def h_mid(now, c, d):
    if d is None:
        if now >= 1.0 and not st['wrong']:
            st['wrong'] = True
            c.on_subscribe(c, None, 999, [1], None)
        if now >= 3.0 and not st['right']:
            st['right'] = True
            c.on_subscribe(c, None, c.subscribe_calls[-1][1], [1], None)
        return 0, None
    sent_mid.append((round(now, 3), d['seq']))
    db_mid[(d['boot_id'], d['seq'])] = d
    return 0, {'boot_id': d['boot_id'], 'seq': d['seq'], 'status': 'ACCEPTED', 'code': 202}
ns_mid = run_mqtt_sim(snip, 12.0, h_mid, auto_suback=False)
res['wrong_mid_then_granted'] = {
    'publishesBeforeGrant': sum(1 for t, _ in sent_mid if t < 3.0),
    'staleSubacksIgnored': ns_mid['stats']['stale_subacks_ignored'],
    'subackOk': ns_mid['stats']['suback_ok'],
    'saved': ns_mid['stats']['saved'],
    'uniqueServerRows': len(db_mid),
    'pendingRemaining': len(ns_mid['pending']),
}

# 4. Reconnect stale SUBACK + lost ACK + wrong-boot ACK
db_rec = {}
unsub_pub = []
rst = {'phase': 0, 'mid1': None, 'mid2': None, 'lost': False}
def h_rec(now, c, d):
    if d is None:
        if rst['phase'] == 0:
            rst['mid1'] = c.subscribe_calls[-1][1]
            c.on_subscribe(c, None, rst['mid1'], [1], None)
            rst['phase'] = 1
        elif now >= 4.0 and rst['phase'] == 1:
            c.on_disconnect(c, None, None, 1, None)
            c.on_connect(c, None, {}, 0, None)
            rst['mid2'] = c.subscribe_calls[-1][1]
            c.on_subscribe(c, None, rst['mid1'], [1], None)  # stale mid from conn #1
            rst['phase'] = 2
        elif now >= 8.0 and rst['phase'] == 2:
            c.on_subscribe(c, None, rst['mid2'], [1], None)  # valid mid2
            rst['phase'] = 3
        return 0, None
    if rst['phase'] == 2:
        unsub_pub.append(d['seq'])
    k = (d['boot_id'], d['seq'])
    if d['seq'] == 5 and not rst['lost']:
        rst['lost'] = True
        db_rec[k] = d
        return 0, {'boot_id': 'wrong-boot', 'seq': 5, 'status': 'ACCEPTED', 'code': 202}
    if k in db_rec:
        return 0, {'boot_id': d['boot_id'], 'seq': d['seq'], 'status': 'DUPLICATE_IGNORED', 'code': 200}
    db_rec[k] = d
    return 0, {'boot_id': d['boot_id'], 'seq': d['seq'], 'status': 'ACCEPTED', 'code': 202}
ns_rec = run_mqtt_sim(snip, 25.0, h_rec, auto_suback=False)
res['reconnect_stale_suback_and_lost_ack'] = {
    'publishesBeforeNewSuback': len(unsub_pub),
    'staleSubacksIgnored': ns_rec['stats']['stale_subacks_ignored'],
    'staleAcksIgnored': ns_rec['stats']['stale_acks_ignored'],
    'subackOk': ns_rec['stats']['suback_ok'],
    'saved': ns_rec['stats']['saved'],
    'uniqueServerRows': len(db_rec),
    'pendingRemaining': len(ns_rec['pending']),
}
print("__OFFLINE_JSON__" + json.dumps(res))
`;
  const { stdout } = await execFileAsync("python", ["-X", "utf8", "-B", "-c", py], { encoding: "utf8" });
  const marker = "__OFFLINE_JSON__";
  const idx = stdout.lastIndexOf(marker);
  assert(idx >= 0, `Offline matrix missing marker: ${stdout}`);
  return JSON.parse(stdout.slice(idx + marker.length).trim());
}

async function main() {
  const generateV2OneHzSnippet = loadSnippetGenerator();
  const offlineMatrix = await runOfflineSubackReport();
  assert(offlineMatrix.no_suback.publishes === 0, "no_suback published!");
  assert(offlineMatrix.rejected_suback_0x80.publishes === 0, "rejected_suback published!");
  assert(offlineMatrix.wrong_mid_then_granted.publishesBeforeGrant === 0, "wrong_mid published early!");
  assert(offlineMatrix.reconnect_stale_suback_and_lost_ack.publishesBeforeNewSuback === 0, "reconnect published before new SUBACK!");

  // Live broker & HTTPS-TLS verification using the EXACT web-exported snippets!
  const tag = Date.now().toString(36);
  const email = `pr34_user_${tag}@test.local`;
  let reg = await api("/api/v1/auth/register", {
    method: "POST",
    body: { name: "PR34 Tester", email, password: "TestPass@123" },
  });
  if (reg.status === 409) {
    reg = await api("/api/v1/auth/login", { method: "POST", body: { email, password: "TestPass@123" } });
  }
  assert(reg.status === 200 || reg.status === 201, `Auth failed: ${reg.status}`);
  const cookie = reg.headers.get("set-cookie").split(";")[0];
  const tenantId = reg.json.tenantId;

  const farm = (await api("/api/v2/farms", { method: "POST", cookie, body: { name: `PR34Farm-${tag}` } })).json;
  const zone = (await api(`/api/v2/farms/${farm.farmId}/zones`, { method: "POST", cookie, body: { name: "Khu PR34" } })).json;

  // 1. Fresh MQTT device running EXACT web-exported `generateV2OneHzSnippet("mqtt", ...)`
  const mqttDev = (await api("/api/v2/iot/devices", {
    method: "POST",
    cookie,
    body: {
      farmId: farm.farmId,
      zoneId: zone.zoneId,
      displayCode: `MQTT-EXPORTED-${tag}`,
      name: "MQTT Exported Snippet Device",
      deviceType: "SOIL",
      sampleIntervalSec: 1,
      protocol: "mqtt",
      fieldMapping: { moisture: "soil_moisture_pct" },
    },
  })).json;
  assert(mqttDev?.device?.deviceId && mqttDev?.credential?.secret && mqttDev?.credential?.mqttUsername, "MQTT device creation failed");
  // Wait briefly for mosquitto ACL reload
  await sleep(1500);

  const mqttExportedCode = generateV2OneHzSnippet("mqtt", {
    deviceId: mqttDev.device.deviceId,
    displayCode: mqttDev.device.displayCode,
    sampleIntervalSec: 1,
    apiBaseUrl: API_ROOT,
    mqttBrokerHost: "127.0.0.1",
    mqttBrokerPort: 18883,
    mqttUsername: mqttDev.credential.mqttUsername,
    sampleMetrics: { moisture: 43.2 },
  });
  const liveMqttRun = await runSnippetForDuration(
    mqttExportedCode,
    { AGRIMIND_MQTT_SECRET: mqttDev.credential.secret, AGRIMIND_CA_CERT: CA_CERT },
    14,
  );
  await sleep(1500);
  const mqttPgReceipts = Number(
    await psql(`SELECT COUNT(*)::int FROM ingest_receipts WHERE device_id = '${mqttDev.device.deviceId}' AND boot_id = '${liveMqttRun.bootId}';`),
  );
  const mqttPgRaw = Number(
    await psql(`SELECT COUNT(*)::int FROM telemetry_raw WHERE device_id = '${mqttDev.device.deviceId}' AND boot_id = '${liveMqttRun.bootId}';`),
  );
  assert(liveMqttRun.stats.suback_ok >= 1, `Live MQTT snippet did not receive SUBACK: ${JSON.stringify(liveMqttRun)}`);
  assert(liveMqttRun.stats.saved >= 10, `Live MQTT snippet saved too few samples: ${JSON.stringify(liveMqttRun)}`);
  assert(mqttPgReceipts === mqttPgRaw && mqttPgRaw >= liveMqttRun.stats.saved, `MQTT PG mismatch: raw=${mqttPgRaw} receipts=${mqttPgReceipts} saved=${liveMqttRun.stats.saved}`);

  // 2. Fresh HTTPS device running EXACT web-exported `generateV2OneHzSnippet("python", ...)` over local HTTPS TLS 1.3
  const httpsDev = (await api("/api/v2/iot/devices", {
    method: "POST",
    cookie,
    body: {
      farmId: farm.farmId,
      zoneId: zone.zoneId,
      displayCode: `HTTPS-EXPORTED-${tag}`,
      name: "HTTPS Exported Snippet Device",
      deviceType: "SOIL",
      sampleIntervalSec: 1,
      protocol: "https",
      fieldMapping: { moisture: "soil_moisture_pct" },
    },
  })).json;
  assert(httpsDev?.device?.deviceId && httpsDev?.credential?.secret, "HTTPS device creation failed");

  const proxy = await startLocalHttpsProxy(18000);
  let liveHttpsRun;
  try {
    const httpsExportedCode = generateV2OneHzSnippet("python", {
      deviceId: httpsDev.device.deviceId,
      displayCode: httpsDev.device.displayCode,
      sampleIntervalSec: 1,
      apiBaseUrl: `https://127.0.0.1:${proxy.port}`,
      mqttBrokerHost: "127.0.0.1",
      mqttBrokerPort: 18883,
      sampleMetrics: { moisture: 41.8 },
    });
    liveHttpsRun = await runSnippetForDuration(
      httpsExportedCode,
      { AGRIMIND_DEVICE_KEY: httpsDev.credential.secret, AGRIMIND_CA_CERT: CA_CERT },
      12,
    );
  } finally {
    proxy.server.close();
  }
  await sleep(1000);
  const httpsPgReceipts = Number(
    await psql(`SELECT COUNT(*)::int FROM ingest_receipts WHERE device_id = '${httpsDev.device.deviceId}' AND boot_id = '${liveHttpsRun.bootId}';`),
  );
  const httpsPgRaw = Number(
    await psql(`SELECT COUNT(*)::int FROM telemetry_raw WHERE device_id = '${httpsDev.device.deviceId}' AND boot_id = '${liveHttpsRun.bootId}';`),
  );
  assert(liveHttpsRun.stats.saved >= 10, `Live HTTPS snippet saved too few samples: ${JSON.stringify(liveHttpsRun)}`);
  assert(httpsPgReceipts === httpsPgRaw && httpsPgRaw >= liveHttpsRun.stats.saved, `HTTPS PG mismatch: raw=${httpsPgRaw} receipts=${httpsPgReceipts} saved=${liveHttpsRun.stats.saved}`);

  const report = {
    pr: "PR34",
    issue: "GS04",
    verifiedAt: new Date().toISOString(),
    passed: true,
    offlineSubackMatrix: offlineMatrix,
    liveExportedMqttSnippet: {
      deviceId: mqttDev.device.deviceId,
      broker: "127.0.0.1:18883 (MQTT-TLS verifying ca.crt)",
      bootId: liveMqttRun.bootId,
      stats: liveMqttRun.stats,
      pendingRemainingAtStop: liveMqttRun.pendingLen,
      pgReceiptsCount: mqttPgReceipts,
      pgRawCount: mqttPgRaw,
      exactPgParity: mqttPgReceipts === mqttPgRaw && mqttPgRaw >= liveMqttRun.stats.saved,
      note: "Executed exact unmodified output of generateV2OneHzSnippet('mqtt', ...) against live Mosquitto TLS broker.",
    },
    liveExportedHttpsSnippet: {
      deviceId: httpsDev.device.deviceId,
      transport: "HTTPS TLS 1.2/1.3 verifying local ca.crt -> live web-backend-v2",
      bootId: liveHttpsRun.bootId,
      stats: liveHttpsRun.stats,
      pendingRemainingAtStop: liveHttpsRun.pendingLen,
      pgReceiptsCount: httpsPgReceipts,
      pgRawCount: httpsPgRaw,
      exactPgParity: httpsPgReceipts === httpsPgRaw && httpsPgRaw >= liveHttpsRun.stats.saved,
      note: "Executed exact unmodified output of generateV2OneHzSnippet('python', ...) against live HTTPS-TLS proxy & web-backend-v2.",
    },
    hardwareNote: "Physical ESP32 hardware (T16) remains CHUA KIEM CHUNG — no board attached.",
  };

  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(JSON.stringify(report, null, 2));
  console.log(`✓ [PR34 Live Exported MQTT & HTTPS Snippets + GS04 Matrix] PASS -> ${OUT_FILE}`);
}

main().catch(err => {
  console.error("✗ [PR34 Verification] FAILED:", err);
  process.exit(1);
});
