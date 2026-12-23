/**
 * T13 Two-Session Browser E2E + Same-Browser Account Switch Verification & Visual Evidence
 * Captures sanitized screenshots of User A (30%, Cà chua), User B (70%, Nha đam) in the SAME browser after switching accounts,
 * and /settings multi-tenant onboarding wizard.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const API = "http://127.0.0.1:18000";
const WEB = "http://localhost:13000";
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

async function seedUser(name, email, password, farmName, zoneName, crop, soilRange, moistureVal) {
  let r = await api("/api/v1/auth/register", { method: "POST", body: { name, email, password } });
  if (r.status === 409) r = await api("/api/v1/auth/login", { method: "POST", body: { email, password } });
  const cookie = r.headers.get("set-cookie").split(";")[0];
  const tenantId = r.json.tenantId;

  const farm = (await api("/api/v2/farms", { method: "POST", cookie, body: { name: farmName } })).json;
  const zone = (await api(`/api/v2/farms/${farm.farmId}/zones`, { method: "POST", cookie, body: { name: zoneName } })).json;
  await api(`/api/v2/zones/${zone.zoneId}/crop-cycles`, {
    method: "POST",
    cookie,
    body: {
      cropName: crop.name,
      stage: crop.stage,
      soil: soilRange,
      airTemperature: [20, 32],
      airHumidity: [50, 80],
      effectiveFrom: new Date(Date.now() - 3600_000).toISOString(),
    },
  });
  const dev = (await api("/api/v2/iot/devices", {
    method: "POST",
    cookie,
    body: {
      farmId: farm.farmId,
      zoneId: zone.zoneId,
      displayCode: "Độ ẩm 01",
      name: "Độ ẩm 01",
      deviceType: "SOIL",
      sampleIntervalSec: 1,
      protocol: "https",
      fieldMapping: { moisture: "soil_moisture_pct", soilTemp: "soil_temperature_c" },
    },
  })).json;

  // Send 4 samples (triggers crop alert on 3rd!)
  const now = Date.now() - 4000;
  for (let i = 0; i < 4; i++) {
    await api("/api/v2/iot/ingest", {
      method: "POST",
      headers: { "X-Device-Key": dev.credential.secret },
      body: {
        boot_id: "ui-boot",
        seq: i,
        measured_at: new Date(now + i * 1000).toISOString(),
        metrics: { moisture: moistureVal, soilTemp: 24.5 },
      },
    });
  }
  return { email, password, tenantId, deviceId: dev.device.deviceId };
}

async function run() {
  const tag = Date.now().toString(36);
  const userA = await seedUser("Nông dân A", `ui_a_${tag}@test.local`, "UiTest@123", "Vườn Cà Chua FA", "Khu ZA", { name: "Cà chua", stage: "Ra hoa" }, [45, 65], 30);
  const userB = await seedUser("Nông dân B", `ui_b_${tag}@test.local`, "UiTest@123", "Vườn Nha Đam FB", "Khu ZB", { name: "Nha đam", stage: "Sinh trưởng" }, [20, 40], 70);
  await sleep(2500);

  const port = 9345;
  const userDataDir = `C:/Users/as/.gemini/antigravity/brain/cf88a919-7697-4b2f-87bf-ec493cec3718/scratch/chrome_t13_${Date.now()}`;
  fs.mkdirSync(userDataDir, { recursive: true });
  const chrome = spawn("C:/Program Files/Google/Chrome/Application/chrome.exe", [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    "--window-size=1440,1000",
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
    await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });

    // 1. Login User A on localhost:13000
    await send("Page.navigate", { url: `${WEB}/login` });
    await sleep(2000);
    await evalJs(`(async () => {
      await fetch('http://localhost:18000/api/v1/auth/login', {
        method: 'POST', credentials: 'include', headers: {'Content-Type':'application/json'},
        body: JSON.stringify({ email: ${JSON.stringify(userA.email)}, password: ${JSON.stringify(userA.password)} })
      });
    })()`);
    await send("Page.navigate", { url: `${WEB}/` });
    await sleep(2800);

    const textA = await evalJs("document.body.innerText");
    assert(textA.includes("Độ ẩm 01") && textA.includes("30%") && textA.includes("Cà chua") && textA.includes(userA.tenantId),
      `Session A DOM missing expected data: ${textA.slice(0, 600)}`);
    assert(!textA.includes("Nha đam") && !textA.includes("70%") && !textA.includes(userB.tenantId),
      `Session A DOM leaked User B data!`);
    const shotA = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(OUT_DIR, "evidence-session-a-30pct.png"), Buffer.from(shotA.data, "base64"));

    // Capture /settings onboarding view for User A
    await send("Page.navigate", { url: `${WEB}/settings` });
    await sleep(2200);
    const shotSet = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(OUT_DIR, "evidence-onboarding-v2.png"), Buffer.from(shotSet.data, "base64"));

    // 2. T13 SAME BROWSER ACCOUNT SWITCH: Logout A -> Login B -> Navigate to /
    await evalJs(`(async () => {
      await fetch('http://localhost:18000/api/v1/auth/logout', { method: 'POST', credentials: 'include' });
      await fetch('http://localhost:18000/api/v1/auth/login', {
        method: 'POST', credentials: 'include', headers: {'Content-Type':'application/json'},
        body: JSON.stringify({ email: ${JSON.stringify(userB.email)}, password: ${JSON.stringify(userB.password)} })
      });
    })()`);
    await send("Page.navigate", { url: `${WEB}/` });
    await sleep(2800);

    const textB = await evalJs("document.body.innerText");
    assert(textB.includes("Độ ẩm 01") && textB.includes("70%") && textB.includes("Nha đam") && textB.includes(userB.tenantId),
      `Session B DOM missing expected data: ${textB.slice(0, 600)}`);
    assert(!textB.includes("Cà chua") && !textB.includes("30%") && !textB.includes(userA.tenantId),
      `T13 VIOLATION: Session B DOM still displayed stale User A data after same-browser account switch!`);

    const shotB = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(OUT_DIR, "evidence-session-b-70pct.png"), Buffer.from(shotB.data, "base64"));

    ws.close();
    console.log("✓ [T13] Same-browser account switch A (30%/Cà chua) -> B (70%/Nha đam) PASS with ZERO stale leakage + 3 UI screenshots saved!");
  } finally {
    chrome.kill();
  }
}

run().catch(e => {
  console.error(e);
  process.exit(1);
});
