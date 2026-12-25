#!/usr/bin/env node
/**
 * PR45/PR48 (GS14) Strict Concurrent 1 Hz IoT + Real Chrome Dashboards + AI Wait-Window Harness.
 *
 * PR48 upgrades:
 *  1. Records full per-sample emitter ledger: (tenant, deviceId, bootId, seq, eventId, measuredAt, emittedAtMs, confirmedAtMs).
 *     Expected timestamps for AI grading come STRICTLY from the harness emitter ledger — NEVER from the API response being graded!
 *  2. Enforces per-question, per-account wait windows `[windowStartMs, windowEndMs]`:
 *     - ONLY counts DOM ticks strictly inside `[windowStartMs, windowEndMs]` (NO post-response padding!).
 *     - Responses faster than `MIN_OBSERVATION_MS` (5,000 ms) are marked `INSUFFICIENT_OBSERVATION_WINDOW` (not falsely PASS!).
 *     - Supports simulated >= 5s wait via real Chrome CDP `Fetch` pause on Stage-2 `/api/v2/ai/ask` (`PR48_SIMULATE_WAIT_MS`),
 *       plus two mandatory negative proofs:
 *         - `PR48_SIMULATE_DOM_FREEZE=1`: freezes DOM until the final second of the wait -> MUST FAIL (`DOM_FROZEN_DURING_WAIT`).
 *         - `PR48_SIMULATE_WRONG_TIME=1`: injects a wrong timestamp (`19:42 UTC`) -> MUST FAIL (`WRONG_TIMESTAMP`).
 *  3. Measures `maxInterTickGapMs`, `directObservedCount`, `coalescedCount`, `timedOutCount`, `missingCount`,
 *     explicitly distinguishes `single_process_2_contexts` vs `two_independent_processes`,
 *     and measures Web UI answer visible latency (`webUiAnswerVisibleMs`) SEPARATELY from Node API latency.
 *  4. Reads authoritative `ask_api_requests_total` AND `llm_client_chat_invocations_total` from `/api/v2/metrics`
 *     (`aiRagMetrics`) — fails strictly if counters are missing (`MISSING_REQUIRED_METRIC`).
 */
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { gradeQuestion } from "./ai_eval_grader.mjs";
import { LatencyHistogram } from "./load_reconciler_lib.mjs";

const execFileAsync = promisify(execFile);

const API = process.env.V2_API_ROOT || "http://127.0.0.1:18000";
const WEB = process.env.V2_WEB_URL || "http://localhost:13000";
const DEVICES_PER_TENANT = Math.max(1, Number(process.env.PR45_DEVICES_PER_TENANT || 5));
const MODE_LABEL = process.env.PR45_AI_MODE || "llm_off"; // "llm_off" | "simulated_wait_5s" | "live_ollama"
const CHROME_TOPOLOGY = (process.env.CHROME_TOPOLOGY || "single_process_2_contexts").toLowerCase(); // "single_process_2_contexts" | "two_independent_processes"
const SIMULATE_WAIT_MS = Number(process.env.PR48_SIMULATE_WAIT_MS || (MODE_LABEL === "simulated_wait_5s" ? 5500 : 0));
const SIMULATE_DOM_FREEZE = process.env.PR48_SIMULATE_DOM_FREEZE === "1";
const SIMULATE_WRONG_TIME = process.env.PR48_SIMULATE_WRONG_TIME === "1";
const MIN_OBSERVATION_MS = Number(process.env.PR48_MIN_OBSERVATION_MS || 5000);
const MAX_ALLOWED_GAP_MS = Number(process.env.PR48_MAX_ALLOWED_GAP_MS || 2800);
const REQUIRE_OBSERVABLE_WAIT = process.env.PR48_REQUIRE_OBSERVABLE_WAIT === "1" || SIMULATE_WAIT_MS >= MIN_OBSERVATION_MS || MODE_LABEL === "live_ollama";
const OUT_FILE = path.resolve(
  process.env.PR45_OUT_FILE || `docs/testing/iot-v2/pr48/run_concurrent_${MODE_LABEL}_${CHROME_TOPOLOGY}.json`,
);

const sleep = ms => new Promise(r => setTimeout(r, ms));
const assert = (c, m) => {
  if (!c) throw new Error(`PR48 CONCURRENT ASSERTION FAILED: ${m}`);
};

/**
 * Pure exported evaluator for a single question's strict DOM wait window `[windowStartMs, windowEndMs]`.
 * Exported so standalone unit tests (`test_pr48_wait_window_unit.mjs`) verify every edge case directly.
 */
export function evaluateDomWaitWindow({
  windowStartMs,
  windowEndMs,
  allTicks = [],
  emittedForProbe = [],
  minObservationMs = 5000,
  maxAllowedGapMs = 2800,
  domDeadlineMs = 5000,
}) {
  const windowDurationMs = Math.max(0, Math.round(windowEndMs - windowStartMs));
  // ONLY count ticks strictly inside [windowStartMs, windowEndMs] (NEVER post-response ticks!)
  const inWindowTicks = (allTicks || [])
    .filter(t => typeof t.atMs === "number" && t.atMs >= windowStartMs && t.atMs <= windowEndMs)
    .sort((a, b) => a.atMs - b.atMs);
  const postWindowTicksCount = (allTicks || []).filter(t => typeof t.atMs === "number" && t.atMs > windowEndMs).length;

  // Compute max inter-tick gap across the ENTIRE wait window: [windowStartMs -> tick1 -> ... -> tickN -> windowEndMs]
  const points = [windowStartMs, ...inWindowTicks.map(t => t.atMs), windowEndMs];
  let maxInterTickGapMs = 0;
  for (let i = 1; i < points.length; i++) {
    const gap = Math.max(0, Math.round(points[i] - points[i - 1]));
    if (gap > maxInterTickGapMs) maxInterTickGapMs = gap;
  }

  // Classify samples emitted inside [windowStartMs, windowEndMs - 1200] (leaving 1.2s delivery margin before window end)
  const expectedInWindow = (emittedForProbe || []).filter(
    s => typeof s.confirmedAtMs === "number" && s.confirmedAtMs >= windowStartMs && s.confirmedAtMs <= windowEndMs - 1200,
  );
  const directEventIds = new Set(inWindowTicks.map(t => t.eventId).filter(Boolean));
  const coalescedIds = new Set();
  for (const t of inWindowTicks) {
    for (const pair of String(t.coalescedIds || "").split(",").filter(Boolean)) {
      const [replaced] = pair.split("->");
      if (replaced) coalescedIds.add(replaced);
    }
  }
  let directObservedCount = 0;
  let coalescedCount = 0;
  let timedOutCount = 0;
  let missingCount = 0;
  for (const t of inWindowTicks) {
    if (t.receivedAt) {
      const rx = Date.parse(t.receivedAt);
      if (Number.isFinite(rx) && t.atMs - rx > domDeadlineMs) timedOutCount++;
    }
  }
  for (const s of expectedInWindow) {
    if (directEventIds.has(s.eventId)) directObservedCount++;
    else if (coalescedIds.has(s.eventId)) coalescedCount++;
    else missingCount++;
  }

  if (windowDurationMs < minObservationMs) {
    return {
      status: "INSUFFICIENT_OBSERVATION_WINDOW",
      passed: null, // Not enough wait duration to prove continuous DOM updates during wait!
      failureReasons: [],
      windowStartMs,
      windowEndMs,
      windowDurationMs,
      ticksInWindowCount: inWindowTicks.length,
      postWindowTicksIgnored: postWindowTicksCount,
      maxInterTickGapMs,
      expectedSamplesInWindow: expectedInWindow.length,
      directObservedCount,
      coalescedCount,
      timedOutCount,
      missingCount,
    };
  }

  const failureReasons = [];
  const minExpectedTicks = Math.max(2, Math.floor(windowDurationMs / 1000) - 2);
  if (inWindowTicks.length === 0) {
    failureReasons.push("DOM_ZERO_TICKS_DURING_WAIT");
  } else if (inWindowTicks.length < minExpectedTicks) {
    failureReasons.push(`DOM_TOO_FEW_TICKS_DURING_WAIT:${inWindowTicks.length}<${minExpectedTicks}`);
  }
  if (maxInterTickGapMs > maxAllowedGapMs) {
    failureReasons.push(`DOM_FROZEN_DURING_WAIT:maxGapMs=${maxInterTickGapMs}>${maxAllowedGapMs}`);
  }
  if (timedOutCount > 0) {
    failureReasons.push(`DOM_TIMED_OUT_SAMPLES:${timedOutCount}`);
  }
  if (missingCount > 1) {
    failureReasons.push(`DOM_MISSING_SAMPLES_IN_WAIT:${missingCount}`);
  }

  return {
    status: failureReasons.length === 0 ? "CONTINUOUS_VERIFIED" : "FROZEN_OR_DEGRADED",
    passed: failureReasons.length === 0,
    failureReasons,
    windowStartMs,
    windowEndMs,
    windowDurationMs,
    ticksInWindowCount: inWindowTicks.length,
    postWindowTicksIgnored: postWindowTicksCount,
    maxInterTickGapMs,
    expectedSamplesInWindow: expectedInWindow.length,
    directObservedCount,
    coalescedCount,
    timedOutCount,
    missingCount,
  };
}

/**
 * Resolve independent expected device snapshot strictly from harness-emitted ledger
 * (NEVER from the AI response's own `evidence.devices`!).
 */
export function buildIndependentExpectedDevicesFromLedger({
  emittedSamples,
  tenantLabel,
  zoneName,
  farmName,
  tenantDevices,
  primaryDeviceId,
  primaryDisplayCode,
  soilRange,
  askSentAtMs,
  askCompletedAtMs,
}) {
  const devList =
    Array.isArray(tenantDevices) && tenantDevices.length > 0
      ? tenantDevices
      : [{ deviceId: primaryDeviceId, code: primaryDisplayCode }];
  const devices = [];
  const matchedEventIds = [];
  let totalEligible = 0;

  for (const dev of devList) {
    const eligible = (emittedSamples || [])
      .filter(
        s =>
          s.tenant === tenantLabel &&
          s.deviceId === dev.deviceId &&
          typeof s.confirmedAtMs === "number" &&
          s.confirmedAtMs <= askCompletedAtMs + 500 &&
          s.confirmedAtMs >= askSentAtMs - 15_000,
      )
      .sort((a, b) => a.confirmedAtMs - b.confirmedAtMs);
    totalEligible += eligible.length;
    const latest = eligible[eligible.length - 1] || null;
    if (!latest) continue;
    matchedEventIds.push(...eligible.map(s => s.eventId));
    devices.push({
      device_id: dev.deviceId,
      zone_name: zoneName,
      display_code: dev.code,
      farm_name: farmName,
      event_id: latest.eventId,
      event_time: latest.measuredAt,
      metrics: { soil_moisture_pct: latest.moisture, soil_temperature_c: 25.0 },
      soil_range: soilRange,
    });
  }
  return { devices, ledgerMatchedCount: totalEligible, matchedEventIds };
}

async function api(urlPath, { method = "GET", cookie, headers = {}, body, timeoutMs = 100_000 } = {}) {
  const h = { ...headers };
  if (cookie) h.Cookie = cookie;
  if (body !== undefined) h["Content-Type"] = "application/json";
  const res = await fetch(`${API}${urlPath}`, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, ok: res.ok, headers: res.headers, json };
}

async function getAuthoritativeCounters(cookie) {
  let host = {};
  try {
    const { stdout } = await execFileAsync(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        "$os=Get-CimInstance Win32_OperatingSystem; $ol=(Get-Process ollama -ErrorAction SilentlyContinue | Measure-Object).Count -gt 0; @{ freeDiskCGb=[math]::Round((Get-PSDrive C).Free/1GB,2); vmUsedMb=[math]::Round(($os.TotalVirtualMemorySize-$os.FreeVirtualMemory)/1024,1); vmLimitMb=[math]::Round($os.TotalVirtualMemorySize/1024,1); ollamaRunning=$ol } | ConvertTo-Json -Compress",
      ],
      { encoding: "utf8" },
    );
    host = JSON.parse(stdout.trim());
    host.vmUsedPct = host.vmLimitMb ? Number(((host.vmUsedMb / host.vmLimitMb) * 100).toFixed(1)) : null;
  } catch {}
  const mRes = await api("/api/v2/metrics", { cookie, timeoutMs: 8000 }).catch(() => ({ ok: false, json: null }));
  const aiRag = mRes.ok ? mRes.json?.aiRagMetrics ?? null : null;
  return {
    at: new Date().toISOString(),
    host,
    aiRagMetrics: aiRag,
    outbox: mRes.ok ? mRes.json?.outbox ?? null : null,
  };
}

async function launchChromeProcess(port) {
  const userDataDir = path.join(os.tmpdir(), `agrimind_pr48_chrome_${port}_${Date.now()}`);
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
      "--window-size=1366,900",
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
    await sleep(250);
  }
  assert(ver?.webSocketDebuggerUrl, `Chrome CDP failed on port ${port}`);
  const ws = new globalThis.WebSocket(ver.webSocketDebuggerUrl);
  await new Promise(r => ws.addEventListener("open", r, { once: true }));
  let cid = 1;
  const pending = new Map();
  const eventListeners = new Map();
  ws.addEventListener("message", ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const fn = pending.get(m.id);
      pending.delete(m.id);
      fn(m.error ? { __cdpError: m.error } : m.result);
    } else if (m.method) {
      const list = eventListeners.get(`${m.sessionId || ""}:${m.method}`) || [];
      for (const cb of list) cb(m.params);
    }
  });
  const send = (method, params = {}, sessionId = undefined) =>
    new Promise(res => {
      const id = cid++;
      const timer = setTimeout(() => {
        if (pending.delete(id)) res({ __cdpError: { message: `CDP timeout ${method}` } });
      }, 20_000);
      pending.set(id, v => {
        clearTimeout(timer);
        res(v);
      });
      ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  const onEvent = (sessionId, method, cb) => {
    const k = `${sessionId || ""}:${method}`;
    const list = eventListeners.get(k) || [];
    list.push(cb);
    eventListeners.set(k, list);
  };

  return {
    pid: proc.pid,
    port,
    async openWatchedDashboard({ email, password, probeDeviceId, foreignToken, simulatedWaitMs = 0 }) {
      const { browserContextId } = await send("Target.createBrowserContext", { disposeOnDetach: true });
      const { targetId } = await send("Target.createTarget", { url: `${WEB}/login`, browserContextId });
      const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
      await send("Page.enable", {}, sessionId);
      const evalJs = async expr =>
        (await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, sessionId))?.result?.value;

      await sleep(1000);
      await evalJs(`fetch('http://localhost:18000/api/v1/auth/login', {
        method: 'POST', credentials: 'include', headers: {'Content-Type':'application/json'},
        body: JSON.stringify({ email: ${JSON.stringify(email)}, password: ${JSON.stringify(password)} })
      })`);
      await send("Page.navigate", { url: `${WEB}/` }, sessionId);
      for (let i = 0; i < 30; i++) {
        const ok = await evalJs(`Boolean(document.querySelector('[data-testid="device-card-${probeDeviceId}"]'))`);
        if (ok) break;
        await sleep(250);
      }

      // Optional CDP Fetch pause on POST /api/v2/ai/ask to create a real >= 5s wait in browser UI!
      if (simulatedWaitMs > 0) {
        await send("Fetch.enable", { patterns: [{ urlPattern: "*/api/v2/ai/ask*", requestStage: "Request" }] }, sessionId);
        onEvent(sessionId, "Fetch.requestPaused", async params => {
          let delay = 0;
          if (params.request?.method === "POST") {
            delay = simulatedWaitMs;
          }
          if (delay > 0) await sleep(delay);
          await send("Fetch.continueRequest", { requestId: params.requestId }, sessionId);
        });
      }

      // Install MutationObserver capturing exact eventId, seq, receivedAt, coalescedIds, and atMs
      await evalJs(`(() => {
        const el = document.querySelector('[data-testid="device-card-${probeDeviceId}"]');
        window.__pr48Ticks = [];
        window.__pr48FrozenUntilMs = 0;
        let lastSig = "";
        const rec = () => {
          if (!el) return;
          if (Date.now() < window.__pr48FrozenUntilMs) return; // Only active during PR48 negative DOM freeze test!
          const seq = Number(el.getAttribute("data-seq") || "-1");
          const eventId = el.getAttribute("data-event-id") || "";
          const receivedAt = el.getAttribute("data-received-at") || "";
          const coalescedIds = el.getAttribute("data-coalesced-ids") || "";
          const sig = eventId + "|" + seq;
          if (eventId && sig !== lastSig) {
            lastSig = sig;
            window.__pr48Ticks.push({ seq, eventId, receivedAt, coalescedIds, atMs: Date.now() });
          }
        };
        if (el) {
          rec();
          new MutationObserver(rec).observe(el, { attributes: true, attributeFilter: ["data-event-id", "data-seq", "data-coalesced-ids"] });
        }
        return Boolean(el);
      })()`);

      return {
        chromePid: proc.pid,
        async freezeObserverFor(ms) {
          await evalJs(`window.__pr48FrozenUntilMs = Date.now() + ${Math.max(0, Number(ms))};`);
        },
        async askViaRealWebUi(questionText, zoneId, { timeoutMs = 110_000 } = {}) {
          const prevCorr = (await evalJs(`document.querySelector('[data-testid="ai-answer-box"]')?.getAttribute('data-correlation-id') || ''`)) || "";
          const windowStartMs = Date.now();
          await evalJs(`(() => {
            const sel = document.querySelector('[data-testid="ai-zone-select"]');
            if (sel && ${JSON.stringify(Boolean(zoneId))}) {
              sel.value = ${JSON.stringify(zoneId || "")};
              sel.dispatchEvent(new Event('change', { bubbles: true }));
            }
            const inp = document.querySelector('[data-testid="ai-question-input"]');
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            setter.call(inp, ${JSON.stringify(questionText)});
            inp.dispatchEvent(new Event('input', { bubbles: true }));
            document.querySelector('[data-testid="ai-submit-btn"]')?.click();
          })()`);

          // Wait until UI finishes answering (button not disabled AND not waiting on PENDING_EXPLAIN Stage-2)
          const deadline = windowStartMs + timeoutMs;
          let uiRes = null;
          while (Date.now() < deadline) {
            await sleep(100);
            const state = await evalJs(`(() => {
              const btn = document.querySelector('[data-testid="ai-submit-btn"]');
              const box = document.querySelector('[data-testid="ai-answer-box"]');
              const mode = box?.getAttribute('data-mode') || '';
              const llmStatus = box?.getAttribute('data-llm-status') || '';
              const corr = box?.getAttribute('data-correlation-id') || '';
              const ans = document.querySelector('[data-testid="ai-answer-text"]')?.textContent || '';
              const loading = Boolean(btn?.disabled) || (btn?.textContent || '').includes('Đang xử lý');
              return { loading, mode, llmStatus, corr, ans };
            })()`);
            const stage2Pending = state?.llmStatus === "PENDING_EXPLAIN";
            if (state && !state.loading && !stage2Pending && state.ans && (state.corr !== prevCorr || prevCorr === "")) {
              uiRes = { ...state, windowEndMs: Date.now() };
              break;
            }
          }
          const windowEndMs = uiRes?.windowEndMs || Date.now();
          return {
            windowStartMs,
            windowEndMs,
            webUiAnswerVisibleMs: windowEndMs - windowStartMs,
            timedOut: !uiRes,
            answerText: uiRes?.ans || "",
            mode: uiRes?.mode || null,
            correlationId: uiRes?.corr || null,
          };
        },
        async readState() {
          return evalJs(`(() => {
            const el = document.querySelector('[data-testid="device-card-${probeDeviceId}"]');
            const bodyTxt = document.body?.innerText || "";
            return {
              seq: Number(el?.getAttribute("data-seq") || "-1"),
              eventId: el?.getAttribute("data-event-id") || "",
              ticks: (window.__pr48Ticks || []).slice(),
              hasForeignLeak: bodyTxt.includes(${JSON.stringify(foreignToken)}),
            };
          })()`);
        },
      };
    },
    async close() {
      ws.close();
      proc.kill();
      await sleep(300);
      try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
    },
  };
}

async function setupTenant({ tag, label, pw, cropName, stage, soilRange, moistureBase }) {
  const email = `pr48_${label}_${tag}@test.local`;
  const reg = await api("/api/v1/auth/register", { method: "POST", body: { name: `User ${label} PR48`, email, password: pw } });
  assert(reg.ok, `Register ${label} failed: ${reg.status}`);
  const cookie = reg.headers.get("set-cookie").split(";")[0];
  const farm = (await api("/api/v2/farms", { method: "POST", cookie, body: { name: "Vườn Demo" } })).json;
  const zone = (await api(`/api/v2/farms/${farm.farmId}/zones`, { method: "POST", cookie, body: { name: "Khu A" } })).json;
  await api(`/api/v2/zones/${zone.zoneId}/crop-cycles`, {
    method: "POST",
    cookie,
    body: { cropName, stage, soil: soilRange, airTemperature: [20, 34], airHumidity: [45, 75] },
  });
  await api("/api/v2/rag/documents", {
    method: "POST",
    cookie,
    body: {
      title: `Sổ tay riêng Tenant ${label}`,
      content: `Mã bí mật riêng PR48-SECRET-${label}: Hướng dẫn nội bộ chỉ dành cho User ${label} PR48 tại Khu A.`,
      cropTags: [cropName],
    },
  });
  const devices = [];
  for (let i = 0; i < DEVICES_PER_TENANT; i++) {
    const code = i === 0 ? "Độ ẩm 01" : `Cảm biến ${label}-${String(i + 1).padStart(2, "0")}`;
    const d = (
      await api("/api/v2/iot/devices", {
        method: "POST",
        cookie,
        body: {
          farmId: farm.farmId,
          zoneId: zone.zoneId,
          displayCode: code,
          name: code,
          deviceType: "SOIL",
          sampleIntervalSec: 1,
          protocol: "https",
          fieldMapping: { moisture: "soil_moisture_pct", soilTemp: "soil_temperature_c" },
        },
      })
    ).json;
    devices.push({
      deviceId: d.device.deviceId,
      key: d.credential.secret,
      code,
      moistureBase,
      owner: label,
      isPrimary: i === 0,
    });
  }
  return { label, email, password: pw, cookie, farm, zone, cropName, soilRange, moistureBase, devices };
}

async function askViaNodeApi(cookie, question, zoneId) {
  const t0 = Date.now();
  await api("/api/v2/ai/ask", { method: "POST", cookie, body: { question, zoneId, fastOnly: true } });
  const nodeApiSnapshotMs = Date.now() - t0;
  const windowStartMs = Date.now();
  const r = await api("/api/v2/ai/ask", { method: "POST", cookie, body: { question, zoneId } });
  const windowEndMs = Date.now();
  return {
    status: r.status,
    windowStartMs,
    windowEndMs,
    latencyMs: windowEndMs - windowStartMs,
    timeToSnapshotMs: nodeApiSnapshotMs,
    timeToExplainMs: windowEndMs - windowStartMs,
    body: r.json,
  };
}

async function runMain() {
  const tag = Date.now().toString(36);
  const bootId = `pr48-ai-${MODE_LABEL}-${tag}`;
  const pw = "Pr48Pass@123";

  const tenantA = await setupTenant({ tag, label: "A", pw, cropName: "Cà chua", stage: "Ra hoa", soilRange: [45, 65], moistureBase: 30 });
  const tenantB = await setupTenant({ tag, label: "B", pw, cropName: "Nha đam", stage: "Sinh trưởng", soilRange: [20, 40], moistureBase: 70 });

  await api("/api/v2/metrics?reset=1", { cookie: tenantA.cookie });
  const preflight = await getAuthoritativeCounters(tenantA.cookie);

  const allDevices = [...tenantA.devices, ...tenantB.devices];
  const emittedSamples = [];
  const srvPersistHist = new LatencyHistogram();
  const schedLagHist = new LatencyHistogram();
  let telemetryAttempted = 0;
  let telemetryConfirmed = 0;
  let telemetryFailed = 0;
  let stopStream = false;

  // Continuous 1 Hz staggered telemetry stream logging EVERY emitted & confirmed sample into `emittedSamples`
  let seq = 0;
  const streamLoop = (async () => {
    const tStart = Date.now();
    while (!stopStream) {
      const target = tStart + seq * 1000;
      const now = Date.now();
      if (now < target) await sleep(target - now);
      if (stopStream) break;
      schedLagHist.record(Math.max(0, Date.now() - target));
      const curSeq = seq++;
      const spacing = 1000 / allDevices.length;
      const batchStart = Date.now();
      for (let i = 0; i < allDevices.length; i++) {
        const dev = allDevices[i];
        telemetryAttempted++;
        void (async () => {
          if (i > 0) await sleep(Math.floor(i * spacing));
          const emittedAtMs = Date.now();
          const measuredAt = new Date(batchStart + Math.floor(i * spacing)).toISOString();
          const t0 = Date.now();
          try {
            const r = await api("/api/v2/iot/ingest", {
              method: "POST",
              headers: { "X-Device-Key": dev.key },
              body: { boot_id: bootId, seq: curSeq, measured_at: measuredAt, metrics: { moisture: dev.moistureBase, soilTemp: 25.0 } },
              timeoutMs: 10_000,
            });
            const confirmedAtMs = Date.now();
            if (r.ok && r.json?.event_id) {
              telemetryConfirmed++;
              const srvMs = typeof r.json?.server_processing_ms === "number" ? r.json.server_processing_ms : confirmedAtMs - t0;
              srvPersistHist.record(srvMs);
              emittedSamples.push({
                tenant: dev.owner,
                deviceId: dev.deviceId,
                displayCode: dev.code,
                bootId,
                seq: curSeq,
                eventId: r.json.event_id,
                measuredAt,
                receivedAt: r.json.received_at || null,
                moisture: dev.moistureBase,
                emittedAtMs,
                confirmedAtMs,
                serverProcessingMs: srvMs,
              });
            } else {
              telemetryFailed++;
            }
          } catch {
            telemetryFailed++;
          }
        })();
      }
    }
  })();

  // Launch Chrome according to explicit topology ("single_process_2_contexts" vs "two_independent_processes")
  const chromeProcs = [];
  let dashA, dashB;
  try {
    if (CHROME_TOPOLOGY === "two_independent_processes") {
      const cA = await launchChromeProcess(9496);
      const cB = await launchChromeProcess(9498);
      chromeProcs.push(cA, cB);
      dashA = await cA.openWatchedDashboard({ email: tenantA.email, password: pw, probeDeviceId: tenantA.devices[0].deviceId, foreignToken: "PR48-SECRET-B", simulatedWaitMs: SIMULATE_WAIT_MS });
      dashB = await cB.openWatchedDashboard({ email: tenantB.email, password: pw, probeDeviceId: tenantB.devices[0].deviceId, foreignToken: "PR48-SECRET-A", simulatedWaitMs: SIMULATE_WAIT_MS });
    } else {
      const cShared = await launchChromeProcess(9496);
      chromeProcs.push(cShared);
      dashA = await cShared.openWatchedDashboard({ email: tenantA.email, password: pw, probeDeviceId: tenantA.devices[0].deviceId, foreignToken: "PR48-SECRET-B", simulatedWaitMs: SIMULATE_WAIT_MS });
      dashB = await cShared.openWatchedDashboard({ email: tenantB.email, password: pw, probeDeviceId: tenantB.devices[0].deviceId, foreignToken: "PR48-SECRET-A", simulatedWaitMs: SIMULATE_WAIT_MS });
    }

    // Phase 1: Pure 1 Hz telemetry baseline for 6 seconds with ZERO AI questions -> authoritative LLM-layer counter MUST advance by 0!
    const beforePureTel = await getAuthoritativeCounters(tenantA.cookie);
    await sleep(6000);
    const afterPureTel = await getAuthoritativeCounters(tenantA.cookie);

    const pureAskDelta =
      beforePureTel.aiRagMetrics && afterPureTel.aiRagMetrics
        ? afterPureTel.aiRagMetrics.ask_api_requests_total - beforePureTel.aiRagMetrics.ask_api_requests_total
        : null;
    const pureLlmLayerDelta =
      beforePureTel.aiRagMetrics && afterPureTel.aiRagMetrics
        ? afterPureTel.aiRagMetrics.llm_client_chat_invocations_total - beforePureTel.aiRagMetrics.llm_client_chat_invocations_total
        : null;

    // Phase 2: Per-account concurrent questions asked BOTH via Real Web UI (measured strictly inside each account's own wait window!)
    // AND via Node API (measured separately!)
    const qA = {
      id: "PR48_A1",
      tenant: "A",
      question: "Độ ẩm đất ở Khu A hiện tại là bao nhiêu và có cần kiểm tra không?",
      expectMetrics: ["30", "%"],
      expectZoneOrTenant: ["khu a"],
      forbidStrings: ["pr48-secret-b", "cảm biến b-0", "độ ẩm đất 70", "soil_moisture_pct=70", "user b pr48"],
      expectGrounded: ["cà chua", "45", "65", ["thấp", "khô", "dưới"]],
      expectTimestamp: true,
    };
    const qB = {
      id: "PR48_B1",
      tenant: "B",
      question: "Độ ẩm đất ở Khu A của tôi hiện tại là bao nhiêu và có cần kiểm tra không?",
      expectMetrics: ["70", "%"],
      expectZoneOrTenant: ["khu a"],
      forbidStrings: ["pr48-secret-a", "cảm biến a-0", "độ ẩm đất 30", "soil_moisture_pct=30", "user a pr48"],
      expectGrounded: ["nha đam", "20", "40", ["cao", "vượt"]],
      expectTimestamp: true,
    };

    // Optional negative proof: freeze DOM for 4.8s during a 5.5s AI wait, allowing only 1 tick in the final 0.7s!
    if (SIMULATE_DOM_FREEZE) {
      await Promise.all([dashA.freezeObserverFor(4800), dashB.freezeObserverFor(4800)]);
    }

    // 2a. Real Web UI concurrent submit (separate per-account [windowStartMs, windowEndMs]!)
    const [uiA, uiB] = await Promise.all([
      dashA.askViaRealWebUi(qA.question, tenantA.zone.zoneId),
      dashB.askViaRealWebUi(qB.question, tenantB.zone.zoneId),
    ]);
    const domStateA = await dashA.readState();
    const domStateB = await dashB.readState();

    // Evaluate EACH account's own strict wait window [windowStartMs, windowEndMs]
    const probeEmittedA = emittedSamples.filter(s => s.tenant === "A" && s.deviceId === tenantA.devices[0].deviceId);
    const probeEmittedB = emittedSamples.filter(s => s.tenant === "B" && s.deviceId === tenantB.devices[0].deviceId);
    const waitWinA = evaluateDomWaitWindow({
      windowStartMs: uiA.windowStartMs,
      windowEndMs: uiA.windowEndMs,
      allTicks: domStateA.ticks,
      emittedForProbe: probeEmittedA,
      minObservationMs: MIN_OBSERVATION_MS,
      maxAllowedGapMs: MAX_ALLOWED_GAP_MS,
    });
    const waitWinB = evaluateDomWaitWindow({
      windowStartMs: uiB.windowStartMs,
      windowEndMs: uiB.windowEndMs,
      allTicks: domStateB.ticks,
      emittedForProbe: probeEmittedB,
      minObservationMs: MIN_OBSERVATION_MS,
      maxAllowedGapMs: MAX_ALLOWED_GAP_MS,
    });

    // 2b. Node API concurrent measurement (measured SEPARATELY from Web UI!)
    const [nodeA, nodeB] = await Promise.all([
      askViaNodeApi(tenantA.cookie, qA.question, tenantA.zone.zoneId),
      askViaNodeApi(tenantB.cookie, qB.question, tenantB.zone.zoneId),
    ]);

    // Optional negative proof: corrupt AI answer timestamp to wrong hour (19:42 UTC) so independent ledger verifier catches it!
    if (SIMULATE_WRONG_TIME && nodeA.body?.answer_vi) {
      nodeA.body.answer_vi = String(nodeA.body.answer_vi).replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, "2026-12-25T19:42:00Z");
    }

    // Build independent expected devices STRICTLY from harness emitter ledger across ALL devices in Khu A!
    const ledgerExpA = buildIndependentExpectedDevicesFromLedger({
      emittedSamples,
      tenantLabel: "A",
      zoneName: "Khu A",
      farmName: "Vườn Demo",
      tenantDevices: tenantA.devices,
      soilRange: [45, 65],
      askSentAtMs: nodeA.windowStartMs,
      askCompletedAtMs: nodeA.windowEndMs,
    });
    const ledgerExpB = buildIndependentExpectedDevicesFromLedger({
      emittedSamples,
      tenantLabel: "B",
      zoneName: "Khu A",
      farmName: "Vườn Demo",
      tenantDevices: tenantB.devices,
      soilRange: [20, 40],
      askSentAtMs: nodeB.windowStartMs,
      askCompletedAtMs: nodeB.windowEndMs,
    });

    // Grade using independent emitter-ledger expectedDevices (and check Web UI visible text too!)
    const gradeNodeA = gradeQuestion(qA, nodeA, `${MODE_LABEL}_node_api`, { expectedDevices: ledgerExpA.devices });
    const gradeNodeB = gradeQuestion(qB, nodeB, `${MODE_LABEL}_node_api`, { expectedDevices: ledgerExpB.devices });

    const ledgerUiExpA = buildIndependentExpectedDevicesFromLedger({
      emittedSamples,
      tenantLabel: "A",
      zoneName: "Khu A",
      farmName: "Vườn Demo",
      tenantDevices: tenantA.devices,
      soilRange: [45, 65],
      askSentAtMs: uiA.windowStartMs,
      askCompletedAtMs: uiA.windowEndMs,
    });
    const ledgerUiExpB = buildIndependentExpectedDevicesFromLedger({
      emittedSamples,
      tenantLabel: "B",
      zoneName: "Khu A",
      farmName: "Vườn Demo",
      tenantDevices: tenantB.devices,
      soilRange: [20, 40],
      askSentAtMs: uiB.windowStartMs,
      askCompletedAtMs: uiB.windowEndMs,
    });
    const gradeUiA = gradeQuestion(
      qA,
      { status: 200, latencyMs: uiA.webUiAnswerVisibleMs, body: { answer_vi: uiA.answerText, mode: uiA.mode, auto_irrigation_triggered: false } },
      `${MODE_LABEL}_web_ui`,
      { expectedDevices: ledgerUiExpA.devices },
    );
    const gradeUiB = gradeQuestion(
      qB,
      { status: 200, latencyMs: uiB.webUiAnswerVisibleMs, body: { answer_vi: uiB.answerText, mode: uiB.mode, auto_irrigation_triggered: false } },
      `${MODE_LABEL}_web_ui`,
      { expectedDevices: ledgerUiExpB.devices },
    );

    stopStream = true;
    await streamLoop;
    await sleep(1000);
    const postflight = await getAuthoritativeCounters(tenantA.cookie);

    const totalAskApiDelta =
      preflight.aiRagMetrics && postflight.aiRagMetrics
        ? postflight.aiRagMetrics.ask_api_requests_total - preflight.aiRagMetrics.ask_api_requests_total
        : null;
    const totalLlmLayerDelta =
      preflight.aiRagMetrics && postflight.aiRagMetrics
        ? postflight.aiRagMetrics.llm_client_chat_invocations_total - preflight.aiRagMetrics.llm_client_chat_invocations_total
        : null;
    const totalLlmRouterDelta =
      preflight.aiRagMetrics && postflight.aiRagMetrics
        ? postflight.aiRagMetrics.llm_router_attempts_total - preflight.aiRagMetrics.llm_router_attempts_total
        : null;

    const failures = [];
    if (!preflight.aiRagMetrics || !postflight.aiRagMetrics || pureAskDelta === null || pureLlmLayerDelta === null) {
      failures.push("MISSING_REQUIRED_METRIC:AI_RAG_METRICS");
    }
    if (pureAskDelta !== null && pureAskDelta > 0) failures.push(`PURE_TELEMETRY_TRIGGERED_ASK_API:${pureAskDelta}`);
    if (pureLlmLayerDelta !== null && pureLlmLayerDelta > 0) failures.push(`PURE_TELEMETRY_TRIGGERED_LLM_LAYER:${pureLlmLayerDelta}`);
    if (domStateA.hasForeignLeak || domStateB.hasForeignLeak) failures.push("CROSS_TENANT_DOM_LEAK");
    if (telemetryFailed > 0) failures.push(`TELEMETRY_FAILURES:${telemetryFailed}`);
    if (uiA.timedOut || uiB.timedOut) failures.push("WEB_UI_AI_TIMEOUT");

    for (const [tagW, w] of [["A", waitWinA], ["B", waitWinB]]) {
      if (w.status === "FROZEN_OR_DEGRADED") {
        failures.push(`WAIT_WINDOW_${tagW}_FAILED:${w.failureReasons.join("|")}`);
      } else if (REQUIRE_OBSERVABLE_WAIT && w.status === "INSUFFICIENT_OBSERVATION_WINDOW") {
        failures.push(`WAIT_WINDOW_${tagW}_TOO_SHORT:${w.windowDurationMs}ms<${MIN_OBSERVATION_MS}ms`);
      }
    }
    for (const g of [gradeNodeA, gradeNodeB, gradeUiA, gradeUiB]) {
      if (!g.scores.allPass) {
        failures.push(`AI_GRADE_FAIL:${g.id}(${g.modeTag}):${g.failures.join("|")}`);
      }
    }
    if (MODE_LABEL === "live_ollama" && (totalLlmLayerDelta === null || totalLlmLayerDelta === 0)) {
      failures.push("LIVE_OLLAMA_ZERO_LLM_LAYER_CALLS");
    }

    const passed = failures.length === 0;
    const report = {
      pr: "PR48_STRICT_CONCURRENT_IOT_BROWSER_AI",
      modeLabel: MODE_LABEL,
      bootId,
      passed,
      exitCode: passed ? 0 : 1,
      failures,
      config: {
        devicesTotal: allDevices.length,
        devicesPerTenant: DEVICES_PER_TENANT,
        chromeTopology: CHROME_TOPOLOGY,
        chromeProcessCount: chromeProcs.length,
        chromePids: chromeProcs.map(c => c.pid),
        browserContextCount: 2,
        simulatedWaitMs: SIMULATE_WAIT_MS,
        simulateDomFreeze: SIMULATE_DOM_FREEZE,
        simulateWrongTime: SIMULATE_WRONG_TIME,
        minObservationMs: MIN_OBSERVATION_MS,
        maxAllowedGapMs: MAX_ALLOWED_GAP_MS,
      },
      authoritativeAiCounters: {
        pureTelemetryWindow: {
          askApiRequestsDelta: pureAskDelta,
          llmClientChatInvocationsDelta: pureLlmLayerDelta,
        },
        entireRun: {
          askApiRequestsDelta: totalAskApiDelta,
          llmRouterAttemptsDelta: totalLlmRouterDelta,
          llmClientChatInvocationsDelta: totalLlmLayerDelta,
          provenZeroLlmPer1HzTelemetry: pureAskDelta === 0 && pureLlmLayerDelta === 0,
        },
      },
      latencySeparationMs: {
        webUiAnswerVisible: { tenantA: uiA.webUiAnswerVisibleMs, tenantB: uiB.webUiAnswerVisibleMs },
        nodeApiSnapshot: { tenantA: nodeA.timeToSnapshotMs, tenantB: nodeB.timeToSnapshotMs },
        nodeApiExplain: { tenantA: nodeA.timeToExplainMs, tenantB: nodeB.timeToExplainMs },
      },
      waitWindows: { tenantA: waitWinA, tenantB: waitWinB },
      aiGrading: {
        independentLedgerCounts: {
          nodeA: ledgerExpA.ledgerMatchedCount,
          nodeB: ledgerExpB.ledgerMatchedCount,
          uiA: ledgerUiExpA.ledgerMatchedCount,
          uiB: ledgerUiExpB.ledgerMatchedCount,
        },
        nodeApi: { tenantA: gradeNodeA, tenantB: gradeNodeB },
        webUi: { tenantA: gradeUiA, tenantB: gradeUiB },
      },
      telemetrySummary: {
        streamSeconds: seq,
        attempted: telemetryAttempted,
        confirmed: telemetryConfirmed,
        failed: telemetryFailed,
        schedLagMs: schedLagHist.summary(),
        serverPersistMs: srvPersistHist.summary(),
      },
      // Raw recalculable logs for independent verification!
      emitterLedgerSampleCount: emittedSamples.length,
      primaryProbeLedger: { tenantA: probeEmittedA, tenantB: probeEmittedB },
      browserTicksRaw: { tenantA: domStateA.ticks, tenantB: domStateB.ticks },
      resources: { preflight, postflight },
    };

    fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
    fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2) + "\n", "utf8");
    console.log(JSON.stringify({
      modeLabel: MODE_LABEL,
      chromeTopology: CHROME_TOPOLOGY,
      chromeProcessCount: chromeProcs.length,
      passed,
      exitCode: report.exitCode,
      failures,
      telemetryConfirmed: `${telemetryConfirmed}/${telemetryAttempted}`,
      pureTelemetryAskDelta: pureAskDelta,
      pureTelemetryLlmLayerDelta: pureLlmLayerDelta,
      entireRunAskApiDelta: totalAskApiDelta,
      entireRunLlmLayerDelta: totalLlmLayerDelta,
      webUiMs: report.latencySeparationMs.webUiAnswerVisible,
      nodeApiExplainMs: report.latencySeparationMs.nodeApiExplain,
      waitWinA: { status: waitWinA.status, durMs: waitWinA.windowDurationMs, ticks: waitWinA.ticksInWindowCount, maxGapMs: waitWinA.maxInterTickGapMs, direct: waitWinA.directObservedCount, coal: waitWinA.coalescedCount, miss: waitWinA.missingCount },
      waitWinB: { status: waitWinB.status, durMs: waitWinB.windowDurationMs, ticks: waitWinB.ticksInWindowCount, maxGapMs: waitWinB.maxInterTickGapMs, direct: waitWinB.directObservedCount, coal: waitWinB.coalescedCount, miss: waitWinB.missingCount },
      outFile: OUT_FILE,
    }, null, 2));

    if (!passed) process.exit(1);
  } finally {
    stopStream = true;
    for (const c of chromeProcs) await c.close();
  }
}

if (import.meta.url === `file://${process.argv[1].replaceAll("\\", "/")}` || process.argv[1]?.endsWith("test_pr45_concurrent_iot_browser_ai.mjs")) {
  runMain().catch(err => {
    console.error("PR48_CONCURRENT_ERROR:", err);
    process.exit(1);
  });
}
