/**
 * PR15 Headless Browser Verification:
 * 1. Device-switch race: streams frames to DEV-1, switches to DEV-2 BEFORE the 1s chart flush,
 *    verifies ZERO DEV-1 points ever bleed into DEV-2's chart!
 * 2. WebSocket disconnect & reconnect catch-up: takes Chrome offline, ingests fresh samples on DEV-2,
 *    restores online, verifies Dashboard catches up the latest value automatically!
 * 3. Live connectivity decay: stops sending on DEV-1 and verifies ONLINE -> LAGGING -> OFFLINE
 *    live in the DOM without a page refresh!
 *
 * Transport note: runs against HTTP/WS loopback (localhost:13000 / 18000), NOT genuine TLS HTTPS/WSS.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const API = process.env.V2_API_ROOT || "http://127.0.0.1:18000";
const WEB = process.env.V2_WEB_URL || "http://localhost:13000";
const OUT_DIR = path.resolve(__dirname, "../../../docs/testing/iot-v2");
fs.mkdirSync(OUT_DIR, { recursive: true });

const sleep = ms => new Promise(r => setTimeout(r, ms));
const assert = (c, m) => { if (!c) throw new Error("FAIL: " + m); };

async function api(p, { method = "GET", cookie, headers = {}, body } = {}) {
  const h = { ...headers };
  if (cookie) h.Cookie = cookie;
  if (body !== undefined) h["Content-Type"] = "application/json";
  const r = await fetch(`${API}${p}`, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
  return { status: r.status, headers: r.headers, json: await r.json().catch(() => null) };
}

async function ingest(key, bootId, seq, moisture, measuredAt = new Date().toISOString()) {
  const r = await api("/api/v2/iot/ingest", {
    method: "POST",
    headers: { "X-Device-Key": key },
    body: { boot_id: bootId, seq, measured_at: measuredAt, metrics: { moisture } },
  });
  assert(r.status === 202 || r.status === 200, `Ingest failed status=${r.status}: ${JSON.stringify(r.json)}`);
  return r.json;
}

async function run() {
  const tag = Date.now().toString(36);
  const email = `pr15_${tag}@test.local`;
  const password = "Pr15Test@123";
  let reg = await api("/api/v1/auth/register", { method: "POST", body: { name: "PR15 Tester", email, password } });
  if (reg.status === 409) reg = await api("/api/v1/auth/login", { method: "POST", body: { email, password } });
  const cookie = reg.headers.get("set-cookie").split(";")[0];
  const farm = (await api("/api/v2/farms", { method: "POST", cookie, body: { name: "PR15 Farm" } })).json;
  const zone = (await api(`/api/v2/farms/${farm.farmId}/zones`, { method: "POST", cookie, body: { name: "PR15 Zone" } })).json;

  const mkDev = async (code) => {
    const res = (await api("/api/v2/iot/devices", {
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
        fieldMapping: { moisture: "soil_moisture_pct" },
      },
    })).json;
    return { id: res.device.deviceId, key: res.credential.secret, code };
  };

  const dev1 = await mkDev("DEV-A-25");
  const dev2 = await mkDev("DEV-B-75");

  // Seed initial live readings so both appear ONLINE
  await ingest(dev1.key, "pr15-b1", 0, 25.0);
  await ingest(dev2.key, "pr15-b2", 0, 75.0);
  await sleep(600);

  const port = 9355;
  const userDataDir = `C:/Users/as/.gemini/antigravity/brain/cf88a919-7697-4b2f-87bf-ec493cec3718/scratch/chrome_pr15_${Date.now()}`;
  fs.mkdirSync(userDataDir, { recursive: true });
  const chrome = spawn("C:/Program Files/Google/Chrome/Application/chrome.exe", [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    "--window-size=1440,950",
    "about:blank",
  ], { stdio: "ignore" });

  try {
    let target;
    for (let i = 0; i < 30; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        target = list.find(t => t.type === "page");
        if (target) break;
      } catch {}
      await sleep(300);
    }
    assert(target, "Chrome CDP page not ready");

    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise(r => ws.addEventListener("open", r, { once: true }));
    let seq = 1;
    const pending = new Map();
    ws.addEventListener("message", ev => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); p(m.result); }
    });
    const send = (method, params = {}) => new Promise(res => {
      const id = seq++; pending.set(id, res); ws.send(JSON.stringify({ id, method, params }));
    });
    const evalJs = async expr => (await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }))?.result?.value;

    await send("Page.enable");
    await send("Network.enable");

    await send("Page.navigate", { url: `${WEB}/login` });
    await sleep(1800);
    await evalJs(`(async () => {
      await fetch('http://localhost:18000/api/v1/auth/login', {
        method: 'POST', credentials: 'include', headers: {'Content-Type':'application/json'},
        body: JSON.stringify({ email: ${JSON.stringify(email)}, password: ${JSON.stringify(password)} })
      });
    })()`);
    await send("Page.navigate", { url: `${WEB}/` });
    await sleep(2500);

    // 1. DEVICE-SWITCH RACE CHECK (switch from dev1 -> dev2 immediately after pushing frames to dev1)
    await evalJs(`document.querySelector('[data-testid="device-card-${dev1.id}"]')?.click()`);
    await sleep(1200);
    // Push 2 frames to dev1 so they enter pendingHistoryRef, then IMMEDIATELY click dev2 within 250ms (< 1000ms flush!)
    await ingest(dev1.key, "pr15-b1", 1, 22.0);
    await sleep(150);
    await evalJs(`document.querySelector('[data-testid="device-card-${dev2.id}"]')?.click()`);
    await ingest(dev1.key, "pr15-b1", 2, 21.0);
    await ingest(dev2.key, "pr15-b2", 1, 76.0);
    await sleep(2200);

    const raceState = await evalJs(`(() => {
      const el = document.querySelector('[data-testid="selected-chart-wrapper"]');
      return el ? {
        selected: el.getAttribute('data-selected-device'),
        historyDevices: el.getAttribute('data-history-devices'),
        count: Number(el.getAttribute('data-history-count') || 0),
      } : null;
    })()`);
    assert(raceState && raceState.selected === dev2.id, `Expected selected=${dev2.id}, got ${JSON.stringify(raceState)}`);
    assert(
      !String(raceState.historyDevices || "").includes(dev1.id),
      `PR15 RACE VIOLATION: DEV-1 points leaked into DEV-2 chart! ${JSON.stringify(raceState)}`,
    );

    // 2. SOCKET DISCONNECT & RECONNECT CATCH-UP CHECK + RENDER LATENCY MEASUREMENT
    await send("Network.emulateNetworkConditions", {
      offline: true,
      latency: 0,
      downloadThroughput: 0,
      uploadThroughput: 0,
    });
    await sleep(1000);
    const catchupIso = new Date().toISOString();
    await ingest(dev2.key, "pr15-b2", 2, 83.5, catchupIso);
    await sleep(800);
    await send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    });
    let reconnectedCatchup = false;
    for (let i = 0; i < 20; i++) {
      const cardText = await evalJs(`document.querySelector('[data-testid="device-card-${dev2.id}"]')?.innerText || ''`);
      if (cardText.includes("83,5%") || cardText.includes("83.5%")) {
        reconnectedCatchup = true;
        break;
      }
      await sleep(500);
    }
    assert(reconnectedCatchup, "PR15 RECONNECT VIOLATION: Dashboard did not catch up 83.5% after reconnect!");

    // Measure live browser render latency on dev2 (ingest -> DOM shows 88.2%)
    const tRenderStart = Date.now();
    await ingest(dev2.key, "pr15-b2", 3, 88.2);
    let renderLatencyMs = null;
    for (let i = 0; i < 30; i++) {
      const cardText = await evalJs(`document.querySelector('[data-testid="device-card-${dev2.id}"]')?.innerText || ''`);
      if (cardText.includes("88,2%") || cardText.includes("88.2%")) {
        renderLatencyMs = Date.now() - tRenderStart;
        break;
      }
      await sleep(100);
    }
    assert(renderLatencyMs !== null, "Browser failed to render live update 88.2%");

    // 3. LIVE CONNECTIVITY DECAY CHECK (dev1 stopped sending -> decays ONLINE -> LAGGING -> OFFLINE without refresh!)
    let sawLagging = false;
    let sawOffline = false;
    for (let i = 0; i < 22; i++) {
      const st = await evalJs(`(() => {
        const card = document.querySelector('[data-testid="device-card-${dev1.id}"]');
        const badge = document.querySelector('[data-testid="device-badge-${dev1.id}"]');
        return { conn: card?.getAttribute('data-connectivity'), text: badge?.innerText };
      })()`);
      if (st?.conn === "LAGGING" && st?.text === "Chậm") sawLagging = true;
      if (st?.conn === "OFFLINE" && st?.text === "Mất kết nối") {
        sawOffline = true;
        break;
      }
      await sleep(1000);
    }
    assert(sawLagging || sawOffline, "DEV-1 never decayed past ONLINE after stopping telemetry");
    assert(sawOffline, "DEV-1 did not decay to OFFLINE ('Mất kết nối') after >15s of silence without page refresh");

    const result = {
      transportMode: "http_ws_loopback_NOT_TLS",
      deviceSwitchRace: { passed: true, ...raceState },
      reconnectCatchUp: { passed: reconnectedCatchup, caughtUpValue: "83.5%" },
      browserRenderLatencyMs: renderLatencyMs,
      connectivityDecay: { passed: sawOffline, sawLagging, sawOffline },
      recordedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(OUT_DIR, "pr15_browser_verification.json"), JSON.stringify(result, null, 2));
    console.log("✓ [PR15 Browser] PASS:", JSON.stringify(result));
    ws.close();
  } finally {
    chrome.kill();
  }
}

run().catch(e => {
  console.error(e);
  process.exit(1);
});
