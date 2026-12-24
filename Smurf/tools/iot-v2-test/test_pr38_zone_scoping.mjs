#!/usr/bin/env node
/**
 * PR38 (GS06) End-to-End Strict Zone Scoping Verification
 * Covers:
 *  - 2 accounts (tenants), Khu A (17% & 30%, Tomato 45-65%) & Khu A2 (30%, Aloe 20-40%),
 *    2 farms with duplicate zone name ("Khu Chung"), 1 empty zone ("Khu Trống")
 *  - SQL filter BEFORE LIMIT 10 (>10 open alerts in Khu A vs 1 older open alert in Khu A2)
 *  - Cross-tenant zoneId rejection (404)
 *  - NestJS buildLocalGroundedAnswer fallback parity when agent-core-v2 is paused
 *  - Real Chrome walkthrough: 4 required questions (LLM-off, simulated slow LLM mid-wait zone switch,
 *    and after account A -> B switch), verifying Stage 1 & Stage 2 send identical zoneId!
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
const AGENT_CONTAINER = process.env.V2_AGENT_CONTAINER || "agrimind_v2_test-agent-core-v2-1";
const OUT_FILE = path.resolve(process.env.PR38_OUT_FILE || "docs/testing/iot-v2/pr38/pr38_evidence.json");

const sleep = ms => new Promise(r => setTimeout(r, ms));
const assert = (cond, msg) => {
  if (!cond) throw new Error(`PR38 ASSERTION FAILED: ${msg}`);
};

async function api(urlPath, { method = "GET", cookie, headers = {}, body } = {}) {
  const h = { ...headers };
  if (cookie) h.Cookie = cookie;
  if (body !== undefined) h["Content-Type"] = "application/json";
  const res = await fetch(`${API}${urlPath}`, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, ok: res.ok, headers: res.headers, json };
}

async function psql(sql) {
  const { stdout } = await execFileAsync("docker", [
    "exec",
    "-i",
    PG_CONTAINER,
    "psql",
    "-U",
    "agrimind_migrator",
    "-d",
    "agrimind_v2",
    "-At",
    "-c",
    sql,
  ]);
  return stdout.trim();
}

async function registerUser(name, email, password) {
  const r = await api("/api/v1/auth/register", {
    method: "POST",
    body: { name, email, password },
  });
  assert(r.ok, `Register failed for ${email}: ${r.status} ${JSON.stringify(r.json)}`);
  const setCookie = r.headers.get("set-cookie") || "";
  const cookie = setCookie.split(";")[0];
  assert(cookie.startsWith("agrimind_session="), `Missing session cookie for ${email}`);
  const farms = await api("/api/v2/farms", { cookie });
  const tenantId = r.json?.tenantId || r.json?.user?.tenantId || farms.json?.tenantId;
  assert(tenantId, `Missing tenantId for ${email}: ${JSON.stringify(r.json)}`);
  return { cookie, user: r.json?.user || r.json, tenantId };
}

async function sendSamples(deviceKey, bootId, count, moisture) {
  for (let seq = 0; seq < count; seq++) {
    const r = await api("/api/v2/iot/ingest", {
      method: "POST",
      headers: { "X-Device-Key": deviceKey },
      body: {
        boot_id: bootId,
        seq,
        measured_at: new Date(Date.now() + seq * 1000).toISOString(),
        metrics: { moisture, soilTemp: 25.0 },
      },
    });
    assert(r.status === 200 || r.status === 202, `Ingest failed: ${r.status} ${JSON.stringify(r.json)}`);
    if (seq < count - 1) await sleep(1050);
  }
}

async function launchChrome(port) {
  const userDataDir = path.join(os.tmpdir(), `agrimind_pr38_chrome_${port}_${Date.now()}`);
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
      }, 25_000);
      pending.set(id, v => {
        clearTimeout(timer);
        res(v);
      });
      ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  return {
    async openPage(url) {
      const { browserContextId } = await send("Target.createBrowserContext", { disposeOnDetach: true });
      const { targetId } = await send("Target.createTarget", { url, browserContextId });
      const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
      await send("Page.enable", {}, sessionId);
      const evalJs = async expr =>
        (await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, sessionId))?.result?.value;
      const navigate = async nextUrl => {
        await send("Page.navigate", { url: nextUrl }, sessionId);
        await sleep(1600);
      };
      return { sessionId, evalJs, navigate };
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

async function waitForSelector(page, selector, timeoutMs = 12_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const found = await page.evalJs(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
    if (found) return true;
    await sleep(200);
  }
  return false;
}

async function uiLogin(page, email, password) {
  await page.navigate(`${WEB}/login`);
  const ok = await waitForSelector(page, 'input[type="email"]');
  assert(ok, "Login page email input did not render");
  const res = await page.evalJs(`(async () => {
    const setVal = (el, val) => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(el, val);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const emailEl = document.querySelector('input[type="email"]');
    const passEl = document.querySelector('input[type="password"]');
    setVal(emailEl, ${JSON.stringify(email)});
    setVal(passEl, ${JSON.stringify(password)});
    document.querySelector('button[type="submit"]').click();
    return true;
  })()`);
  assert(res, "Could not submit login form");
  const landed = await waitForSelector(page, '[data-testid="ai-panel"]', 15_000);
  assert(landed, `Dashboard ai-panel did not render after login for ${email}`);
  await sleep(600);
}

async function uiAsk(page, question, expectedModeCheck = null) {
  const prevCorr = await page.evalJs(`document.querySelector('[data-testid="ai-answer-box"]')?.getAttribute('data-correlation-id') || ''`);
  await page.evalJs(`(() => {
    const input = document.querySelector('[data-testid="ai-question-input"]');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(question)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('[data-testid="ai-submit-btn"]').click();
  })()`);
  const t0 = Date.now();
  while (Date.now() - t0 < 15_000) {
    const st = await page.evalJs(`(() => {
      const box = document.querySelector('[data-testid="ai-answer-box"]');
      const btn = document.querySelector('[data-testid="ai-submit-btn"]');
      const badge = document.querySelector('[data-testid="ai-stage-badge"]');
      if (!box) return null;
      return {
        corr: box.getAttribute('data-correlation-id') || '',
        mode: box.getAttribute('data-mode') || '',
        scopeStatus: box.getAttribute('data-zone-scope-status') || '',
        resolvedZones: box.getAttribute('data-resolved-zones') || '',
        loading: Boolean(btn?.disabled),
        stageText: badge?.textContent || '',
        answerText: document.querySelector('[data-testid="ai-answer-text"]')?.textContent || '',
        evidenceText: document.querySelector('[data-testid="ai-verified-evidence"]')?.textContent || '',
      };
    })()`);
    if (st && st.corr && st.corr !== prevCorr && !st.loading) {
      if (!expectedModeCheck || expectedModeCheck(st)) return st;
    }
    await sleep(200);
  }
  throw new Error(`Timed out waiting for UI AI response to: ${question}`);
}

async function run() {
  const ts = Date.now().toString(36);
  const report = {
    runAt: new Date().toISOString(),
    runTag: ts,
    checks: {},
    chromeWalkthrough: {},
    passed: false,
  };

  // 1. Provision PR38 dataset: 2 accounts, 2 farms with duplicate zone, Khu A, Khu A2, Khu Trống
  const emailA = `pr38-a-${ts}@agrimind.test`;
  const emailB = `pr38-b-${ts}@agrimind.test`;
  const pass = "AgriMindPR38#2026!";

  const accA = await registerUser("Nông dân PR38 A", emailA, pass);
  const accB = await registerUser("Nông dân PR38 B", emailB, pass);

  const farmNorth = (await api("/api/v2/farms", { method: "POST", cookie: accA.cookie, body: { name: "Vườn Bắc" } })).json;
  const farmSouth = (await api("/api/v2/farms", { method: "POST", cookie: accA.cookie, body: { name: "Vườn Nam" } })).json;
  const farmB = (await api("/api/v2/farms", { method: "POST", cookie: accB.cookie, body: { name: "Vườn B" } })).json;

  const zA = (await api(`/api/v2/farms/${farmNorth.farmId}/zones`, { method: "POST", cookie: accA.cookie, body: { name: "Khu A" } })).json;
  const zA2 = (await api(`/api/v2/farms/${farmNorth.farmId}/zones`, { method: "POST", cookie: accA.cookie, body: { name: "Khu A2" } })).json;
  const zEmpty = (await api(`/api/v2/farms/${farmNorth.farmId}/zones`, { method: "POST", cookie: accA.cookie, body: { name: "Khu Trống" } })).json;
  const zDupNorth = (await api(`/api/v2/farms/${farmNorth.farmId}/zones`, { method: "POST", cookie: accA.cookie, body: { name: "Khu Chung" } })).json;
  const zDupSouth = (await api(`/api/v2/farms/${farmSouth.farmId}/zones`, { method: "POST", cookie: accA.cookie, body: { name: "Khu Chung" } })).json;
  const zB = (await api(`/api/v2/farms/${farmB.farmId}/zones`, { method: "POST", cookie: accB.cookie, body: { name: "Khu B" } })).json;

  // Assign crop profiles: Khu A = Cà chua (45-65%), Khu A2 = Nha đam (20-40%), Khu Chung Nam = Nha đam (20-40%)
  await api(`/api/v2/zones/${zA.zoneId}/crop-cycles`, {
    method: "POST",
    cookie: accA.cookie,
    body: { cropName: "Cà chua", stage: "Ra hoa", soil: [45, 65], airTemperature: [18, 32], airHumidity: [50, 80] },
  });
  await api(`/api/v2/zones/${zA2.zoneId}/crop-cycles`, {
    method: "POST",
    cookie: accA.cookie,
    body: { cropName: "Nha đam", stage: "Phát triển", soil: [20, 40], airTemperature: [20, 35], airHumidity: [35, 70] },
  });
  await api(`/api/v2/zones/${zDupSouth.zoneId}/crop-cycles`, {
    method: "POST",
    cookie: accA.cookie,
    body: { cropName: "Nha đam", stage: "Phát triển", soil: [20, 40], airTemperature: [20, 35], airHumidity: [35, 70] },
  });

  // Create devices (leave zEmpty with 0 devices!)
  const devA1 = (await api("/api/v2/iot/devices", {
    method: "POST",
    cookie: accA.cookie,
    body: { farmId: farmNorth.farmId, zoneId: zA.zoneId, displayCode: "Đầu dò A1", name: "Cảm biến Khu A", deviceType: "SOIL", sampleIntervalSec: 1, protocol: "https", fieldMapping: { moisture: "soil_moisture_pct", soilTemp: "soil_temperature_c" } },
  })).json;
  const devA2 = (await api("/api/v2/iot/devices", {
    method: "POST",
    cookie: accA.cookie,
    body: { farmId: farmNorth.farmId, zoneId: zA2.zoneId, displayCode: "Đầu dò A2", name: "Cảm biến Khu A2", deviceType: "SOIL", sampleIntervalSec: 1, protocol: "https", fieldMapping: { moisture: "soil_moisture_pct", soilTemp: "soil_temperature_c" } },
  })).json;
  const devNam = (await api("/api/v2/iot/devices", {
    method: "POST",
    cookie: accA.cookie,
    body: { farmId: farmSouth.farmId, zoneId: zDupSouth.zoneId, displayCode: "Đầu dò Nam", name: "Cảm biến Khu Chung Nam", deviceType: "SOIL", sampleIntervalSec: 1, protocol: "https", fieldMapping: { moisture: "soil_moisture_pct", soilTemp: "soil_temperature_c" } },
  })).json;
  const devB = (await api("/api/v2/iot/devices", {
    method: "POST",
    cookie: accB.cookie,
    body: { farmId: farmB.farmId, zoneId: zB.zoneId, displayCode: "Đầu dò B1", name: "Cảm biến Khu B", deviceType: "SOIL", sampleIntervalSec: 1, protocol: "https", fieldMapping: { moisture: "soil_moisture_pct", soilTemp: "soil_temperature_c" } },
  })).json;

  // 2. Old case: 30% at BOTH Khu A and Khu A2
  await sendSamples(devA1.credential.secret, `pr38-a1-30-${ts}`, 3, 30.0);
  await sendSamples(devA2.credential.secret, `pr38-a2-30-${ts}`, 3, 30.0);
  await sendSamples(devNam.credential.secret, `pr38-nam-${ts}`, 2, 28.0);
  await sendSamples(devB.credential.secret, `pr38-b1-${ts}`, 2, 55.0);
  await sleep(1800);

  const same30Res = await api("/api/v2/ai/ask", {
    method: "POST",
    cookie: accA.cookie,
    body: { question: "Độ ẩm Khu A2 là 30% có ổn không?" },
  });
  assert(same30Res.ok, `same30 ask failed: ${same30Res.status}`);
  const same30 = same30Res.json;
  assert(same30.zone_scope_status === "SINGLE_ZONE", `same30 status=${same30.zone_scope_status}`);
  assert(same30.evidence.devices.length === 1 && same30.evidence.devices[0].zone_id === zA2.zoneId, "same30 leaked non-A2 device");
  assert(same30.evidence.open_alerts_count === 0, `same30 expected 0 alerts for A2, got ${same30.evidence.open_alerts_count}`);
  assert(!same30.answer_vi.includes("Cà chua"), "same30 leaked Cà chua into Khu A2 answer");
  assert(same30.answer_vi.includes("Nha đam") && same30.answer_vi.includes("TRONG KHOẢNG"), "same30 missing Aloe in-range verdict");
  report.checks.same30_both_zones_A2_clean = { ok: true, mode: same30.mode, resolvedZones: same30.resolved_zone_ids };

  // 3. New case: 17% at Khu A, 30% at Khu A2 (only A has dry alert!)
  await sendSamples(devA1.credential.secret, `pr38-a1-17-${ts}`, 3, 17.0);
  await sleep(1800);

  // 4. Cross-tenant zoneId MUST return 404
  const crossZone = await api("/api/v2/ai/ask", {
    method: "POST",
    cookie: accA.cookie,
    body: { question: "Độ ẩm khu này thế nào?", zoneId: zB.zoneId },
  });
  assert(crossZone.status === 404, `Cross-tenant zoneId expected 404, got ${crossZone.status}`);
  report.checks.cross_tenant_zone_id_rejected_404 = { ok: true, status: crossZone.status };

  // 5. SQL filter BEFORE LIMIT 10 test (>10 alerts in Khu A vs 1 older alert in Khu A2)
  const insertAlertSql = [
    `BEGIN;`,
    `SET LOCAL app.tenant_id = '${accA.tenantId}';`,
    ...Array.from({ length: 12 }, (_, idx) => {
      const aid = `pr38-za-${ts}-${idx}`;
      return `INSERT INTO alerts (alert_id, tenant_id, farm_id, zone_id, device_id, source, dedup_key, signal_type, severity, status, title, message_vi, started_at, last_seen_at)
              VALUES (gen_random_uuid(), '${accA.tenantId}', '${farmNorth.farmId}', '${zA.zoneId}', '${devA1.device.deviceId}', 'live', '${aid}', 'SOIL_DRY', 'WARNING', 'OPEN', 'NOISY_ZA_${idx}', 'Cảnh báo Khu A #${idx}', now() + interval '${idx + 10} seconds', now() + interval '${idx + 10} seconds');`;
    }),
    `INSERT INTO alerts (alert_id, tenant_id, farm_id, zone_id, device_id, source, dedup_key, signal_type, severity, status, title, message_vi, started_at, last_seen_at)
     VALUES (gen_random_uuid(), '${accA.tenantId}', '${farmNorth.farmId}', '${zA2.zoneId}', '${devA2.device.deviceId}', 'live', 'pr38-za2-only-${ts}', 'SENSOR_CHECK', 'WARNING', 'OPEN', 'ALERT_ONLY_IN_A2_TEST', 'Cảnh báo riêng duy nhất của Khu A2', now() - interval '10 minutes', now() - interval '10 minutes');`,
    `COMMIT;`,
  ].join("\n");
  await psql(insertAlertSql);

  const alertLimitById = await api("/api/v2/ai/ask", {
    method: "POST",
    cookie: accA.cookie,
    body: { question: "Khu này có cảnh báo nào không?", zoneId: zA2.zoneId },
  });
  const alertLimitByText = await api("/api/v2/ai/ask", {
    method: "POST",
    cookie: accA.cookie,
    body: { question: "Khu A2 có cảnh báo nào không?" },
  });
  assert(alertLimitById.ok && alertLimitByText.ok, "Alert filter-before-limit requests failed");
  for (const [label, r] of [["byZoneId", alertLimitById.json], ["byText", alertLimitByText.json]]) {
    assert(r.evidence.open_alerts_count === 1, `${label}: expected 1 alert in A2 despite >10 alerts in A, got ${r.evidence.open_alerts_count}`);
    assert(r.answer_vi.includes("ALERT_ONLY_IN_A2_TEST"), `${label}: missing Khu A2's 1 alert`);
    assert(!r.answer_vi.includes("NOISY_ZA_"), `${label}: leaked Khu A noisy alerts into Khu A2`);
  }
  report.checks.sql_filter_before_limit_10 = {
    ok: true,
    noisyZoneAInserted: 12,
    zoneA2AlertReturnedById: alertLimitById.json.evidence.open_alerts_count,
    zoneA2AlertReturnedByText: alertLimitByText.json.evidence.open_alerts_count,
  };

  // Close the 13 synthetic stress alerts so only genuine Zone A dry alert remains for Chrome walkthrough
  await psql(`BEGIN; SET LOCAL app.tenant_id = '${accA.tenantId}'; UPDATE alerts SET status = 'CLOSED', resolved_at = now() WHERE dedup_key LIKE 'pr38-za%-${ts}%'; COMMIT;`);

  // 6. NestJS buildLocalGroundedAnswer fallback parity when agent-core-v2 is paused
  let agentPaused = false;
  try {
    await execFileAsync("docker", ["pause", AGENT_CONTAINER]);
    agentPaused = true;
    await sleep(400);

    const fbA2 = await api("/api/v2/ai/ask", {
      method: "POST",
      cookie: accA.cookie,
      body: { question: "Độ ẩm Khu A2 thế nào?", fastOnly: true },
    });
    const fbUnknown = await api("/api/v2/ai/ask", {
      method: "POST",
      cookie: accA.cookie,
      body: { question: "Còn Khu A20?", fastOnly: true },
    });
    const fbConflict = await api("/api/v2/ai/ask", {
      method: "POST",
      cookie: accA.cookie,
      body: { question: "Độ ẩm Khu A2 thế nào?", zoneId: zA.zoneId, fastOnly: true },
    });
    const fbDup = await api("/api/v2/ai/ask", {
      method: "POST",
      cookie: accA.cookie,
      body: { question: "Độ ẩm Khu Chung thế nào?", fastOnly: true },
    });
    const fbEmpty = await api("/api/v2/ai/ask", {
      method: "POST",
      cookie: accA.cookie,
      body: { question: "Độ ẩm Khu Trống thế nào?", fastOnly: true },
    });

    assert(fbA2.json.mode === "rule_fallback_llm_offline" && fbA2.json.zone_scope_status === "SINGLE_ZONE", `fbA2 mismatch: ${JSON.stringify(fbA2.json)}`);
    assert(fbA2.json.evidence.devices.length === 1 && fbA2.json.evidence.devices[0].zone_id === zA2.zoneId, "fbA2 leaked non-A2 device");
    assert(!fbA2.json.answer_vi.includes("Cà chua"), "fbA2 leaked Tomato");
    assert(fbUnknown.json.zone_scope_status === "UNKNOWN_ZONE" && fbUnknown.json.needs_zone_clarification === true, "fbUnknown failed");
    assert(fbConflict.json.zone_scope_status === "ZONE_CONFLICT" && fbConflict.json.needs_zone_clarification === true, "fbConflict failed");
    assert(fbDup.json.zone_scope_status === "AMBIGUOUS_DUPLICATE_ZONE_NAME" && fbDup.json.needs_zone_clarification === true, "fbDup failed");
    assert(fbEmpty.json.zone_scope_status === "SINGLE_ZONE" && fbEmpty.json.evidence.devices.length === 0, "fbEmpty failed");
    assert(fbA2.json.auto_irrigation_triggered === false, "fbA2 auto_irrigation_triggered must be false");

    report.checks.nestjs_fallback_parity_agent_paused = {
      ok: true,
      fbA2Mode: fbA2.json.mode,
      fbUnknownStatus: fbUnknown.json.zone_scope_status,
      fbConflictStatus: fbConflict.json.zone_scope_status,
      fbDupStatus: fbDup.json.zone_scope_status,
      fbEmptyDevices: fbEmpty.json.evidence.devices.length,
    };
  } finally {
    if (agentPaused) {
      await execFileAsync("docker", ["unpause", AGENT_CONTAINER]);
      for (let i = 0; i < 20; i++) {
        try {
          const r = await fetch("http://127.0.0.1:18100/health");
          if (r.ok) break;
        } catch {}
        await sleep(300);
      }
    }
  }

  // 7. Real Chrome Headless Walkthrough (PR38 #2 & #5)
  const chrome = await launchChrome(9338);
  try {
    const page = await chrome.openPage(`${WEB}/login`);
    await uiLogin(page, emailA, pass);

    // Check zone selector options include all 5 zones (including empty zone & duplicate zone across 2 farms)
    const zoneOptions = await page.evalJs(`Array.from(document.querySelectorAll('[data-testid="ai-zone-select"] option')).map(o => ({ value: o.value, text: o.textContent }))`);
    assert(zoneOptions.length >= 6, `Expected >=6 options (auto + 5 zones), got ${JSON.stringify(zoneOptions)}`);
    assert(zoneOptions.some(o => o.text.includes("Khu Trống")), "Empty zone Khu Trống missing from selector");
    assert(zoneOptions.filter(o => o.text.includes("Khu Chung")).length === 2, "Duplicate Khu Chung across 2 farms not distinguished");

    // Pass 1 (LLM-off): 4 exact questions from PR38 #5
    const q1 = await uiAsk(page, "Độ ẩm Khu A2 thế nào?");
    assert(q1.scopeStatus === "SINGLE_ZONE" && q1.resolvedZones === zA2.zoneId, `Q1 scope mismatch: ${JSON.stringify(q1)}`);
    assert(q1.answerText.includes("30") && q1.answerText.includes("Nha đam") && !q1.answerText.includes("Cà chua"), `Q1 content mismatch: ${q1.answerText}`);
    assert(q1.evidenceText.includes("Đầu dò A2") && q1.evidenceText.includes("Khu A2"), `Q1 evidence card mismatch: ${q1.evidenceText}`);

    const q2 = await uiAsk(page, "Vì sao Khu A cần kiểm tra?");
    assert(q2.scopeStatus === "SINGLE_ZONE" && q2.resolvedZones === zA.zoneId, `Q2 scope mismatch: ${JSON.stringify(q2)}`);
    assert(q2.answerText.includes("17") && q2.answerText.includes("Cà chua") && !q2.answerText.includes("Nha đam"), `Q2 content mismatch: ${q2.answerText}`);

    const q3 = await uiAsk(page, "Còn Khu A20?");
    assert(q3.scopeStatus === "UNKNOWN_ZONE" && q3.answerText.toLowerCase().includes("không tìm thấy"), `Q3 mismatch: ${JSON.stringify(q3)}`);

    const q4 = await uiAsk(page, "So sánh Khu A với Khu A2");
    assert(q4.scopeStatus === "MULTI_ZONE_COMPARE", `Q4 mismatch: ${JSON.stringify(q4)}`);
    assert(q4.answerText.includes("17") && q4.answerText.includes("30") && q4.answerText.includes("Cà chua") && q4.answerText.includes("Nha đam"), `Q4 content mismatch: ${q4.answerText}`);

    // Select Khu A2 in dropdown -> check scope badge + conflict when asking about Khu A
    await page.evalJs(`(() => {
      const sel = document.querySelector('[data-testid="ai-zone-select"]');
      sel.value = ${JSON.stringify(zA2.zoneId)};
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await sleep(200);
    const scopeBadgeText = await page.evalJs(`document.querySelector('[data-testid="ai-scope-badge"]')?.textContent || ''`);
    assert(scopeBadgeText.includes("Vườn Bắc") && scopeBadgeText.includes("Khu A2"), `Scope badge missing farm/zone: ${scopeBadgeText}`);
    const qConflictUi = await uiAsk(page, "Vì sao Khu A cần kiểm tra?");
    assert(qConflictUi.scopeStatus === "ZONE_CONFLICT", `UI conflict expected ZONE_CONFLICT, got ${JSON.stringify(qConflictUi)}`);

    // Pass 2: Simulated slow Stage 2 LLM -> verify Stage 1 & Stage 2 send identical zoneId AND switching zone mid-wait aborts & discards stale response!
    await page.evalJs(`(() => {
      window.__pr38FetchLog = [];
      const origFetch = window.fetch.bind(window);
      window.__origFetch = origFetch;
      window.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : (input?.url || '');
        if (url.includes('/api/v2/ai/ask') && init?.body) {
          const parsed = JSON.parse(init.body);
          window.__pr38FetchLog.push({ fastOnly: parsed.fastOnly, zoneId: parsed.zoneId, question: parsed.question, aborted: false });
          const logEntry = window.__pr38FetchLog[window.__pr38FetchLog.length - 1];
          if (parsed.fastOnly === true) {
            const realRes = await origFetch(input, init);
            const data = await realRes.json();
            // Pretend LLM is enabled so frontend enters Stage 2 waiting_llm!
            data.llm_enabled = true;
            data.llm_status = 'PENDING_EXPLAIN';
            return new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
          } else {
            return new Promise((resolve, reject) => {
              const timer = setTimeout(() => {
                resolve(new Response(JSON.stringify({
                  correlation_id: parsed.correlationId,
                  mode: 'llm_generated_grounded',
                  llm_status: 'ACTIVE',
                  zone_scope_status: 'SINGLE_ZONE',
                  resolved_zone_ids: [parsed.zoneId],
                  answer_vi: 'STALE_ZONE_A_SHOULD_BE_DISCARDED',
                  evidence: { devices: [], open_alerts_count: 0 },
                }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
              }, 2200);
              init?.signal?.addEventListener('abort', () => {
                clearTimeout(timer);
                logEntry.aborted = true;
                reject(new DOMException('Aborted', 'AbortError'));
              });
            });
          }
        }
        return origFetch(input, init);
      };
    })()`);

    // Select Khu A, submit question -> enters waiting_llm -> switch zone to Khu A2 mid-wait!
    await page.evalJs(`(() => {
      const sel = document.querySelector('[data-testid="ai-zone-select"]');
      sel.value = ${JSON.stringify(zA.zoneId)};
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      const input = document.querySelector('[data-testid="ai-question-input"]');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'Độ ẩm tại khu này là bao nhiêu?');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-testid="ai-submit-btn"]').click();
    })()`);

    // Wait until Stage 2 waiting_llm is active
    let enteredWaiting = false;
    for (let i = 0; i < 30; i++) {
      const txt = await page.evalJs(`document.querySelector('[data-testid="ai-stage-badge"]')?.textContent || ''`);
      if (txt.includes("Đang chờ AI giải thích")) {
        enteredWaiting = true;
        break;
      }
      await sleep(150);
    }
    assert(enteredWaiting, "Frontend did not enter Stage 2 waiting_llm");

    // Switch zone mid-wait to Khu A2!
    await page.evalJs(`(() => {
      const sel = document.querySelector('[data-testid="ai-zone-select"]');
      sel.value = ${JSON.stringify(zA2.zoneId)};
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await sleep(2600);

    const midWaitState = await page.evalJs(`({
      fetchLog: window.__pr38FetchLog,
      stageText: document.querySelector('[data-testid="ai-stage-badge"]')?.textContent || '',
      answerText: document.querySelector('[data-testid="ai-answer-text"]')?.textContent || '',
    })`);
    assert(midWaitState.fetchLog.length === 2, `Expected 2 fetches (Stage 1 + Stage 2), got ${JSON.stringify(midWaitState.fetchLog)}`);
    assert(midWaitState.fetchLog[0].zoneId === zA.zoneId && midWaitState.fetchLog[1].zoneId === zA.zoneId, `Stage 1 & Stage 2 zoneId mismatch: ${JSON.stringify(midWaitState.fetchLog)}`);
    assert(midWaitState.fetchLog[1].aborted === true, `Stage 2 was NOT aborted on zone switch: ${JSON.stringify(midWaitState.fetchLog)}`);
    assert(!midWaitState.answerText.includes("STALE_ZONE_A_SHOULD_BE_DISCARDED"), "Stale Zone A response overwrote UI after zone switch!");

    // Restore original fetch
    await page.evalJs(`if (window.__origFetch) window.fetch = window.__origFetch;`);

    // Pass 3: Account switch A -> B on Chrome (verify zero Account A state leaks!)
    await page.evalJs(`fetch('http://localhost:18000/api/v1/auth/logout', { method: 'POST', credentials: 'include' })`);
    await sleep(400);
    await uiLogin(page, emailB, pass);
    const zoneOptionsB = await page.evalJs(`Array.from(document.querySelectorAll('[data-testid="ai-zone-select"] option')).map(o => o.textContent)`);
    assert(zoneOptionsB.some(t => t.includes("Khu B")), `Account B missing Khu B: ${JSON.stringify(zoneOptionsB)}`);
    assert(!zoneOptionsB.some(t => t.includes("Khu A") || t.includes("Vườn Bắc")), `Account A zones leaked into Account B selector: ${JSON.stringify(zoneOptionsB)}`);
    const qB = await uiAsk(page, "Độ ẩm Khu B thế nào?");
    assert(qB.scopeStatus === "SINGLE_ZONE" && qB.answerText.includes("55") && !qB.answerText.includes("Nha đam") && !qB.answerText.includes("Cà chua"), `Account B AI answer leaked Account A: ${JSON.stringify(qB)}`);

    report.chromeWalkthrough = {
      ok: true,
      zoneOptionsCountA: zoneOptions.length,
      q1_khuA2: { scopeStatus: q1.scopeStatus, resolvedZones: q1.resolvedZones },
      q2_khuA: { scopeStatus: q2.scopeStatus, resolvedZones: q2.resolvedZones },
      q3_khuA20: { scopeStatus: q3.scopeStatus },
      q4_compare: { scopeStatus: q4.scopeStatus },
      uiConflictStatus: qConflictUi.scopeStatus,
      stage1And2IdenticalZoneId: true,
      midWaitZoneSwitchAbortedStage2: midWaitState.fetchLog[1].aborted,
      accountSwitchAtoBIsolated: true,
    };
  } finally {
    await chrome.close();
  }

  report.passed = true;
  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2));
  console.log("PR38_E2E_RESULT=PASS", OUT_FILE);
}

run().catch(err => {
  console.error("PR38_E2E_RESULT=FAIL", err);
  process.exit(1);
});
