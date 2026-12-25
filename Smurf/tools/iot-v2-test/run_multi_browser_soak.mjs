#!/usr/bin/env node
/**
 * PR31 Milestone 2 & 3 Real Isolated Multi-Browser Dashboard Soak & Resource Telemetry Runner.
 *
 * Unlike lightweight WebSocket subscriber counts, EVERY session in this runner is a REAL
 * isolated Chromium `BrowserContext` (separate cookie jar, storage, WebSocket, React tree,
 * and live DOM) loaded on the AgriMind v2 Dashboard (`/`), watching exact `data-event-id` /
 * `data-coalesced-ids` updates via an in-page `MutationObserver`.
 *
 * Features:
 * - Scales cleanly up to `BROWSER_SESSIONS=50` across pooled headless Chrome instances
 *   (`CONTEXTS_PER_CHROME`, default 10), or any lower count safe for host RAM.
 * - Mandatory disk-space guard (`MIN_FREE_DISK_GB`, default 8 GB on C:) BEFORE start and
 *   at every interval so long runs abort safely before disk exhaustion (auto-purge stays OFF!).
 * - Real mid-run browser network disconnect/reconnect test (`DISCONNECT_TEST_COUNT`, default 2)
 *   verifying exact-ID catch-up after `Network.emulateNetworkConditions(offline=true -> false)`.
 * - Separate telemetry for:
 *     (a) server containers (`docker stats --no-stream`),
 *     (b) load-generator + Chrome host RAM/CPU,
 *     (c) PostgreSQL DB growth (MB/min, projected MB/hr, projected 8-hr GiB) & stream lag,
 *     (d) per-browser-session exact-ID DOM accounting & zero cross-tenant DOM leaks.
 * - Full paginated business-key reconciliation (receipts, raw, outbox, WS) for Tenant A & B.
 */
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import {
  BoundedMismatchLog,
  ChunkedWsTracker,
  DomObservationAccountant,
  LatencyHistogram,
  createEmptyTenantTotals,
  evaluateMultiBrowserSoakAcceptance,
  mergeChunkIntoTotals,
  reconcileChunk,
  saveCheckpointMarker,
} from "./load_reconciler_lib.mjs";

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const WebSocket = require("../../services/web-backend/node_modules/ws");

const API_ROOT = process.env.V2_API_ROOT || "http://127.0.0.1:18000";
const WEB_ROOT = process.env.V2_WEB_URL || "http://localhost:13000";
const WS_URL = process.env.V2_WS_URL || "ws://127.0.0.1:18000/ws";
const PG_CONTAINER = process.env.V2_PG_CONTAINER || "agrimind_v2_test-postgres-v2-1";

const DEVICE_COUNT = Number(process.env.LOAD_DEVICES || 100);
const DURATION_SEC = Number(process.env.SOAK_DURATION_SEC || 120);
const BROWSER_SESSIONS = Math.max(0, Number(process.env.BROWSER_SESSIONS ?? 10));
const CONTEXTS_PER_CHROME = Math.max(1, Number(process.env.CONTEXTS_PER_CHROME || 10));
const DISCONNECT_TEST_COUNT =
  BROWSER_SESSIONS === 0 ? 0 : Math.min(BROWSER_SESSIONS, Math.max(0, Number(process.env.DISCONNECT_TEST_COUNT ?? 2)));
const CHUNK_SEQ_SIZE = Math.max(10, Number(process.env.CHUNK_SEQ_SIZE || 60));
const PAGE_SIZE = Math.max(500, Number(process.env.RECONCILE_PAGE_SIZE || 5000));
const MIN_FREE_DISK_GB = Number(process.env.MIN_FREE_DISK_GB || 8);
const MAX_VM_PCT = Number(process.env.MAX_VM_PCT || 95);
const DISPATCH_MODE = (process.env.DISPATCH_MODE || "burst").toLowerCase(); // "burst" | "staggered"
const POST_RUN_ONLY_RECONCILE = process.env.POST_RUN_ONLY_RECONCILE === "1";
const OUT_FILE = process.env.SOAK_OUT_FILE || "docs/testing/iot-v2/pr31/m2_multi_browser_soak.json";
const CHECKPOINT_FILE = process.env.SOAK_CHECKPOINT_FILE || "";

const sleep = ms => new Promise(r => setTimeout(r, ms));
const assert = (c, m) => {
  if (!c) throw new Error(`ASSERTION FAILED: ${m}`);
};

async function api(urlPath, { method = "GET", cookie, headers = {}, body } = {}) {
  const h = { ...headers };
  if (cookie) h.Cookie = cookie;
  if (body !== undefined) h["Content-Type"] = "application/json";
  const res = await fetch(`${API_ROOT}${urlPath}`, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10_000),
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

async function getHostResourceSnapshot() {
  let freeDiskCGb = null;
  let freeDiskDGb = null;
  let chromeWorkingSetMb = 0;
  let hostCommitUsedMb = null;
  let hostCommitLimitMb = null;
  let hostCpuPct = null;
  let ollamaRunning = false;
  try {
    const { stdout } = await execFileAsync(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        "$os=Get-CimInstance Win32_OperatingSystem; $cpu=(Get-CimInstance Win32_Processor | Measure-Object LoadPercentage -Average).Average; $ol=(Get-Process ollama -ErrorAction SilentlyContinue | Measure-Object).Count -gt 0; @{ c=[math]::Round((Get-PSDrive C).Free/1GB,2); d=[math]::Round((Get-PSDrive D).Free/1GB,2); chromeMb=[math]::Round(((Get-Process chrome -ErrorAction SilentlyContinue | Measure-Object WorkingSet64 -Sum).Sum)/1MB,1); vmUsedMb=[math]::Round(($os.TotalVirtualMemorySize-$os.FreeVirtualMemory)/1024,1); vmLimitMb=[math]::Round($os.TotalVirtualMemorySize/1024,1); cpuPct=[math]::Round([double]$cpu,1); ollama=$ol } | ConvertTo-Json -Compress",
      ],
      { encoding: "utf8" },
    );
    const parsed = JSON.parse(stdout.trim());
    freeDiskCGb = parsed.c;
    freeDiskDGb = parsed.d;
    chromeWorkingSetMb = parsed.chromeMb || 0;
    hostCommitUsedMb = parsed.vmUsedMb ?? null;
    hostCommitLimitMb = parsed.vmLimitMb ?? null;
    hostCpuPct = parsed.cpuPct ?? null;
    ollamaRunning = Boolean(parsed.ollama);
  } catch {}

  let dockerDf = [];
  try {
    const { stdout } = await execFileAsync("docker", ["system", "df", "--format", "{{json .}}"], { encoding: "utf8" });
    dockerDf = stdout.split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
  } catch {}

  let containerStats = [];
  try {
    const { stdout } = await execFileAsync(
      "docker",
      ["stats", "--no-stream", "--format", "{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}"],
      { encoding: "utf8" },
    );
    containerStats = stdout
      .split(/\r?\n/)
      .filter(l => l.startsWith("agrimind_v2_test"))
      .map(l => {
        const [name, cpu, mem] = l.split("\t");
        return { name, cpu, mem };
      });
  } catch {}

  let dbSnap = null;
  try {
    const sql = `SELECT json_build_object(
      'dbBytes', pg_database_size('agrimind_v2'),
      'rawBytes', pg_total_relation_size('telemetry_raw'),
      'walBytes', (SELECT COALESCE(SUM(size), 0)::bigint FROM pg_ls_waldir()),
      'outboxPending', (SELECT COUNT(*)::int FROM outbox WHERE status = 'PENDING'),
      'streamCheckpoints', COALESCE((
        SELECT json_agg(json_build_object('partition', partition_id, 'lastOffset', last_offset, 'ageSec', ROUND(EXTRACT(EPOCH FROM (now() - updated_at))::numeric, 2)) ORDER BY partition_id)
        FROM stream_checkpoints WHERE topic = 'telemetry.raw.v2' AND consumer_group = 'agrimind-v2-stream-engine'
      ), '[]'::json)
    )::text;`;
    dbSnap = JSON.parse(await psqlQuery(sql));
  } catch {}

  let redpandaDataBytes = null;
  try {
    const { stdout } = await execFileAsync(
      "docker",
      ["exec", "agrimind_v2_test-redpanda-v2-1", "sh", "-c", "du -sb /var/lib/redpanda/data | cut -f1"],
      { encoding: "utf8" },
    );
    const parsed = Number(stdout.trim());
    if (Number.isFinite(parsed)) redpandaDataBytes = parsed;
  } catch {}

  return {
    at: new Date().toISOString(),
    freeDiskCGb,
    freeDiskDGb,
    hostTotalRamGb: Number((os.totalmem() / 1024 ** 3).toFixed(2)),
    hostFreeRamGb: Number((os.freemem() / 1024 ** 3).toFixed(2)),
    hostVirtualMemUsedMb: hostCommitUsedMb,
    hostVirtualMemLimitMb: hostCommitLimitMb,
    hostVirtualMemUsedPct:
      hostCommitUsedMb !== null && hostCommitLimitMb
        ? Number(((hostCommitUsedMb / hostCommitLimitMb) * 100).toFixed(1))
        : null,
    hostCpuPct,
    ollamaProcessRunning: ollamaRunning,
    loadGenNodeHeapMb: Number((process.memoryUsage().heapUsed / 1024 ** 2).toFixed(2)),
    loadGenNodeRssMb: Number((process.memoryUsage().rss / 1024 ** 2).toFixed(2)),
    chromeHostWorkingSetMb: chromeWorkingSetMb,
    dockerContainers: containerStats,
    dockerDf,
    db: dbSnap,
    redpandaDataBytes,
  };
}

async function* fetchPgTablePages(tableName, tenantId, bootId, seqStart, seqEnd, pageSize = PAGE_SIZE) {
  const t = tenantId.replace(/'/g, "");
  const b = bootId.replace(/'/g, "");
  let lastDev = "";
  let lastSeq = -1;
  let lastEvt = "";

  while (true) {
    const cursorFilter =
      lastSeq >= 0 ? `AND (device_id::text, seq, event_id) > ('${lastDev}', ${lastSeq}, '${lastEvt}')` : "";
    let sql;
    if (tableName === "receipts") {
      sql = `SELECT device_id::text, seq, event_id FROM ingest_receipts WHERE tenant_id = '${t}' AND boot_id = '${b}' AND seq >= ${seqStart} AND seq < ${seqEnd} ${cursorFilter} ORDER BY device_id::text, seq, event_id LIMIT ${pageSize};`;
    } else if (tableName === "raw") {
      sql = `SELECT device_id::text, seq, event_id FROM telemetry_raw WHERE tenant_id = '${t}' AND boot_id = '${b}' AND seq >= ${seqStart} AND seq < ${seqEnd} ${cursorFilter} ORDER BY device_id::text, seq, event_id LIMIT ${pageSize};`;
    } else {
      const idCursor = lastSeq >= 0 ? `AND id > ${lastSeq}` : "";
      sql = `SELECT id, payload_json->>'device_id', (payload_json->>'seq')::int, event_id FROM outbox WHERE tenant_id = '${t}' AND payload_json->>'boot_id' = '${b}' AND (payload_json->>'seq')::int >= ${seqStart} AND (payload_json->>'seq')::int < ${seqEnd} ${idCursor} ORDER BY id LIMIT ${pageSize};`;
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
  const farm = (await api("/api/v2/farms", { method: "POST", cookie, body: { name: `SoakFarm-${name}` } })).json;
  const zone = (await api(`/api/v2/farms/${farm.farmId}/zones`, { method: "POST", cookie, body: { name: "Zone-Soak" } })).json;
  const devices = [];
  for (let i = 0; i < count; i++) {
    const d = (await api("/api/v2/iot/devices", {
      method: "POST",
      cookie,
      body: {
        farmId: farm.farmId,
        zoneId: zone.zoneId,
        displayCode: `SOAK-${name}-${String(i + 1).padStart(3, "0")}`,
        name: `Sensor ${i + 1}`,
        deviceType: "SOIL",
        sampleIntervalSec: 1,
        protocol: "https",
        fieldMapping: { moisture: "soil_moisture_pct" },
      },
    })).json;
    devices.push({ deviceId: d.device.deviceId, key: d.credential.secret, tenantId, owner: name, idx: i });
  }
  return { name, email, password, cookie, tenantId, devices };
}

/** Launches ONE headless Chrome instance exposing browser-level CDP for isolated BrowserContexts. */
async function launchChromeBrowser(port) {
  const userDataDir = path.join(os.tmpdir(), `agrimind_soak_chrome_${port}_${Date.now()}`);
  fs.mkdirSync(userDataDir, { recursive: true });
  const proc = spawn(
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${userDataDir}`,
      "--window-size=1024,720",
      "about:blank",
    ],
    { stdio: "ignore" },
  );

  let ver;
  for (let i = 0; i < 40; i++) {
    try {
      ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
      if (ver?.webSocketDebuggerUrl) break;
    } catch {}
    await sleep(300);
  }
  if (!ver?.webSocketDebuggerUrl) {
    proc.kill();
    throw new Error(`Chrome browser CDP on port ${port} failed to start`);
  }

  const ws = new globalThis.WebSocket(ver.webSocketDebuggerUrl);
  await new Promise(r => ws.addEventListener("open", r, { once: true }));
  let cid = 1;
  const pending = new Map();
  ws.addEventListener("message", ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const fn = pending.get(m.id);
      pending.delete(m.id);
      fn(m.error ? { __cdpError: m.error } : m.result);
    }
  });
  const send = (method, params = {}, sessionId = undefined) =>
    new Promise(res => {
      const id = cid++;
      const timer = setTimeout(() => {
        if (pending.delete(id)) res({ __cdpError: { message: `CDP timeout: ${method}` } });
      }, 20_000);
      pending.set(id, v => {
        clearTimeout(timer);
        res(v);
      });
      const msg = sessionId ? { id, method, params, sessionId } : { id, method, params };
      ws.send(JSON.stringify(msg));
    });

  return {
    port,
    send,
    async close() {
      ws.close();
      proc.kill();
      await sleep(300);
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      } catch {}
    },
  };
}

/** Creates one completely isolated BrowserContext + Dashboard page bound to ONE user & probe device. */
async function openIsolatedDashboardSession(browser, sessionIdx, user, probeDevice, foreignPrefix, bootId) {
  const { browserContextId } = await browser.send("Target.createBrowserContext", { disposeOnDetach: true });
  const { targetId } = await browser.send("Target.createTarget", {
    url: `${WEB_ROOT}/login`,
    browserContextId,
  });
  const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
  const evalJs = async expr =>
    (await browser.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, sessionId))?.result?.value;

  await browser.send("Page.enable", {}, sessionId);
  await browser.send("Network.enable", {}, sessionId);
  await browser.send(
    "Page.addScriptToEvaluateOnNewDocument",
    {
      source: `window.__agrimindTraceDeviceId = ${JSON.stringify(probeDevice.deviceId)};
window.__agrimindTrace = { wsEvents: [], snapshotEvents: [], perEvent: {}, intervalStats: { count: 0, maxGapMs: 0, slowTicks: [] } };`,
    },
    sessionId,
  );
  await sleep(900);

  await evalJs(`(async () => {
    await fetch('http://localhost:18000/api/v1/auth/login', {
      method: 'POST', credentials: 'include', headers: {'Content-Type':'application/json'},
      body: JSON.stringify({ email: ${JSON.stringify(user.email)}, password: ${JSON.stringify(user.password)} })
    });
  })()`);
  await browser.send("Page.navigate", { url: `${WEB_ROOT}/` }, sessionId);

  // Wait for BOTH probe device card mount AND live WebSocket SUBSCRIBED before starting load (PR49)
  let cardMounted = false;
  let wsSubscribed = false;
  for (let i = 0; i < 60; i++) {
    const ready = await evalJs(`(() => ({
      card: Boolean(document.querySelector('[data-testid="device-card-${probeDevice.deviceId}"]')),
      wsSub: Boolean((window.__agrimindTrace?.wsEvents || []).some(e => e.type === "SUBSCRIBED")),
    }))()`);
    cardMounted = Boolean(ready?.card);
    wsSubscribed = Boolean(ready?.wsSub);
    if (cardMounted && wsSubscribed) break;
    await sleep(250);
  }
  assert(cardMounted, `Session #${sessionIdx} probe device card ${probeDevice.deviceId} did not mount within 15s`);
  assert(wsSubscribed, `Session #${sessionIdx} dashboard WebSocket did not subscribe within 15s`);

  // Install in-page exact-ID MutationObserver with monotonic seq index (non-destructive cursor read!)
  const obsInstalled = await evalJs(`(() => {
    const targetTestId = ${JSON.stringify(`device-card-${probeDevice.deviceId}`)};
    window.__soakObs = [];
    window.__soakObsBase = 0;
    let lastSig = "";
    const capture = el => {
      if (!el) return;
      const eventId = el.getAttribute("data-event-id") || "";
      const bootId = el.getAttribute("data-boot-id") || "";
      const seq = el.getAttribute("data-seq") || "";
      const receivedAt = el.getAttribute("data-received-at") || "";
      const eventTime = el.getAttribute("data-event-time") || "";
      const coalescedIds = el.getAttribute("data-coalesced-ids") || "";
      const sig = eventId + "|" + coalescedIds;
      if (eventId && sig !== lastSig) {
        lastSig = sig;
        window.__soakObs.push({ eventId, bootId, seq, receivedAt, eventTime, coalescedIds, observedAtBrowserMs: Date.now() });
        if (window.__soakObs.length > 5000) {
          window.__soakObs.shift();
          window.__soakObsBase += 1;
        }
      }
    };
    const el = document.querySelector('[data-testid="' + targetTestId + '"]');
    if (el) {
      capture(el);
      const obs = new MutationObserver(() => capture(el));
      obs.observe(el, { attributes: true, attributeFilter: ["data-event-id", "data-coalesced-ids", "data-seq"] });
      window.__soakCardObs = obs;
    }
    return Boolean(el);
  })()`);
  assert(obsInstalled, `Session #${sessionIdx} MutationObserver failed to attach to device card ${probeDevice.deviceId}`);
  let obsCursor = 0;

  const accountant = new DomObservationAccountant({
    deviceId: probeDevice.deviceId,
    bootId,
    domDeadlineMs: 5000,
  });
  let foreignTextLeak = false;
  let disconnectedMidRun = false;
  let caughtUpAfterReconnect = null;
  const observedBootIds = new Set();
  const disconnectProof = {
    expectedBootId: bootId,
    expectedDeviceId: probeDevice.deviceId,
    offlineCommandCompleted: false,
    reconnectCommandCompleted: false,
    disconnectStartedAt: null,
    disconnectStartedAtMs: null,
    reconnectCompletedAt: null,
    reconnectCompletedAtMs: null,
    outageDurationMs: null,
    firstPostReconnectEventId: null,
    firstPostReconnectBootId: null,
    firstPostReconnectSeq: null,
    firstPostReconnectObservedAt: null,
    recoveryMs: null,
    finalEventId: null,
    finalBootId: null,
    finalSeq: null,
    finalObservedAt: null,
  };

  return {
    sessionIdx,
    owner: user.name,
    tenantId: user.tenantId,
    deviceId: probeDevice.deviceId,
    expectedBootId: bootId,
    accountant,
    isDisconnectTarget: false,
    async setOffline(offline) {
      disconnectedMidRun = true;
      const res = await browser.send(
        "Network.emulateNetworkConditions",
        offline
          ? { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 }
          : { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
        sessionId,
      );
      if (res && res.__cdpError) {
        disconnectProof.cdpErrors = disconnectProof.cdpErrors || [];
        disconnectProof.cdpErrors.push({ offline, at: new Date().toISOString(), error: res.__cdpError });
        return;
      }
      const nowMs = Date.now();
      if (offline) {
        disconnectProof.offlineCommandCompleted = true;
        disconnectProof.disconnectStartedAtMs = nowMs;
        disconnectProof.disconnectStartedAt = new Date(nowMs).toISOString();
      } else {
        disconnectProof.reconnectCommandCompleted = true;
        disconnectProof.reconnectCompletedAtMs = nowMs;
        disconnectProof.reconnectCompletedAt = new Date(nowMs).toISOString();
        if (disconnectProof.disconnectStartedAtMs != null) {
          disconnectProof.outageDurationMs = Math.max(0, nowMs - disconnectProof.disconnectStartedAtMs);
        }
      }
    },
    async drain({ recordAge = true } = {}) {
      const t0 = Date.now();
      const cursorSnapshot = obsCursor;
      const res = await evalJs(`(() => {
        const card = document.querySelector('[data-testid="device-card-${probeDevice.deviceId}"]');
        const arr = window.__soakObs || [];
        const base = window.__soakObsBase || 0;
        const startIdx = Math.max(0, ${cursorSnapshot} - base);
        const batch = arr.slice(startIdx);
        const nextCursor = base + arr.length;
        return {
          browserNowMs: Date.now(),
          batch,
          nextCursor,
          hasForeign: (document.body?.textContent || "").includes(${JSON.stringify(foreignPrefix)}),
          currentEventId: card?.getAttribute("data-event-id") || "",
          currentBootId: card?.getAttribute("data-boot-id") || "",
          currentSeq: card?.getAttribute("data-seq") || "",
          currentEventTime: card?.getAttribute("data-event-time") || "",
          currentReceivedAt: card?.getAttribute("data-received-at") || ""
        };
      })()`);
      const t1 = Date.now();
      if (!res) return null;
      // Only advance cursor AFTER CDP response arrived cleanly -> zero observations can ever be lost on timeout!
      if (typeof res.nextCursor === "number" && res.nextCursor > obsCursor) {
        obsCursor = res.nextCursor;
      }
      if (res.hasForeign) foreignTextLeak = true;
      if (t1 - t0 <= 300) accountant.recordClockSkew(res.browserNowMs, Math.round((t0 + t1) / 2));
      const skew = accountant.getMedianClockSkewMs();
      for (const item of res.batch || []) {
        if (item.bootId) observedBootIds.add(String(item.bootId));
        const obsNodeMs = Math.round(item.observedAtBrowserMs - skew);
        accountant.recordDomMutation({
          eventId: item.eventId,
          bootId: item.bootId,
          seq: item.seq,
          receivedAtIso: item.receivedAt,
          eventTimeIso: item.eventTime,
          coalescedIdsStr: item.coalescedIds,
          observedAtBrowserMs: item.observedAtBrowserMs,
          clockSkewMs: skew,
        });
        if (
          disconnectedMidRun &&
          disconnectProof.reconnectCompletedAtMs != null &&
          !disconnectProof.firstPostReconnectEventId &&
          item.eventId &&
          obsNodeMs >= disconnectProof.reconnectCompletedAtMs
        ) {
          disconnectProof.firstPostReconnectEventId = String(item.eventId);
          disconnectProof.firstPostReconnectBootId = String(item.bootId || "");
          disconnectProof.firstPostReconnectSeq = item.seq !== "" ? Number(item.seq) : null;
          disconnectProof.firstPostReconnectObservedAt = new Date(obsNodeMs).toISOString();
          disconnectProof.recoveryMs = Math.max(0, obsNodeMs - disconnectProof.reconnectCompletedAtMs);
        }
      }
      if (res.currentBootId) observedBootIds.add(String(res.currentBootId));
      if (recordAge && res.currentEventId) {
        accountant.recordNewestValueAgeTick({
          sec: res.currentSeq === "" ? null : Number(res.currentSeq),
          nowNodeMs: t1,
          cardEventId: res.currentEventId,
          cardEventTimeIso: res.currentEventTime,
          cardReceivedAtIso: res.currentReceivedAt,
        });
      }
      return {
        currentEventId: res.currentEventId || null,
        currentBootId: res.currentBootId || null,
        currentSeq: res.currentSeq === "" ? null : Number(res.currentSeq),
        currentEventTime: res.currentEventTime || null,
        currentReceivedAt: res.currentReceivedAt || null,
        observedAtMs: t1,
      };
    },
    recordFinalDisconnectSnapshot(snap, expectedMinSeq) {
      if (!snap) {
        caughtUpAfterReconnect = false;
        return;
      }
      disconnectProof.finalEventId = snap.currentEventId;
      disconnectProof.finalBootId = snap.currentBootId;
      disconnectProof.finalSeq = snap.currentSeq;
      disconnectProof.finalObservedAt = new Date(snap.observedAtMs).toISOString();
      caughtUpAfterReconnect = Boolean(
        disconnectProof.offlineCommandCompleted &&
          disconnectProof.reconnectCommandCompleted &&
          disconnectProof.firstPostReconnectEventId &&
          disconnectProof.firstPostReconnectBootId === bootId &&
          snap.currentEventId &&
          snap.currentBootId === bootId &&
          snap.currentSeq !== null &&
          snap.currentSeq >= expectedMinSeq,
      );
    },
    async collectTrace() {
      const trace = await evalJs(`window.__agrimindTrace || null`);
      if (trace) accountant.attachBrowserTrace(trace);
      return trace;
    },
    summarize() {
      return {
        sessionIdx,
        owner: user.name,
        tenantId: user.tenantId,
        expectedDeviceId: probeDevice.deviceId,
        observedDeviceId: probeDevice.deviceId,
        expectedBootId: bootId,
        observedBootIds: Array.from(observedBootIds),
        foreignTextLeak,
        testedDisconnectReconnect: disconnectedMidRun,
        caughtUpAfterReconnect,
        disconnectProof: disconnectedMidRun ? { ...disconnectProof } : null,
        dom: accountant.summarize(),
      };
    },
  };
}

async function main() {
  const preflight = await getHostResourceSnapshot();
  console.log(
    `[PR31 Multi-Browser Soak] Preflight: C: free=${preflight.freeDiskCGb} GB (min=${MIN_FREE_DISK_GB} GB), RAM free=${preflight.hostFreeRamGb}/${preflight.hostTotalRamGb} GB, browsers=${BROWSER_SESSIONS}, devices=${DEVICE_COUNT}, duration=${DURATION_SEC}s`,
  );
  if (preflight.freeDiskCGb !== null && preflight.freeDiskCGb < MIN_FREE_DISK_GB) {
    throw new Error(`DISK SAFETY ABORT BEFORE START: C: free=${preflight.freeDiskCGb} GB < ${MIN_FREE_DISK_GB} GB`);
  }
  if (preflight.hostVirtualMemUsedPct !== null && preflight.hostVirtualMemUsedPct > MAX_VM_PCT) {
    throw new Error(`MEMORY SAFETY ABORT BEFORE START: VM=${preflight.hostVirtualMemUsedPct}% > ${MAX_VM_PCT}%`);
  }

  const tag = Date.now().toString(36);
  const bootId = `soak-mb-${tag}`;
  const countA = Math.max(1, Math.round(DEVICE_COUNT * 0.8));
  const countB = Math.max(1, DEVICE_COUNT - countA);
  const userA = await setupUser("A", `soak_a_${tag}@test.local`, "LoadPass@123", countA);
  const userB = await setupUser("B", `soak_b_${tag}@test.local`, "LoadPass@123", countB);

  const mismatchLog = new BoundedMismatchLog(50);
  const sessionsByDeviceId = new Map();
  const forwardWsToSessions = ev => {
    const list = sessionsByDeviceId.get(ev.deviceId);
    if (list) {
      for (const s of list) {
        s.accountant.recordWsArrival({
          eventId: ev.eventId,
          arrivedAtMs: ev.arrivedAtMs,
          serverReceivedAtMs: ev.receivedAtMs,
          wsServerEmittedAtMs: ev.wsServerEmittedAtMs,
        });
      }
    }
  };
  const wsA = await new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL, { headers: { Cookie: userA.cookie } });
    const tr = new ChunkedWsTracker({
      expectedTenant: userA.tenantId,
      bootId,
      chunkSize: CHUNK_SEQ_SIZE,
      mismatchLog,
      onTelemetryEvent: forwardWsToSessions,
    });
    ws.on("open", () => {
      ws.send(JSON.stringify({ action: "subscribe", sources: ["live"] }));
      resolve({ ws, tr });
    });
    ws.on("message", r => {
      try {
        tr.handleMessage(JSON.parse(String(r)), Date.now());
      } catch {}
    });
    ws.on("error", reject);
  });
  const wsB = await new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL, { headers: { Cookie: userB.cookie } });
    const tr = new ChunkedWsTracker({
      expectedTenant: userB.tenantId,
      bootId,
      chunkSize: CHUNK_SEQ_SIZE,
      mismatchLog,
      onTelemetryEvent: forwardWsToSessions,
    });
    ws.on("open", () => {
      ws.send(JSON.stringify({ action: "subscribe", sources: ["live"] }));
      resolve({ ws, tr });
    });
    ws.on("message", r => {
      try {
        tr.handleMessage(JSON.parse(String(r)), Date.now());
      } catch {}
    });
    ws.on("error", reject);
  });

  // Launch pooled headless Chrome instances & open BROWSER_SESSIONS isolated BrowserContexts!
  // PR49 (GS15): Isolate disconnect/reconnect target sessions in their OWN dedicated Chrome OS process
  // so Chromium's process-wide CDP `Network.emulateNetworkConditions({ offline: true })` never leaks
  // network throttling into continuous browser sessions!
  const isolateDisconnectChrome =
    process.env.ISOLATE_DISCONNECT_CHROME !== "0" && DISCONNECT_TEST_COUNT > 0 && BROWSER_SESSIONS > DISCONNECT_TEST_COUNT;
  const continuousSessionsCount = isolateDisconnectChrome ? BROWSER_SESSIONS - DISCONNECT_TEST_COUNT : BROWSER_SESSIONS;
  const continuousBrowserCount =
    continuousSessionsCount > 0 ? Math.ceil(continuousSessionsCount / CONTEXTS_PER_CHROME) : 0;
  const disconnectBrowserCount = isolateDisconnectChrome ? Math.ceil(DISCONNECT_TEST_COUNT / CONTEXTS_PER_CHROME) : 0;
  const browsers = [];
  const disconnectBrowsers = [];
  const continuousBrowsers = [];
  const sessions = [];
  try {
    let nextPort = 9440;
    for (let b = 0; b < disconnectBrowserCount; b++) {
      const br = await launchChromeBrowser(nextPort);
      nextPort += 2;
      browsers.push(br);
      disconnectBrowsers.push(br);
    }
    for (let b = 0; b < continuousBrowserCount; b++) {
      const br = await launchChromeBrowser(nextPort);
      nextPort += 2;
      browsers.push(br);
      continuousBrowsers.push(br);
    }
    for (let i = 0; i < BROWSER_SESSIONS; i++) {
      const isDisc = i < DISCONNECT_TEST_COUNT;
      const browser = isolateDisconnectChrome
        ? isDisc
          ? disconnectBrowsers[Math.floor(i / CONTEXTS_PER_CHROME)]
          : continuousBrowsers[Math.floor((i - DISCONNECT_TEST_COUNT) / CONTEXTS_PER_CHROME)]
        : continuousBrowsers[Math.floor(i / CONTEXTS_PER_CHROME)];
      const owner = i % 2 === 0 ? userA : userB;
      const foreignPrefix = i % 2 === 0 ? "SOAK-B-" : "SOAK-A-";
      const probeDev = owner.devices[Math.floor(i / 2) % owner.devices.length];
      const sess = await openIsolatedDashboardSession(browser, i, owner, probeDev, foreignPrefix, bootId);
      if (isDisc) sess.isDisconnectTarget = true;
      sessions.push(sess);
      const list = sessionsByDeviceId.get(probeDev.deviceId) || [];
      list.push(sess);
      sessionsByDeviceId.set(probeDev.deviceId, list);
    }
    console.log(
      `✓ Opened ${sessions.length} isolated real Chrome BrowserContexts across ${browsers.length} Chrome process(es)` +
        (isolateDisconnectChrome
          ? ` (${disconnectBrowsers.length} dedicated disconnect process + ${continuousBrowsers.length} continuous process(es)).`
          : "."),
    );

    // Background DOM drain loop across all isolated browser sessions
    let drainStop = false;
    const drainLoop = (async () => {
      while (!drainStop && sessions.length > 0) {
        await Promise.all(sessions.map(s => s.drain().catch(() => null)));
        await sleep(350);
      }
    })();

    const allDevices = [...userA.devices, ...userB.devices];
    const nominalChunksA = new Map();
    const nominalChunksB = new Map();
    const acceptedChunksA = new Map();
    const acceptedChunksB = new Map();
    const chunkInflight = new Map();
    const totalsA = createEmptyTenantTotals();
    const totalsB = createEmptyTenantTotals();
    const schedLag = new LatencyHistogram();
    const srvPersistA = new LatencyHistogram();
    const srvPersistB = new LatencyHistogram();
    let failedA = 0, failedB = 0;
    const httpFailuresByStatusA = {};
    const httpFailuresByStatusB = {};
    const recordHttpFail = (owner, key) => {
      const bucket = owner === "A" ? httpFailuresByStatusA : httpFailuresByStatusB;
      bucket[key] = (bucket[key] || 0) + 1;
      if (owner === "A") failedA++;
      else failedB++;
    };
    let lastReconciledChunk = -1;
    const intervalSnapshots = [];
    let abortedEarlyForDisk = false;

    const ensureMap = (m, k, Ctor) => {
      let v = m.get(k);
      if (!v) {
        v = new Ctor();
        m.set(k, v);
      }
      return v;
    };

    const reconcileAndEvict = async cIdx => {
      const infl = chunkInflight.get(cIdx);
      if (infl && infl.size > 0) {
        while (infl.size > 0) await Promise.all(Array.from(infl));
        chunkInflight.delete(cIdx);
      }
      const seqStart = cIdx * CHUNK_SEQ_SIZE;
      const seqEnd = Math.min(DURATION_SEC, (cIdx + 1) * CHUNK_SEQ_SIZE);
      const expA = (acceptedChunksA.get(cIdx) || new Map()).size;
      const expB = (acceptedChunksB.get(cIdx) || new Map()).size;
      for (let w = 0; w < 40; w++) {
        if (wsA.tr.getChunkCount(cIdx) >= expA && wsB.tr.getChunkCount(cIdx) >= expB) break;
        await sleep(250);
      }
      const wA = wsA.tr.takeChunk(cIdx);
      const wB = wsB.tr.takeChunk(cIdx);
      const rA = await reconcileChunk({
        tenantId: userA.tenantId,
        bootId,
        seqStart,
        seqEnd,
        pageSize: PAGE_SIZE,
        nominalKeys: nominalChunksA.get(cIdx) || new Set(),
        acceptedByBizKey: acceptedChunksA.get(cIdx) || new Map(),
        wsSeenEventIds: wA.seen,
        wsDuplicateFrames: wA.dups,
        fetchTablePages: fetchPgTablePages,
        mismatchLog,
      });
      const rB = await reconcileChunk({
        tenantId: userB.tenantId,
        bootId,
        seqStart,
        seqEnd,
        pageSize: PAGE_SIZE,
        nominalKeys: nominalChunksB.get(cIdx) || new Set(),
        acceptedByBizKey: acceptedChunksB.get(cIdx) || new Map(),
        wsSeenEventIds: wB.seen,
        wsDuplicateFrames: wB.dups,
        fetchTablePages: fetchPgTablePages,
        mismatchLog,
      });
      mergeChunkIntoTotals(totalsA, rA);
      mergeChunkIntoTotals(totalsB, rB);
      nominalChunksA.delete(cIdx);
      nominalChunksB.delete(cIdx);
      acceptedChunksA.delete(cIdx);
      acceptedChunksB.delete(cIdx);
      lastReconciledChunk = cIdx;

      const snap = await getHostResourceSnapshot();
      intervalSnapshots.push({ chunkIdx: cIdx, seqRange: [seqStart, seqEnd], ...snap });
      if (snap.freeDiskCGb !== null && snap.freeDiskCGb < MIN_FREE_DISK_GB) {
        abortedEarlyForDisk = true;
      }
      saveCheckpointMarker(CHECKPOINT_FILE, { bootId, reconciledThroughChunk: cIdx, totalsA, totalsB, intervalSnapshots });
    };

    await api("/api/v2/metrics?reset=1", { cookie: userA.cookie });
    const startedAt = Date.now();
    const activeInflight = new Set();
    let pendingReconcile = Promise.resolve();
    const disconnectStartSec = Math.floor(DURATION_SEC * 0.35);
    const disconnectEndSec = Math.min(DURATION_SEC - 10, disconnectStartSec + 6);
    const disconnectTasks = [];
    let executedSec = 0;

    for (let sec = 0; sec < DURATION_SEC; sec++) {
      if (abortedEarlyForDisk) {
        console.warn(`DISK/RESOURCE SAFETY ABORT TRIGGERED at sec=${sec}!`);
        break;
      }
      executedSec = sec + 1;
      const targetMs = startedAt + sec * 1000;
      const now = Date.now();
      if (now < targetMs) await sleep(targetMs - now);
      schedLag.record(Math.max(0, Date.now() - targetMs));

      // Trigger real mid-run network disconnect / reconnect asynchronously so CDP calls NEVER stall the 1 Hz IoT emitter!
      if (DISCONNECT_TEST_COUNT > 0 && sec === disconnectStartSec) {
        const pOff = Promise.all(sessions.filter(x => x.isDisconnectTarget).map(s => s.setOffline(true))).then(() => {
          console.log(`  [sec=${sec}] Set ${DISCONNECT_TEST_COUNT} Chrome session(s) OFFLINE (CDP completed).`);
        });
        disconnectTasks.push(pOff);
      } else if (DISCONNECT_TEST_COUNT > 0 && sec === disconnectEndSec) {
        const pOn = Promise.all(sessions.filter(x => x.isDisconnectTarget).map(s => s.setOffline(false))).then(() => {
          console.log(`  [sec=${sec}] Restored ${DISCONNECT_TEST_COUNT} Chrome session(s) ONLINE (CDP completed).`);
        });
        disconnectTasks.push(pOn);
      }

      const cIdx = Math.floor(sec / CHUNK_SEQ_SIZE);
      const nomA = ensureMap(nominalChunksA, cIdx, Set);
      const nomB = ensureMap(nominalChunksB, cIdx, Set);
      const accA = ensureMap(acceptedChunksA, cIdx, Map);
      const accB = ensureMap(acceptedChunksB, cIdx, Map);
      const cInf = ensureMap(chunkInflight, cIdx, Set);
      const measuredAtBase = Date.now();
      const spacingMs = DISPATCH_MODE === "staggered" ? 1000 / allDevices.length : 0;

      for (let devIdx = 0; devIdx < allDevices.length; devIdx++) {
        const dev = allDevices[devIdx];
        const bizKey = `${dev.deviceId}|${sec}`;
        if (dev.owner === "A") nomA.add(bizKey);
        else nomB.add(bizKey);
        const moisture = Number(((dev.owner === "A" ? 30 : 70) + ((sec % 120) / 100)).toFixed(2));
        const offsetMs = spacingMs > 0 ? Math.floor(devIdx * spacingMs) : 0;
        const measuredAt = new Date(measuredAtBase + offsetMs).toISOString();
        const watched = sessionsByDeviceId.get(dev.deviceId);
        const p = (async () => {
          if (offsetMs > 0) await sleep(offsetMs);
          if (watched) {
            for (const s of watched) {
              s.accountant.recordSent({ seq: sec, bootId, sentAtMs: Date.now(), eventTimeIso: measuredAt });
            }
          }
          const t0 = Date.now();
          try {
            const r = await api("/api/v2/iot/ingest", {
              method: "POST",
              headers: { "X-Device-Key": dev.key },
              body: { boot_id: bootId, seq: sec, measured_at: measuredAt, metrics: { moisture } },
            });
            const dt = Date.now() - t0;
            if ((r.status === 202 || r.status === 200) && r.json?.event_id) {
              const srvId = r.json.event_id;
              const srvMs = typeof r.json?.server_processing_ms === "number" ? r.json.server_processing_ms : dt;
              const srvRxMs = r.json?.received_at ? Date.parse(r.json.received_at) : Date.now();
              if (watched) {
                for (const s of watched) {
                  s.accountant.recordAccepted({
                    seq: sec,
                    bootId,
                    eventId: srvId,
                    serverReceivedAtMs: srvRxMs,
                    serverProcessingMs: srvMs,
                    eventTimeIso: measuredAt,
                  });
                  s.accountant.recordPersisted(srvId);
                }
              }
              if (dev.owner === "A") {
                accA.set(bizKey, srvId);
                srvPersistA.record(srvMs);
              } else {
                accB.set(bizKey, srvId);
                srvPersistB.record(srvMs);
              }
            } else {
              recordHttpFail(dev.owner, `HTTP_${r.status}`);
            }
          } catch (err) {
            recordHttpFail(dev.owner, `NET_${err?.cause?.code || err?.code || err?.name || "ERR"}`);
          }
        })();
        activeInflight.add(p);
        cInf.add(p);
        p.finally(() => {
          activeInflight.delete(p);
          cInf.delete(p);
        });
      }

      if (!POST_RUN_ONLY_RECONCILE && cIdx > lastReconciledChunk + 1 && sec % CHUNK_SEQ_SIZE === 5) {
        const closeIdx = lastReconciledChunk + 1;
        pendingReconcile = pendingReconcile.then(() => reconcileAndEvict(closeIdx));
      }
    }

    while (activeInflight.size > 0) await Promise.all(Array.from(activeInflight));
    if (disconnectTasks.length > 0) await Promise.all(disconnectTasks);
    const totalWallMs = Date.now() - startedAt;
    const serverMetricsRightAfterLoad = (await api("/api/v2/metrics", { cookie: userA.cookie })).json;

    // Final DOM settle & drain IMMEDIATELY after 1 Hz load ends (BEFORE post-run SQL reconciliation so
    // newestValueAgePerSecMs reflects live stream freshness rather than 20s of idle post-run DB scanning!)
    if (sessions.length > 0) {
      await sleep(2500);
      drainStop = true;
      await drainLoop;
      for (const s of sessions) {
        const snap = await s.drain({ recordAge: false }).catch(() => null);
        await s.collectTrace().catch(() => null);
        if (s.isDisconnectTarget) {
          s.recordFinalDisconnectSnapshot(snap, executedSec - 2);
        }
      }
    } else {
      drainStop = true;
      await drainLoop;
    }

    await pendingReconcile;

    const totalChunks = Math.ceil(executedSec / CHUNK_SEQ_SIZE);
    for (let c = lastReconciledChunk + 1; c < totalChunks; c++) {
      await reconcileAndEvict(c);
    }

    const endSnap = await getHostResourceSnapshot();
    const sessionReports = sessions.map(s => s.summarize());
    const continuousSessions = sessionReports.filter(s => !s.testedDisconnectReconnect);
    const disconnectSessions = sessionReports.filter(s => s.testedDisconnectReconnect);
    const anyForeignDomLeak = sessionReports.some(s => s.foreignTextLeak);

    const dbDeltaBytes =
      preflight.db?.dbBytes && endSnap.db?.dbBytes
        ? Math.max(0, Number(endSnap.db.dbBytes) - Number(preflight.db.dbBytes))
        : null;
    const dbGrowthMbPerMin =
      dbDeltaBytes !== null ? Number(((dbDeltaBytes / 1024 ** 2) / Math.max(0.01, totalWallMs / 60000)).toFixed(3)) : null;
    const projected8HrDbGb = dbGrowthMbPerMin !== null ? Number(((dbGrowthMbPerMin * 480) / 1024).toFixed(2)) : null;

    const lateStatsA = wsA.tr.getLateStats();
    const lateStatsB = wsB.tr.getLateStats();

    const report = {
      passed: false,
      verifiedAt: new Date().toISOString(),
      transportMode: "http_ws_loopback_NOT_TLS",
      abortedEarlyForDisk,
      bootId,
      config: {
        devicesTotal: DEVICE_COUNT,
        devicesA: countA,
        devicesB: countB,
        durationSecRequested: DURATION_SEC,
        durationSecExecuted: executedSec,
        realIsolatedChromeSessions: BROWSER_SESSIONS,
        chromeProcessesUsed: browsers.length,
        isolateDisconnectChrome,
        disconnectChromeProcesses: disconnectBrowsers.length,
        continuousChromeProcesses: continuousBrowsers.length,
        dispatchMode: DISPATCH_MODE,
        postRunOnlyReconcile: POST_RUN_ONLY_RECONCILE,
        disconnectReconnectTestedSessions: DISCONNECT_TEST_COUNT,
        minFreeDiskGbGuard: MIN_FREE_DISK_GB,
      },
      completeness: {
        passed: false,
        tenantA: {
          ...totalsA,
          failed: failedA,
          httpFailuresByStatus: httpFailuresByStatusA,
          lateAfterTakeChunkCount: lateStatsA.lateAfterTakeChunkCount,
        },
        tenantB: {
          ...totalsB,
          failed: failedB,
          httpFailuresByStatus: httpFailuresByStatusB,
          lateAfterTakeChunkCount: lateStatsB.lateAfterTakeChunkCount,
        },
        wsLeaks: wsA.tr.crossTenantLeaks + wsB.tr.crossTenantLeaks,
        anyForeignDomLeak,
      },
      latenciesMs: {
        scheduleLag: schedLag.summary(),
        serverPersistA: srvPersistA.summary(),
        serverPersistB: srvPersistB.summary(),
        wsEndToEndA: wsA.tr.latencyHist.summary(),
        wsEndToEndB: wsB.tr.latencyHist.summary(),
        serverOutboxDbMarkLag: serverMetricsRightAfterLoad?.outbox?.dbMarkLagMs || null,
        serverOutboxProcessAckLag: serverMetricsRightAfterLoad?.outbox?.processAckLagMs || null,
        serverOutboxLagComparisonWindow: serverMetricsRightAfterLoad?.outbox?.lagComparisonWindow || null,
      },
      serverWsStats: serverMetricsRightAfterLoad?.wsStats || null,
      serverEventLoopDelayMs: serverMetricsRightAfterLoad?.eventLoopDelayMs || null,
      browserSessionSummary: {
        totalIsolatedBrowsers: sessionReports.length,
        continuousBrowsersCount: continuousSessions.length,
        continuousWorstP95DomMs: continuousSessions.length
          ? Math.max(...continuousSessions.map(s => s.dom.serverReceivedToDomMs.p95))
          : null,
        continuousWorstP99DomMs: continuousSessions.length
          ? Math.max(...continuousSessions.map(s => s.dom.serverReceivedToDomMs.p99))
          : null,
        continuousMinDirectObservedPct: continuousSessions.length
          ? Math.min(...continuousSessions.map(s => s.dom.directDomObservedPct))
          : null,
        disconnectBrowsersCount: disconnectSessions.length,
        disconnectAllCaughtUpAfterReconnect: disconnectSessions.length
          ? disconnectSessions.every(s => s.caughtUpAfterReconnect === true)
          : null,
      },
      perBrowserSessions: sessionReports.map(s => ({
        sessionIdx: s.sessionIdx,
        owner: s.owner,
        expectedDeviceId: s.expectedDeviceId,
        observedDeviceId: s.observedDeviceId,
        expectedBootId: s.expectedBootId,
        observedBootIds: s.observedBootIds,
        testedDisconnectReconnect: s.testedDisconnectReconnect,
        caughtUpAfterReconnect: s.caughtUpAfterReconnect,
        disconnectProof: s.disconnectProof,
        foreignTextLeak: s.foreignTextLeak,
        counts: s.dom.counts,
        directDomObservedPct: s.dom.directDomObservedPct,
        accountedCoveragePct: s.dom.accountedCoveragePct,
        serverReceivedToDomMs: s.dom.serverReceivedToDomMs,
        stageLatencySummaryMs: s.dom.stageLatencySummaryMs,
        newestValueAgePerSecMs: s.dom.newestValueAgePerSecMs,
        unexplainedMissingSamples: s.dom.unexplainedMissingSamples,
        timedOutSamples: s.dom.timedOutSamples,
        browserTraceSummary: s.dom.browserTraceSummary,
      })),
      storageAndHostResources: {
        dbDeltaBytes,
        dbGrowthMbPerMin,
        projectedDbGrowthMbPerHour: dbGrowthMbPerMin !== null ? Number((dbGrowthMbPerMin * 60).toFixed(2)) : null,
        projected8HrDbGb,
        preflight,
        end: endSnap,
        intervalSnapshots,
      },
    };

    const gateEvaluation = evaluateMultiBrowserSoakAcceptance(report, {
      expectedSessions: BROWSER_SESSIONS,
      expectedDisconnectSessions: DISCONNECT_TEST_COUNT,
      allowZeroBrowsers: BROWSER_SESSIONS === 0,
      requireContinuousSessions: BROWSER_SESSIONS > 0,
      requireDisconnectProof: DISCONNECT_TEST_COUNT > 0,
      requireLateWsMetric: true,
    });
    report.passed = gateEvaluation.passed;
    report.completeness.passed = gateEvaluation.criteria.completeness.passed && gateEvaluation.criteria.isolation.passed;
    report.acceptanceGate = gateEvaluation;

    fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
    fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2));
    console.log(JSON.stringify({
      passed: report.passed,
      browsers: report.config.realIsolatedChromeSessions,
      devices: report.config.devicesTotal,
      durationSec: report.config.durationSecExecuted,
      completeness: { aPg: totalsA.persistedInPg, bPg: totalsB.persistedInPg, aWs: totalsA.wsDeliveredUnique, bWs: totalsB.wsDeliveredUnique },
      browserSessionSummary: report.browserSessionSummary,
      dbGrowthMbPerMin,
      projected8HrDbGb,
      chromeHostWorkingSetMbEnd: endSnap.chromeHostWorkingSetMb,
      freeDiskCGbEnd: endSnap.freeDiskCGb,
    }, null, 2));
    assert(report.passed, `Multi-browser soak failed! Check ${OUT_FILE}`);
    console.log(`✓ [PR31 Real Multi-Browser Soak (${BROWSER_SESSIONS} isolated Chrome sessions)] PASS -> ${OUT_FILE}`);
  } finally {
    wsA.ws.close();
    wsB.ws.close();
    for (const b of browsers) await b.close();
  }
}

main().catch(err => {
  console.error("✗ [PR31 Multi-Browser Soak] FAILED:", err);
  process.exit(1);
});
