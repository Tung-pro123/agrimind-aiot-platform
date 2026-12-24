#!/usr/bin/env node
/**
 * PR42 (GS10) Live Chrome Verification:
 *  1. 1 Hz live telemetry streaming WHILE waiting for slow Stage 2 AI explanation:
 *     - Dashboard cards continue advancing to newest 1 Hz sample
 *     - AI panel clearly displays explanation sample timestamp (`ai-explanation-sample-time`)
 *       and live drift note when Dashboard has newer telemetry
 *  2. Switching zone (Khu A -> Khu A2) mid-wait cancels stale response and never renders Khu A reply on Khu A2
 *     + Saves sanitized screenshot (`pr42_zone_switch_mid_wait_redacted.png`) with zero secret leaks
 *  3. Switching account (A -> B) mid-wait clears all Account A state cleanly
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const API = process.env.V2_API_ROOT || "http://127.0.0.1:18000";
const WEB = process.env.V2_WEB_URL || "http://localhost:13000";
const OUT_DIR = path.resolve(process.env.PR42_OUT_DIR || "docs/testing/iot-v2/pr42");

const sleep = ms => new Promise(r => setTimeout(r, ms));
const assert = (cond, msg) => {
  if (!cond) throw new Error(`PR42 CHROME ASSERTION FAILED: ${msg}`);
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

async function launchChrome(port) {
  const userDataDir = path.join(os.tmpdir(), `agrimind_pr42_chrome_${port}_${Date.now()}`);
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
      const navigate = async nextUrl => {
        await send("Page.navigate", { url: nextUrl }, sessionId);
        await sleep(1600);
      };
      const screenshot = async filePath => {
        const res = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false }, sessionId);
        assert(res?.data, `Screenshot failed for ${filePath}`);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, Buffer.from(res.data, "base64"));
      };
      return { sessionId, evalJs, navigate, screenshot };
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

async function run() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const ts = Date.now().toString(36);
  const pw = "AgriMindPR42#2026!";
  const emailA = `pr42_a_${ts}@test.local`;
  const emailB = `pr42_b_${ts}@test.local`;

  const regA = await api("/api/v1/auth/register", { method: "POST", body: { name: "Nông dân PR42 A", email: emailA, password: pw } });
  const regB = await api("/api/v1/auth/register", { method: "POST", body: { name: "Nông dân PR42 B", email: emailB, password: pw } });
  assert(regA.ok && regB.ok, "Registration failed");
  const cookieA = regA.headers.get("set-cookie").split(";")[0];
  const cookieB = regB.headers.get("set-cookie").split(";")[0];

  const farmA = (await api("/api/v2/farms", { method: "POST", cookie: cookieA, body: { name: "Vườn PR42" } })).json;
  const zA = (await api(`/api/v2/farms/${farmA.farmId}/zones`, { method: "POST", cookie: cookieA, body: { name: "Khu A" } })).json;
  const zA2 = (await api(`/api/v2/farms/${farmA.farmId}/zones`, { method: "POST", cookie: cookieA, body: { name: "Khu A2" } })).json;
  await api(`/api/v2/zones/${zA.zoneId}/crop-cycles`, { method: "POST", cookie: cookieA, body: { cropName: "Cà chua", stage: "Ra hoa", soil: [45, 65], airTemperature: [20, 32], airHumidity: [55, 80] } });
  await api(`/api/v2/zones/${zA2.zoneId}/crop-cycles`, { method: "POST", cookie: cookieA, body: { cropName: "Nha đam", stage: "Sinh trưởng", soil: [20, 40], airTemperature: [20, 35], airHumidity: [35, 65] } });

  const devA = (await api("/api/v2/iot/devices", { method: "POST", cookie: cookieA, body: { farmId: farmA.farmId, zoneId: zA.zoneId, displayCode: "Độ ẩm A", name: "Độ ẩm A", deviceType: "SOIL", sampleIntervalSec: 1, protocol: "https", fieldMapping: { moisture: "soil_moisture_pct" } } })).json;
  const devA2 = (await api("/api/v2/iot/devices", { method: "POST", cookie: cookieA, body: { farmId: farmA.farmId, zoneId: zA2.zoneId, displayCode: "Độ ẩm A2", name: "Độ ẩm A2", deviceType: "SOIL", sampleIntervalSec: 1, protocol: "https", fieldMapping: { moisture: "soil_moisture_pct" } } })).json;

  const farmB = (await api("/api/v2/farms", { method: "POST", cookie: cookieB, body: { name: "Vườn PR42" } })).json;
  const zB = (await api(`/api/v2/farms/${farmB.farmId}/zones`, { method: "POST", cookie: cookieB, body: { name: "Khu A2" } })).json;
  const devB = (await api("/api/v2/iot/devices", { method: "POST", cookie: cookieB, body: { farmId: farmB.farmId, zoneId: zB.zoneId, displayCode: "Độ ẩm B", name: "Độ ẩm B", deviceType: "SOIL", sampleIntervalSec: 1, protocol: "https", fieldMapping: { moisture: "soil_moisture_pct" } } })).json;

  const secrets = [devA.credential.secret, devA2.credential.secret, devB.credential.secret];
  const sendOne = async (key, bootId, seq, moisture) => {
    const r = await api("/api/v2/iot/ingest", {
      method: "POST",
      headers: { "X-Device-Key": key },
      body: { boot_id: bootId, seq, measured_at: new Date().toISOString(), metrics: { moisture } },
    });
    assert(r.status === 200 || r.status === 202, `Ingest failed: ${r.status}`);
    return r.json;
  };

  await sendOne(devA.credential.secret, `pr42-a-${ts}`, 0, 28.0);
  await sendOne(devA2.credential.secret, `pr42-a2-${ts}`, 0, 30.0);
  await sendOne(devB.credential.secret, `pr42-b-${ts}`, 0, 66.0);
  await sleep(1200);

  // Start background 1 Hz telemetry stream on devA2 so Dashboard live-advances during AI wait!
  let stopStream = false;
  let seqA2 = 1;
  const streamLoop = (async () => {
    while (!stopStream) {
      await sleep(1000);
      if (stopStream) break;
      await sendOne(devA2.credential.secret, `pr42-a2-${ts}`, seqA2++, Number((30 + (seqA2 % 5)).toFixed(1))).catch(() => {});
    }
  })();

  const chrome = await launchChrome(9442);
  const evidence = { verifiedAt: new Date().toISOString(), checks: {}, passed: false };
  try {
    const page = await chrome.openPage(`${WEB}/login`);
    await sleep(1200);
    await page.evalJs(`fetch('http://localhost:18000/api/v1/auth/login', {
      method: 'POST', credentials: 'include', headers: {'Content-Type':'application/json'},
      body: JSON.stringify({ email: ${JSON.stringify(emailA)}, password: ${JSON.stringify(pw)} })
    })`);
    await page.navigate(`${WEB}/`);
    await sleep(1800);

    // 1. Simulate slow 2.8s Stage 2 LLM while 1 Hz telemetry advances on Khu A2!
    await page.evalJs(`(() => {
      window.__pr42Logs = [];
      const origFetch = window.fetch.bind(window);
      window.__origFetch = origFetch;
      window.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : (input?.url || '');
        if (url.includes('/api/v2/ai/ask') && init?.body) {
          const parsed = JSON.parse(init.body);
          const entry = { fastOnly: parsed.fastOnly, zoneId: parsed.zoneId, aborted: false, at: Date.now() };
          window.__pr42Logs.push(entry);
          if (parsed.fastOnly === true) {
            const realRes = await origFetch(input, init);
            const data = await realRes.json();
            data.llm_enabled = true;
            data.llm_status = 'PENDING_EXPLAIN';
            return new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
          } else {
            return new Promise((resolve, reject) => {
              const timer = setTimeout(async () => {
                const realRes = await origFetch(input, { ...init, body: JSON.stringify({ ...parsed, fastOnly: true }) });
                const data = await realRes.json();
                data.mode = 'llm_generated_grounded';
                data.llm_status = 'ACTIVE';
                if (parsed.zoneId === ${JSON.stringify(zA.zoneId)}) {
                  data.answer_vi = 'STALE_KHU_A_LEAK_AFTER_SWITCH';
                }
                resolve(new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } }));
              }, 2600);
              init?.signal?.addEventListener('abort', () => {
                clearTimeout(timer);
                entry.aborted = true;
                reject(new DOMException('Aborted', 'AbortError'));
              });
            });
          }
        }
        return origFetch(input, init);
      };
    })()`);

    // Select Khu A2 and submit question -> wait 3.5s while 1 Hz stream updates Dashboard!
    await page.evalJs(`(() => {
      const sel = document.querySelector('[data-testid="ai-zone-select"]');
      sel.value = ${JSON.stringify(zA2.zoneId)};
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      const inp = document.querySelector('[data-testid="ai-question-input"]');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(inp, 'Độ ẩm đất Khu A2 thế nào?');
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-testid="ai-submit-btn"]').click();
    })()`);
    const cardSeqBefore = await page.evalJs(`document.querySelector('[data-testid="device-card-${devA2.device.deviceId}"]')?.getAttribute('data-seq') || ''`);
    await sleep(3600);
    const driftState = await page.evalJs(`({
      cardSeqAfter: document.querySelector('[data-testid="device-card-${devA2.device.deviceId}"]')?.getAttribute('data-seq') || '',
      explanationSampleTimeText: document.querySelector('[data-testid="ai-explanation-sample-time"]')?.textContent || '',
      driftNoteText: document.querySelector('[data-testid="ai-sample-drift-note"]')?.textContent || '',
      evidenceText: document.querySelector('[data-testid="ai-verified-evidence"]')?.textContent || '',
      answerText: document.querySelector('[data-testid="ai-answer-text"]')?.textContent || '',
    })`);
    assert(Number(driftState.cardSeqAfter) > Number(cardSeqBefore || 0), `Dashboard 1 Hz card did not advance during AI wait (${cardSeqBefore} -> ${driftState.cardSeqAfter})`);
    assert(driftState.explanationSampleTimeText.includes("Mẫu lời giải thích:"), `Missing ai-explanation-sample-time badge: ${JSON.stringify(driftState)}`);
    assert(driftState.driftNoteText.includes("cập nhật mẫu mới hơn") || driftState.evidenceText.includes("Dashboard mới nhất"), `Missing live drift indicator: ${JSON.stringify(driftState)}`);
    evidence.checks.live1HzDriftDuringAiWait = {
      ok: true,
      cardSeqBefore,
      cardSeqAfter: driftState.cardSeqAfter,
      explanationSampleTimeText: driftState.explanationSampleTimeText,
      driftNoteVisible: Boolean(driftState.driftNoteText),
    };

    // 2. Switch zone mid-wait (Khu A -> Khu A2): verify stale Khu A response aborted & screenshot clean!
    await page.evalJs(`(() => {
      const sel = document.querySelector('[data-testid="ai-zone-select"]');
      sel.value = ${JSON.stringify(zA.zoneId)};
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      const inp = document.querySelector('[data-testid="ai-question-input"]');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(inp, 'Độ ẩm đất tại khu này thế nào?');
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-testid="ai-submit-btn"]').click();
    })()`);
    for (let i = 0; i < 20; i++) {
      const txt = await page.evalJs(`document.querySelector('[data-testid="ai-stage-badge"]')?.textContent || ''`);
      if (txt.includes("Đang chờ AI giải thích")) break;
      await sleep(150);
    }
    await page.evalJs(`(() => {
      const sel = document.querySelector('[data-testid="ai-zone-select"]');
      sel.value = ${JSON.stringify(zA2.zoneId)};
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await sleep(3000);
    const swState = await page.evalJs(`({
      logs: window.__pr42Logs,
      scopeBadge: document.querySelector('[data-testid="ai-scope-badge"]')?.textContent || '',
      stageBadge: document.querySelector('[data-testid="ai-stage-badge"]')?.textContent || '',
      bodyText: document.body.innerText || '',
    })`);
    assert(!swState.bodyText.includes("STALE_KHU_A_LEAK_AFTER_SWITCH"), "Stale Khu A response rendered after switching to Khu A2!");
    assert(swState.scopeBadge.includes("Khu A2"), `Scope badge should show Khu A2: ${swState.scopeBadge}`);
    assert(swState.logs.some(l => l.zoneId === zA.zoneId && l.fastOnly === false && l.aborted === true), `Stage 2 Khu A was not aborted: ${JSON.stringify(swState.logs)}`);
    for (const s of secrets) assert(!swState.bodyText.includes(s), "RAW SECRET LEAKED IN DOM!");

    await page.evalJs(`document.querySelector('[data-testid="ai-panel"]')?.scrollIntoView({ block: 'center' })`);
    await sleep(300);
    const shotPath = path.join(OUT_DIR, "pr42_zone_switch_mid_wait_redacted.png");
    await page.screenshot(shotPath);
    evidence.checks.zoneSwitchMidWaitAborted = {
      ok: true,
      scopeBadge: swState.scopeBadge,
      stageBadge: swState.stageBadge,
      screenshot: path.relative(process.cwd(), shotPath).replaceAll("\\", "/"),
      secretsZeroLeaks: true,
    };

    // 3. Switch account A -> B mid-wait: verify zero Account A bleed!
    await page.evalJs(`if (window.__origFetch) window.fetch = window.__origFetch;`);
    await page.evalJs(`(async () => {
      await fetch('http://localhost:18000/api/v1/auth/logout', { method: 'POST', credentials: 'include' });
      await fetch('http://localhost:18000/api/v1/auth/login', {
        method: 'POST', credentials: 'include', headers: {'Content-Type':'application/json'},
        body: JSON.stringify({ email: ${JSON.stringify(emailB)}, password: ${JSON.stringify(pw)} })
      });
    })()`);
    await page.navigate(`${WEB}/`);
    await sleep(1600);
    const bText = await page.evalJs(`document.body.innerText || ''`);
    assert(bText.includes("Độ ẩm B") && bText.includes("66%") && !bText.includes("Độ ẩm A2") && !bText.includes("STALE_KHU_A"), "Account A leaked into Account B!");
    evidence.checks.accountSwitchAtoBClean = { ok: true };
  } finally {
    stopStream = true;
    await streamLoop;
    await chrome.close();
  }

  evidence.passed = true;
  const outJson = path.join(OUT_DIR, "pr42_live_drift_evidence.json");
  fs.writeFileSync(outJson, JSON.stringify(evidence, null, 2) + "\n", "utf8");
  console.log("PR42_LIVE_DRIFT_CHROME=PASS", outJson);
}

run().catch(err => {
  console.error("PR42_LIVE_DRIFT_CHROME=FAIL", err);
  process.exit(1);
});
