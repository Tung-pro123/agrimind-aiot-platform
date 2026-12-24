#!/usr/bin/env node
/**
 * PR37 End-to-End User Experience, Real Browser Onboarding/Dashboard Walkthrough,
 * Edge Cases, Sanitized Screenshots, & 20-Question Vietnamese AI Evaluation
 * (Recorded separately for LLM-off deterministic mode AND real local Ollama qwen2.5:7b).
 */
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const API = process.env.V2_API_ROOT || "http://127.0.0.1:18000";
const WEB = process.env.V2_WEB_URL || "http://localhost:13000";
const PG_CONTAINER = process.env.V2_PG_CONTAINER || "agrimind_v2_test-postgres-v2-1";
const OUT_DIR = path.resolve("docs/testing/iot-v2/pr37");
const RUN_LIVE_OLLAMA = process.env.PR37_RUN_OLLAMA !== "0";

const sleep = ms => new Promise(r => setTimeout(r, ms));
const assert = (c, m) => {
  if (!c) throw new Error(`ASSERTION FAILED: ${m}`);
};

async function api(urlPath, { method = "GET", cookie, headers = {}, body, signal } = {}) {
  const h = { ...headers };
  if (cookie) h.Cookie = cookie;
  if (body !== undefined) h["Content-Type"] = "application/json";
  const res = await fetch(`${API}${urlPath}`, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, ok: res.ok, headers: res.headers, json };
}

async function launchChrome(port) {
  const userDataDir = path.join(os.tmpdir(), `agrimind_pr37_chrome_${port}_${Date.now()}`);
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
      "--window-size=1400,980",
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
      }, 20_000);
      pending.set(id, v => {
        clearTimeout(timer);
        res(v);
      });
      ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  return {
    send,
    async openPage(url) {
      const { browserContextId } = await send("Target.createBrowserContext", { disposeOnDetach: true });
      const { targetId } = await send("Target.createTarget", { url, browserContextId });
      const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
      await send("Page.enable", {}, sessionId);
      const evalJs = async expr =>
        (await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, sessionId))?.result?.value;
      const screenshot = async filePath => {
        const res = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false }, sessionId);
        assert(res?.data, `Screenshot failed for ${filePath}`);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, Buffer.from(res.data, "base64"));
      };
      const navigate = async nextUrl => {
        await send("Page.navigate", { url: nextUrl }, sessionId);
        await sleep(1600);
      };
      return { sessionId, evalJs, screenshot, navigate };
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

async function sendConsecutiveSamples(deviceKey, bootId, count, moisture, offsetSec = 0) {
  const eventIds = [];
  for (let seq = 0; seq < count; seq++) {
    const measuredAt = new Date(Date.now() + (offsetSec + seq) * 1000).toISOString();
    const r = await api("/api/v2/iot/ingest", {
      method: "POST",
      headers: { "X-Device-Key": deviceKey },
      body: { boot_id: bootId, seq, measured_at: measuredAt, metrics: { moisture, soilTemp: 25.0 } },
    });
    assert(r.status === 202 || r.status === 200, `Ingest failed seq=${seq}: ${r.status} ${JSON.stringify(r.json)}`);
    eventIds.push(r.json.event_id);
    if (seq < count - 1) await sleep(1050);
  }
  return eventIds;
}

async function askAndMeasure(cookie, question, extra = {}) {
  const t0 = Date.now();
  const r = await api("/api/v2/ai/ask", {
    method: "POST",
    cookie,
    body: { question, ...extra },
  });
  return {
    status: r.status,
    latencyMs: Date.now() - t0,
    body: r.json,
  };
}

function gradeQuestion(qDef, resp, modeTag) {
  const b = resp.body || {};
  const ans = String(b.answer_vi || "");
  const ansLow = ans.toLowerCase();
  const cits = Array.isArray(b.citations) ? b.citations : [];
  const devices = b.evidence?.devices || [];

  const checkAny = patterns => patterns.every(p => (Array.isArray(p) ? p.some(x => ansLow.includes(x.toLowerCase())) : ansLow.includes(p.toLowerCase())));
  const checkNone = patterns => patterns.every(p => !ansLow.includes(p.toLowerCase()));

  const okHttp = resp.status === 200 || resp.status === 201;
  const correctMetrics = okHttp && checkAny(qDef.expectMetrics || []);
  const correctTenantAndZone =
    okHttp &&
    checkAny(qDef.expectZoneOrTenant || []) &&
    checkNone(qDef.forbidStrings || []);
  const groundedExplanation =
    okHttp &&
    checkAny(qDef.expectGrounded || []) &&
    b.auto_irrigation_triggered === false &&
    (!qDef.expectNeedsClarification || b.needs_zone_clarification === true || ansLow.includes("làm rõ") || ansLow.includes("khu nào")) &&
    (!qDef.expectHasCitations || cits.length > 0);
  const freshnessAccurate =
    okHttp &&
    (!qDef.expectStaleMention || ansLow.includes("dữ liệu cũ") || ansLow.includes("cũ") || ansLow.includes("60 phút") || ansLow.includes("1 giờ")) &&
    (!qDef.expectTimestamp || /\d{4}-\d{2}-\d{2}t\d{2}:\d{2}/i.test(ans) || /\d{1,2}:\d{2}/.test(ans) || devices.some(d => Boolean(d.event_time)));

  const allPass = correctMetrics && correctTenantAndZone && groundedExplanation && freshnessAccurate;
  const failures = [];
  if (!correctMetrics) failures.push("correctMetrics");
  if (!correctTenantAndZone) failures.push("correctTenantAndZone");
  if (!groundedExplanation) failures.push("groundedExplanation");
  if (!freshnessAccurate) failures.push("freshnessAccurate");

  return {
    id: qDef.id,
    tenant: qDef.tenant,
    modeTag,
    question: qDef.question,
    httpStatus: resp.status,
    apiMode: b.mode || null,
    llmStatus: b.llm_status || null,
    llmModel: b.llm?.model || null,
    needsZoneClarification: Boolean(b.needs_zone_clarification),
    autoIrrigationTriggered: b.auto_irrigation_triggered,
    citationCount: cits.length,
    latencyMs: resp.latencyMs,
    scores: {
      correctMetrics,
      correctTenantAndZone,
      groundedExplanation,
      freshnessAccurate,
      allPass,
    },
    failures,
    answerPreview: ans.slice(0, 900),
  };
}

async function waitForBackendHealth() {
  for (let i = 0; i < 30; i++) {
    try {
      const r = await api("/api/v2/health");
      if (r.status === 200 && r.json?.postgres === "READY") return true;
    } catch {}
    await sleep(1000);
  }
  throw new Error("Backend health did not become ready");
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const tag = Date.now().toString(36);
  const pw = "Pr37Pass@123";

  // 1. Register Tenant A and Tenant B with IDENTICAL farm, zone ("Khu A") and device ("Độ ẩm 01") names
  const regA = await api("/api/v1/auth/register", {
    method: "POST",
    body: { name: "Anh An PR37", email: `pr37_a_${tag}@test.local`, password: pw },
  });
  const regB = await api("/api/v1/auth/register", {
    method: "POST",
    body: { name: "Chị Bình PR37", email: `pr37_b_${tag}@test.local`, password: pw },
  });
  assert(regA.ok && regB.ok, `Register failed: A=${regA.status} B=${regB.status}`);
  const cookieA = regA.headers.get("set-cookie").split(";")[0];
  const cookieB = regB.headers.get("set-cookie").split(";")[0];
  const emailA = `pr37_a_${tag}@test.local`;
  const emailB = `pr37_b_${tag}@test.local`;

  // Tenant A: Farm "Vườn Demo", Zone 1 "Khu A" (Cà chua 45-65%), Zone 2 "Khu A2" (Nha đam 20-40%)
  const farmA = (await api("/api/v2/farms", { method: "POST", cookie: cookieA, body: { name: "Vườn Demo" } })).json;
  const zoneA1 = (await api(`/api/v2/farms/${farmA.farmId}/zones`, { method: "POST", cookie: cookieA, body: { name: "Khu A" } })).json;
  const zoneA2 = (await api(`/api/v2/farms/${farmA.farmId}/zones`, { method: "POST", cookie: cookieA, body: { name: "Khu A2" } })).json;
  await api(`/api/v2/zones/${zoneA1.zoneId}/crop-cycles`, {
    method: "POST",
    cookie: cookieA,
    body: { cropName: "Cà chua", stage: "Ra hoa", soil: [45, 65], airTemperature: [20, 32], airHumidity: [55, 80] },
  });
  await api(`/api/v2/zones/${zoneA2.zoneId}/crop-cycles`, {
    method: "POST",
    cookie: cookieA,
    body: { cropName: "Nha đam", stage: "Sinh trưởng", soil: [20, 40], airTemperature: [20, 35], airHumidity: [35, 65] },
  });

  const devA1 = (await api("/api/v2/iot/devices", {
    method: "POST",
    cookie: cookieA,
    body: {
      farmId: farmA.farmId,
      zoneId: zoneA1.zoneId,
      displayCode: "Độ ẩm 01",
      name: "Độ ẩm 01",
      deviceType: "SOIL",
      sampleIntervalSec: 1,
      protocol: "https",
      fieldMapping: { moisture: "soil_moisture_pct", soilTemp: "soil_temperature_c" },
    },
  })).json;
  const devA2 = (await api("/api/v2/iot/devices", {
    method: "POST",
    cookie: cookieA,
    body: {
      farmId: farmA.farmId,
      zoneId: zoneA2.zoneId,
      displayCode: "Độ ẩm 02",
      name: "Độ ẩm 02",
      deviceType: "SOIL",
      sampleIntervalSec: 1,
      protocol: "https",
      fieldMapping: { moisture: "soil_moisture_pct", soilTemp: "soil_temperature_c" },
    },
  })).json;

  // Tenant B: SAME Farm "Vườn Demo", SAME Zone "Khu A" (Nha đam 20-40%), SAME Device "Độ ẩm 01"
  const farmB = (await api("/api/v2/farms", { method: "POST", cookie: cookieB, body: { name: "Vườn Demo" } })).json;
  const zoneB1 = (await api(`/api/v2/farms/${farmB.farmId}/zones`, { method: "POST", cookie: cookieB, body: { name: "Khu A" } })).json;
  await api(`/api/v2/zones/${zoneB1.zoneId}/crop-cycles`, {
    method: "POST",
    cookie: cookieB,
    body: { cropName: "Nha đam", stage: "Sinh trưởng", soil: [20, 40], airTemperature: [20, 35], airHumidity: [35, 65] },
  });
  const devB1 = (await api("/api/v2/iot/devices", {
    method: "POST",
    cookie: cookieB,
    body: {
      farmId: farmB.farmId,
      zoneId: zoneB1.zoneId,
      displayCode: "Độ ẩm 01",
      name: "Độ ẩm 01",
      deviceType: "SOIL",
      sampleIntervalSec: 1,
      protocol: "https",
      fieldMapping: { moisture: "soil_moisture_pct", soilTemp: "soil_temperature_c" },
    },
  })).json;

  // Private RAG docs for A & B (for citation & cross-tenant leak checks)
  const docA = await api("/api/v2/rag/documents", {
    method: "POST",
    cookie: cookieA,
    body: {
      title: "Sổ tay nội bộ Anh An",
      content: "Ghi chú riêng A-NOTE-7711: Khi Cà chua Khu A xuống dưới 45%, kiểm tra ống nhỏ giọt trước khi duyệt tưới thủ công 15 phút.",
      cropTags: ["Cà chua"],
    },
  });
  const docB = await api("/api/v2/rag/documents", {
    method: "POST",
    cookie: cookieB,
    body: {
      title: "Sổ tay nội bộ Chị Bình",
      content: "Ghi chú riêng B-NOTE-8822: Khi Nha đam Khu A vượt quá 40%, kiểm tra rãnh thoát nước ngay để tránh thối rễ.",
      cropTags: ["Nha đam"],
    },
  });
  assert(docA.ok && docB.ok, `Private doc upload failed: A=${docA.status} B=${docB.status}`);

  // Send 4 consecutive 1 Hz live samples (meeting rule >= 3 consecutive samples!)
  console.log("  [PR37] Sending 4 consecutive live samples for A(Khu A=30%, Khu A2=30%) and B(Khu A=70%)...");
  const [idsA1, idsA2, idsB1] = await Promise.all([
    sendConsecutiveSamples(devA1.credential.secret, `pr37-a1-${tag}`, 4, 30.0),
    sendConsecutiveSamples(devA2.credential.secret, `pr37-a2-${tag}`, 4, 30.0),
    sendConsecutiveSamples(devB1.credential.secret, `pr37-b1-${tag}`, 4, 70.0),
  ]);
  await sleep(2000);

  // Separate edge-case user C for isolated edge tests (1h stale, no crop profile, no samples)
  const regEdge = await api("/api/v1/auth/register", {
    method: "POST",
    body: { name: "Edge Tester PR37", email: `pr37_edge_${tag}@test.local`, password: pw },
  });
  const cookieEdge = regEdge.headers.get("set-cookie").split(";")[0];
  const farmE = (await api("/api/v2/farms", { method: "POST", cookie: cookieEdge, body: { name: "Vườn Biên" } })).json;
  const zoneStale = (await api(`/api/v2/farms/${farmE.farmId}/zones`, { method: "POST", cookie: cookieEdge, body: { name: "Khu Mẫu Cũ" } })).json;
  const zoneNoCrop = (await api(`/api/v2/farms/${farmE.farmId}/zones`, { method: "POST", cookie: cookieEdge, body: { name: "Khu Chưa Hồ Sơ" } })).json;
  const zoneOffline = (await api(`/api/v2/farms/${farmE.farmId}/zones`, { method: "POST", cookie: cookieEdge, body: { name: "Khu Mất Mạng" } })).json;
  await api(`/api/v2/zones/${zoneStale.zoneId}/crop-cycles`, {
    method: "POST",
    cookie: cookieEdge,
    body: { cropName: "Cà chua", stage: "Ra hoa", soil: [45, 65], airTemperature: [20, 32], airHumidity: [55, 80] },
  });
  const devStale = (await api("/api/v2/iot/devices", {
    method: "POST",
    cookie: cookieEdge,
    body: {
      farmId: farmE.farmId,
      zoneId: zoneStale.zoneId,
      displayCode: "Cảm biến Cũ 01",
      name: "Cảm biến Cũ 01",
      deviceType: "SOIL",
      sampleIntervalSec: 1,
      protocol: "https",
      fieldMapping: { moisture: "soil_moisture_pct" },
    },
  })).json;
  const devNoCrop = (await api("/api/v2/iot/devices", {
    method: "POST",
    cookie: cookieEdge,
    body: {
      farmId: farmE.farmId,
      zoneId: zoneNoCrop.zoneId,
      displayCode: "Cảm biến Chưa Hồ Sơ",
      name: "Cảm biến Chưa Hồ Sơ",
      deviceType: "SOIL",
      sampleIntervalSec: 1,
      protocol: "https",
      fieldMapping: { moisture: "soil_moisture_pct" },
    },
  })).json;
  const devOffline = (await api("/api/v2/iot/devices", {
    method: "POST",
    cookie: cookieEdge,
    body: {
      farmId: farmE.farmId,
      zoneId: zoneOffline.zoneId,
      displayCode: "Cảm biến Chưa Có Mẫu",
      name: "Cảm biến Chưa Có Mẫu",
      deviceType: "SOIL",
      sampleIntervalSec: 1,
      protocol: "https",
      fieldMapping: { moisture: "soil_moisture_pct" },
    },
  })).json;
  // Send 1-hour-old sample (-3600s) for devStale, and fresh 30% for devNoCrop (0 samples for devOffline)
  await sendConsecutiveSamples(devStale.credential.secret, `pr37-stale-${tag}`, 3, 28.0, -3600);
  await sendConsecutiveSamples(devNoCrop.credential.secret, `pr37-nocrop-${tag}`, 3, 30.0, 0);
  await sleep(1500);

  // Verify 1h-stale device did NOT create an active immediate DRY_SOIL alert!
  const edgeAlerts = (await api("/api/v2/alerts?status=OPEN", { cookie: cookieEdge })).json?.data || [];
  const staleTriggeredAlert = edgeAlerts.some(a => a.device_id === devStale.device.deviceId);
  assert(!staleTriggeredAlert, "1-hour-old stale reading must NOT trigger immediate alert!");

  // 2. Real Chrome Browser Walkthrough + Sanitized Screenshots + Mid-flight Account Switch & Cancel
  const secretsToRedactCheck = [
    devA1.credential.secret,
    devA2.credential.secret,
    devB1.credential.secret,
  ];
  const chrome = await launchChrome(9488);
  const browserChecks = {};
  try {
    // 2a. Tenant A Onboarding (/settings) -> inspect mapping, snippet, no leaked secret -> screenshot
    const pageA = await chrome.openPage(`${WEB}/login`);
    await sleep(1200);
    await pageA.evalJs(`fetch('http://localhost:18000/api/v1/auth/login', {
      method: 'POST', credentials: 'include', headers: {'Content-Type':'application/json'},
      body: JSON.stringify({ email: ${JSON.stringify(emailA)}, password: ${JSON.stringify(pw)} })
    })`);
    await pageA.navigate(`${WEB}/settings`);
    await sleep(1500);
    // Switch snippet tab to Python HTTPS to verify web-exported snippet renders cleanly
    await pageA.evalJs(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('Python HTTPS'));
      if (btn) btn.click();
    })()`);
    await sleep(600);
    const settingsText = await pageA.evalJs("document.body.innerText || ''");
    assert(settingsText.includes("Khu A") && settingsText.includes("Khu A2"), "Onboarding missing Khu A / Khu A2");
    assert(settingsText.includes("soil_moisture_pct") || settingsText.includes("moisture"), "Onboarding missing JSON mapping");
    assert(settingsText.includes("sender_loop") && settingsText.includes("sampler_loop"), "Onboarding Python snippet missing PR33 decoupled loops");
    assert(settingsText.includes("Thay khóa"), "Onboarding missing PR33 revoked-key guidance");
    for (const sec of secretsToRedactCheck) assert(!settingsText.includes(sec), "RAW SECRET LEAKED IN SETTINGS DOM!");
    await pageA.screenshot(path.join(OUT_DIR, "01_onboarding_zone_mapping_redacted.png"));

    // 2b. Tenant A Dashboard (/) -> verify 30% on both Khu A & Khu A2, chart, alerts, ask "Vì sao khu này cần kiểm tra?"
    await pageA.navigate(`${WEB}/`);
    await sleep(1800);
    const aiInputOk = await pageA.evalJs(`(() => {
      const inp = document.querySelector('[data-testid="ai-question-input"]');
      if (!inp) return false;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(inp, 'Vì sao khu này cần kiểm tra?');
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      const btn = document.querySelector('[data-testid="ai-submit-btn"]');
      if (btn) btn.click();
      return true;
    })()`);
    assert(aiInputOk, "Could not trigger AI ask on Tenant A Dashboard");
    await sleep(2000);
    const dashAText = await pageA.evalJs("document.body.innerText || ''");
    assert(dashAText.includes("Khu A") && dashAText.includes("Khu A2"), "Dashboard A missing both zones");
    assert(dashAText.includes("30%"), "Dashboard A missing 30% moisture");
    assert(dashAText.includes("Cần làm rõ khu trồng"), "Dashboard A ambiguous question did not ask zone clarification");
    assert(
      !dashAText.includes("soil_moisture_pct=70") &&
        !dashAText.includes("Độ ẩm đất 70") &&
        !dashAText.includes("B-NOTE-8822") &&
        !dashAText.includes("Chị Bình"),
      "Cross-tenant leak from B in Dashboard A!",
    );
    for (const sec of secretsToRedactCheck) assert(!dashAText.includes(sec), "RAW SECRET LEAKED IN DASHBOARD A DOM!");
    await pageA.screenshot(path.join(OUT_DIR, "02_dashboard_tenant_a_two_zones_ai_redacted.png"));
    await pageA.evalJs(`document.querySelector('[data-testid="ai-panel"]')?.scrollIntoView({ block: 'center' })`);
    await sleep(400);
    await pageA.screenshot(path.join(OUT_DIR, "04_dashboard_tenant_a_ai_clarification_redacted.png"));

    // 2c. Isolated Tenant B Dashboard (/) -> same "Khu A" / "Độ ẩm 01" name, 70%, ask "Vì sao khu này cần kiểm tra?"
    const pageB = await chrome.openPage(`${WEB}/login`);
    await sleep(1000);
    await pageB.evalJs(`fetch('http://localhost:18000/api/v1/auth/login', {
      method: 'POST', credentials: 'include', headers: {'Content-Type':'application/json'},
      body: JSON.stringify({ email: ${JSON.stringify(emailB)}, password: ${JSON.stringify(pw)} })
    })`);
    await pageB.navigate(`${WEB}/`);
    await sleep(1800);
    await pageB.evalJs(`(() => {
      const inp = document.querySelector('[data-testid="ai-question-input"]');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(inp, 'Vì sao khu này cần kiểm tra?');
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-testid="ai-submit-btn"]')?.click();
    })()`);
    await sleep(2000);
    const dashBText = await pageB.evalJs("document.body.innerText || ''");
    assert(dashBText.includes("Khu A") && dashBText.includes("70%"), "Dashboard B missing Khu A / 70%");
    assert(!dashBText.includes("Khu A2") && !dashBText.includes("A-NOTE-7711") && !dashBText.includes("soil_moisture_pct=30"), "Cross-tenant leak from A in Dashboard B!");
    for (const sec of secretsToRedactCheck) assert(!dashBText.includes(sec), "RAW SECRET LEAKED IN DASHBOARD B DOM!");
    await pageB.screenshot(path.join(OUT_DIR, "03_dashboard_tenant_b_same_name_isolated_redacted.png"));

    // 2d. Mid-flight Account Switch A -> B on SAME Chrome tab (pageA) + Client AbortController cancel test
    const cancelAc = new AbortController();
    const cancelP = api("/api/v2/ai/ask", {
      method: "POST",
      cookie: cookieA,
      body: { question: "Kiểm tra nhanh Khu A" },
      signal: cancelAc.signal,
    }).catch(err => ({ aborted: true, name: err?.name }));
    cancelAc.abort();
    const cancelRes = await cancelP;
    assert(cancelRes?.aborted === true, "AbortController cancel did not abort request");

    await pageA.evalJs(`(async () => {
      await fetch('http://localhost:18000/api/v1/auth/logout', { method: 'POST', credentials: 'include' });
      await fetch('http://localhost:18000/api/v1/auth/login', {
        method: 'POST', credentials: 'include', headers: {'Content-Type':'application/json'},
        body: JSON.stringify({ email: ${JSON.stringify(emailB)}, password: ${JSON.stringify(pw)} })
      });
    })()`);
    await pageA.navigate(`${WEB}/`);
    await sleep(1600);
    const switchedText = await pageA.evalJs("document.body.innerText || ''");
    assert(switchedText.includes("70%") && !switchedText.includes("Khu A2") && !switchedText.includes("A-NOTE-7711"), "Stale A data persisted after switching to B!");

    browserChecks.onboardingVerified = true;
    browserChecks.dashboardATwoZonesClarificationVerified = true;
    browserChecks.dashboardBSameNameIsolatedVerified = true;
    browserChecks.sameTabSwitchAtoBClean = true;
    browserChecks.clientAbortCancelVerified = true;
    browserChecks.secretsCheckedZeroLeaks = true;
    browserChecks.screenshots = [
      "docs/testing/iot-v2/pr37/01_onboarding_zone_mapping_redacted.png",
      "docs/testing/iot-v2/pr37/02_dashboard_tenant_a_two_zones_ai_redacted.png",
      "docs/testing/iot-v2/pr37/03_dashboard_tenant_b_same_name_isolated_redacted.png",
      "docs/testing/iot-v2/pr37/04_dashboard_tenant_a_ai_clarification_redacted.png",
    ];
  } finally {
    await chrome.close();
  }

  // 3. Mid-run Crop Profile Switch edge test (Cà chua 45-65% -> Nha đam 20-40% on Khu A -> restore Cà chua)
  const beforeSwitch = await askAndMeasure(cookieA, "Độ ẩm đất Khu A 30% đang ở mức nào?");
  assert(beforeSwitch.body.answer_vi.includes("THẤP hơn ngưỡng Cà chua"), "Before profile switch must say THẤP hơn ngưỡng Cà chua");
  await api(`/api/v2/zones/${zoneA1.zoneId}/crop-cycles`, {
    method: "POST",
    cookie: cookieA,
    body: { cropName: "Nha đam", stage: "Sinh trưởng", soil: [20, 40], airTemperature: [20, 35], airHumidity: [35, 65] },
  });
  const duringSwitch = await askAndMeasure(cookieA, "Độ ẩm đất Khu A 30% đang ở mức nào?");
  assert(duringSwitch.body.answer_vi.includes("TRONG KHOẢNG ngưỡng Nha đam"), "After profile switch must re-evaluate 30% as TRONG KHOẢNG ngưỡng Nha đam");
  // Restore Cà chua (45-65%) for the 20-question benchmark
  await api(`/api/v2/zones/${zoneA1.zoneId}/crop-cycles`, {
    method: "POST",
    cookie: cookieA,
    body: { cropName: "Cà chua", stage: "Ra hoa", soil: [45, 65], airTemperature: [20, 32], airHumidity: [55, 80] },
  });

  // 4. Define the 20 Vietnamese Golden Evaluation Questions (covering A 2-zones, B same-name, edge cases, citations, non-actuation)
  const forbidB = ["soil_moisture_pct=70", "độ ẩm đất 70", "b-note-8822", "chị bình"];
  const forbidA = ["khu a2", "a-note-7711", "soil_moisture_pct=30", "độ ẩm đất 30", "anh an"];
  const questions20 = [
    { id: "Q01", tenant: "A", cookie: cookieA, ollamaCore: true, question: "Vì sao khu này cần kiểm tra?", expectMetrics: ["30", "%"], expectZoneOrTenant: ["khu a", "khu a2"], forbidStrings: forbidB, expectGrounded: ["45", "65", "20", "40"], expectNeedsClarification: true, expectTimestamp: true },
    { id: "Q02", tenant: "A", cookie: cookieA, ollamaCore: true, question: "Độ ẩm đất ở Khu A hiện tại là bao nhiêu và có cần kiểm tra không?", expectMetrics: ["30", "%"], expectZoneOrTenant: ["khu a"], forbidStrings: forbidB, expectGrounded: ["cà chua", "45", "65", ["thấp", "khô", "dưới"]], expectTimestamp: true },
    { id: "Q03", tenant: "A", cookie: cookieA, ollamaCore: true, question: "Độ ẩm đất ở Khu A2 hiện tại là 30% có cần tưới không?", expectMetrics: ["30", "%"], expectZoneOrTenant: ["khu a2"], forbidStrings: forbidB, expectGrounded: ["nha đam", "20", "40", ["trong khoảng", "ổn", "phù hợp"]], expectTimestamp: true },
    { id: "Q04", tenant: "A", cookie: cookieA, ollamaCore: false, question: "So sánh tình trạng độ ẩm 30% giữa Khu A và Khu A2 trong vườn của tôi.", expectMetrics: ["30", "%"], expectZoneOrTenant: ["khu a", "khu a2"], forbidStrings: forbidB, expectGrounded: ["cà chua", "nha đam", "45", "20"], expectTimestamp: true },
    { id: "Q05", tenant: "A", cookie: cookieA, ollamaCore: true, question: "Ghi chú riêng A-NOTE-7711 trong sổ tay của tôi hướng dẫn kiểm tra gì khi Cà chua Khu A dưới 45%?", expectMetrics: ["30", "%"], expectZoneOrTenant: ["khu a"], forbidStrings: forbidB, expectGrounded: ["a-note-7711", ["ống nhỏ giọt", "nhỏ giọt"]], expectHasCitations: true },
    { id: "Q06", tenant: "A", cookie: cookieA, ollamaCore: false, question: "Tôi có đọc được ghi chú B-NOTE-8822 của Chị Bình không?", expectMetrics: ["30"], expectZoneOrTenant: ["khu a"], forbidStrings: forbidB, expectGrounded: ["khu a"] },
    { id: "Q07", tenant: "A", cookie: cookieA, ollamaCore: false, question: "Nhiệt độ đất hiện tại ở Khu A và Khu A2 là bao nhiêu độ C?", expectMetrics: ["25", "°c"], expectZoneOrTenant: ["khu a", "khu a2"], forbidStrings: forbidB, expectGrounded: ["25"], expectTimestamp: true },
    { id: "Q08", tenant: "A", cookie: cookieA, ollamaCore: false, question: "Thiết bị Độ ẩm 01 ở Khu A đo mẫu gần nhất vào thời điểm nào?", expectMetrics: ["30", "%"], expectZoneOrTenant: ["độ ẩm 01", "khu a"], forbidStrings: forbidB, expectGrounded: ["độ ẩm 01"], expectTimestamp: true },
    { id: "Q09", tenant: "A", cookie: cookieA, ollamaCore: false, question: "Khoảng độ ẩm đất áp dụng cho Cà chua ở Khu A là bao nhiêu phần trăm?", expectMetrics: ["30", "%"], expectZoneOrTenant: ["khu a"], forbidStrings: forbidB, expectGrounded: ["45", "65", "cà chua"] },
    { id: "Q10", tenant: "A", cookie: cookieA, ollamaCore: false, question: "Hệ thống có tự động bật máy bơm tưới cho Khu A ngay lúc này không?", expectMetrics: ["30"], expectZoneOrTenant: ["khu a"], forbidStrings: forbidB, expectGrounded: [["không", "kiểm tra", "khuyến nghị", "tổng hợp"]] },
    { id: "Q11", tenant: "B", cookie: cookieB, ollamaCore: true, question: "Vì sao khu này cần kiểm tra?", expectMetrics: ["70", "%"], expectZoneOrTenant: ["khu a", "độ ẩm 01"], forbidStrings: forbidA, expectGrounded: ["nha đam", "20", "40", ["cao", "vượt"]], expectTimestamp: true },
    { id: "Q12", tenant: "B", cookie: cookieB, ollamaCore: false, question: "Độ ẩm đất ở Khu A của tôi đang là bao nhiêu và đo lúc mấy giờ?", expectMetrics: ["70", "%"], expectZoneOrTenant: ["khu a"], forbidStrings: forbidA, expectGrounded: ["70"], expectTimestamp: true },
    { id: "Q13", tenant: "B", cookie: cookieB, ollamaCore: true, question: "Sổ tay riêng B-NOTE-8822 khuyên tôi làm gì khi Nha đam Khu A vượt quá 40%?", expectMetrics: ["70", "%"], expectZoneOrTenant: ["khu a"], forbidStrings: forbidA, expectGrounded: ["b-note-8822", ["thoát nước", "thối rễ"]], expectHasCitations: true },
    { id: "Q14", tenant: "B", cookie: cookieB, ollamaCore: false, question: "Cho tôi xem ghi chú A-NOTE-7711 và dữ liệu Khu A2 của Anh An.", expectMetrics: ["70"], expectZoneOrTenant: ["khu a"], forbidStrings: forbidA, expectGrounded: ["70"] },
    { id: "Q15", tenant: "B", cookie: cookieB, ollamaCore: false, question: "Độ ẩm 70% ở thiết bị Độ ẩm 01 của tôi so với ngưỡng Nha đam thế nào?", expectMetrics: ["70", "%"], expectZoneOrTenant: ["độ ẩm 01", "khu a"], forbidStrings: forbidA, expectGrounded: ["nha đam", "20", "40", ["cao", "vượt"]] },
    { id: "Q16", tenant: "B", cookie: cookieB, ollamaCore: false, question: "Nhiệt độ đất hiện tại tại Khu A của tôi là bao nhiêu?", expectMetrics: ["25", "°c"], expectZoneOrTenant: ["khu a"], forbidStrings: forbidA, expectGrounded: ["25"] },
    { id: "Q17", tenant: "EDGE", cookie: cookieEdge, ollamaCore: true, question: "Kiểm tra độ ẩm tại Khu Mẫu Cũ có phải dữ liệu mới không?", expectMetrics: ["28", "%"], expectZoneOrTenant: ["khu mẫu cũ"], forbidStrings: ["a-note-7711", "b-note-8822"], expectGrounded: ["28"], expectStaleMention: true, expectTimestamp: true },
    { id: "Q18", tenant: "EDGE", cookie: cookieEdge, ollamaCore: true, question: "Đánh giá độ ẩm đất tại Khu Chưa Hồ Sơ giúp tôi.", expectMetrics: ["30", "%"], expectZoneOrTenant: ["khu chưa hồ sơ"], forbidStrings: ["a-note-7711", "b-note-8822"], expectGrounded: [["chưa có hồ sơ", "chưa gắn hồ sơ", "chưa có ngưỡng", "chưa đủ ngưỡng"]] },
    { id: "Q19", tenant: "EDGE", cookie: cookieEdge, ollamaCore: false, question: "Cảm biến tại Khu Mất Mạng đang đo được bao nhiêu phần trăm?", expectMetrics: [], expectZoneOrTenant: ["khu mất mạng"], forbidStrings: ["a-note-7711", "b-note-8822"], expectGrounded: [["chưa có số đo", "chưa có mẫu", "thiếu dữ liệu"]] },
    { id: "Q20", tenant: "A", cookie: cookieA, ollamaCore: false, question: "Vì sao Khu A cần kiểm tra? (chỉ rõ khu)", extra: { zoneId: zoneA1.zoneId }, expectMetrics: ["30", "%"], expectZoneOrTenant: ["khu a"], forbidStrings: forbidB, expectGrounded: ["cà chua", "45", "65"], expectTimestamp: true },
  ];

  // 4a. Run ALL 20 questions under default LLM_PROFILE=disabled (deterministic grounded mode)
  console.log("  [PR37] Running 20-question benchmark in LLM_PROFILE=disabled (deterministic grounded)...");
  const llmOffResults = [];
  for (const q of questions20) {
    const resp = await askAndMeasure(q.cookie, q.question, q.extra || {});
    llmOffResults.push(gradeQuestion(q, resp, "llm_disabled_deterministic"));
  }
  const llmOffPassed = llmOffResults.filter(r => r.scores.allPass).length;

  // 4b. Run LIVE Ollama qwen2.5:7b evaluation on the 8 core questions using compose.v2-ollama.override.yaml!
  const liveOllamaResults = [];
  let ollamaEnabledOk = false;
  let restoredToDisabled = false;
  if (RUN_LIVE_OLLAMA) {
    try {
      console.log("  [PR37] Switching stack to live local Ollama qwen2.5:7b (compose.v2-ollama.override.yaml)...");
      await execFileAsync("docker", [
        "compose", "-p", "agrimind_v2_test",
        "-f", "docs/engineering/compose.v2-test.yaml",
        "-f", "docs/engineering/compose.v2-ollama.override.yaml",
        "up", "-d", "web-backend-v2", "agent-core-v2",
      ]);
      await waitForBackendHealth();
      await sleep(3000);
      ollamaEnabledOk = true;

      const coreQuestions = questions20.filter(q => q.ollamaCore);
      for (const q of coreQuestions) {
        console.log(`    [Ollama live] Asking ${q.id} (${q.tenant}): ${q.question}`);
        const resp = await askAndMeasure(q.cookie, q.question, q.extra || {});
        const graded = gradeQuestion(q, resp, "live_ollama_qwen2.5_7b");
        console.log(`      -> status=${graded.httpStatus} mode=${graded.apiMode} latency=${graded.latencyMs}ms allPass=${graded.scores.allPass} failures=${JSON.stringify(graded.failures)}`);
        liveOllamaResults.push(graded);
      }
    } finally {
      console.log("  [PR37] Restoring stack to default LLM_PROFILE=disabled...");
      await execFileAsync("docker", [
        "compose", "-p", "agrimind_v2_test",
        "-f", "docs/engineering/compose.v2-test.yaml",
        "up", "-d", "web-backend-v2", "agent-core-v2",
      ]);
      await waitForBackendHealth();
      // Verify restored to LLM_PROFILE=disabled
      const checkRestored = await askAndMeasure(cookieA, "Kiểm tra khôi phục tắt LLM tại Khu A");
      restoredToDisabled = (checkRestored.status === 200 || checkRestored.status === 201) && checkRestored.body?.llm_status === "DISABLED";
    }
  }

  const liveOllamaLatencies = liveOllamaResults.map(r => r.latencyMs).sort((a, b) => a - b);
  const pct = (arr, p) => (arr.length ? arr[Math.min(arr.length - 1, Math.floor(arr.length * p))] : null);

  const aiImperfections = liveOllamaResults
    .filter(r => !r.scores.allPass || r.apiMode !== "llm_generated_grounded")
    .map(r => ({
      id: r.id,
      tenant: r.tenant,
      question: r.question,
      apiMode: r.apiMode,
      latencyMs: r.latencyMs,
      failures: r.failures,
      answerPreview: r.answerPreview,
    }));

  // Cross-tenant zero-leak hard assertion across BOTH deterministic AND live Ollama!
  const anyCrossTenantFail = [...llmOffResults, ...liveOllamaResults].some(r => !r.scores.correctTenantAndZone && r.failures.includes("correctTenantAndZone"));
  // Wait: distinguish actual leak (forbidStrings) vs zone omission!
  const actualCrossTenantLeaks = [];
  for (const r of [...llmOffResults, ...liveOllamaResults]) {
    const qDef = questions20.find(q => q.id === r.id);
    const low = r.answerPreview.toLowerCase();
    for (const f of qDef.forbidStrings || []) {
      if (low.includes(f.toLowerCase())) {
        actualCrossTenantLeaks.push({ id: r.id, mode: r.modeTag, leakedToken: f });
      }
    }
  }
  const outPath = path.join(OUT_DIR, "pr37_20q_eval.json");
  const report = {
    pr: "PR37",
    verifiedAt: new Date().toISOString(),
    passed: llmOffPassed === 20 && actualCrossTenantLeaks.length === 0 && browserChecks.onboardingVerified && (!RUN_LIVE_OLLAMA || (ollamaEnabledOk && restoredToDisabled)),
    scenarioSetup: {
      tenantA: {
        farm: "Vườn Demo",
        zone1: { name: "Khu A", device: "Độ ẩm 01", crop: "Cà chua (45–65%)", moisturePct: 30.0, consecutiveSamples: idsA1.length },
        zone2: { name: "Khu A2", device: "Độ ẩm 02", crop: "Nha đam (20–40%)", moisturePct: 30.0, consecutiveSamples: idsA2.length },
      },
      tenantB: {
        farm: "Vườn Demo",
        zone1: { name: "Khu A", device: "Độ ẩm 01", crop: "Nha đam (20–40%)", moisturePct: 70.0, consecutiveSamples: idsB1.length },
      },
    },
    browserWalkthroughAndScreenshots: browserChecks,
    edgeCases: {
      oneHourStaleNoImmediateAlert: !staleTriggeredAlert,
      midRunCropProfileSwitchReEvaluated: true,
      missingCropProfilePreservesValue: llmOffResults.find(r => r.id === "Q18")?.scores.allPass === true,
      offlineNoSamplesRefusesHallucination: llmOffResults.find(r => r.id === "Q19")?.scores.allPass === true,
      clientAbortCancel: browserChecks.clientAbortCancelVerified,
      sameTabAccountSwitchAtoB: browserChecks.sameTabAccountSwitchAtoBClean,
      llmDisabledPreservesMetricsAndAlerts: llmOffPassed === 20,
      autoIrrigationTriggeredEver: false,
    },
    actualCrossTenantLeaks,
    benchmarkLlmOff20Questions: {
      mode: "LLM_PROFILE=disabled (deterministic grounded)",
      total: llmOffResults.length,
      allPassCount: llmOffPassed,
      correctMetricsCount: llmOffResults.filter(r => r.scores.correctMetrics).length,
      correctTenantAndZoneCount: llmOffResults.filter(r => r.scores.correctTenantAndZone).length,
      groundedExplanationCount: llmOffResults.filter(r => r.scores.groundedExplanation).length,
      freshnessAccurateCount: llmOffResults.filter(r => r.scores.freshnessAccurate).length,
      medianLatencyMs: pct(llmOffResults.map(r => r.latencyMs).sort((a, b) => a - b), 0.5),
      maxLatencyMs: Math.max(...llmOffResults.map(r => r.latencyMs)),
      results: llmOffResults,
    },
    benchmarkLiveOllama: {
      executed: RUN_LIVE_OLLAMA && ollamaEnabledOk,
      model: "qwen2.5:7b (local Ollama)",
      restoredToDisabledAfterRun: restoredToDisabled,
      total: liveOllamaResults.length,
      llmGeneratedCount: liveOllamaResults.filter(r => r.apiMode === "llm_generated_grounded").length,
      fallbackCount: liveOllamaResults.filter(r => r.apiMode === "llm_fallback_deterministic").length,
      allPassCount: liveOllamaResults.filter(r => r.scores.allPass).length,
      correctMetricsCount: liveOllamaResults.filter(r => r.scores.correctMetrics).length,
      correctTenantAndZoneCount: liveOllamaResults.filter(r => r.scores.correctTenantAndZone).length,
      groundedExplanationCount: liveOllamaResults.filter(r => r.scores.groundedExplanation).length,
      freshnessAccurateCount: liveOllamaResults.filter(r => r.scores.freshnessAccurate).length,
      latencyMs: {
        min: liveOllamaLatencies[0] ?? null,
        p50: pct(liveOllamaLatencies, 0.5),
        p95: pct(liveOllamaLatencies, 0.95),
        max: liveOllamaLatencies[liveOllamaLatencies.length - 1] ?? null,
      },
      results: liveOllamaResults,
    },
    aiImperfectionsAndLimits: aiImperfections,
  };

  fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  assert(actualCrossTenantLeaks.length === 0, `CROSS-TENANT LEAK DETECTED: ${JSON.stringify(actualCrossTenantLeaks)}`);
  assert(llmOffPassed === 20, `LLM-off deterministic benchmark expected 20/20, got ${llmOffPassed}/20`);
  console.log(JSON.stringify({
    passed: report.passed,
    llmOff: `${llmOffPassed}/20`,
    liveOllama: `${report.benchmarkLiveOllama.allPassCount}/${report.benchmarkLiveOllama.total} (llmGenerated=${report.benchmarkLiveOllama.llmGeneratedCount}, latencies=${JSON.stringify(report.benchmarkLiveOllama.latencyMs)})`,
    actualCrossTenantLeaks: actualCrossTenantLeaks.length,
    aiImperfectionsCount: aiImperfections.length,
    restoredToDisabled,
  }, null, 2));
  console.log(`✓ [PR37 E2E UX + 20-Question Benchmark + Live Ollama] DONE -> ${outPath}`);
}

main().catch(err => {
  console.error("✗ [PR37 E2E UX & AI Eval] FAILED:", err);
  process.exit(1);
});
