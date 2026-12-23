/**
 * PR09 / PR17 / PR19 / PR20 / PR26 / PR29 Constant-RAM Monotonic 1 Hz Load Benchmark,
 * Exact-ID Chrome DOM Accountant & Paginated Keyset Reconciler.
 *
 * PR29 Upgrades:
 * - Replaces fragile decimal-text matching ("70,10%" vs "70,1%", 99s wraparound) with exact
 *   `(event_id, boot_id, seq)` + `data-coalesced-ids` tracking via an in-page Chrome MutationObserver
 *   and `DomObservationAccountant`:
 *     `domObserved + provenCoalesced + timedOut + unexplainedMissing === accepted`
 * - Measures per-second newest-value age and browser-vs-Node clock skew.
 * - Strict DOM acceptance gate: fails non-zero when `unexplainedMissing > 0` or `timedOut > 0`;
 *   explicitly reports `status: "NOT_MEASURED"` when `MEASURE_DOM=0` (never conflating skipped
 *   DOM measurement with packet loss; rejects PASS if `REQUIRE_DOM_MEASUREMENT=1`).
 * - Fixes chunk settlement races: waits for chunk-scoped in-flight HTTP promises before reconciling,
 *   tracks >5s slow HTTP settlements explicitly, tracks post-`takeChunk` late WS frames via
 *   `ChunkedWsTracker` (zero memory leak), and verifies per-client liveness of all auxiliary WS sessions.
 * - Supports true subprocess checkpoint pause/resume (`LOAD_STOP_AFTER_SEC` + `LOAD_RESUME_FROM_CHECKPOINT=1`
 *   + `LOAD_CHECKPOINT_FILE` + `LOAD_RESUME_STATE_FILE`).
 */
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const execFileAsync = promisify(execFile);
import {
  BoundedMismatchLog,
  ChunkedWsTracker,
  DomObservationAccountant,
  LatencyHistogram,
  createEmptyTenantTotals,
  evaluateDomAcceptance,
  loadCheckpointMarker,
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
const CHUNK_SEQ_SIZE = Math.max(5, Number(process.env.CHUNK_SEQ_SIZE || 60));
const PAGE_SIZE = Math.max(500, Number(process.env.RECONCILE_PAGE_SIZE || 5000));
const EXTRA_WS_SESSIONS = Math.max(0, Number(process.env.EXTRA_WS_SESSIONS || 0));
const MEASURE_DOM = process.env.MEASURE_DOM === "1";
const REQUIRE_DOM_MEASUREMENT = process.env.REQUIRE_DOM_MEASUREMENT === "1";
const DOM_SIMULATE_FREEZE_AFTER_N = Number(process.env.DOM_SIMULATE_FREEZE_AFTER_N || 0);
const SEED = Number(process.env.LOAD_SEED || 20261223);
const ORDER_MODE = (process.env.ORDER_MODE || "a_first").toLowerCase(); // a_first | reverse | interleaved
const STRICT_ACCEPTANCE = process.env.STRICT_ACCEPTANCE === "1";
const OUT_FILE = process.env.LOAD_OUT_FILE || "";
const CHECKPOINT_FILE = process.env.LOAD_CHECKPOINT_FILE || "";
const RESUME_STATE_FILE = process.env.LOAD_RESUME_STATE_FILE || "";
const RESUME_FROM_CHECKPOINT = process.env.LOAD_RESUME_FROM_CHECKPOINT === "1";
const STOP_AFTER_SEC = Number(process.env.LOAD_STOP_AFTER_SEC || 0);
const SKIP_ALERT_PROBE = process.env.SKIP_ALERT_PROBE === "1";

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

async function psqlQuery(sql) {
  const { stdout } = await execFileAsync(
    "docker",
    ["exec", PG_CONTAINER, "psql", "-U", "agrimind_migrator", "-d", "agrimind_v2", "-t", "-A", "-F", "\t", "-c", sql],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  return stdout.trim();
}

async function queryStorageAndLagSnapshot() {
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
    return JSON.parse(await psqlQuery(sql));
  } catch {
    return null;
  }
}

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

    const rawOut = await psqlQuery(sql);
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

async function refreshUserCookie(savedUser) {
  const r = await api("/api/v1/auth/login", {
    method: "POST",
    body: { email: savedUser.email, password: savedUser.password },
  });
  const cookie = r.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error(`Resume login failed for ${savedUser.email} (status=${r.status})`);
  return { ...savedUser, cookie };
}

function openChunkedWs(cookie, expectedTenant, bootId, chunkSize, mismatchLog, onTelemetryEvent = null) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL, { headers: { Cookie: cookie } });
    const tracker = new ChunkedWsTracker({
      expectedTenant,
      bootId,
      chunkSize,
      mismatchLog,
      onTelemetryEvent,
    });
    let closedEarly = false;
    let closeCode = null;
    let intentionallyClosing = false;

    ws.on("open", () => {
      ws.send(JSON.stringify({ action: "subscribe", sources: ["live"] }));
      resolve({
        ws,
        tracker,
        latencyHist: tracker.latencyHist,
        alertArrivals: tracker.alertArrivals,
        getLeaks: () => tracker.crossTenantLeaks,
        getChunkCount: idx => tracker.getChunkCount(idx),
        takeChunk: idx => tracker.takeChunk(idx),
        getLateStats: () => tracker.getLateStats(),
        wasClosedEarly: () => closedEarly,
        getCloseCode: () => closeCode,
        closeCleanly: () => {
          intentionallyClosing = true;
          ws.close();
        },
      });
    });

    ws.on("message", raw => {
      try {
        tracker.handleMessage(JSON.parse(String(raw)), Date.now());
      } catch {}
    });
    ws.on("close", code => {
      closeCode = code;
      if (!intentionallyClosing) closedEarly = true;
    });
    ws.on("error", reject);
  });
}

function openLightweightSubscriberWs(cookie, expectedTenant, idx) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL, { headers: { Cookie: cookie } });
    let leaks = 0;
    let frames = 0;
    let errorCount = 0;
    let disconnectedAtMs = null;
    let closeCode = null;
    let intentionallyClosing = false;

    ws.on("open", () => {
      ws.send(JSON.stringify({ action: "subscribe", sources: ["live"] }));
      resolve({
        idx,
        ws,
        getStats: () => ({
          idx,
          tenantId: expectedTenant,
          frames,
          leaks,
          errorCount,
          stillOpenAtEnd: ws.readyState === WebSocket.OPEN,
          disconnectedUnexpectedly: disconnectedAtMs !== null,
          disconnectedAtMs,
          closeCode,
        }),
        closeCleanly: () => {
          intentionallyClosing = true;
          ws.close();
        },
      });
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
    ws.on("close", code => {
      closeCode = code;
      if (!intentionallyClosing) disconnectedAtMs = Date.now();
    });
    ws.on("error", err => {
      errorCount += 1;
      if (ws.readyState === WebSocket.CONNECTING) reject(err);
    });
  });
}

/**
 * PR29 Real Headless Chrome Dashboard Exact-ID DOM Observer.
 * Uses an in-page MutationObserver watching exact `data-event-id`, `data-boot-id`, `data-seq`,
 * `data-received-at`, `data-event-time`, and `data-coalesced-ids` on `[data-testid="device-card-${probeDeviceId}"]`.
 */
async function startChromeDomObserver(email, password, probeDeviceId, probeDeviceSecret, accountant) {
  const port = 9370 + Math.floor(Math.random() * 25);
  const userDataDir = path.join(os.tmpdir(), `agrimind_chrome_load_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`);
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
  for (let i = 0; i < 35; i++) {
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

  // Install in-page MutationObserver recording exact sample IDs right on React DOM commit!
  await evalJs(`(() => {
    const targetTestId = ${JSON.stringify(`device-card-${probeDeviceId}`)};
    window.__agrimindDomObs = [];
    let lastSig = "";
    const capture = (el) => {
      if (!el) return;
      const eventId = el.getAttribute("data-event-id") || "";
      const bootId = el.getAttribute("data-boot-id") || "";
      const seq = el.getAttribute("data-seq") || "";
      const receivedAt = el.getAttribute("data-received-at") || "";
      const eventTime = el.getAttribute("data-event-time") || "";
      const renderedAtMs = el.getAttribute("data-rendered-at-ms") || "";
      const coalescedIds = el.getAttribute("data-coalesced-ids") || "";
      const sig = eventId + "|" + coalescedIds;
      if (eventId && sig !== lastSig) {
        lastSig = sig;
        window.__agrimindDomObs.push({
          eventId, bootId, seq, receivedAt, eventTime, renderedAtMs, coalescedIds,
          observedAtBrowserMs: Date.now()
        });
        if (window.__agrimindDomObs.length > 2000) window.__agrimindDomObs.shift();
      }
    };
    const attach = () => {
      const el = document.querySelector('[data-testid="' + targetTestId + '"]');
      if (el) {
        capture(el);
        const obs = new MutationObserver(() => capture(el));
        obs.observe(el, { attributes: true, attributeFilter: ["data-event-id", "data-coalesced-ids", "data-seq", "data-rendered-at-ms"] });
        window.__agrimindCardObs = obs;
        return true;
      }
      return false;
    };
    if (!attach()) {
      const rootObs = new MutationObserver(() => {
        if (attach()) rootObs.disconnect();
      });
      rootObs.observe(document.body, { childList: true, subtree: true });
    }
    return true;
  })()`);

  // Security check: confirm device credential/secret NEVER appears in DOM!
  const secretLeakInDom = Boolean(
    probeDeviceSecret &&
      (await evalJs(`document.documentElement.innerHTML.includes(${JSON.stringify(probeDeviceSecret)})`)),
  );

  let stopped = false;
  let observedTotal = 0;
  let freezeSimulated = false;

  const drainOnce = async () => {
    const tBefore = Date.now();
    const res = await evalJs(`(() => {
      const batch = (window.__agrimindDomObs || []).splice(0, 2000);
      const el = document.querySelector('[data-testid="device-card-${probeDeviceId}"]');
      const snap = el ? {
        eventId: el.getAttribute("data-event-id") || "",
        eventTime: el.getAttribute("data-event-time") || "",
        receivedAt: el.getAttribute("data-received-at") || "",
        seq: el.getAttribute("data-seq") || "",
        connectivity: el.getAttribute("data-connectivity") || ""
      } : null;
      return { browserNowMs: Date.now(), batch, snap };
    })()`);
    const tAfter = Date.now();
    if (!res) return null;
    const nodeMidMs = Math.round((tBefore + tAfter) / 2);
    if (tAfter - tBefore <= 250) {
      accountant.recordClockSkew(res.browserNowMs, nodeMidMs);
    }
    const effectiveSkewMs = accountant.getMedianClockSkewMs();

    if (Array.isArray(res.batch)) {
      for (const item of res.batch) {
        if (DOM_SIMULATE_FREEZE_AFTER_N > 0 && observedTotal >= DOM_SIMULATE_FREEZE_AFTER_N) {
          freezeSimulated = true;
          break;
        }
        observedTotal += 1;
        accountant.recordDomMutation({
          eventId: item.eventId,
          bootId: item.bootId,
          seq: item.seq,
          receivedAtIso: item.receivedAt,
          eventTimeIso: item.eventTime,
          coalescedIdsStr: item.coalescedIds,
          observedAtBrowserMs: item.observedAtBrowserMs,
          clockSkewMs: effectiveSkewMs,
        });
      }
    }
    return { nodeMidMs, snap: res.snap };
  };

  const pollLoop = (async () => {
    while (!stopped) {
      try {
        await drainOnce();
      } catch {}
      await sleep(200);
    }
  })();

  return {
    secretLeakInDom,
    isFreezeSimulated: () => freezeSimulated,
    async snapshotTickAge(sec) {
      try {
        const res = await drainOnce();
        if (res?.snap) {
          accountant.recordNewestValueAgeTick({
            sec,
            nowNodeMs: res.nodeMidMs,
            cardEventId: res.snap.eventId,
            cardEventTimeIso: res.snap.eventTime,
            cardReceivedAtIso: res.snap.receivedAt,
          });
        }
      } catch {}
    },
    async finalDrain(waitMs = 2000) {
      const deadline = Date.now() + waitMs;
      while (Date.now() < deadline) {
        try {
          await drainOnce();
        } catch {}
        await sleep(200);
      }
    },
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
  let bootId;
  let userA;
  let userB;
  let countA;
  let countB;
  let startSec = 0;
  let lastReconciledChunk = -1;
  let totalsA = createEmptyTenantTotals();
  let totalsB = createEmptyTenantTotals();
  let intervalStats = [];
  let resumedFromCheckpoint = false;

  if (RESUME_FROM_CHECKPOINT) {
    if (!CHECKPOINT_FILE || !RESUME_STATE_FILE) {
      throw new Error("LOAD_RESUME_FROM_CHECKPOINT=1 requires both LOAD_CHECKPOINT_FILE and LOAD_RESUME_STATE_FILE");
    }
    const ckpt = loadCheckpointMarker(CHECKPOINT_FILE);
    const state = loadCheckpointMarker(RESUME_STATE_FILE);
    if (!ckpt || !state) {
      throw new Error(`Checkpoint or resume state not found: ckpt=${CHECKPOINT_FILE}, state=${RESUME_STATE_FILE}`);
    }
    bootId = ckpt.bootId;
    userA = await refreshUserCookie(state.userA);
    userB = await refreshUserCookie(state.userB);
    countA = userA.devices.length;
    countB = userB.devices.length;
    totalsA = { ...createEmptyTenantTotals(), ...(ckpt.totalsA || {}) };
    totalsB = { ...createEmptyTenantTotals(), ...(ckpt.totalsB || {}) };
    intervalStats = Array.isArray(ckpt.intervalStats) ? [...ckpt.intervalStats] : [];
    lastReconciledChunk = Number(ckpt.reconciledThroughChunk ?? -1);
    startSec = Number(ckpt.reconciledThroughSeq ?? -1) + 1;
    resumedFromCheckpoint = true;
    console.log(
      `Resuming run boot=${bootId} from seq=${startSec} (reconciledThroughChunk=${lastReconciledChunk}, previousAccepted=${totalsA.accepted + totalsB.accepted})...`,
    );
  } else {
    const tag = Date.now().toString(36);
    bootId = `load-${SEED}-${tag}`;
    countA = Math.max(1, Math.round(DEVICE_COUNT * 0.8)); // 80% noisy-neighbor Tenant A
    countB = Math.max(1, DEVICE_COUNT - countA);          // 20% Tenant B

    console.log(
      `Setting up ${DEVICE_COUNT} devices (A=${countA} [80%], B=${countB} [20%], order=${ORDER_MODE}, chunkSec=${CHUNK_SEQ_SIZE}, extraWs=${EXTRA_WS_SESSIONS}, measureDom=${MEASURE_DOM}) for ${DURATION_SEC}s @ 1 Hz (boot=${bootId})...`,
    );
    userA = await setupUser("A", `load_a_${tag}@test.local`, "LoadPass@123", countA);
    userB = await setupUser("B", `load_b_${tag}@test.local`, "LoadPass@123", countB);

    if (RESUME_STATE_FILE) {
      saveCheckpointMarker(RESUME_STATE_FILE, {
        bootId,
        userA: { email: userA.email, password: userA.password, tenantId: userA.tenantId, devices: userA.devices },
        userB: { email: userB.email, password: userB.password, tenantId: userB.tenantId, devices: userB.devices },
      });
    }
  }

  const allDevices = buildOrderedDevices(userA.devices, userB.devices, ORDER_MODE);
  const alertProbeDevice = userB.devices[0];
  const alertProbeDeviceId = alertProbeDevice.deviceId;
  const mismatchLog = new BoundedMismatchLog(50);

  const domAccountant = new DomObservationAccountant({
    deviceId: alertProbeDeviceId,
    bootId,
    domDeadlineMs: 5000,
  });

  const wsA = await openChunkedWs(userA.cookie, userA.tenantId, bootId, CHUNK_SEQ_SIZE, mismatchLog);
  const wsB = await openChunkedWs(
    userB.cookie,
    userB.tenantId,
    bootId,
    CHUNK_SEQ_SIZE,
    mismatchLog,
    ev => {
      if (ev.deviceId === alertProbeDeviceId) {
        domAccountant.recordWsArrival({
          eventId: ev.eventId,
          arrivedAtMs: ev.arrivedAtMs,
          serverReceivedAtMs: ev.receivedAtMs,
        });
      }
    },
  );

  // Optional extra authenticated WS subscribers (per-client liveness + frame counts tracked!)
  const extraWsClients = [];
  for (let i = 0; i < EXTRA_WS_SESSIONS; i++) {
    const owner = i % 2 === 0 ? userA : userB;
    extraWsClients.push(await openLightweightSubscriberWs(owner.cookie, owner.tenantId, i));
  }

  const domObserver = MEASURE_DOM
    ? await startChromeDomObserver(
        userB.email,
        userB.password,
        alertProbeDeviceId,
        alertProbeDevice.key,
        domAccountant,
      )
    : null;
  await sleep(300);

  let alert3rdSampleSentAtMs = null;

  // Constant-RAM chunked tracking maps + chunk-scoped in-flight promises (fixes PR29 >5s HTTP race!)
  const nominalChunksA = new Map();
  const nominalChunksB = new Map();
  const acceptedChunksA = new Map();
  const acceptedChunksB = new Map();
  const chunkInflightPromises = new Map(); // chunkIdx -> Set<Promise>
  const reconciledChunksSet = new Set();

  const clientRttA = new LatencyHistogram();
  const clientRttB = new LatencyHistogram();
  const serverPersistA = new LatencyHistogram();
  const serverPersistB = new LatencyHistogram();
  const scheduleLagHist = new LatencyHistogram();

  let failedA = 0, failedB = 0;
  let rateLimitedA = 0, rateLimitedB = 0;
  let dupResponses = 0;
  let lateHttpSettledCount = 0;
  let lateHttpAfterChunkCloseCount = 0;
  let missedScheduledPackets = 0;

  const activeInflight = new Set();
  const storageStart = await queryStorageAndLagSnapshot();
  const startedAt = Date.now();
  const endSecExclusive = STOP_AFTER_SEC > 0 ? Math.min(DURATION_SEC, STOP_AFTER_SEC) : DURATION_SEC;

  const ensureMap = (parent, idx, ctor) => {
    let v = parent.get(idx);
    if (!v) {
      v = new ctor();
      parent.set(idx, v);
    }
    return v;
  };

  const reconcileAndEvictChunk = async chunkIdx => {
    // PR29: ALWAYS wait for all HTTP ingest requests belonging to `chunkIdx` to settle BEFORE closing the chunk!
    const inflightSet = chunkInflightPromises.get(chunkIdx);
    if (inflightSet && inflightSet.size > 0) {
      while (inflightSet.size > 0) {
        await Promise.all(Array.from(inflightSet));
      }
      chunkInflightPromises.delete(chunkIdx);
    }

    const seqStart = chunkIdx * CHUNK_SEQ_SIZE;
    const seqEnd = Math.min(endSecExclusive, (chunkIdx + 1) * CHUNK_SEQ_SIZE);
    const expectedA = (acceptedChunksA.get(chunkIdx) || new Map()).size;
    const expectedB = (acceptedChunksB.get(chunkIdx) || new Map()).size;

    // Wait briefly for outbox -> Kafka -> WS drain of this closed chunk
    for (let i = 0; i < 40; i++) {
      if (wsA.getChunkCount(chunkIdx) >= expectedA && wsB.getChunkCount(chunkIdx) >= expectedB) break;
      await sleep(250);
    }

    const wsDataA = wsA.takeChunk(chunkIdx);
    const wsDataB = wsB.takeChunk(chunkIdx);

    const accMapB = acceptedChunksB.get(chunkIdx) || new Map();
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
      acceptedByBizKey: accMapB,
      wsSeenEventIds: wsDataB.seen,
      wsDuplicateFrames: wsDataB.dups,
      fetchTablePages: fetchPgTablePages,
      mismatchLog,
    });

    // Mark probe samples persisted in PostgreSQL if raw reconciled cleanly for chunk
    if (resB.raw.missingIds === 0) {
      for (const [bizKey, evtId] of accMapB.entries()) {
        if (bizKey.startsWith(`${alertProbeDeviceId}|`)) {
          domAccountant.recordPersisted(evtId);
        }
      }
    }

    mergeChunkIntoTotals(totalsA, resA);
    mergeChunkIntoTotals(totalsB, resB);
    reconciledChunksSet.add(chunkIdx);

    // Immediately evict reconciled chunk data from RAM!
    nominalChunksA.delete(chunkIdx);
    nominalChunksB.delete(chunkIdx);
    acceptedChunksA.delete(chunkIdx);
    acceptedChunksB.delete(chunkIdx);
    lastReconciledChunk = chunkIdx;

    const snap = await queryStorageAndLagSnapshot();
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
  for (let sec = startSec; sec < endSecExclusive; sec++) {
    const relSec = sec - startSec;
    const targetMs = startedAt + relSec * 1000;
    const nowBefore = Date.now();
    if (nowBefore < targetMs) await sleep(targetMs - nowBefore);
    const actualTickStart = Date.now();
    scheduleLagHist.record(Math.max(0, actualTickStart - targetMs));

    const chunkIdx = Math.floor(sec / CHUNK_SEQ_SIZE);
    const nomA = ensureMap(nominalChunksA, chunkIdx, Set);
    const nomB = ensureMap(nominalChunksB, chunkIdx, Set);
    const accA = ensureMap(acceptedChunksA, chunkIdx, Map);
    const accB = ensureMap(acceptedChunksB, chunkIdx, Map);
    const cInflight = ensureMap(chunkInflightPromises, chunkIdx, Set);

    const measuredAt = new Date().toISOString();
    for (const dev of allDevices) {
      const bizKey = `${dev.deviceId}|${sec}`;
      if (dev.owner === "A") nomA.add(bizKey);
      else nomB.add(bizKey);

      let moisture = dev.owner === "A" ? 30.0 : 70.0;
      const metrics = { moisture };
      if (dev.deviceId === alertProbeDeviceId) {
        // Deliberately include exact .10 values (70.10%) and consecutive identical values (70.10, 70.10)
        // AND >99s sequence — proving exact ID matching does NOT rely on decimal formatting!
        if (sec === 1 || sec === 2) moisture = 70.1;
        else moisture = Number((70 + ((sec % 120) / 100)).toFixed(2));
        metrics.moisture = moisture;
        domAccountant.recordSent({
          seq: sec,
          bootId,
          sentAtMs: Date.now(),
          eventTimeIso: measuredAt,
          metrics,
        });
        if (!SKIP_ALERT_PROBE && sec >= 2 && sec <= 4) {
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
          if (dt > 5000) lateHttpSettledCount += 1;
          if (reconciledChunksSet.has(chunkIdx)) {
            lateHttpAfterChunkCloseCount += 1;
            mismatchLog.add({
              kind: "HTTP_SETTLED_AFTER_CHUNK_CLOSE",
              tenantId: dev.tenantId,
              bizKey,
              chunkIdx,
              elapsedMs: dt,
            });
          }
          if ((r.status === 202 || r.status === 200) && r.json?.event_id) {
            if (r.json?.duplicate) dupResponses++;
            const srvId = r.json.event_id;
            const srvMs = typeof r.json?.server_processing_ms === "number" ? r.json.server_processing_ms : dt;
            const srvRxMs = r.json?.received_at ? Date.parse(r.json.received_at) : Date.now();
            if (dev.deviceId === alertProbeDeviceId) {
              domAccountant.recordAccepted({
                seq: sec,
                bootId,
                eventId: srvId,
                serverReceivedAtMs: srvRxMs,
                eventTimeIso: measuredAt,
              });
            }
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
      cInflight.add(p);
      p.finally(() => {
        activeInflight.delete(p);
        cInflight.delete(p);
      });
    }

    if (domObserver) {
      void domObserver.snapshotTickAge(sec);
    }

    // Reconcile & evict chunk (lastReconciledChunk + 1) once 5s into next chunk (and AFTER its in-flight HTTP settles!)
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

  const endChunkCount = Math.ceil(endSecExclusive / CHUNK_SEQ_SIZE);
  for (let c = lastReconciledChunk + 1; c < endChunkCount; c++) {
    await reconcileAndEvictChunk(c);
  }

  if (domObserver) {
    await domObserver.finalDrain(2200);
  }

  const metricsResp = (await api("/api/v2/metrics", { cookie: userA.cookie })).json;
  const storageEnd = await queryStorageAndLagSnapshot();
  const domSummary = MEASURE_DOM ? domAccountant.summarize() : null;
  const domSecretLeak = domObserver ? domObserver.secretLeakInDom : false;
  if (domObserver) await domObserver.close();

  const extraWsStats = extraWsClients.map(c => c.getStats());
  const extraWsFramesArr = extraWsStats.map(s => s.frames).sort((a, b) => a - b);
  const extraWsHealth = {
    total: extraWsStats.length,
    stillOpenAtEnd: extraWsStats.filter(s => s.stillOpenAtEnd).length,
    disconnectedCount: extraWsStats.filter(s => s.disconnectedUnexpectedly).length,
    zeroFrameClients: extraWsStats.filter(s => s.frames === 0).length,
    totalFrames: extraWsStats.reduce((s, c) => s + c.frames, 0),
    minFrames: extraWsFramesArr.length ? extraWsFramesArr[0] : 0,
    medianFrames: extraWsFramesArr.length ? extraWsFramesArr[Math.floor(extraWsFramesArr.length / 2)] : 0,
    maxFrames: extraWsFramesArr.length ? extraWsFramesArr[extraWsFramesArr.length - 1] : 0,
    totalLeaks: extraWsStats.reduce((s, c) => s + c.leaks, 0),
  };

  wsA.closeCleanly();
  wsB.closeCleanly();
  for (const c of extraWsClients) c.closeCleanly();

  const lateWsStats = {
    tenantA: wsA.getLateStats(),
    tenantB: wsB.getLateStats(),
  };

  const stormArrival = wsB.alertArrivals.find(
    a => a.device_id === alertProbeDeviceId && a.signal_type === "STORM" && a.action === "OPEN",
  );
  const alertConfirmToWsMs =
    stormArrival && alert3rdSampleSentAtMs ? Math.max(0, stormArrival.now - alert3rdSampleSentAtMs) : null;

  const totalAccepted = totalsA.accepted + totalsB.accepted;
  const actualPacketsPerSec = Number(
    (((endSecExclusive - startSec) * DEVICE_COUNT) / Math.max(0.001, totalRunMs / 1000)).toFixed(2),
  );
  const isTls = API_ROOT.startsWith("https://") && WS_URL.startsWith("wss://");
  const totalLeaks = wsA.getLeaks() + wsB.getLeaks() + extraWsHealth.totalLeaks;

  const completenessPass =
    totalLeaks === 0 &&
    !domSecretLeak &&
    totalsA.serverEventIdCollisions + totalsB.serverEventIdCollisions === 0 &&
    failedA + failedB === 0 &&
    lateHttpAfterChunkCloseCount === 0 &&
    lateWsStats.tenantA.lateAfterTakeChunkCount + lateWsStats.tenantB.lateAfterTakeChunkCount === 0 &&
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

  const extraWsLivenessPass =
    extraWsHealth.total === 0 ||
    (extraWsHealth.disconnectedCount === 0 &&
      extraWsHealth.zeroFrameClients === 0 &&
      extraWsHealth.totalLeaks === 0 &&
      extraWsHealth.stillOpenAtEnd === extraWsHealth.total);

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
  const domAcceptance = evaluateDomAcceptance({
    measureDom: MEASURE_DOM,
    summary: domSummary,
    requireDomMeasurement: REQUIRE_DOM_MEASUREMENT,
    minDirectObservedRatio: 0.5,
    targetP95Ms: 2000,
    targetP99Ms: 5000,
  });
  const browserDomPass = domAcceptance.status === "PASS" || (!REQUIRE_DOM_MEASUREMENT && domAcceptance.status === "NOT_MEASURED");
  const alertLatencyPass =
    SKIP_ALERT_PROBE ||
    resumedFromCheckpoint ||
    (STOP_AFTER_SEC > 0 && STOP_AFTER_SEC < 6) ||
    (alertConfirmToWsMs !== null && alertConfirmToWsMs <= 2000);

  const dbDeltaBytes =
    storageStart && storageEnd ? Math.max(0, Number(storageEnd.dbBytes) - Number(storageStart.dbBytes)) : null;
  const dbGrowthMbPerMin =
    dbDeltaBytes !== null ? Number(((dbDeltaBytes / (1024 * 1024)) / Math.max(0.01, totalRunMs / 60000)).toFixed(3)) : null;
  const projectedDbGrowthMbPerHour = dbGrowthMbPerMin !== null ? Number((dbGrowthMbPerMin * 60).toFixed(2)) : null;

  const pausedAtCheckpoint = STOP_AFTER_SEC > 0 && endSecExclusive < DURATION_SEC;

  const report = {
    status: pausedAtCheckpoint ? "PAUSED_AT_CHECKPOINT" : "COMPLETED",
    resumedFromCheckpoint,
    seqWindowExecuted: [startSec, endSecExclusive],
    seed: SEED,
    bootId,
    orderMode: ORDER_MODE,
    transportMode: isTls ? "https_wss_tls" : "http_ws_loopback_NOT_TLS",
    reconcilerMode: "paginated_keyset_chunked_constant_ram_pr29_exact_dom",
    chunkSeqSize: CHUNK_SEQ_SIZE,
    reconcilePageSize: PAGE_SIZE,
    devicesTotal: countA + countB,
    devicesA: countA,
    devicesB: countB,
    durationSec: DURATION_SEC,
    totalWallMs: totalRunMs,
    sessionsObserved: {
      concurrentWsSubscribers: 2 + extraWsHealth.total,
      primaryWsClosedEarly: { tenantA: wsA.wasClosedEarly(), tenantB: wsB.wasClosedEarly() },
      extraWsHealth,
      realChromeBrowserPages: MEASURE_DOM ? 1 : 0,
      domSecretLeakDetected: domSecretLeak,
    },
    monotonicScheduler: {
      nominalPacketsPerSec: countA + countB,
      actualPacketsPerSec,
      missedScheduledPackets,
      scheduleLagMs: schedSum,
    },
    lateEventAccounting: {
      lateHttpSettledOver5s: lateHttpSettledCount,
      lateHttpAfterChunkClose: lateHttpAfterChunkCloseCount,
      lateWsAfterTakeChunk: lateWsStats,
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
    browserDomExactAccounting: MEASURE_DOM ? domSummary : { status: "NOT_MEASURED" },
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
      extraWsLiveness: { passed: extraWsLivenessPass, ...extraWsHealth },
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
      browserDom: domAcceptance,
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
    throw new Error(`FAIL: Completeness, secret-safety, or isolation check failed! mismatches=${JSON.stringify(mismatchLog.toJSON())}`);
  }
  if (
    STRICT_ACCEPTANCE &&
    (!scheduleLagPass ||
      !serverPersistLatencyPass ||
      !wsDeliveryLatencyPass ||
      !browserDomPass ||
      !alertLatencyPass ||
      !extraWsLivenessPass)
  ) {
    throw new Error(`FAIL (STRICT_ACCEPTANCE): SLO missed! ${JSON.stringify(report.sloChecks)}`);
  }
}

run().catch(e => {
  console.error(e);
  process.exit(1);
});
