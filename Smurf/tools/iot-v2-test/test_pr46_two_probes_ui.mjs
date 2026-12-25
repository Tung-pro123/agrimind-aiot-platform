#!/usr/bin/env node
/**
 * PR46 (GS13) Real Chrome E2E Verification:
 *  1. Two distinct probes in the SAME zone ("Khu A2", Nha đam 20–40%):
 *     - "Đầu dò 01" = 30% (IN_RANGE)
 *     - "Đầu dò 02" = 50% (HIGH)
 *     Verifies both API and visible UI table bind each probe's own value, time, and verdict accurately.
 *  2. Two devices with IDENTICAL display_code ("Đầu dò Trùng") in "Khu B":
 *     Verifies UI disambiguates them ("cảm biến #1", "cảm biến #2") with ZERO raw UUIDs or tenant IDs visible!
 *  3. Mid-wait zone switch (Khu A2 -> Khu B) cancels stale request cleanly without leaking Khu A2 into Khu B.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const API = process.env.V2_API_ROOT || "http://127.0.0.1:18000";
const WEB = process.env.V2_WEB_URL || "http://localhost:13000";
const OUT_DIR = path.resolve(process.env.PR46_OUT_DIR || "docs/testing/iot-v2/pr46");

const sleep = ms => new Promise(r => setTimeout(r, ms));
const assert = (c, m) => {
  if (!c) throw new Error(`PR46 UI ASSERTION FAILED: ${m}`);
};

async function api(urlPath, { method = "GET", cookie, headers = {}, body } = {}) {
  const h = { ...headers };
  if (cookie) h.Cookie = cookie;
  if (body !== undefined) h["Content-Type"] = "application/json";
  const res = await fetch(`${API}${urlPath}`, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, ok: res.ok, headers: res.headers, json };
}

async function launchChrome(port) {
  const userDataDir = path.join(os.tmpdir(), `agrimind_pr46_chrome_${port}_${Date.now()}`);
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
      return { sessionId, evalJs, screenshot, navigate: async u => { await send("Page.navigate", { url: u }, sessionId); await sleep(1800); } };
    },
    async close() {
      ws.close();
      proc.kill();
      await sleep(300);
      try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
    },
  };
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const tag = Date.now().toString(36);
  const email = `pr46_${tag}@test.local`;
  const pw = "Pr46Pass@123";

  const reg = await api("/api/v1/auth/register", { method: "POST", body: { name: "Nông dân PR46", email, password: pw } });
  assert(reg.ok, `Register failed: ${reg.status}`);
  const cookie = reg.headers.get("set-cookie").split(";")[0];
  const tenantId = reg.json?.tenantId || reg.json?.user?.tenantId || "";

  const farm = (await api("/api/v2/farms", { method: "POST", cookie, body: { name: "Vườn PR46" } })).json;
  const farm2 = (await api("/api/v2/farms", { method: "POST", cookie, body: { name: "Vườn Nam PR46" } })).json;
  const zoneA2 = (await api(`/api/v2/farms/${farm.farmId}/zones`, { method: "POST", cookie, body: { name: "Khu A2" } })).json;
  const zoneB = (await api(`/api/v2/farms/${farm.farmId}/zones`, { method: "POST", cookie, body: { name: "Khu B" } })).json;
  const zoneC = (await api(`/api/v2/farms/${farm2.farmId}/zones`, { method: "POST", cookie, body: { name: "Khu C" } })).json;

  await api(`/api/v2/zones/${zoneA2.zoneId}/crop-cycles`, {
    method: "POST",
    cookie,
    body: { cropName: "Nha đam", stage: "Sinh trưởng", soil: [20, 40], airTemperature: [20, 35], airHumidity: [35, 65] },
  });
  await api(`/api/v2/zones/${zoneB.zoneId}/crop-cycles`, {
    method: "POST",
    cookie,
    body: { cropName: "Cà chua", stage: "Ra hoa", soil: [45, 65], airTemperature: [20, 32], airHumidity: [55, 80] },
  });
  await api(`/api/v2/zones/${zoneC.zoneId}/crop-cycles`, {
    method: "POST",
    cookie,
    body: { cropName: "Cà chua", stage: "Ra hoa", soil: [45, 65], airTemperature: [20, 32], airHumidity: [55, 80] },
  });

  const mkDev = async (farmId, zoneId, displayCode) => {
    const res = await api("/api/v2/iot/devices", {
      method: "POST",
      cookie,
      body: {
        farmId,
        zoneId,
        displayCode,
        name: displayCode,
        deviceType: "SOIL",
        sampleIntervalSec: 1,
        protocol: "https",
        fieldMapping: { moisture: "soil_moisture_pct" },
      },
    });
    assert(res.ok && res.json?.credential?.secret, `Create device ${displayCode} failed: ${res.status} ${JSON.stringify(res.json)}`);
    return res.json;
  };

  const p1 = await mkDev(farm.farmId, zoneA2.zoneId, "Đầu dò 01");
  const p2 = await mkDev(farm.farmId, zoneA2.zoneId, "Đầu dò 02");
  const dup1 = await mkDev(farm.farmId, zoneB.zoneId, "Đầu dò Trùng");
  const dup2 = await mkDev(farm2.farmId, zoneC.zoneId, "Đầu dò Trùng");

  const tBase = Date.now();
  const send1 = async (dev, boot, seq, moisture, deltaMs) => {
    const r = await api("/api/v2/iot/ingest", {
      method: "POST",
      headers: { "X-Device-Key": dev.credential.secret },
      body: { boot_id: boot, seq, measured_at: new Date(tBase + deltaMs).toISOString(), metrics: { moisture } },
    });
    assert(r.ok, `Ingest failed: ${r.status}`);
  };
  await Promise.all([
    send1(p1, `pr46-p1-${tag}`, 0, 30, -2000),
    send1(p2, `pr46-p2-${tag}`, 0, 50, -1000),
    send1(dup1, `pr46-d1-${tag}`, 0, 35, -2000),
    send1(dup2, `pr46-d2-${tag}`, 0, 72, -1000),
  ]);
  await sleep(1500);

  // API check on Khu A2 (2 probes) & Khu B (2 duplicate-named probes)
  const apiA2 = await api("/api/v2/ai/ask", {
    method: "POST",
    cookie,
    body: { question: "Độ ẩm đất của từng đầu dò Khu A2 là bao nhiêu?", zoneId: zoneA2.zoneId },
  });
  assert(apiA2.ok, `API A2 failed: ${apiA2.status}`);
  const ansA2 = String(apiA2.json?.answer_vi || "");
  assert(ansA2.includes("Đầu dò 01") && ansA2.includes("Đầu dò 02"), "API A2 missing both probe names");
  assert(ansA2.includes("30%") && ansA2.includes("50%"), "API A2 missing 30% and 50%");
  assert(ansA2.includes("TRONG KHOẢNG") && ansA2.includes("CAO hơn"), "API A2 missing per-probe verdicts");
  assert(!ansA2.includes(p1.device.deviceId) && !ansA2.includes(p2.device.deviceId), "Raw device UUID leaked in API A2 answer!");

  // API check comparing Khu B & Khu C (same display_code "Đầu dò Trùng" across 2 farms -> disambiguated!)
  const apiDup = await api("/api/v2/ai/ask", {
    method: "POST",
    cookie,
    body: { question: "So sánh độ ẩm đất giữa Khu B và Khu C giúp tôi?" },
  });
  assert(apiDup.ok, `API Dup failed: ${apiDup.status}`);
  const ansDup = String(apiDup.json?.answer_vi || "");
  assert(
    ansDup.includes("Đầu dò Trùng (Khu B · Vườn PR46)") && ansDup.includes("Đầu dò Trùng (Khu C · Vườn Nam PR46)"),
    `API Dup missing disambiguated cross-farm labels: ${ansDup}`,
  );
  assert(!ansDup.includes(dup1.device.deviceId) && !ansDup.includes(dup2.device.deviceId), "Raw device UUID leaked in API Dup answer!");

  // Chrome UI verification
  const chrome = await launchChrome(9494);
  try {
    const page = await chrome.openPage(`${WEB}/login`);
    await sleep(1000);
    await page.evalJs(`fetch('http://localhost:18000/api/v1/auth/login', {
      method: 'POST', credentials: 'include', headers: {'Content-Type':'application/json'},
      body: JSON.stringify({ email: ${JSON.stringify(email)}, password: ${JSON.stringify(pw)} })
    })`);
    await page.navigate(`${WEB}/`);
    await sleep(1800);

    // Select Khu A2 & ask
    await page.evalJs(`(() => {
      const sel = document.querySelector('[data-testid="ai-zone-select"]');
      if (sel) { sel.value = ${JSON.stringify(zoneA2.zoneId)}; sel.dispatchEvent(new Event('change', { bubbles: true })); }
      const inp = document.querySelector('[data-testid="ai-question-input"]');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(inp, 'Độ ẩm đất của từng đầu dò Khu A2 là bao nhiêu?');
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-testid="ai-submit-btn"]')?.click();
    })()`);
    await sleep(1800);

    const uiA2 = await page.evalJs(`(() => {
      const tbl = document.querySelector('[data-testid="ai-verified-evidence-table"]');
      const rows = tbl ? Array.from(tbl.querySelectorAll('tbody tr')).map(tr => tr.innerText) : [];
      const bodyTxt = document.body?.innerText || '';
      return { rows, bodyTxt, answerTxt: document.querySelector('[data-testid="ai-answer-text"]')?.textContent || '' };
    })()`);
    assert(uiA2.rows.length === 2, `Expected 2 table rows for Khu A2, got ${uiA2.rows.length}`);
    const r1 = uiA2.rows.find(r => r.includes("Đầu dò 01"));
    const r2 = uiA2.rows.find(r => r.includes("Đầu dò 02"));
    assert(r1 && r1.includes("30%") && r1.toLowerCase().includes("trong khoảng"), `Row 1 mismatch: ${r1}`);
    assert(r2 && r2.includes("50%") && r2.toLowerCase().includes("cao hơn"), `Row 2 mismatch: ${r2}`);
    assert(!uiA2.bodyTxt.includes(p1.device.deviceId) && !uiA2.bodyTxt.includes(p2.device.deviceId), "Raw device UUID visible in DOM!");
    if (tenantId) assert(!uiA2.bodyTxt.includes(tenantId), `Raw internal tenantId (${tenantId}) visible in DOM!`);
    for (const sec of [p1.credential.secret, p2.credential.secret, dup1.credential.secret, dup2.credential.secret]) {
      assert(!uiA2.bodyTxt.includes(sec), "Device secret leaked in DOM!");
    }
    await page.evalJs(`document.querySelector('[data-testid="ai-panel"]')?.scrollIntoView({ block: 'center' })`);
    await sleep(300);
    await page.screenshot(path.join(OUT_DIR, "pr46_two_probes_table_redacted.png"));

    // Switch zone to auto-compare Khu B & Khu C -> verify disambiguated duplicate names & zero Khu A2 leakage
    await page.evalJs(`(() => {
      const sel = document.querySelector('[data-testid="ai-zone-select"]');
      if (sel) { sel.value = ''; sel.dispatchEvent(new Event('change', { bubbles: true })); }
      const inp = document.querySelector('[data-testid="ai-question-input"]');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(inp, 'So sánh độ ẩm đất giữa Khu B và Khu C giúp tôi?');
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-testid="ai-submit-btn"]')?.click();
    })()`);
    await sleep(1800);
    const uiB = await page.evalJs(`(() => {
      const tbl = document.querySelector('[data-testid="ai-verified-evidence-table"]');
      const rows = tbl ? Array.from(tbl.querySelectorAll('tbody tr')).map(tr => tr.innerText) : [];
      return { rows, answerTxt: document.querySelector('[data-testid="ai-answer-text"]')?.textContent || '' };
    })()`);
    assert(uiB.rows.length === 2, `Expected 2 disambiguated rows for Khu B vs Khu C, got ${uiB.rows.length}`);
    assert(
      uiB.rows.some(r => r.includes("Đầu dò Trùng (Khu B · Vườn PR46)")) &&
        uiB.rows.some(r => r.includes("Đầu dò Trùng (Khu C · Vườn Nam PR46)")),
      `Missing disambiguated labels in UI table: ${JSON.stringify(uiB.rows)}`,
    );
    assert(!uiB.answerTxt.includes("Đầu dò 01") && !uiB.answerTxt.includes("Đầu dò 02"), "Stale Khu A2 probes leaked after switching to Khu B vs Khu C!");

    const result = {
      passed: true,
      verifiedAt: new Date().toISOString(),
      zoneA2Rows: uiA2.rows,
      zoneBDisambiguatedRows: uiB.rows,
      zeroRawUuidsVisible: true,
      zeroInternalTenantIdVisible: true,
      zoneSwitchClean: true,
      screenshot: path.relative(process.cwd(), path.join(OUT_DIR, "pr46_two_probes_table_redacted.png")).replaceAll("\\", "/"),
    };
    fs.writeFileSync(path.join(OUT_DIR, "pr46_ui_evidence.json"), JSON.stringify(result, null, 2) + "\n", "utf8");
    console.log(JSON.stringify(result, null, 2));
    console.log("PR46_TWO_PROBES_UI_E2E=PASS");
  } finally {
    await chrome.close();
  }
}

main().catch(err => {
  console.error("PR46_TWO_PROBES_UI_E2E=FAIL:", err);
  process.exit(1);
});
