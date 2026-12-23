#!/usr/bin/env node
/**
 * PR29 Multi-Cycle Interleaved Alert-to-DOM Verification (>= 30 cycles EACH for Tenant A & Tenant B).
 *
 * For EVERY cycle on labeled simulated weather data (interleaved concurrently between Tenant A & B):
 *   1. Send 3 RAIN samples (rain=32 mm/h, wind=5 m/s) -> capture server `received_at` of 3rd confirming sample
 *      -> measure exact time until `OPEN RAIN` appears in THAT tenant's Chrome Dashboard DOM (`data-alert-id`).
 *   2. User clicks/sends `PATCH /api/v2/alerts/:id/ack` -> capture server `ack_at`
 *      -> measure exact time until `data-alert-ack-at` renders on that exact alert card in Chrome DOM.
 *   3. Send 3 STORM samples (rain=38 mm/h, wind=22 m/s) -> capture server `received_at` of 3rd confirming sample
 *      -> measure exact time until `RAIN` closes (`close_reason=LEVEL_CHANGED`) AND `OPEN STORM` renders in Chrome DOM.
 *   4. Send 2 NORMAL samples (rain=0 mm/h, wind=2 m/s) -> capture server `received_at` of 2nd recovery sample
 *      -> measure exact time until `STORM` closes (`close_reason=RECOVERED`) in Chrome DOM.
 *
 * Verifies:
 *   - Separate percentiles (`p50`, `p95`, `p99`, `max`, `mean`) for Tenant A & Tenant B AND for every stage
 *     (`openRain`, `ack`, `levelChanged`, `recovered`).
 *   - Every stage `p95 <= 2,000 ms` (PR29 strict target).
 *   - ZERO cross-tenant DOM alert leaks across all 60 cycles (240 transitions).
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LatencyHistogram } from "./load_reconciler_lib.mjs";

const API_ROOT = process.env.V2_API_ROOT || "http://127.0.0.1:18000";
const WEB_ROOT = process.env.V2_WEB_URL || "http://localhost:13000";
const CYCLES_PER_TENANT = Math.max(1, Number(process.env.ALERT_DOM_CYCLES || 30));
const SAMPLE_SPACING_MS = Math.max(410, Number(process.env.ALERT_SAMPLE_SPACING_MS || 430));
const OUT_FILE = process.env.ALERT_DOM_OUT_FILE || "docs/testing/iot-v2/pr29/pr29_alert_dom_30cycles.json";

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
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, headers: res.headers, json };
}

async function createTenantWeatherSetup(label, tag) {
  const email = `alert_dom_${label}_${tag}@test.local`;
  const password = "LoadPass@123";
  const reg = await api("/api/v1/auth/register", { method: "POST", body: { name: `AlertDom-${label}`, email, password } });
  const cookie = reg.headers.get("set-cookie")?.split(";")[0];
  const tenantId = reg.json.tenantId;
  const farm = (await api("/api/v2/farms", { method: "POST", cookie, body: { name: `SimAlertFarm-${label}` } })).json;
  const zone = (await api(`/api/v2/farms/${farm.farmId}/zones`, { method: "POST", cookie, body: { name: `SimZone-${label}` } })).json;
  const dev = (await api("/api/v2/iot/devices", {
    method: "POST",
    cookie,
    body: {
      farmId: farm.farmId,
      zoneId: zone.zoneId,
      displayCode: `SIM-WEATHER-${label}`,
      name: `Trạm thời tiết mô phỏng ${label}`,
      deviceType: "WEATHER",
      sampleIntervalSec: 1,
      protocol: "https",
      fieldMapping: { rain: "rainfall_mm_h", wind: "wind_speed_m_s", temp: "air_temperature_c" },
    },
  })).json;
  return {
    label,
    email,
    password,
    cookie,
    tenantId,
    deviceId: dev.device.deviceId,
    deviceKey: dev.credential.secret,
    bootId: `sim-alert-${label}-${tag}`,
  };
}

async function launchAlertChromePage(tenant, port) {
  const userDataDir = path.join(os.tmpdir(), `pr29_alert_chrome_${tenant.label}_${Date.now()}`);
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
      "--window-size=1280,900",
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
    throw new Error(`Chrome CDP not ready for tenant ${tenant.label}`);
  }

  const cdp = new globalThis.WebSocket(target.webSocketDebuggerUrl);
  await new Promise(r => cdp.addEventListener("open", r, { once: true }));
  let cid = 1;
  const pend = new Map();
  cdp.addEventListener("message", ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pend.has(m.id)) {
      const fn = pend.get(m.id);
      pend.delete(m.id);
      fn(m.result);
    }
  });
  const send = (method, params = {}) =>
    new Promise(res => {
      const id = cid++;
      pend.set(id, res);
      cdp.send(JSON.stringify({ id, method, params }));
    });
  const evalJs = async expr =>
    (await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }))?.result?.value;

  await send("Page.enable");
  await send("Page.navigate", { url: `${WEB_ROOT}/login` });
  await sleep(1400);
  await evalJs(`(async () => {
    await fetch('http://localhost:18000/api/v1/auth/login', {
      method: 'POST', credentials: 'include', headers: {'Content-Type':'application/json'},
      body: JSON.stringify({ email: ${JSON.stringify(tenant.email)}, password: ${JSON.stringify(tenant.password)} })
    });
  })()`);
  await send("Page.navigate", { url: `${WEB_ROOT}/` });
  await sleep(2200);

  // Install in-page MutationObserver capturing exact alert DOM state transitions right on React commit!
  await evalJs(`(() => {
    window.__alertDomEvents = [];
    window.__alertLastSig = new Map();
    const scan = () => {
      const now = Date.now();
      const nodes = document.querySelectorAll('[data-alert-id]');
      for (const el of nodes) {
        const id = el.getAttribute("data-alert-id") || "";
        const signal = el.getAttribute("data-alert-signal") || "";
        const status = el.getAttribute("data-alert-status") || "";
        const device = el.getAttribute("data-alert-device") || "";
        const ackAt = el.getAttribute("data-alert-ack-at") || "";
        const closeReason = el.getAttribute("data-alert-close-reason") || "";
        const sig = [signal, status, device, ackAt, closeReason].join("|");
        if (id && window.__alertLastSig.get(id) !== sig) {
          window.__alertLastSig.set(id, sig);
          window.__alertDomEvents.push({
            alertId: id, signal, status, device, ackAt, closeReason, observedAtBrowserMs: now
          });
          if (window.__alertDomEvents.length > 4000) window.__alertDomEvents.shift();
        }
      }
    };
    scan();
    const obs = new MutationObserver(() => scan());
    obs.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-alert-status", "data-alert-ack-at", "data-alert-close-reason", "data-alert-id"] });
    window.__alertDomObs = obs;
    return true;
  })()`);

  const allObserved = [];
  const skewSamples = [];

  const drain = async () => {
    const t0 = Date.now();
    const res = await evalJs(`(() => ({
      browserNowMs: Date.now(),
      events: (window.__alertDomEvents || []).splice(0, 4000)
    }))()`);
    const t1 = Date.now();
    if (!res) return;
    const skew = res.browserNowMs - Math.round((t0 + t1) / 2);
    skewSamples.push(skew);
    for (const ev of res.events || []) {
      allObserved.push({ ...ev, observedAtNodeMs: ev.observedAtBrowserMs - skew });
    }
  };

  const waitForMatch = async (predicate, timeoutMs = 10000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await drain();
      const hit = allObserved.find(predicate);
      if (hit) return hit;
      await sleep(80);
    }
    return null;
  };

  return {
    allObserved,
    skewSamples,
    drain,
    waitForMatch,
    async close() {
      cdp.close();
      chrome.kill();
      await sleep(250);
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      } catch {}
    },
  };
}

async function runTenantCycles(tenant, page, otherDeviceId, staggerMs) {
  if (staggerMs > 0) await sleep(staggerMs);
  let seq = 0;
  let lastEventTimeMs = Date.now();
  const seenRainAlertIds = new Set();
  const seenStormAlertIds = new Set();

  const hists = {
    openRain: new LatencyHistogram(),
    ack: new LatencyHistogram(),
    levelChanged: new LatencyHistogram(),
    recovered: new LatencyHistogram(),
  };

  const sendSample = async (rain, wind, cycleIdx) => {
    // Strictly monotonic event_time even if consecutive samples land within same millisecond
    const now = Date.now();
    lastEventTimeMs = Math.max(now, lastEventTimeMs + 10);
    const r = await api("/api/v2/iot/ingest", {
      method: "POST",
      headers: { "X-Device-Key": tenant.deviceKey },
      body: {
        boot_id: tenant.bootId,
        seq: seq++,
        measured_at: new Date(lastEventTimeMs).toISOString(),
        simulation_id: `pr29_labeled_sim_${tenant.label}_c${cycleIdx}`,
        metrics: { rain, wind, temp: 27.5 },
      },
    });
    assert(r.status === 202 && r.json?.received_at, `Ingest failed on ${tenant.label} seq=${seq - 1}: status=${r.status}`);
    return Date.parse(r.json.received_at);
  };

  for (let c = 1; c <= CYCLES_PER_TENANT; c++) {
    // 1. RAIN x3 -> OPEN RAIN
    let rain3rdRxMs = 0;
    for (let k = 0; k < 3; k++) {
      rain3rdRxMs = await sendSample(32.0, 5.0, c);
      if (k < 2) await sleep(SAMPLE_SPACING_MS);
    }
    const rainOpenHit = await page.waitForMatch(
      e => e.device === tenant.deviceId && e.signal === "RAIN" && e.status === "OPEN" && !seenRainAlertIds.has(e.alertId),
      10000,
    );
    assert(rainOpenHit, `[${tenant.label} cycle ${c}] OPEN RAIN did not appear in Chrome DOM!`);
    seenRainAlertIds.add(rainOpenHit.alertId);
    const rainAlertId = rainOpenHit.alertId;
    hists.openRain.record(Math.max(0, rainOpenHit.observedAtNodeMs - rain3rdRxMs));

    // 2. ACK RAIN -> data-alert-ack-at visible in Chrome DOM
    const ackRes = await api(`/api/v2/alerts/${encodeURIComponent(rainAlertId)}/ack`, {
      method: "PATCH",
      cookie: tenant.cookie,
    });
    assert(ackRes.status === 200 && ackRes.json?.ack_at, `[${tenant.label} cycle ${c}] ACK failed: ${JSON.stringify(ackRes)}`);
    const ackServerMs = Date.parse(ackRes.json.ack_at);
    const ackHit = await page.waitForMatch(
      e => e.alertId === rainAlertId && Boolean(e.ackAt),
      10000,
    );
    assert(ackHit, `[${tenant.label} cycle ${c}] ACK state did not render in Chrome DOM for ${rainAlertId}!`);
    hists.ack.record(Math.max(0, ackHit.observedAtNodeMs - ackServerMs));

    await sleep(SAMPLE_SPACING_MS);

    // 3. STORM x3 -> CLOSE RAIN (LEVEL_CHANGED) + OPEN STORM
    let storm3rdRxMs = 0;
    for (let k = 0; k < 3; k++) {
      storm3rdRxMs = await sendSample(38.0, 22.0, c);
      if (k < 2) await sleep(SAMPLE_SPACING_MS);
    }
    const rainClosedHit = await page.waitForMatch(
      e => e.alertId === rainAlertId && e.status === "CLOSED" && e.closeReason === "LEVEL_CHANGED",
      10000,
    );
    const stormOpenHit = await page.waitForMatch(
      e => e.device === tenant.deviceId && e.signal === "STORM" && e.status === "OPEN" && !seenStormAlertIds.has(e.alertId),
      10000,
    );
    assert(rainClosedHit, `[${tenant.label} cycle ${c}] RAIN did not close with LEVEL_CHANGED in DOM!`);
    assert(stormOpenHit, `[${tenant.label} cycle ${c}] OPEN STORM did not appear in DOM!`);
    seenStormAlertIds.add(stormOpenHit.alertId);
    const stormAlertId = stormOpenHit.alertId;
    const levelChangedObservedMs = Math.max(rainClosedHit.observedAtNodeMs, stormOpenHit.observedAtNodeMs);
    hists.levelChanged.record(Math.max(0, levelChangedObservedMs - storm3rdRxMs));

    await sleep(SAMPLE_SPACING_MS);

    // 4. NORMAL x2 -> CLOSE STORM (RECOVERED)
    let normal2ndRxMs = 0;
    for (let k = 0; k < 2; k++) {
      normal2ndRxMs = await sendSample(0.0, 2.0, c);
      if (k < 1) await sleep(SAMPLE_SPACING_MS);
    }
    const stormRecoveredHit = await page.waitForMatch(
      e => e.alertId === stormAlertId && e.status === "CLOSED" && e.closeReason === "RECOVERED",
      10000,
    );
    assert(stormRecoveredHit, `[${tenant.label} cycle ${c}] STORM did not close with RECOVERED in DOM!`);
    hists.recovered.record(Math.max(0, stormRecoveredHit.observedAtNodeMs - normal2ndRxMs));

    if (c % 10 === 0) {
      console.log(`  [${tenant.label}] completed ${c}/${CYCLES_PER_TENANT} full RAIN->ACK->STORM->RECOVERED DOM cycles`);
    }
    await sleep(SAMPLE_SPACING_MS);
  }

  await page.drain();
  const foreignEvents = page.allObserved.filter(e => e.device === otherDeviceId || (e.device && e.device !== tenant.deviceId));
  const sortedSkew = [...page.skewSamples].sort((a, b) => a - b);
  return {
    tenantId: tenant.tenantId,
    deviceId: tenant.deviceId,
    cyclesCompleted: CYCLES_PER_TENANT,
    uniqueRainAlertsObserved: seenRainAlertIds.size,
    uniqueStormAlertsObserved: seenStormAlertIds.size,
    crossTenantDomLeaks: foreignEvents.length,
    clockSkewMs: {
      samples: sortedSkew.length,
      min: sortedSkew[0] ?? 0,
      median: sortedSkew[Math.floor(sortedSkew.length / 2)] ?? 0,
      max: sortedSkew[sortedSkew.length - 1] ?? 0,
    },
    latencyServerReceivedToDomMs: {
      openRain: hists.openRain.summary(),
      ack: hists.ack.summary(),
      levelChanged: hists.levelChanged.summary(),
      recovered: hists.recovered.summary(),
    },
  };
}

async function main() {
  const tag = Date.now().toString(36);
  console.log(`Starting PR29 Interleaved Alert-to-DOM Measurement (${CYCLES_PER_TENANT} cycles/tenant x 2 tenants = ${CYCLES_PER_TENANT * 2} full cycles)...`);
  const tenantA = await createTenantWeatherSetup("A", tag);
  const tenantB = await createTenantWeatherSetup("B", tag);

  const pageA = await launchAlertChromePage(tenantA, 9410);
  const pageB = await launchAlertChromePage(tenantB, 9412);

  const startedAt = Date.now();
  try {
    // Interleaved concurrent execution across Tenant A and Tenant B (215ms offset)
    const [resA, resB] = await Promise.all([
      runTenantCycles(tenantA, pageA, tenantB.deviceId, 0),
      runTenantCycles(tenantB, pageB, tenantA.deviceId, 215),
    ]);

    const allStages = [
      ["tenantA.openRain", resA.latencyServerReceivedToDomMs.openRain],
      ["tenantA.ack", resA.latencyServerReceivedToDomMs.ack],
      ["tenantA.levelChanged", resA.latencyServerReceivedToDomMs.levelChanged],
      ["tenantA.recovered", resA.latencyServerReceivedToDomMs.recovered],
      ["tenantB.openRain", resB.latencyServerReceivedToDomMs.openRain],
      ["tenantB.ack", resB.latencyServerReceivedToDomMs.ack],
      ["tenantB.levelChanged", resB.latencyServerReceivedToDomMs.levelChanged],
      ["tenantB.recovered", resB.latencyServerReceivedToDomMs.recovered],
    ];

    const failures = [];
    if (resA.crossTenantDomLeaks > 0 || resB.crossTenantDomLeaks > 0) {
      failures.push(`CROSS_TENANT_DOM_LEAKS:A=${resA.crossTenantDomLeaks},B=${resB.crossTenantDomLeaks}`);
    }
    for (const [label, summary] of allStages) {
      if (summary.count !== CYCLES_PER_TENANT) failures.push(`COUNT_MISMATCH:${label}=${summary.count}`);
      if (summary.p95 > 2000) failures.push(`P95_EXCEEDED:${label}=${summary.p95}ms>2000ms`);
    }

    const report = {
      passed: failures.length === 0,
      verifiedAt: new Date().toISOString(),
      mode: "labeled_simulated_weather_interleaved_A_and_B",
      cyclesPerTenant: CYCLES_PER_TENANT,
      totalTransitionsMeasured: CYCLES_PER_TENANT * 2 * 4,
      totalWallSec: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
      targetP95Ms: 2000,
      crossTenantDomLeaksTotal: resA.crossTenantDomLeaks + resB.crossTenantDomLeaks,
      tenantA: resA,
      tenantB: resB,
      failures,
    };

    fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
    fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    assert(report.passed, `Alert-to-DOM SLO failed: ${JSON.stringify(failures)}`);
    console.log(`✓ [PR29 30-Cycle Interleaved Alert-to-DOM] PASS -> ${OUT_FILE}`);
  } finally {
    await pageA.close();
    await pageB.close();
  }
}

main().catch(err => {
  console.error("✗ [PR29 Alert-to-DOM 30 Cycles] FAILED:", err);
  process.exit(1);
});
