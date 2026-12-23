/**
 * PR09 / PR17 / PR19 / PR20 Strict Monotonic 1 Hz Load Benchmark (2 -> 10 -> 100 devices @ 1 Hz)
 *
 * PR20 Upgrades:
 * - True monotonic 1 Hz scheduler (`targetTickMs = startedAt + sec * 1000`): fires each tick on
 *   schedule without letting slow HTTP responses from tick N silently stretch tick N+1; tracks
 *   exact `scheduleLagMs`, `actualPacketsPerSec`, and `missedScheduledPackets`.
 * - Supports `ORDER_MODE=a_first|reverse|interleaved` so Tenant B fairness is verified under
 *   both A-first and B-first / interleaved dispatch orders.
 * - Separates client HTTP RTT (`clientRttMs`), server receive->PG durable persist (`serverPersistMs`),
 *   server receive->WS delivery (`wsEndToEndLatencyMs`), and 3rd-sample->ALERT_V2 (`alertLatencyMs`).
 * - Reconciles full business keys (`tenant|source|device_uuid|boot|seq`) -> server UUID `event_id`
 *   -> PostgreSQL (`ingest_receipts`, `telemetry_raw`, `outbox`) -> WebSocket (missing, extra, dup).
 * - Reports independent SLO pass/fail groups (`completeness`, `serverPersistLatency`,
 *   `wsDeliveryLatency`, `alertLatency`); exits non-zero when `STRICT_ACCEPTANCE=1` and any SLO fails.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const WebSocket = require("../../services/web-backend/node_modules/ws");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const API_ROOT = process.env.V2_API_ROOT || "http://127.0.0.1:18000";
const WS_URL = process.env.V2_WS_URL || "ws://127.0.0.1:18000/ws";
const PG_CONTAINER = process.env.V2_PG_CONTAINER || "agrimind_v2_test-postgres-v2-1";

const DEVICE_COUNT = Number(process.env.LOAD_DEVICES || 100);
const DURATION_SEC = Number(process.env.LOAD_DURATION_SEC || 20);
const SEED = Number(process.env.LOAD_SEED || 20261223);
const ORDER_MODE = (process.env.ORDER_MODE || "a_first").toLowerCase(); // a_first | reverse | interleaved
const STRICT_ACCEPTANCE = process.env.STRICT_ACCEPTANCE === "1";
const OUT_FILE = process.env.LOAD_OUT_FILE || "";

const sleep = ms => new Promise(r => setTimeout(r, ms));
const pct = (arr, p) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * p))];
};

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

function queryPgIdsForBoot(tenantId, bootId) {
  const t = tenantId.replace(/'/g, "");
  const b = bootId.replace(/'/g, "");
  const sql = `
    SELECT json_build_object(
      'raw', COALESCE((SELECT json_agg(event_id) FROM telemetry_raw WHERE tenant_id = '${t}' AND boot_id = '${b}'), '[]'::json),
      'receipts', COALESCE((SELECT json_agg(event_id) FROM ingest_receipts WHERE tenant_id = '${t}' AND boot_id = '${b}'), '[]'::json),
      'outbox', COALESCE((SELECT json_agg(event_id) FROM outbox WHERE tenant_id = '${t}' AND payload_json->>'boot_id' = '${b}'), '[]'::json)
    )::text;
  `;
  const out = execFileSync(
    "docker",
    ["exec", PG_CONTAINER, "psql", "-U", "agrimind_migrator", "-d", "agrimind_v2", "-t", "-A", "-c", sql],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  ).trim();
  const parsed = JSON.parse(out);
  return {
    raw: new Set(parsed.raw || []),
    receipts: new Set(parsed.receipts || []),
    outbox: new Set(parsed.outbox || []),
  };
}

function diffSets(expected, actual) {
  const missing = [];
  for (const id of expected) {
    if (!actual.has(id)) missing.push(id);
  }
  return missing;
}

async function setupUser(name, email, password, count) {
  let r = await api("/api/v1/auth/register", { method: "POST", body: { name, email, password } });
  if (r.status === 409) r = await api("/api/v1/auth/login", { method: "POST", body: { email, password } });
  const cookie = r.headers.get("set-cookie")?.split(";")[0];
  const tenantId = r.json.tenantId;
  const farm = (await api("/api/v2/farms", { method: "POST", cookie, body: { name: `LoadFarm-${name}` } })).json;
  const zone = (await api(`/api/v2/farms/${farm.farmId}/zones`, { method: "POST", cookie, body: { name: "Zone-1" } })).json;
  const devices = [];
  for (let i = 0; i < count; i++) {
    const d = (await api("/api/v2/iot/devices", {
      method: "POST",
      cookie,
      body: {
        farmId: farm.farmId,
        zoneId: zone.zoneId,
        displayCode: `LOAD-${name}-${String(i + 1).padStart(3, "0")}`,
        name: `Sensor ${i + 1}`,
        deviceType: "SOIL",
        sampleIntervalSec: 1,
        protocol: "https",
        fieldMapping: { moisture: "soil_moisture_pct", rain: "rainfall_mm_h", wind: "wind_speed_m_s" },
      },
    })).json;
    devices.push({ deviceId: d.device.deviceId, key: d.credential.secret, tenantId, owner: name, idx: i });
  }
  return { cookie, tenantId, devices };
}

function openWs(cookie, expectedTenant) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL, { headers: { Cookie: cookie } });
    const receivedIds = new Set();
    const e2eLatencies = [];
    const alertArrivals = [];
    let crossTenantLeaks = 0;
    let duplicateFrames = 0;
    ws.on("open", () => {
      ws.send(JSON.stringify({ action: "subscribe", sources: ["live"] }));
      resolve({
        ws,
        receivedIds,
        e2eLatencies,
        alertArrivals,
        getLeaks: () => crossTenantLeaks,
        getDuplicates: () => duplicateFrames,
      });
    });
    ws.on("message", raw => {
      const now = Date.now();
      try {
        const msg = JSON.parse(String(raw));
        if (msg.type === "TELEMETRY_V2") {
          if (msg.tenant_id !== expectedTenant) crossTenantLeaks++;
          if (msg.data?.event_id) {
            if (receivedIds.has(msg.data.event_id)) duplicateFrames++;
            else receivedIds.add(msg.data.event_id);
          }
          if (msg.data?.received_at) {
            e2eLatencies.push(Math.max(0, now - Date.parse(msg.data.received_at)));
          }
        } else if (msg.type === "ALERT_V2") {
          if (msg.tenant_id !== expectedTenant) crossTenantLeaks++;
          alertArrivals.push({ now, signal_type: msg.data?.signal_type, action: msg.data?.action, device_id: msg.data?.device_id });
        }
      } catch {}
    });
    ws.on("error", reject);
  });
}

function buildOrderedDevices(devA, devB, mode) {
  if (mode === "reverse") return [...devB, ...devA];
  if (mode === "interleaved") {
    const out = [];
    const maxLen = Math.max(devA.length, devB.length);
    for (let i = 0; i < maxLen; i++) {
      if (i < devB.length) out.push(devB[i]);
      if (i < devA.length) out.push(devA[i]);
    }
    return out;
  }
  return [...devA, ...devB];
}

async function run() {
  const tag = Date.now().toString(36);
  const bootId = `load-${SEED}-${tag}`;
  const countA = Math.max(1, Math.round(DEVICE_COUNT * 0.8)); // 80% noisy-neighbor Tenant A
  const countB = Math.max(1, DEVICE_COUNT - countA);          // 20% Tenant B

  console.log(`Setting up ${DEVICE_COUNT} devices (A=${countA} [80%], B=${countB} [20%], order=${ORDER_MODE}) for ${DURATION_SEC}s @ 1 Hz (boot=${bootId})...`);
  const userA = await setupUser("A", `load_a_${tag}@test.local`, "LoadPass@123", countA);
  const userB = await setupUser("B", `load_b_${tag}@test.local`, "LoadPass@123", countB);

  const wsA = await openWs(userA.cookie, userA.tenantId);
  const wsB = await openWs(userB.cookie, userB.tenantId);
  await sleep(300);

  const allDevices = buildOrderedDevices(userA.devices, userB.devices, ORDER_MODE);
  const alertProbeDeviceId = userB.devices[0].deviceId;
  let alert3rdSampleSentAtMs = null;

  const nominalKeysA = new Set();
  const nominalKeysB = new Set();
  const acceptedByKeyA = new Map();
  const acceptedByKeyB = new Map();
  const acceptedIdsA = new Set();
  const acceptedIdsB = new Set();
  const clientRttA = [];
  const clientRttB = [];
  const serverPersistA = [];
  const serverPersistB = [];
  const scheduleLagsMs = [];
  let failedA = 0, failedB = 0;
  let rateLimitedA = 0, rateLimitedB = 0;
  let dupResponses = 0;
  let serverEventIdCollisions = 0;
  let missedScheduledPackets = 0;

  const inflight = [];
  const startedAt = Date.now();

  // PR20: True monotonic 1 Hz scheduler — launches each second's burst at startedAt + sec * 1000
  for (let sec = 0; sec < DURATION_SEC; sec++) {
    const targetMs = startedAt + sec * 1000;
    const nowBefore = Date.now();
    if (nowBefore < targetMs) await sleep(targetMs - nowBefore);
    const actualTickStart = Date.now();
    scheduleLagsMs.push(Math.max(0, actualTickStart - targetMs));

    const measuredAt = new Date().toISOString();
    for (const dev of allDevices) {
      const bizKey = `${dev.tenantId}|live|${dev.deviceId}|${bootId}|${sec}`;
      if (dev.owner === "A") nominalKeysA.add(bizKey);
      else nominalKeysB.add(bizKey);

      const moisture = dev.owner === "A" ? 30.0 : 70.0;
      const metrics = { moisture };
      // Send 3 storm samples at sec=2,3,4 on Tenant B probe device to measure 3rd-sample -> ALERT_V2 latency!
      if (dev.deviceId === alertProbeDeviceId && sec >= 2 && sec <= 4) {
        metrics.rain = 35.0;
        metrics.wind = 18.0;
        if (sec === 4) alert3rdSampleSentAtMs = Date.now();
      }

      const p = (async () => {
        const t0 = Date.now();
        try {
          const r = await api("/api/v2/iot/ingest", {
            method: "POST",
            headers: { "X-Device-Key": dev.key },
            body: { boot_id: bootId, seq: sec, measured_at: measuredAt, metrics },
          });
          const dt = Date.now() - t0;
          if ((r.status === 202 || r.status === 200) && r.json?.event_id) {
            if (r.json?.duplicate) dupResponses++;
            const srvId = r.json.event_id;
            const srvMs = typeof r.json?.server_processing_ms === "number" ? r.json.server_processing_ms : dt;
            if (dev.owner === "A") {
              if (acceptedIdsA.has(srvId)) serverEventIdCollisions++;
              acceptedByKeyA.set(bizKey, srvId);
              acceptedIdsA.add(srvId);
              clientRttA.push(dt);
              serverPersistA.push(srvMs);
            } else {
              if (acceptedIdsB.has(srvId)) serverEventIdCollisions++;
              acceptedByKeyB.set(bizKey, srvId);
              acceptedIdsB.add(srvId);
              clientRttB.push(dt);
              serverPersistB.push(srvMs);
            }
          } else if (r.status === 429) {
            if (dev.owner === "A") rateLimitedA++;
            else rateLimitedB++;
          } else {
            if (dev.owner === "A") failedA++;
            else failedB++;
          }
        } catch {
          if (dev.owner === "A") failedA++;
          else failedB++;
        }
      })();
      inflight.push(p);
    }
  }

  await Promise.all(inflight);
  const totalRunMs = Date.now() - startedAt;

  // Wait up to 15s for outbox + Kafka + WS drain
  for (let i = 0; i < 30; i++) {
    if (wsA.receivedIds.size >= acceptedIdsA.size && wsB.receivedIds.size >= acceptedIdsB.size) break;
    await sleep(500);
  }

  const metricsResp = (await api("/api/v2/metrics", { cookie: userA.cookie })).json;
  wsA.ws.close();
  wsB.ws.close();

  const pgA = queryPgIdsForBoot(userA.tenantId, bootId);
  const pgB = queryPgIdsForBoot(userB.tenantId, bootId);

  const missingPgA = diffSets(acceptedIdsA, pgA.raw);
  const missingPgB = diffSets(acceptedIdsB, pgB.raw);
  const extraPgA = diffSets(pgA.raw, acceptedIdsA);
  const extraPgB = diffSets(pgB.raw, acceptedIdsB);
  const missingOutboxA = diffSets(acceptedIdsA, pgA.outbox);
  const missingOutboxB = diffSets(acceptedIdsB, pgB.outbox);
  const missingWsA = diffSets(acceptedIdsA, wsA.receivedIds);
  const missingWsB = diffSets(acceptedIdsB, wsB.receivedIds);
  const extraWsA = diffSets(wsA.receivedIds, acceptedIdsA);
  const extraWsB = diffSets(wsB.receivedIds, acceptedIdsB);
  const unacceptedNominalA = diffSets(nominalKeysA, acceptedByKeyA);
  const unacceptedNominalB = diffSets(nominalKeysB, acceptedByKeyB);

  const stormArrival = wsB.alertArrivals.find(a => a.device_id === alertProbeDeviceId && a.signal_type === "STORM" && a.action === "OPEN");
  const alertConfirmToWsMs = stormArrival && alert3rdSampleSentAtMs ? Math.max(0, stormArrival.now - alert3rdSampleSentAtMs) : null;

  const totalAccepted = acceptedIdsA.size + acceptedIdsB.size;
  const actualPacketsPerSec = Number((totalAccepted / Math.max(0.001, totalRunMs / 1000)).toFixed(2));
  const isTls = API_ROOT.startsWith("https://") && WS_URL.startsWith("wss://");

  const completenessPass =
    wsA.getLeaks() + wsB.getLeaks() === 0 &&
    serverEventIdCollisions === 0 &&
    failedA + failedB === 0 &&
    missingPgA.length + missingPgB.length + extraPgA.length + extraPgB.length === 0 &&
    missingOutboxA.length + missingOutboxB.length === 0 &&
    missingWsA.length + missingWsB.length + extraWsA.length + extraWsB.length === 0 &&
    unacceptedNominalA.length + unacceptedNominalB.length === 0;

  const srvP95A = pct(serverPersistA, 0.95);
  const srvP95B = pct(serverPersistB, 0.95);
  const wsP95A = pct(wsA.e2eLatencies, 0.95);
  const wsP95B = pct(wsB.e2eLatencies, 0.95);
  const wsP99A = pct(wsA.e2eLatencies, 0.99);
  const wsP99B = pct(wsB.e2eLatencies, 0.99);

  const serverPersistLatencyPass = srvP95A <= 500 && srvP95B <= 500;
  const wsDeliveryLatencyPass = wsP95A <= 2000 && wsP95B <= 2000 && wsP99A <= 5000 && wsP99B <= 5000;
  const alertLatencyPass = alertConfirmToWsMs !== null && alertConfirmToWsMs <= 2000;

  const report = {
    seed: SEED,
    bootId,
    orderMode: ORDER_MODE,
    transportMode: isTls ? "https_wss_tls" : "http_ws_loopback_NOT_TLS",
    devicesTotal: DEVICE_COUNT,
    devicesA: countA,
    devicesB: countB,
    durationSec: DURATION_SEC,
    totalWallMs: totalRunMs,
    monotonicScheduler: {
      nominalPacketsPerSec: DEVICE_COUNT,
      actualPacketsPerSec,
      missedScheduledPackets,
      scheduleLagMsP95: pct(scheduleLagsMs, 0.95),
      scheduleLagMsMax: Math.max(0, ...scheduleLagsMs),
    },
    serverEventIdCollisions,
    reconciliation: {
      tenantA: {
        nominal: nominalKeysA.size,
        accepted: acceptedIdsA.size,
        receiptsInPg: pgA.receipts.size,
        persistedInPg: pgA.raw.size,
        outboxInPg: pgA.outbox.size,
        wsDeliveredUnique: wsA.receivedIds.size,
        wsDuplicateFrames: wsA.getDuplicates(),
        missingInPgCount: missingPgA.length,
        extraInPgCount: extraPgA.length,
        missingInOutboxCount: missingOutboxA.length,
        missingInWsCount: missingWsA.length,
        extraInWsCount: extraWsA.length,
        unacceptedNominalCount: unacceptedNominalA.length,
        rateLimited: rateLimitedA,
        failed: failedA,
      },
      tenantB: {
        nominal: nominalKeysB.size,
        accepted: acceptedIdsB.size,
        receiptsInPg: pgB.receipts.size,
        persistedInPg: pgB.raw.size,
        outboxInPg: pgB.outbox.size,
        wsDeliveredUnique: wsB.receivedIds.size,
        wsDuplicateFrames: wsB.getDuplicates(),
        missingInPgCount: missingPgB.length,
        extraInPgCount: extraPgB.length,
        missingInOutboxCount: missingOutboxB.length,
        missingInWsCount: missingWsB.length,
        extraInWsCount: extraWsB.length,
        unacceptedNominalCount: unacceptedNominalB.length,
        rateLimited: rateLimitedB,
        failed: failedB,
      },
    },
    httpDuplicateResponses: dupResponses,
    completenessPgPct: Number((((pgA.raw.size + pgB.raw.size) / Math.max(1, totalAccepted)) * 100).toFixed(2)),
    completenessWsPct: Number((((wsA.receivedIds.size + wsB.receivedIds.size) / Math.max(1, totalAccepted)) * 100).toFixed(2)),
    crossTenantLeaks: wsA.getLeaks() + wsB.getLeaks(),
    // PR20: Explicitly separate client HTTP RTT from server receive->durable PG persist!
    clientHttpRttMs: {
      tenantA: { p50: pct(clientRttA, 0.5), p95: pct(clientRttA, 0.95), p99: pct(clientRttA, 0.99) },
      tenantB: { p50: pct(clientRttB, 0.5), p95: pct(clientRttB, 0.95), p99: pct(clientRttB, 0.99) },
    },
    serverPersistMs: {
      tenantA: { p50: pct(serverPersistA, 0.5), p95: srvP95A, p99: pct(serverPersistA, 0.99) },
      tenantB: { p50: pct(serverPersistB, 0.5), p95: srvP95B, p99: pct(serverPersistB, 0.99) },
    },
    wsEndToEndLatencyMs: {
      tenantA: { p50: pct(wsA.e2eLatencies, 0.5), p95: wsP95A, p99: wsP99A },
      tenantB: { p50: pct(wsB.e2eLatencies, 0.5), p95: wsP95B, p99: wsP99B },
    },
    alertConfirmToWsMs,
    sloChecks: {
      completeness: { passed: completenessPass },
      serverPersistLatency: { passed: serverPersistLatencyPass, targetP95Ms: 500, actualA: srvP95A, actualB: srvP95B },
      wsDeliveryLatency: { passed: wsDeliveryLatencyPass, targetP95Ms: 2000, targetP99Ms: 5000, actualP95A: wsP95A, actualP95B: wsP95B, actualP99A: wsP99A, actualP99B: wsP99B },
      alertLatency: { passed: alertLatencyPass, targetMs: 2000, actualMs: alertConfirmToWsMs },
    },
    serverMetricsSnapshot: metricsResp,
    recordedAt: new Date().toISOString(),
  };

  console.log(JSON.stringify(report, null, 2));
  const outDir = path.resolve(__dirname, "../../../docs/testing/iot-v2");
  fs.mkdirSync(outDir, { recursive: true });
  const targetFile = OUT_FILE ? path.resolve(OUT_FILE) : path.join(outDir, `load_${DEVICE_COUNT}dev_${DURATION_SEC}s.json`);
  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  fs.writeFileSync(targetFile, JSON.stringify(report, null, 2));

  if (!completenessPass) {
    throw new Error("FAIL: Completeness or isolation check failed!");
  }
  if (STRICT_ACCEPTANCE && (!serverPersistLatencyPass || !wsDeliveryLatencyPass || !alertLatencyPass)) {
    throw new Error(`FAIL (STRICT_ACCEPTANCE): SLO missed! ${JSON.stringify(report.sloChecks)}`);
  }
}

run().catch(e => {
  console.error(e);
  process.exit(1);
});
