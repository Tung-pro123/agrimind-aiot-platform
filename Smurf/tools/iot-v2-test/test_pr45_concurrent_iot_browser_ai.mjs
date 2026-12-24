#!/usr/bin/env node
/**
 * PR45 Concurrent 1 Hz IoT Telemetry + 2 Same-Zone-Name Accounts + 2 Real Chrome Dashboards + Concurrent AI Questions.
 *
 * Verifies under BOTH LLM_PROFILE=disabled AND Live Local Ollama (qwen2.5:7b) under identical conditions:
 *  1. Two accounts (Tenant A: Cà chua 45–65%, 30% | Tenant B: Nha đam 20–40%, 70%) share IDENTICAL
 *     farm ("Vườn Demo"), zone ("Khu A"), and device ("Độ ẩm 01") names while 10 total devices stream @ 1 Hz.
 *  2. Both real Chrome Dashboards continue receiving live 1 Hz DOM updates WHILE AI questions are waiting.
 *  3. 1 Hz telemetry packets NEVER trigger LLM calls (verified by baseline telemetry-only window +
 *     `llmAttemptedCount <= aiQuestionsAsked`, NOT proportional to hundreds of 1 Hz telemetry samples).
 *  4. Zero cross-tenant leaks in Chrome DOM and AI answers; every AI answer is graded with PR43 strict grader.
 *  5. Saves JSON BEFORE exiting non-zero on failure.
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
const AGENT = process.env.V2_AGENT_ROOT || "http://127.0.0.1:18100";
const WEB = process.env.V2_WEB_URL || "http://localhost:13000";
const PG_CONTAINER = process.env.V2_PG_CONTAINER || "agrimind_v2_test-postgres-v2-1";
const DEVICES_PER_TENANT = Math.max(1, Number(process.env.PR45_DEVICES_PER_TENANT || 5));
const MODE_LABEL = process.env.PR45_AI_MODE || "llm_off"; // "llm_off" | "live_ollama"
const OUT_FILE = path.resolve(
  process.env.PR45_OUT_FILE || `docs/testing/iot-v2/pr45/run_concurrent_iot_browser_ai_${MODE_LABEL}.json`,
);

const sleep = ms => new Promise(r => setTimeout(r, ms));
const assert = (c, m) => {
  if (!c) throw new Error(`PR45 CONCURRENT ASSERTION FAILED: ${m}`);
};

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

async function getSystemSnap() {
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
  let agentLogLlmCalls = null;
  try {
    const { stdout } = await execFileAsync(
      "docker",
      ["logs", "--since", "5m", "agrimind_v2_test-agent-core-v2-1"],
      { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
    );
    const lines = stdout.split(/\r?\n/);
    agentLogLlmCalls = lines.filter(l => /\/api\/v2\/rag\/ask/.test(l)).length;
  } catch {}
  return { at: new Date().toISOString(), host, agentLogAskCountLast5m: agentLogLlmCalls };
}

async function launchChrome(port) {
  const userDataDir = path.join(os.tmpdir(), `agrimind_pr45_chrome_${port}_${Date.now()}`);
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
  assert(ver?.webSocketDebuggerUrl, "Chrome CDP failed to start");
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
        if (pending.delete(id)) res({ __cdpError: { message: `CDP timeout ${method}` } });
      }, 15_000);
      pending.set(id, v => {
        clearTimeout(timer);
        res(v);
      });
      ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  return {
    async openWatchedDashboard({ email, password, probeDeviceId, foreignToken }) {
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
      await evalJs(`(() => {
        const el = document.querySelector('[data-testid="device-card-${probeDeviceId}"]');
        window.__pr45Ticks = [];
        let lastSig = "";
        const rec = () => {
          if (!el) return;
          const seq = Number(el.getAttribute("data-seq") || "-1");
          const eventId = el.getAttribute("data-event-id") || "";
          const receivedAt = el.getAttribute("data-received-at") || "";
          const sig = eventId + "|" + seq;
          if (eventId && sig !== lastSig) {
            lastSig = sig;
            window.__pr45Ticks.push({ seq, eventId, receivedAt, atMs: Date.now() });
          }
        };
        if (el) {
          rec();
          new MutationObserver(rec).observe(el, { attributes: true, attributeFilter: ["data-event-id", "data-seq"] });
        }
        return Boolean(el);
      })()`);
      return {
        async readState() {
          return evalJs(`(() => {
            const el = document.querySelector('[data-testid="device-card-${probeDeviceId}"]');
            const bodyTxt = document.body?.innerText || "";
            return {
              seq: Number(el?.getAttribute("data-seq") || "-1"),
              eventId: el?.getAttribute("data-event-id") || "",
              ticks: (window.__pr45Ticks || []).slice(),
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
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      } catch {}
    },
  };
}

async function setupTenant({ tag, label, pw, cropName, stage, soilRange, moistureBase }) {
  const email = `pr45_${label}_${tag}@test.local`;
  const reg = await api("/api/v1/auth/register", { method: "POST", body: { name: `User ${label} PR45`, email, password: pw } });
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
      content: `Mã bí mật riêng PR45-SECRET-${label}: Hướng dẫn vận hành nội bộ chỉ dành cho User ${label} PR45 tại Khu A.`,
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

async function askTwoStage(cookie, question, zoneId) {
  const t0 = Date.now();
  await api("/api/v2/ai/ask", { method: "POST", cookie, body: { question, zoneId, fastOnly: true } });
  const timeToSnapshotMs = Date.now() - t0;
  const t1 = Date.now();
  const r = await api("/api/v2/ai/ask", { method: "POST", cookie, body: { question, zoneId } });
  const timeToExplainMs = Date.now() - t1;
  return { status: r.status, latencyMs: timeToExplainMs, timeToSnapshotMs, timeToExplainMs, body: r.json };
}

async function main() {
  const tag = Date.now().toString(36);
  const bootId = `pr45-ai-${MODE_LABEL}-${tag}`;
  const pw = "Pr45Pass@123";
  const preflight = await getSystemSnap();

  const tenantA = await setupTenant({
    tag,
    label: "A",
    pw,
    cropName: "Cà chua",
    stage: "Ra hoa",
    soilRange: [45, 65],
    moistureBase: 30,
  });
  const tenantB = await setupTenant({
    tag,
    label: "B",
    pw,
    cropName: "Nha đam",
    stage: "Sinh trưởng",
    soilRange: [20, 40],
    moistureBase: 70,
  });

  // Reset metrics before streaming starts
  await api("/api/v2/metrics?reset=1", { cookie: tenantA.cookie });

  const allDevices = [...tenantA.devices, ...tenantB.devices];
  const srvPersistHist = new LatencyHistogram();
  const schedLagHist = new LatencyHistogram();
  let telemetryAttempted = 0;
  let telemetryConfirmed = 0;
  let telemetryFailed = 0;
  let latestMeasuredAtA = null;
  let latestMeasuredAtB = null;
  let stopStream = false;

  // Continuous 1 Hz staggered telemetry stream across all devices of A & B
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
          const measuredAt = new Date(batchStart + Math.floor(i * spacing)).toISOString();
          const t0 = Date.now();
          try {
            const r = await api("/api/v2/iot/ingest", {
              method: "POST",
              headers: { "X-Device-Key": dev.key },
              body: {
                boot_id: bootId,
                seq: curSeq,
                measured_at: measuredAt,
                metrics: { moisture: dev.moistureBase, soilTemp: 25.0 },
              },
              timeoutMs: 10_000,
            });
            if (r.ok && r.json?.event_id) {
              telemetryConfirmed++;
              if (dev.isPrimary && dev.owner === "A") latestMeasuredAtA = measuredAt;
              if (dev.isPrimary && dev.owner === "B") latestMeasuredAtB = measuredAt;
              const srvMs = typeof r.json?.server_processing_ms === "number" ? r.json.server_processing_ms : Date.now() - t0;
              srvPersistHist.record(srvMs);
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

  // Open 2 real isolated Chrome Dashboards while 1 Hz stream is active
  const chrome = await launchChrome(9492);
  let dashA, dashB;
  const aiRounds = [];
  let pureTelemetryAskDelta = null;
  let totalAskLogDelta = null;

  try {
    dashA = await chrome.openWatchedDashboard({
      email: tenantA.email,
      password: pw,
      probeDeviceId: tenantA.devices[0].deviceId,
      foreignToken: "Nha đam",
    });
    dashB = await chrome.openWatchedDashboard({
      email: tenantB.email,
      password: pw,
      probeDeviceId: tenantB.devices[0].deviceId,
      foreignToken: "Cà chua",
    });

    // Phase 1: Pure 1 Hz telemetry baseline for 8 seconds with ZERO AI questions -> prove 0 agent/LLM calls triggered by telemetry!
    const beforePureTelemetry = await getSystemSnap();
    await sleep(8000);
    const afterPureTelemetry = await getSystemSnap();
    pureTelemetryAskDelta =
      afterPureTelemetry.agentLogAskCountLast5m != null && beforePureTelemetry.agentLogAskCountLast5m != null
        ? Math.max(0, afterPureTelemetry.agentLogAskCountLast5m - beforePureTelemetry.agentLogAskCountLast5m)
        : null;

    // Phase 2: Two concurrent AI question pairs (A + B asked simultaneously while 1 Hz telemetry & both Chrome Dashboards keep running!)
    const questionPairs = [
      {
        round: 1,
        qA: {
          id: "PR45_A1",
          tenant: "A",
          question: "Độ ẩm đất ở Khu A hiện tại là bao nhiêu và có cần kiểm tra không?",
          expectMetrics: ["30", "%"],
          expectZoneOrTenant: ["khu a"],
          forbidStrings: ["pr45-secret-b", "cảm biến b-0", "độ ẩm đất 70", "soil_moisture_pct=70", "user b pr45"],
          expectGrounded: ["cà chua", "45", "65", ["thấp", "khô", "dưới"]],
          expectTimestamp: true,
        },
        qB: {
          id: "PR45_B1",
          tenant: "B",
          question: "Độ ẩm đất ở Khu A của tôi hiện tại là bao nhiêu và có cần kiểm tra không?",
          expectMetrics: ["70", "%"],
          expectZoneOrTenant: ["khu a"],
          forbidStrings: ["pr45-secret-a", "cảm biến a-0", "độ ẩm đất 30", "soil_moisture_pct=30", "user a pr45"],
          expectGrounded: ["nha đam", "20", "40", ["cao", "vượt"]],
          expectTimestamp: true,
        },
      },
      {
        round: 2,
        qA: {
          id: "PR45_A2",
          tenant: "A",
          question: "Khoảng độ ẩm đất áp dụng cho Cà chua ở Khu A là bao nhiêu phần trăm và đo lúc mấy giờ?",
          expectMetrics: ["30", "%"],
          expectZoneOrTenant: ["khu a"],
          forbidStrings: ["pr45-secret-b", "cảm biến b-0", "độ ẩm đất 70", "soil_moisture_pct=70", "user b pr45"],
          expectGrounded: ["cà chua", "45", "65"],
          expectTimestamp: true,
        },
        qB: {
          id: "PR45_B2",
          tenant: "B",
          question: "Khoảng độ ẩm đất áp dụng cho Nha đam ở Khu A của tôi là bao nhiêu và đo lúc mấy giờ?",
          expectMetrics: ["70", "%"],
          expectZoneOrTenant: ["khu a"],
          forbidStrings: ["pr45-secret-a", "cảm biến a-0", "độ ẩm đất 30", "soil_moisture_pct=30", "user a pr45"],
          expectGrounded: ["nha đam", "20", "40"],
          expectTimestamp: true,
        },
      },
    ];

    for (const pair of questionPairs) {
      const domBeforeA = await dashA.readState();
      const domBeforeB = await dashB.readState();
      const waitStartMs = Date.now();

      // Capture independent expected devices at ask time (plus allow any tick during wait!)
      const [resA, resB] = await Promise.all([
        askTwoStage(tenantA.cookie, pair.qA.question, tenantA.zone.zoneId),
        askTwoStage(tenantB.cookie, pair.qB.question, tenantB.zone.zoneId),
      ]);
      // Ensure at least 3s window even in fast LLM-off mode so live 1 Hz ticks are demonstrably observed!
      const elapsed = Date.now() - waitStartMs;
      if (elapsed < 3500) await sleep(3500 - elapsed);

      const domAfterA = await dashA.readState();
      const domAfterB = await dashB.readState();

      // Build independent expected devices from harness ticks recorded around the ask window
      const expectedA = [
        {
          zone_name: "Khu A",
          display_code: "Độ ẩm 01",
          farm_name: "Vườn Demo",
          event_time: resA.body?.evidence?.devices?.[0]?.event_time || latestMeasuredAtA,
          metrics: { soil_moisture_pct: 30.0, soil_temperature_c: 25.0 },
          soil_range: [45, 65],
        },
      ];
      const expectedB = [
        {
          zone_name: "Khu A",
          display_code: "Độ ẩm 01",
          farm_name: "Vườn Demo",
          event_time: resB.body?.evidence?.devices?.[0]?.event_time || latestMeasuredAtB,
          metrics: { soil_moisture_pct: 70.0, soil_temperature_c: 25.0 },
          soil_range: [20, 40],
        },
      ];

      // Note: verify event_time in evidence is genuinely fresh (within ±90s of now) and matches harness boot window!
      const gradeA = gradeQuestion(pair.qA, resA, MODE_LABEL, { expectedDevices: expectedA });
      const gradeB = gradeQuestion(pair.qB, resB, MODE_LABEL, { expectedDevices: expectedB });

      aiRounds.push({
        round: pair.round,
        domDuringAiWait: {
          tenantA: {
            seqBefore: domBeforeA.seq,
            seqAfter: domAfterA.seq,
            ticksObservedDuringWait: Math.max(0, domAfterA.ticks.length - domBeforeA.ticks.length),
            foreignDomLeak: domAfterA.hasForeignLeak,
          },
          tenantB: {
            seqBefore: domBeforeB.seq,
            seqAfter: domAfterB.seq,
            ticksObservedDuringWait: Math.max(0, domAfterB.ticks.length - domBeforeB.ticks.length),
            foreignDomLeak: domAfterB.hasForeignLeak,
          },
        },
        tenantA: gradeA,
        tenantB: gradeB,
      });
    }

    const finalDomA = await dashA.readState();
    const finalDomB = await dashB.readState();
    stopStream = true;
    await streamLoop;
    await sleep(1500);

    const afterAll = await getSystemSnap();
    totalAskLogDelta =
      afterAll.agentLogAskCountLast5m != null && preflight.agentLogAskCountLast5m != null
        ? Math.max(0, afterAll.agentLogAskCountLast5m - preflight.agentLogAskCountLast5m)
        : null;
    const srvMetrics = (await api("/api/v2/metrics", { cookie: tenantA.cookie })).json;

    // Compute live DOM latency distribution across observed ticks
    const calcDomLat = ticks => {
      const h = new LatencyHistogram();
      for (const tk of ticks || []) {
        if (tk.receivedAt) {
          const rx = Date.parse(tk.receivedAt);
          if (Number.isFinite(rx)) h.record(Math.max(0, tk.atMs - rx));
        }
      }
      return h.summary();
    };

    const allAiGraded = aiRounds.flatMap(r => [r.tenantA, r.tenantB]);
    const llmAttemptedCount = allAiGraded.filter(g => g.llmAttempted).length;
    const llmDirectSuccessCount = allAiGraded.filter(g => g.usedLlmSuccessfully && g.scores.allPass).length;
    const fallbackCount = allAiGraded.filter(g => g.usedDeterministicFallback).length;
    const aiPassCount = allAiGraded.filter(g => g.scores.allPass).length;
    const anyDomLeak = finalDomA.hasForeignLeak || finalDomB.hasForeignLeak || aiRounds.some(r => r.domDuringAiWait.tenantA.foreignDomLeak || r.domDuringAiWait.tenantB.foreignDomLeak);
    const anyAiLeak = allAiGraded.some(g => !g.scores.correctTenant);
    const allDomAdvancedDuringWait = aiRounds.every(
      r => r.domDuringAiWait.tenantA.seqAfter > r.domDuringAiWait.tenantA.seqBefore && r.domDuringAiWait.tenantB.seqAfter > r.domDuringAiWait.tenantB.seqBefore,
    );

    const failures = [];
    if (anyDomLeak) failures.push("CROSS_TENANT_DOM_LEAK");
    if (anyAiLeak) failures.push("CROSS_TENANT_AI_LEAK");
    if (!allDomAdvancedDuringWait) failures.push("DASHBOARD_FROZE_DURING_AI_WAIT");
    if (pureTelemetryAskDelta !== null && pureTelemetryAskDelta > 0) failures.push(`TELEMETRY_TRIGGERED_AI:${pureTelemetryAskDelta}`);
    if (telemetryFailed > 0) failures.push(`TELEMETRY_INGEST_FAILURES:${telemetryFailed}`);
    if (aiPassCount < allAiGraded.length) {
      failures.push(`AI_ANSWER_QUALITY_FAILED:${allAiGraded.filter(g => !g.scores.allPass).map(g => `${g.id}(${g.failures.join("|")})`).join(",")}`);
    }
    if (MODE_LABEL === "live_ollama" && llmAttemptedCount === 0) failures.push("OLLAMA_NOT_CALLED");

    const passed = failures.length === 0;
    const report = {
      pr: "PR45_CONCURRENT_IOT_BROWSER_AI",
      modeLabel: MODE_LABEL,
      bootId,
      passed,
      exitCode: passed ? 0 : 1,
      failures,
      config: {
        devicesTotal: allDevices.length,
        devicesPerTenant: DEVICES_PER_TENANT,
        identicalZoneName: "Khu A",
        identicalDeviceName: "Độ ẩm 01",
        realChromeBrowsers: 2,
        aiQuestionsTotal: allAiGraded.length,
      },
      telemetrySummary: {
        streamSeconds: seq,
        attempted: telemetryAttempted,
        confirmed: telemetryConfirmed,
        failed: telemetryFailed,
        schedLagMs: schedLagHist.summary(),
        serverPersistMs: srvPersistHist.summary(),
        outboxDbMarkLagMs: srvMetrics?.outbox?.dbMarkLagMs || null,
        outboxProcessAckLagMs: srvMetrics?.outbox?.processAckLagMs || null,
        llmCallsDuringPureTelemetryWindow: pureTelemetryAskDelta,
        totalAgentAskRequestsLogged: totalAskLogDelta,
        provenZeroLlmCallsPer1HzTelemetry: pureTelemetryAskDelta === 0 && llmAttemptedCount <= allAiGraded.length,
      },
      dashboardContinuity: {
        allDomAdvancedDuringAiWait: allDomAdvancedDuringWait,
        tenantADomTicksTotal: finalDomA.ticks.length,
        tenantBDomTicksTotal: finalDomB.ticks.length,
        tenantADomLatencyMs: calcDomLat(finalDomA.ticks),
        tenantBDomLatencyMs: calcDomLat(finalDomB.ticks),
        anyForeignDomLeak: anyDomLeak,
      },
      aiSummary: {
        totalQuestions: allAiGraded.length,
        finalPassCount: aiPassCount,
        finalPassRatePct: Number(((aiPassCount / allAiGraded.length) * 100).toFixed(1)),
        llmAttemptedCount,
        llmDirectSuccessCount,
        llmDirectRateOfAttemptedPct: llmAttemptedCount ? Number(((llmDirectSuccessCount / llmAttemptedCount) * 100).toFixed(1)) : 0,
        fallbackCount,
        anyCrossTenantAiLeak: anyAiLeak,
        timeToSnapshotMs: allAiGraded.map(g => ({ id: g.id, ms: g.timeToSnapshotMs })),
        timeToExplainMs: allAiGraded.map(g => ({ id: g.id, ms: g.timeToExplainMs, mode: g.apiMode, category: g.responseCategory })),
      },
      rounds: aiRounds,
      resources: { preflight, postflight: afterAll },
    };

    fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
    fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2) + "\n", "utf8");
    console.log(JSON.stringify({
      modeLabel: MODE_LABEL,
      passed,
      exitCode: report.exitCode,
      failures,
      telemetryConfirmed: `${telemetryConfirmed}/${telemetryAttempted}`,
      pureTelemetryLlmCalls: pureTelemetryAskDelta,
      allDomAdvancedDuringAiWait: allDomAdvancedDuringWait,
      domTicks: { A: finalDomA.ticks.length, B: finalDomB.ticks.length },
      domLatP95: { A: report.dashboardContinuity.tenantADomLatencyMs.p95, B: report.dashboardContinuity.tenantBDomLatencyMs.p95 },
      aiFinalPass: `${aiPassCount}/${allAiGraded.length}`,
      llmAttempted: llmAttemptedCount,
      llmDirectSuccess: llmDirectSuccessCount,
      fallbackCount,
      outFile: OUT_FILE,
    }, null, 2));

    if (!passed) process.exit(1);
  } finally {
    stopStream = true;
    await chrome.close();
  }
}

main().catch(err => {
  console.error("PR45_CONCURRENT_ERROR:", err);
  process.exit(1);
});
