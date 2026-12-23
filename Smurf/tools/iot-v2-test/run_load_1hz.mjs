/**
 * PR09 / PR17 / PR19 / PR20 / PR26 Constant-RAM Monotonic 1 Hz Load Benchmark & Paginated Reconciler.
 *
 * PR26 Upgrades:
 * - Replaces 64 MiB single-query `json_agg` with keyset-paginated chunked SQL reconciliation
 *   by `(tenant_id, boot_id, seq_range)` (`LIMIT pageSize`, default 5,000 rows/page).
 * - Constant-RAM execution: self-cleaning in-flight Promise Set, `LatencyHistogram` for all
 *   latency distributions, rolling interval stats, bounded mismatch sample log (`max=50`),
 *   durable checkpoint/resume marker, and immediate RAM eviction of reconciled chunks.
 * - Reconciles missing, extra, and duplicate IDs across ingest_receipts, telemetry_raw, outbox,
 *   and WebSocket while separating legitimate HTTP idempotent retries from business duplicates.
 * - Strictly separates raw WebSocket latency (`wsEndToEndLatencyMs`) from real headless Chrome
 *   DOM render latency (`browserDomLatencyMs`, when `MEASURE_DOM=1`), and reports concurrent WS
 *   subscribers vs real Chrome pages transparently.
 * - Captures PostgreSQL storage growth (MB/min & projected MB/hr), outbox backlog, and Python
 *   stream engine checkpoint freshness/lag across intervals.
 * - Strict mode (`STRICT_ACCEPTANCE=1`) enforces completeness, scheduleLag (p95 <= 250ms),
 *   serverPersist (p95 <= 500ms), wsDelivery (p95 <= 2s, p99 <= 5s), browserDom (p95 <= 2s, p99 <= 5s),
 *   and alert latency (<= 2s).
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import {
  BoundedMismatchLog,
  LatencyHistogram,
  createEmptyTenantTotals,
  mergeChunkIntoTotals,
  reconcileChunk,
  saveCheckpointMarker,
} from "./load_reconciler_lib.mjs";

const require = createRequire(import.meta.url);
const WebSocket = require("../../services/web-backend/node_modules/ws");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const API_ROOT = process.env.V2_API_ROOT || "http://127.0.0.1:18000";
const WEB_ROOT = process.env.V2_WEB_URL || "http://localhost:13000";
const WS_URL = process.env.V2_WS_URL || "ws://127.0.0.1:18000/ws";
const PG_CONTAINER = process.env.V2_PG_CONTAINER || "agrimind_v2_test-postgres-v2-1";

const DEVICE_COUNT = Number(process.env.LOAD_DEVICES || 100);
const DURATION_SEC = Number(process.env.LOAD_DURATION_SEC || 20);
const CHUNK_SEQ_SIZE = Math.max(10, Number(process.env.CHUNK_SEQ_SIZE || 60));
const PAGE_SIZE = Math.max(500, Number(process.env.RECONCILE_PAGE_SIZE || 5000));
const EXTRA_WS_SESSIONS = Math.max(0, Number(process.env.EXTRA_WS_SESSIONS || 0));
const MEASURE_DOM = process.env.MEASURE_DOM === "1";
const SEED = Number(process.env.LOAD_SEED || 20261223);
const ORDER_MODE = (process.env.ORDER_MODE || "a_first").toLowerCase(); // a_first | reverse | interleaved
const STRICT_ACCEPTANCE = process.env.STRICT_ACCEPTANCE === "1";
const OUT_FILE = process.env.LOAD_OUT_FILE || "";
const CHECKPOINT_FILE = process.env.LOAD_CHECKPOINT_FILE || "";

const sleep = ms => new Promise(r => setTimeout(r, ms));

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

function psqlQuery(sql) {
  return execFileSync(
    "docker",
    ["exec", PG_CONTAINER, "psql", "-U", "agrimind_migrator", "-d", "agrimind_v2", "-t", "-A", "-F", "\t", "-c", sql],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  ).trim();
}

function queryStorageAndLagSnapshot() {
  const sql = `
    SELECT json_build_object(
      'dbBytes', pg_database_size('agrimind_v2'),
      'rawBytes', pg_total_relation_size('telemetry_raw'),
      'receiptsBytes', pg_total_relation_size('ingest_receipts'),
      'outboxBytes', pg_total_relation_size('outbox'),
      'windowsBytes', pg_total_relation_size('telemetry_windows'),
      'outboxPending', (SELECT COUNT(*)::int FROM outbox WHERE status = 'PENDING'),
      'streamCheckpoints', COALESCE((
        SELECT json_agg(json_build_object(
          'partition', partition_id,
          'lastOffset', last_offset,
          'ageSec', ROUND(EXTRACT(EPOCH FROM (now() - updated_at))::numeric, 2)
        ) ORDER BY partition_id)
        FROM stream_checkpoints
        WHERE topic = 'telemetry.raw.v2' AND consumer_group = 'agrimind-v2-stream-engine'
      ), '[]'::json)
    )::text;
  `;
  try {
    return JSON.parse(psqlQuery(sql));
  } catch {
    return null;
  }
}

/**
 * Keyset-paginated PostgreSQL fetcher per `(tableName, tenantId, bootId, [seqStart, seqEnd))`.
 * Never uses `json_agg` across an entire run — bounded per-page memory (<1 MB/page)!
 */
async function* fetchPgTablePages(tableName, tenantId, bootId, seqStart, seqEnd, pageSize = PAGE_SIZE) {
  const t = tenantId.replace(/'/g, "");
  const b = bootId.replace(/'/g, "");
  let lastDev = "";
  let lastSeq = -1;
  let lastEvt = "";

  while (true) {
    const cursorFilter =
      lastSeq >= 0
        ? `AND (device_id::text, seq, event_id) > ('${lastDev}', ${lastSeq}, '${lastEvt}')`
        : "";
    let sql;
    if (tableName === "receipts") {
      sql = `
        SELECT device_id::text, seq, event_id
        FROM ingest_receipts
        WHERE tenant_id = '${t}' AND boot_id = '${b}' AND seq >= ${seqStart} AND seq < ${seqEnd}
        ${cursorFilter}
        ORDER BY device_id::text, seq, event_id
        LIMIT ${pageSize};
      `;
    } else if (tableName === "raw") {
      sql = `
        SELECT device_id::text, seq, event_id
        FROM telemetry_raw
        WHERE tenant_id = '${t}' AND boot_id = '${b}' AND seq >= ${seqStart} AND seq < ${seqEnd}
        ${cursorFilter}
        ORDER BY device_id::text, seq, event_id
        LIMIT ${pageSize};
      `;
    } else if (tableName === "outbox") {
      // Keyset paginate by outbox.id for indexed scan, filtering payload_json->>'boot_id' & seq range
      const idCursor = lastSeq >= 0 ? `AND id > ${lastSeq}` : "";
      sql = `
        SELECT id, payload_json->>'device_id', (payload_json->>'seq')::int, event_id
        FROM outbox
        WHERE tenant_id = '${t}'
          AND payload_json->>'boot_id' = '${b}'
          AND (payload_json->>'seq')::int >= ${seqStart}
          AND (payload_json->>'seq')::int < ${seqEnd}
          ${idCursor}
        ORDER BY id
        LIMIT ${pageSize};
      `;
    } else {
      throw new Error(`Unsupported tableName=${tableName}`);
    }

    const rawOut = psqlQuery(sql);
    if (!rawOut) break;
    const lines = rawOut.split(/\r?\n/).filter(Boolean);
    if (!lines.length) break;

    const rows = [];
    if (tableName === "outbox") {
      for (const line of lines) {
        const [idStr, devId, seqStr, evtId] = line.split("\t");
        lastSeq = Number(idStr);
        rows.push({ device_id: devId, seq: Number(seqStr), event_id: evtId });
      }
    } else {
      for (const line of lines) {
        const [devId, seqStr, evtId] = line.split("\t");
        lastDev = devId;
        lastSeq = Number(seqStr);
        lastEvt = evtId;
        rows.push({ device_id: devId, seq: Number(seqStr), event_id: evtId });
      }
    }
    yield rows;
    if (rows.length < pageSize) break;
  }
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
  return { email, password, cookie, tenantId, devices };
}

function openChunkedWs(cookie, expectedTenant, bootId, chunkSize) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL, { headers: { Cookie: cookie } });
    // Chunked map: chunkIdx -> Set<event_id> (evicted immediately after each chunk is reconciled!)
    const chunkSeen = new Map();
    const chunkDups = new Map();
    const latencyHist = new LatencyHistogram();
    const alertArrivals = [];
    let crossTenantLeaks = 0;

    ws.on("open", () => {
      ws.send(JSON.stringify({ action: "subscribe", sources: ["live"] }));
      resolve({
        ws,
        latencyHist,
        alertArrivals,
        getLeaks: () => crossTenantLeaks,
        getChunkCount: idx => (chunkSeen.get(idx) ? chunkSeen.get(idx).size : 0),
        takeChunk: idx => {
          const seen = chunkSeen.get(idx) || new Set();
          const dups = chunkDups.get(idx) || 0;
          chunkSeen.delete(idx);
          chunkDups.delete(idx);
          return { seen, dups };
        },
      });
    });

    ws.on("message", raw => {
      const now = Date.now();
      try {
        const msg = JSON.parse(String(raw));
        if (msg.type === "TELEMETRY_V2") {
          if (msg.tenant_id !== expectedTenant) crossTenantLeaks++;
          const d = msg.data;
          if (d?.boot_id === bootId && d?.event_id && Number.isInteger(d?.seq)) {
            const cIdx = Math.floor(d.seq / chunkSize);
            let set = chunkSeen.get(cIdx);
            if (!set) {
              set = new Set();
              chunkSeen.set(cIdx, set);
            }
            if (set.has(d.event_id)) chunkDups.set(cIdx, (chunkDups.get(cIdx) || 0) + 1);
            else set.add(d.event_id);
            if (d.received_at) {
              latencyHist.record(Math.max(0, now - Date.parse(d.received_at)));
            }
          }
        } else if (msg.type === "ALERT_V2") {
          if (msg.tenant_id !== expectedTenant) crossTenantLeaks++;
          alertArrivals.push({
            now,
            signal_type: msg.data?.signal_type,
            action: msg.data?.action,
            device_id: msg.data?.device_id,
          });
        }
      } catch {}
    });
    ws.on("error", reject);
  });
}

function openLightweightSubscriberWs(cookie, expectedTenant) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL, { headers: { Cookie: cookie } });
    let leaks = 0;
    let frames = 0;
    ws.on("open", () => {
      ws.send(JSON.stringify({ action: "subscribe", sources: ["live"] }));
      resolve({ ws, getLeaks: () => leaks, getFrames: () => frames });
    });
    ws.on("message", raw => {
      try {
        const m = JSON.parse(String(raw));
        if (m.type === "TELEMETRY_V2" || m.type === "ALERT_V2") {
          frames += 1;
          if (m.tenant_id !== expectedTenant) leaks += 1;
        }
      } catch {}
    });
    ws.on("error", reject);
  });
}

/** Optional real headless Chrome Dashboard observer measuring actual browser DOM render latency on Tenant B! */
async function startChromeDomObserver(email, password, probeDeviceId) {
  const port = 9370 + Math.floor(Math.random() * 20);
  const userDataDir = path.join(os.tmpdir(), `agrimind_chrome_load_${Date.now()}`);
  fs.mkdirSync(userDataDir, { recursive: true });
  const chrome = spawn(
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${userDataDir}`,
      "--window-size=1280,800",
      "about:blank",
    ],
    { stdio: "ignore" },
  );

  let target;
  for (let i = 0; i < 30; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      target = list.find(t => t.type === "page");
      if (target) break;
    } catch {}
    await sleep(300);
  }
  if (!target) {
    chrome.kill();
    throw new Error("Chrome CDP not ready for DOM observer");
  }

  const cdp = new globalThis.WebSocket(target.webSocketDebuggerUrl);
  await new Promise(r => cdp.addEventListener("open", r, { once: true }));
  let seq = 1;
  const pending = new Map();
  cdp.addEventListener("message", ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      p(m.result);
    }
  });
  const send = (method, params = {}) =>
    new Promise(res => {
      const id = seq++;
      pending.set(id, res);
      cdp.send(JSON.stringify({ id, method, params }));
    });
  const evalJs = async expr =>
    (await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }))?.result?.value;

  await send("Page.enable");
  await send("Page.navigate", { url: `${WEB_ROOT}/login` });
  await sleep(1500);
  await evalJs(`(async () => {
    await fetch('http://localhost:18000/api/v1/auth/login', {
      method: 'POST', credentials: 'include', headers: {'Content-Type':'application/json'},
      body: JSON.stringify({ email: ${JSON.stringify(email)}, password: ${JSON.stringify(password)} })
    });
  })()`);
  await send("Page.navigate", { url: `${WEB_ROOT}/` });
  await sleep(2200);

  const domHist = new LatencyHistogram();
  const observedSentTimes = new Map(); // rounded value string -> sentMs (probe encodes unique decimal moisture!)
  let stopped = false;
  let lastSeenText = "";

  const pollLoop = (async () => {
    while (!stopped) {
      try {
        const cardText = await evalJs(
          `document.querySelector('[data-testid="device-card-${probeDeviceId}"]')?.textContent || ""`,
        );
        if (cardText && cardText !== lastSeenText) {
          const now = Date.now();
          lastSeenText = cardText;
          // Match encoded probe moisture e.g. "70,12%" or "70.12%"
          for (const [valStr, sentMs] of observedSentTimes.entries()) {
            const viStr = valStr.replace(".", ",");
            if (cardText.includes(`${viStr}%`) || cardText.includes(`${valStr}%`)) {
              domHist.record(Math.max(0, now - sentMs));
              observedSentTimes.delete(valStr);
            }
          }
        }
      } catch {}
      await sleep(150);
    }
  })();

  return {
    registerProbeSample(valStr, sentMs) {
      observedSentTimes.set(valStr, sentMs);
      if (observedSentTimes.size > 100) {
        const firstKey = observedSentTimes.keys().next().value;
        observedSentTimes.delete(firstKey);
      }
    },
    getHistogram: () => domHist,
    async close() {
      stopped = true;
      await pollLoop;
      cdp.close();
      chrome.kill();
      await sleep(250);
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      } catch {}
    },
  };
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

  console.log(
    `Setting up ${DEVICE_COUNT} devices (A=${countA} [80%], B=${countB} [20%], order=${ORDER_MODE}, chunkSec=${CHUNK_SEQ_SIZE}, extraWs=${EXTRA_WS_SESSIONS}, measureDom=${MEASURE_DOM}) for ${DURATION_SEC}s @ 1 Hz (boot=${bootId})...`,
  );
  const userA = await setupUser("A", `load_a_${tag}@test.local`, "LoadPass@123", countA);
  const userB = await setupUser("B", `load_b_${tag}@test.local`, "LoadPass@123", countB);

  const wsA = await openChunkedWs(userA.cookie, userA.tenantId, bootId, CHUNK_SEQ_SIZE);
  const wsB = await openChunkedWs(userB.cookie, userB.tenantId, bootId, CHUNK_SEQ_SIZE);

  // Optional extra authenticated WS subscribers (e.g., 48 extra = 50 total concurrent WS sessions)
  const extraWsClients = [];
  for (let i = 0; i < EXTRA_WS_SESSIONS; i++) {
    const owner = i % 2 === 0 ? userA : userB;
    extraWsClients.push(await openLightweightSubscriberWs(owner.cookie, owner.tenantId));
  }

  const allDevices = buildOrderedDevices(userA.devices, userB.devices, ORDER_MODE);
  const alertProbeDeviceId = userB.devices[0].deviceId;
  const domObserver = MEASURE_DOM
    ? await startChromeDomObserver(userB.email, userB.password, alertProbeDeviceId)
    : null;
  await sleep(300);

  let alert3rdSampleSentAtMs = null;

  // Constant-RAM chunked tracking maps (evicted as soon as each chunk is reconciled!)
  const nominalChunksA = new Map();
  const nominalChunksB = new Map();
  const acceptedChunksA = new Map();
  const acceptedChunksB = new Map();

  const totalsA = createEmptyTenantTotals();
  const totalsB = createEmptyTenantTotals();
  const mismatchLog = new BoundedMismatchLog(50);

  const clientRttA = new LatencyHistogram();
  const clientRttB = new LatencyHistogram();
  const serverPersistA = new LatencyHistogram();
  const serverPersistB = new LatencyHistogram();
  const scheduleLagHist = new LatencyHistogram();

  let failedA = 0, failedB = 0;
  let rateLimitedA = 0, rateLimitedB = 0;
  let dupResponses = 0;
  let missedScheduledPackets = 0;

  const activeInflight = new Set();
  const intervalStats = [];
  const storageStart = queryStorageAndLagSnapshot();
  const startedAt = Date.now();
  let lastReconciledChunk = -1;

  const ensureMap = (parent, idx, ctor) => {
    let v = parent.get(idx);
    if (!v) {
      v = new ctor();
      parent.set(idx, v);
    }
    return v;
  };

  const reconcileAndEvictChunk = async chunkIdx => {
    const seqStart = chunkIdx * CHUNK_SEQ_SIZE;
    const seqEnd = Math.min(DURATION_SEC, (chunkIdx + 1) * CHUNK_SEQ_SIZE);
    const expectedA = (acceptedChunksA.get(chunkIdx) || new Map()).size;
    const expectedB = (acceptedChunksB.get(chunkIdx) || new Map()).size;

    // Wait briefly for outbox -> Kafka -> WS drain of this closed chunk
    for (let i = 0; i < 30; i++) {
      if (wsA.getChunkCount(chunkIdx) >= expectedA && wsB.getChunkCount(chunkIdx) >= expectedB) break;
      await sleep(300);
    }

    const wsDataA = wsA.takeChunk(chunkIdx);
    const wsDataB = wsB.takeChunk(chunkIdx);

    const resA = await reconcileChunk({
      tenantId: userA.tenantId,
      bootId,
      seqStart,
      seqEnd,
      pageSize: PAGE_SIZE,
      nominalKeys: nominalChunksA.get(chunkIdx) || new Set(),
      acceptedByBizKey: acceptedChunksA.get(chunkIdx) || new Map(),
      wsSeenEventIds: wsDataA.seen,
      wsDuplicateFrames: wsDataA.dups,
      fetchTablePages: fetchPgTablePages,
      mismatchLog,
    });
    const resB = await reconcileChunk({
      tenantId: userB.tenantId,
      bootId,
      seqStart,
      seqEnd,
      pageSize: PAGE_SIZE,
      nominalKeys: nominalChunksB.get(chunkIdx) || new Set(),
      acceptedByBizKey: acceptedChunksB.get(chunkIdx) || new Map(),
      wsSeenEventIds: wsDataB.seen,
      wsDuplicateFrames: wsDataB.dups,
      fetchTablePages: fetchPgTablePages,
      mismatchLog,
    });

    mergeChunkIntoTotals(totalsA, resA);
    mergeChunkIntoTotals(totalsB, resB);

    // Immediately evict reconciled chunk data from RAM!
    nominalChunksA.delete(chunkIdx);
    nominalChunksB.delete(chunkIdx);
    acceptedChunksA.delete(chunkIdx);
    acceptedChunksB.delete(chunkIdx);
    lastReconciledChunk = chunkIdx;

    const snap = queryStorageAndLagSnapshot();
    const statEntry = {
      chunkIdx,
      seqRange: [seqStart, seqEnd],
      elapsedSec: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
      acceptedInChunk: resA.accepted + resB.accepted,
      heapUsedMb: Number((process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(2)),
      outboxPending: snap?.outboxPending ?? null,
      dbBytes: snap?.dbBytes ?? null,
      streamCheckpoints: snap?.streamCheckpoints ?? null,
      chunkMismatches:
        resA.raw.missingIds + resB.raw.missingIds + resA.ws.missingIds + resB.ws.missingIds +
        resA.outbox.missingIds + resB.outbox.missingIds,
    };
    intervalStats.push(statEntry);
    saveCheckpointMarker(CHECKPOINT_FILE, {
      bootId,
      reconciledThroughChunk: chunkIdx,
      reconciledThroughSeq: seqEnd - 1,
      totalsA,
      totalsB,
      intervalStats,
      mismatchLog: mismatchLog.toJSON(),
      updatedAt: new Date().toISOString(),
    });
  };

  // True monotonic 1 Hz scheduler — constant RAM across arbitrary run duration!
  let pendingChunkReconcile = Promise.resolve();
  for (let sec = 0; sec < DURATION_SEC; sec++) {
    const targetMs = startedAt + sec * 1000;
    const nowBefore = Date.now();
    if (nowBefore < targetMs) await sleep(targetMs - nowBefore);
    const actualTickStart = Date.now();
    scheduleLagHist.record(Math.max(0, actualTickStart - targetMs));

    const chunkIdx = Math.floor(sec / CHUNK_SEQ_SIZE);
    const nomA = ensureMap(nominalChunksA, chunkIdx, Set);
    const nomB = ensureMap(nominalChunksB, chunkIdx, Set);
    const accA = ensureMap(acceptedChunksA, chunkIdx, Map);
    const accB = ensureMap(acceptedChunksB, chunkIdx, Map);

    const measuredAt = new Date().toISOString();
    for (const dev of allDevices) {
      const bizKey = `${dev.deviceId}|${sec}`;
      if (dev.owner === "A") nomA.add(bizKey);
      else nomB.add(bizKey);

      let moisture = dev.owner === "A" ? 30.0 : 70.0;
      const metrics = { moisture };
      if (dev.deviceId === alertProbeDeviceId) {
        // Encode unique decimal on Tenant B probe so headless Chrome DOM observer detects exact tick render!
        moisture = Number((70 + ((sec % 99) + 1) / 100).toFixed(2));
        metrics.moisture = moisture;
        if (domObserver) domObserver.registerProbeSample(moisture.toFixed(2), Date.now());
        if (sec >= 2 && sec <= 4) {
          metrics.rain = 35.0;
          metrics.wind = 18.0;
          if (sec === 4) alert3rdSampleSentAtMs = Date.now();
        }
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
              accA.set(bizKey, srvId);
              clientRttA.record(dt);
              serverPersistA.record(srvMs);
            } else {
              accB.set(bizKey, srvId);
              clientRttB.record(dt);
              serverPersistB.record(srvMs);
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
      activeInflight.add(p);
      p.finally(() => activeInflight.delete(p));
    }

    // Reconcile & evict chunk (chunkIdx - 1) once we are 5s into the next chunk so RAM stays O(1)!
    if (chunkIdx > lastReconciledChunk + 1 && sec % CHUNK_SEQ_SIZE === 5) {
      const chunkToClose = lastReconciledChunk + 1;
      pendingChunkReconcile = pendingChunkReconcile.then(() => reconcileAndEvictChunk(chunkToClose));
    }
  }

  // Drain all remaining in-flight HTTP requests and reconcile any remaining chunks
  while (activeInflight.size > 0) {
    await Promise.all(Array.from(activeInflight));
  }
  const totalRunMs = Date.now() - startedAt;
  await pendingChunkReconcile;

  const totalChunks = Math.ceil(DURATION_SEC / CHUNK_SEQ_SIZE);
  for (let c = lastReconciledChunk + 1; c < totalChunks; c++) {
    await reconcileAndEvictChunk(c);
  }

  const metricsResp = (await api("/api/v2/metrics", { cookie: userA.cookie })).json;
  const storageEnd = queryStorageAndLagSnapshot();
  const domSummary = domObserver ? domObserver.getHistogram().summary() : null;
  if (domObserver) await domObserver.close();

  const extraWsLeaks = extraWsClients.reduce((s, c) => s + c.getLeaks(), 0);
  const extraWsFrames = extraWsClients.reduce((s, c) => s + c.getFrames(), 0);
  wsA.ws.close();
  wsB.ws.close();
  for (const c of extraWsClients) c.ws.close();

  const stormArrival = wsB.alertArrivals.find(
    a => a.device_id === alertProbeDeviceId && a.signal_type === "STORM" && a.action === "OPEN",
  );
  const alertConfirmToWsMs =
    stormArrival && alert3rdSampleSentAtMs ? Math.max(0, stormArrival.now - alert3rdSampleSentAtMs) : null;

  const totalAccepted = totalsA.accepted + totalsB.accepted;
  const actualPacketsPerSec = Number((totalAccepted / Math.max(0.001, totalRunMs / 1000)).toFixed(2));
  const isTls = API_ROOT.startsWith("https://") && WS_URL.startsWith("wss://");
  const totalLeaks = wsA.getLeaks() + wsB.getLeaks() + extraWsLeaks;

  const completenessPass =
    totalLeaks === 0 &&
    totalsA.serverEventIdCollisions + totalsB.serverEventIdCollisions === 0 &&
    failedA + failedB === 0 &&
    totalsA.unacceptedNominalCount + totalsB.unacceptedNominalCount === 0 &&
    totalsA.missingInReceiptsCount + totalsB.missingInReceiptsCount +
      totalsA.extraInReceiptsCount + totalsB.extraInReceiptsCount +
      totalsA.dupInReceiptsCount + totalsB.dupInReceiptsCount === 0 &&
    totalsA.missingInPgCount + totalsB.missingInPgCount +
      totalsA.extraInPgCount + totalsB.extraInPgCount +
      totalsA.dupInPgCount + totalsB.dupInPgCount === 0 &&
    totalsA.missingInOutboxCount + totalsB.missingInOutboxCount +
      totalsA.extraInOutboxCount + totalsB.extraInOutboxCount +
      totalsA.dupInOutboxCount + totalsB.dupInOutboxCount === 0 &&
    totalsA.missingInWsCount + totalsB.missingInWsCount +
      totalsA.extraInWsCount + totalsB.extraInWsCount === 0;

  const schedSum = scheduleLagHist.summary();
  const srvSumA = serverPersistA.summary();
  const srvSumB = serverPersistB.summary();
  const rttSumA = clientRttA.summary();
  const rttSumB = clientRttB.summary();
  const wsSumA = wsA.latencyHist.summary();
  const wsSumB = wsB.latencyHist.summary();

  const scheduleLagPass = schedSum.p95 <= 250;
  const serverPersistLatencyPass = srvSumA.p95 <= 500 && srvSumB.p95 <= 500;
  const wsDeliveryLatencyPass = wsSumA.p95 <= 2000 && wsSumB.p95 <= 2000 && wsSumA.p99 <= 5000 && wsSumB.p99 <= 5000;
  const browserDomLatencyPass =
    !MEASURE_DOM || (domSummary !== null && domSummary.count > 0 && domSummary.p95 <= 2000 && domSummary.p99 <= 5000);
  const alertLatencyPass = alertConfirmToWsMs !== null && alertConfirmToWsMs <= 2000;

  const dbDeltaBytes =
    storageStart && storageEnd ? Math.max(0, Number(storageEnd.dbBytes) - Number(storageStart.dbBytes)) : null;
  const dbGrowthMbPerMin =
    dbDeltaBytes !== null ? Number(((dbDeltaBytes / (1024 * 1024)) / Math.max(0.01, totalRunMs / 60000)).toFixed(3)) : null;
  const projectedDbGrowthMbPerHour = dbGrowthMbPerMin !== null ? Number((dbGrowthMbPerMin * 60).toFixed(2)) : null;

  const report = {
    seed: SEED,
    bootId,
    orderMode: ORDER_MODE,
    transportMode: isTls ? "https_wss_tls" : "http_ws_loopback_NOT_TLS",
    reconcilerMode: "paginated_keyset_chunked_constant_ram",
    chunkSeqSize: CHUNK_SEQ_SIZE,
    reconcilePageSize: PAGE_SIZE,
    devicesTotal: DEVICE_COUNT,
    devicesA: countA,
    devicesB: countB,
    durationSec: DURATION_SEC,
    totalWallMs: totalRunMs,
    sessionsObserved: {
      concurrentWsSubscribers: 2 + extraWsClients.length,
      extraWsFramesReceived: extraWsFrames,
      realChromeBrowserPages: domObserver ? 1 : 0,
    },
    monotonicScheduler: {
      nominalPacketsPerSec: DEVICE_COUNT,
      actualPacketsPerSec,
      missedScheduledPackets,
      scheduleLagMs: schedSum,
    },
    serverEventIdCollisions: totalsA.serverEventIdCollisions + totalsB.serverEventIdCollisions,
    reconciliation: {
      tenantA: { ...totalsA, rateLimited: rateLimitedA, failed: failedA },
      tenantB: { ...totalsB, rateLimited: rateLimitedB, failed: failedB },
    },
    mismatchLog: mismatchLog.toJSON(),
    httpDuplicateResponses: dupResponses,
    completenessPgPct: Number((((totalsA.persistedInPg + totalsB.persistedInPg) / Math.max(1, totalAccepted)) * 100).toFixed(2)),
    completenessWsPct: Number((((totalsA.wsDeliveredUnique + totalsB.wsDeliveredUnique) / Math.max(1, totalAccepted)) * 100).toFixed(2)),
    crossTenantLeaks: totalLeaks,
    clientHttpRttMs: { tenantA: rttSumA, tenantB: rttSumB },
    serverPersistMs: { tenantA: srvSumA, tenantB: srvSumB },
    wsEndToEndLatencyMs: { tenantA: wsSumA, tenantB: wsSumB },
    browserDomLatencyMs: domSummary,
    alertConfirmToWsMs,
    storageAndBacklog: {
      dbDeltaBytes,
      dbGrowthMbPerMin,
      projectedDbGrowthMbPerHour,
      start: storageStart,
      end: storageEnd,
    },
    intervalStats,
    sloChecks: {
      completeness: { passed: completenessPass },
      scheduleLag: { passed: scheduleLagPass, targetP95Ms: 250, actualP95Ms: schedSum.p95 },
      serverPersistLatency: { passed: serverPersistLatencyPass, targetP95Ms: 500, actualA: srvSumA.p95, actualB: srvSumB.p95 },
      wsDeliveryLatency: {
        passed: wsDeliveryLatencyPass,
        targetP95Ms: 2000,
        targetP99Ms: 5000,
        actualP95A: wsSumA.p95,
        actualP95B: wsSumB.p95,
        actualP99A: wsSumA.p99,
        actualP99B: wsSumB.p99,
      },
      browserDomLatency: {
        measured: MEASURE_DOM,
        passed: browserDomLatencyPass,
        targetP95Ms: 2000,
        targetP99Ms: 5000,
        actual: domSummary,
      },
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
    throw new Error(`FAIL: Completeness or isolation check failed! mismatches=${JSON.stringify(mismatchLog.toJSON())}`);
  }
  if (
    STRICT_ACCEPTANCE &&
    (!scheduleLagPass || !serverPersistLatencyPass || !wsDeliveryLatencyPass || !browserDomLatencyPass || !alertLatencyPass)
  ) {
    throw new Error(`FAIL (STRICT_ACCEPTANCE): SLO missed! ${JSON.stringify(report.sloChecks)}`);
  }
}

run().catch(e => {
  console.error(e);
  process.exit(1);
});
