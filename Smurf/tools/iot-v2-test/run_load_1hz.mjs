/**
 * PR09 / PR17 / T18 Strict ID-Set 1 Hz Load Benchmark (2 -> 10 -> 100 devices at 1 Hz)
 *
 * PR17 Upgrades:
 * - Reconciles EXACT event_id sets per tenant across FOUR layers:
 *     1. nominalIds (expected generated packets)
 *     2. acceptedIds (HTTP 202/200 accepted by backend)
 *     3. persistedPgIds (queried directly from PostgreSQL `telemetry_raw`)
 *     4. wsDeliveredIds (unique event_ids received on tenant WebSocket, plus duplicate count)
 * - FAILS (exit code != 0) if ANY accepted ID is missing in PostgreSQL, missing on WS,
 *   cross-tenant leaked, or if unexpected failures > 0.
 * - Explicitly labels transportMode (`http_ws_loopback` vs `https_wss_tls`).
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
    rawTotal: (parsed.raw || []).length,
    outboxTotal: (parsed.outbox || []).length,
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
        fieldMapping: { moisture: "soil_moisture_pct" },
      },
    })).json;
    devices.push({ deviceId: d.device.deviceId, key: d.credential.secret, tenantId, owner: name });
  }
  return { cookie, tenantId, devices };
}

function openWs(cookie, expectedTenant) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL, { headers: { Cookie: cookie } });
    const receivedIds = new Set();
    const e2eLatencies = [];
    let crossTenantLeaks = 0;
    let duplicateFrames = 0;
    ws.on("open", () => {
      ws.send(JSON.stringify({ action: "subscribe", sources: ["live"] }));
      resolve({
        ws,
        receivedIds,
        e2eLatencies,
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
        }
      } catch {}
    });
    ws.on("error", reject);
  });
}

async function run() {
  const tag = Date.now().toString(36);
  const bootId = `load-${SEED}-${tag}`;
  const countA = Math.max(1, Math.round(DEVICE_COUNT * 0.8)); // 80% noisy-neighbor Tenant A
  const countB = Math.max(1, DEVICE_COUNT - countA);          // 20% Tenant B

  console.log(`Setting up ${DEVICE_COUNT} devices (A=${countA} [80%], B=${countB} [20%]) for ${DURATION_SEC}s @ 1 Hz (boot=${bootId})...`);
  const userA = await setupUser("A", `load_a_${tag}@test.local`, "LoadPass@123", countA);
  const userB = await setupUser("B", `load_b_${tag}@test.local`, "LoadPass@123", countB);

  const wsA = await openWs(userA.cookie, userA.tenantId);
  const wsB = await openWs(userB.cookie, userB.tenantId);
  await sleep(300);

  const allDevices = [...userA.devices, ...userB.devices];
  // PR19: Key nominal inputs by full business identity (tenant|source|device_uuid|boot|seq), NEVER client-truncated IDs!
  const nominalKeysA = new Set();
  const nominalKeysB = new Set();
  const acceptedByKeyA = new Map();
  const acceptedByKeyB = new Map();
  const acceptedIdsA = new Set();
  const acceptedIdsB = new Set();
  const ingestLatA = [];
  const ingestLatB = [];
  const serverProcA = [];
  const serverProcB = [];
  let failedA = 0, failedB = 0;
  let rateLimitedA = 0, rateLimitedB = 0;
  let dupResponses = 0;
  let serverEventIdCollisions = 0;

  const startedAt = Date.now();
  for (let sec = 0; sec < DURATION_SEC; sec++) {
    const tickStart = Date.now();
    const measuredAt = new Date().toISOString();
    await Promise.all(
      allDevices.map(async dev => {
        const bizKey = `${dev.tenantId}|live|${dev.deviceId}|${bootId}|${sec}`;
        if (dev.owner === "A") nominalKeysA.add(bizKey);
        else nominalKeysB.add(bizKey);

        const t0 = Date.now();
        const moisture = dev.owner === "A" ? 30.0 : 70.0;
        const r = await api("/api/v2/iot/ingest", {
          method: "POST",
          headers: { "X-Device-Key": dev.key },
          body: { boot_id: bootId, seq: sec, measured_at: measuredAt, metrics: { moisture } },
        });
        const dt = Date.now() - t0;
        if ((r.status === 202 || r.status === 200) && r.json?.event_id) {
          if (r.json?.duplicate) dupResponses++;
          const srvId = r.json.event_id;
          const srvMs = typeof r.json?.server_processing_ms === "number" ? r.json.server_processing_ms : null;
          if (dev.owner === "A") {
            if (acceptedIdsA.has(srvId)) serverEventIdCollisions++;
            acceptedByKeyA.set(bizKey, srvId);
            acceptedIdsA.add(srvId);
            ingestLatA.push(dt);
            if (srvMs !== null) serverProcA.push(srvMs);
          } else {
            if (acceptedIdsB.has(srvId)) serverEventIdCollisions++;
            acceptedByKeyB.set(bizKey, srvId);
            acceptedIdsB.add(srvId);
            ingestLatB.push(dt);
            if (srvMs !== null) serverProcB.push(srvMs);
          }
        } else if (r.status === 429) {
          if (dev.owner === "A") rateLimitedA++;
          else rateLimitedB++;
        } else {
          if (dev.owner === "A") failedA++;
          else failedB++;
        }
      }),
    );
    const elapsed = Date.now() - tickStart;
    if (elapsed < 1000) await sleep(1000 - elapsed);
  }
  const totalRunMs = Date.now() - startedAt;

  // Wait up to 15s for outbox + Kafka + WS drain
  for (let i = 0; i < 30; i++) {
    if (wsA.receivedIds.size >= acceptedIdsA.size && wsB.receivedIds.size >= acceptedIdsB.size) break;
    await sleep(500);
  }

  const metricsResp = (await api("/api/v2/metrics", { cookie: userA.cookie })).json;
  wsA.ws.close();
  wsB.ws.close();

  // Exact PostgreSQL (receipts + raw + outbox) & WS ID-set reconciliation per tenant (PR17/PR19!)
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

  const isTls = API_ROOT.startsWith("https://") && WS_URL.startsWith("wss://");
  const report = {
    seed: SEED,
    bootId,
    transportMode: isTls ? "https_wss_tls" : "http_ws_loopback_NOT_TLS",
    devicesTotal: DEVICE_COUNT,
    devicesA: countA,
    devicesB: countB,
    durationSec: DURATION_SEC,
    totalWallMs: totalRunMs,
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
    completenessPgPct: Number((((pgA.raw.size + pgB.raw.size) / Math.max(1, acceptedIdsA.size + acceptedIdsB.size)) * 100).toFixed(2)),
    completenessWsPct: Number((((wsA.receivedIds.size + wsB.receivedIds.size) / Math.max(1, acceptedIdsA.size + acceptedIdsB.size)) * 100).toFixed(2)),
    crossTenantLeaks: wsA.getLeaks() + wsB.getLeaks(),
    ingestLatencyMs: {
      tenantA: { p50: pct(ingestLatA, 0.5), p95: pct(ingestLatA, 0.95), p99: pct(ingestLatA, 0.99) },
      tenantB: { p50: pct(ingestLatB, 0.5), p95: pct(ingestLatB, 0.95), p99: pct(ingestLatB, 0.99) },
    },
    serverProcessingMs: {
      tenantA: { p50: pct(serverProcA, 0.5), p95: pct(serverProcA, 0.95), p99: pct(serverProcA, 0.99) },
      tenantB: { p50: pct(serverProcB, 0.5), p95: pct(serverProcB, 0.95), p99: pct(serverProcB, 0.99) },
    },
    wsEndToEndLatencyMs: {
      tenantA: { p50: pct(wsA.e2eLatencies, 0.5), p95: pct(wsA.e2eLatencies, 0.95), p99: pct(wsA.e2eLatencies, 0.99) },
      tenantB: { p50: pct(wsB.e2eLatencies, 0.5), p95: pct(wsB.e2eLatencies, 0.95), p99: pct(wsB.e2eLatencies, 0.99) },
    },
    serverOutboxAfterDrain: metricsResp?.outbox,
    recordedAt: new Date().toISOString(),
  };

  console.log(JSON.stringify(report, null, 2));
  const outDir = path.resolve(__dirname, "../../../docs/testing/iot-v2");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, `load_${DEVICE_COUNT}dev_${DURATION_SEC}s.json`), JSON.stringify(report, null, 2));

  // Strict PR17/PR19 failure assertions — never silently pass on dropped, extra, or colliding IDs!
  if (report.crossTenantLeaks > 0) throw new Error("FAIL: Cross-tenant WS leak detected under load!");
  if (serverEventIdCollisions > 0) throw new Error(`FAIL: ${serverEventIdCollisions} duplicate server event_ids!`);
  if (failedA + failedB > 0) throw new Error(`FAIL: ${failedA + failedB} unexpected ingest failures!`);
  if (missingPgA.length + missingPgB.length + extraPgA.length + extraPgB.length > 0) {
    throw new Error(`FAIL: PG raw ID mismatch (missing A=${missingPgA.length},B=${missingPgB.length}; extra A=${extraPgA.length},B=${extraPgB.length})!`);
  }
  if (missingOutboxA.length + missingOutboxB.length > 0) {
    throw new Error(`FAIL: Missing outbox rows (A=${missingOutboxA.length}, B=${missingOutboxB.length})!`);
  }
  if (missingWsA.length + missingWsB.length + extraWsA.length + extraWsB.length > 0) {
    throw new Error(`FAIL: WS ID mismatch (missing A=${missingWsA.length},B=${missingWsB.length}; extra A=${extraWsA.length},B=${extraWsB.length})!`);
  }
  if (unacceptedNominalA.length + unacceptedNominalB.length > 0) {
    throw new Error(`FAIL: Unaccepted nominal packets (A=${unacceptedNominalA.length}, B=${unacceptedNominalB.length})!`);
  }
}

run().catch(e => {
  console.error(e);
  process.exit(1);
});
