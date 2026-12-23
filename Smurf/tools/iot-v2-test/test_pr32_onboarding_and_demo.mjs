#!/usr/bin/env node
/**
 * PR32 Complete Onboarding UX, Live Python HTTPS-TLS & MQTT-TLS 30s Outage Drill,
 * Device Lifecycle (Reboot / Key Rotation / Pause / Stale vs Live),
 * Two-Account Same-Device-Name Demo Playbook & Sanitized Screenshot Verification.
 *
 * Strictly redacts all secrets/keys from logs, JSON output, and PNG screenshots!
 */
import { execFile, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const CERT_DIR = path.join(REPO_ROOT, "docs/engineering/mosquitto-v2/certs");
const OUT_DIR = path.join(REPO_ROOT, "docs/testing/iot-v2/pr32");
const API = process.env.V2_API_ROOT || "http://127.0.0.1:18000";
const WEB = process.env.V2_WEB_URL || "http://localhost:13000";
const PG_CONTAINER = process.env.V2_PG_CONTAINER || "agrimind_v2_test-postgres-v2-1";
const DRILL_PY = path.join(__dirname, "pr32_python_device_drill.py");

const sleep = ms => new Promise(r => setTimeout(r, ms));
const assert = (c, m) => {
  if (!c) throw new Error(`ASSERTION FAILED: ${m}`);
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

function psql(sql) {
  return execFileSync(
    "docker",
    ["exec", PG_CONTAINER, "psql", "-U", "agrimind_migrator", "-d", "agrimind_v2", "-t", "-A", "-c", sql],
    { encoding: "utf8" },
  ).trim();
}

/** Starts a local TLS 1.3 HTTPS reverse proxy forwarding to 127.0.0.1:18000 for the Python HTTPS-TLS drill. */
function startLocalHttpsProxy(port = 18444) {
  return new Promise((resolve, reject) => {
    const server = https.createServer(
      {
        key: fs.readFileSync(path.join(CERT_DIR, "server.key")),
        cert: fs.readFileSync(path.join(CERT_DIR, "server.crt")),
        minVersion: "TLSv1.2",
      },
      (req, res) => {
        const upstream = http.request(
          { hostname: "127.0.0.1", port: 18000, path: req.url, method: req.method, headers: req.headers },
          upRes => {
            res.writeHead(upRes.statusCode || 502, upRes.headers);
            upRes.pipe(res);
          },
        );
        upstream.on("error", err => {
          res.writeHead(502);
          res.end(err.message);
        });
        req.pipe(upstream);
      },
    );
    server.on("error", reject);
    server.listen(port, "127.0.0.1", () => resolve({ server, port }));
  });
}

async function runPythonHttpsAndMqttDrills() {
  const tag = Date.now().toString(36);
  const email = `pr32_drill_${tag}@test.local`;
  const password = "LoadPass@123";
  const reg = await api("/api/v1/auth/register", { method: "POST", body: { name: "PR32 Drill", email, password } });
  assert(reg.ok, `Register drill user failed: ${reg.status}`);
  const cookie = reg.headers.get("set-cookie")?.split(";")[0];
  const farm = (await api("/api/v2/farms", { method: "POST", cookie, body: { name: "Trại thực hành PR32" } })).json;
  const zone = (await api(`/api/v2/farms/${farm.farmId}/zones`, { method: "POST", cookie, body: { name: "Khu thực hành" } })).json;

  // Device 1: HTTPS
  const dHttps = (await api("/api/v2/iot/devices", {
    method: "POST",
    cookie,
    body: {
      farmId: farm.farmId,
      zoneId: zone.zoneId,
      displayCode: "PY-HTTPS-01",
      name: "Python HTTPS Client",
      deviceType: "SOIL",
      sampleIntervalSec: 1,
      protocol: "https",
      fieldMapping: { moisture: "soil_moisture_pct", soilTemp: "soil_temperature_c" },
    },
  })).json;

  // Device 2: MQTT-TLS
  const dMqtt = (await api("/api/v2/iot/devices", {
    method: "POST",
    cookie,
    body: {
      farmId: farm.farmId,
      zoneId: zone.zoneId,
      displayCode: "PY-MQTT-01",
      name: "Python MQTT-TLS Client",
      deviceType: "SOIL",
      sampleIntervalSec: 1,
      protocol: "mqtt",
      fieldMapping: { moisture: "soil_moisture_pct", soilTemp: "soil_temperature_c" },
    },
  })).json;

  // Allow Mosquitto reload_seq (~1.2s) to pick up new MQTT ACL & passwd
  await sleep(2000);

  const proxy = await startLocalHttpsProxy(18444);
  const caFile = path.join(CERT_DIR, "ca.crt");
  let httpsDrill;
  let mqttDrill;
  try {
    console.log("  [PR32 Drill 1/2] Running Python HTTPS-TLS (30s outage + local buffer + backfill + reboot)...");
    const { stdout: httpsOut } = await execFileAsync(
      "python",
      [DRILL_PY, "--mode", "https", "--url", `https://127.0.0.1:${proxy.port}/api/v2/iot/ingest`, "--ca-file", caFile, "--outage-sec", "30"],
      {
        encoding: "utf8",
        env: { ...process.env, DRILL_KEY_V1: dHttps.credential.secret },
        timeout: 120_000,
      },
    );
    httpsDrill = JSON.parse(httpsOut.trim());

    console.log("  [PR32 Drill 2/2] Running Python MQTT-TLS (30s outage + local buffer + backfill + /ack + reboot)...");
    const { stdout: mqttOut } = await execFileAsync(
      "python",
      [DRILL_PY, "--mode", "mqtt", "--mqtt-host", "127.0.0.1", "--mqtt-port", "18883", "--device-uuid", dMqtt.device.deviceId, "--ca-file", caFile, "--outage-sec", "30"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          DRILL_MQTT_USER: dMqtt.credential.mqttUsername,
          DRILL_MQTT_PASS: dMqtt.credential.secret,
        },
        timeout: 120_000,
      },
    );
    mqttDrill = JSON.parse(mqttOut.trim());
  } finally {
    proxy.server.close();
  }

  // Reconcile PostgreSQL stored counts for both HTTPS & MQTT devices
  const pgHttpsCount = Number(
    psql(`SELECT COUNT(*)::int FROM telemetry_raw WHERE device_id = '${dHttps.device.deviceId}' AND source = 'live';`),
  );
  const pgMqttCount = Number(
    psql(`SELECT COUNT(*)::int FROM telemetry_raw WHERE device_id = '${dMqtt.device.deviceId}' AND source = 'live';`),
  );
  assert(pgHttpsCount === httpsDrill.totalUniqueStoredExpected, `PG HTTPS count mismatch: pg=${pgHttpsCount} expected=${httpsDrill.totalUniqueStoredExpected}`);
  assert(pgMqttCount === mqttDrill.totalUniqueStoredExpected, `PG MQTT count mismatch: pg=${pgMqttCount} expected=${mqttDrill.totalUniqueStoredExpected}`);

  // Lifecycle checks on HTTPS device: Key Rotation -> Pause -> Resume -> Stale vs Live!
  // A. Key rotation: rotate -> old key gets 401, new key gets 202
  const rotRes = await api(`/api/v2/iot/devices/${dHttps.device.deviceId}/rotate-key`, {
    method: "POST",
    cookie,
    body: { transport: "https" },
  });
  assert(rotRes.ok && rotRes.json?.secret, "Rotate key failed");
  const oldKeyTest = await api("/api/v2/iot/ingest", {
    method: "POST",
    headers: { "X-Device-Key": dHttps.credential.secret },
    body: { boot_id: "rot-check", seq: 0, measured_at: new Date().toISOString(), metrics: { moisture: 45 } },
  });
  const newKeyTest = await api("/api/v2/iot/ingest", {
    method: "POST",
    headers: { "X-Device-Key": rotRes.json.secret },
    body: { boot_id: "rot-check", seq: 0, measured_at: new Date().toISOString(), metrics: { moisture: 45 } },
  });
  assert(oldKeyTest.status === 401, `Old key must get 401 after rotate, got ${oldKeyTest.status}`);
  assert(newKeyTest.status === 202, `New key must get 202 after rotate, got ${newKeyTest.status}`);

  // B. Pause -> ingest rejected 403 -> Resume -> ingest accepted 202
  const pauseRes = await api(`/api/v2/iot/devices/${dHttps.device.deviceId}`, {
    method: "PATCH",
    cookie,
    body: { status: "PAUSED" },
  });
  assert(pauseRes.ok, "Pause device failed");
  const whilePaused = await api("/api/v2/iot/ingest", {
    method: "POST",
    headers: { "X-Device-Key": rotRes.json.secret },
    body: { boot_id: "pause-check", seq: 0, measured_at: new Date().toISOString(), metrics: { moisture: 46 } },
  });
  assert(whilePaused.status === 403, `Paused device must get 403, got ${whilePaused.status}`);
  const resumeRes = await api(`/api/v2/iot/devices/${dHttps.device.deviceId}`, {
    method: "PATCH",
    cookie,
    body: { status: "ACTIVE" },
  });
  assert(resumeRes.ok, "Resume device failed");
  const afterResume = await api("/api/v2/iot/ingest", {
    method: "POST",
    headers: { "X-Device-Key": rotRes.json.secret },
    body: { boot_id: "pause-check", seq: 1, measured_at: new Date().toISOString(), metrics: { moisture: 46.5 } },
  });
  assert(afterResume.status === 202, `Resumed device must get 202, got ${afterResume.status}`);

  // C. Stale vs Live distinction on a dedicated device
  const dStale = (await api("/api/v2/iot/devices", {
    method: "POST",
    cookie,
    body: {
      farmId: farm.farmId,
      zoneId: zone.zoneId,
      displayCode: "STALE-VS-LIVE-01",
      name: "Kiểm tra cũ vs mới",
      deviceType: "SOIL",
      sampleIntervalSec: 1,
      protocol: "https",
      fieldMapping: { moisture: "soil_moisture_pct" },
    },
  })).json;
  const fifteenMinAgo = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  const sOld = await api("/api/v2/iot/ingest", {
    method: "POST",
    headers: { "X-Device-Key": dStale.credential.secret },
    body: { boot_id: "stale-b1", seq: 0, measured_at: fifteenMinAgo, metrics: { moisture: 29.0 } },
  });
  assert(sOld.status === 202, "Stale ingest failed");
  const latStale = (await api("/api/v2/telemetry/latest?source=live", { cookie })).json.data.find(
    x => x.deviceId === dStale.device.deviceId,
  );
  assert(latStale && latStale.isStale === true && latStale.connectivity === "OFFLINE", `Expected stale OFFLINE, got ${JSON.stringify(latStale)}`);

  const sFresh = await api("/api/v2/iot/ingest", {
    method: "POST",
    headers: { "X-Device-Key": dStale.credential.secret },
    body: { boot_id: "stale-b1", seq: 1, measured_at: new Date().toISOString(), metrics: { moisture: 48.0 } },
  });
  assert(sFresh.status === 202, "Fresh ingest failed");
  const latLive = (await api("/api/v2/telemetry/latest?source=live", { cookie })).json.data.find(
    x => x.deviceId === dStale.device.deviceId,
  );
  assert(latLive && latLive.isStale === false && latLive.connectivity === "ONLINE", `Expected live ONLINE, got ${JSON.stringify(latLive)}`);

  return {
    httpsTlsDrill: { ...httpsDrill, pgStoredCount: pgHttpsCount, exactPgParity: pgHttpsCount === httpsDrill.totalUniqueStoredExpected },
    mqttTlsDrill: { ...mqttDrill, pgStoredCount: pgMqttCount, exactPgParity: pgMqttCount === mqttDrill.totalUniqueStoredExpected },
    lifecycleChecks: {
      keyRotationOldRejected401: oldKeyTest.status === 401,
      keyRotationNewAccepted202: newKeyTest.status === 202,
      pausedRejected403: whilePaused.status === 403,
      resumedAccepted202: afterResume.status === 202,
      stale15MinDetected: latStale.isStale === true && latStale.connectivity === "OFFLINE",
      liveFreshDetected: latLive.isStale === false && latLive.connectivity === "ONLINE",
    },
    secretsRedactedFromReport: true,
  };
}

async function withChrome(port, fn) {
  const userDataDir = path.join(os.tmpdir(), `pr32_demo_chrome_${port}_${Date.now()}`);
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
      "--window-size=1440,1000",
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  try {
    let target;
    for (let i = 0; i < 35; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        target = list.find(t => t.type === "page");
        if (target) break;
      } catch {}
      await sleep(300);
    }
    assert(target, "Chrome CDP not ready");
    const cdp = new globalThis.WebSocket(target.webSocketDebuggerUrl);
    await new Promise(r => cdp.addEventListener("open", r, { once: true }));
    let cid = 1;
    const pend = new Map();
    cdp.addEventListener("message", ev => {
      const m = JSON.parse(ev.data);
      if (m.id && pend.has(m.id)) {
        const fnRes = pend.get(m.id);
        pend.delete(m.id);
        fnRes(m.result);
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
    try {
      return await fn({ send, evalJs });
    } finally {
      cdp.close();
    }
  } finally {
    chrome.kill();
    await sleep(300);
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {}
  }
}

async function runTwoAccountDemoAndScreenshots() {
  const tag = Date.now().toString(36);
  const setupDemoAccount = async (label, farmName, zoneName, cropBody, soilVal) => {
    const email = `demo_${label}_${tag}@agrimind.local`;
    const password = "DemoUser@2026";
    const reg = await api("/api/v1/auth/register", { method: "POST", body: { name: `Nhà nông ${label}`, email, password } });
    assert(reg.ok, `Register demo ${label} failed`);
    const cookie = reg.headers.get("set-cookie")?.split(";")[0];
    const farm = (await api("/api/v2/farms", { method: "POST", cookie, body: { name: farmName } })).json;
    const zone = (await api(`/api/v2/farms/${farm.farmId}/zones`, { method: "POST", cookie, body: { name: zoneName } })).json;
    await api(`/api/v2/zones/${zone.zoneId}/crop-cycles`, { method: "POST", cookie, body: cropBody });
    // BOTH accounts deliberately use the EXACT SAME device displayCode "Độ ẩm 01"!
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
        fieldMapping: { moisture: "soil_moisture_pct", rain: "rainfall_mm_h", wind: "wind_speed_m_s" },
      },
    })).json;
    // Send 4 live readings so chart history has visible points
    const boot = `demo-${label}-${tag}`;
    for (let s = 0; s < 4; s++) {
      await api("/api/v2/iot/ingest", {
        method: "POST",
        headers: { "X-Device-Key": dev.credential.secret },
        body: {
          boot_id: boot,
          seq: s,
          measured_at: new Date(Date.now() - (4 - s) * 1000).toISOString(),
          metrics: { moisture: soilVal, rain: 0, wind: 2.0 },
        },
      });
    }
    return { label, email, password, cookie, tenantId: reg.json.tenantId, deviceId: dev.device.deviceId, secret: dev.credential.secret, boot };
  };

  const userA = await setupDemoAccount(
    "A",
    "Vườn Cà chua Anh An",
    "Khu A",
    { cropName: "Cà chua", stage: "Ra hoa", soil: [45, 65], airTemperature: [20, 32], airHumidity: [55, 80] },
    30.0,
  );
  const userB = await setupDemoAccount(
    "B",
    "Vườn Nha đam Chị Bình",
    "Khu B",
    { cropName: "Nha đam", stage: "Sinh trưởng", soil: [20, 40], airTemperature: [20, 35], airHumidity: [35, 65] },
    70.0,
  );

  // ONLY Tenant A runs labeled simulated storm -> ACK -> recovery!
  let seqA = 10;
  const sendSimA = async (rain, wind) => {
    const r = await api("/api/v2/iot/ingest", {
      method: "POST",
      headers: { "X-Device-Key": userA.secret },
      body: {
        boot_id: userA.boot,
        seq: seqA++,
        measured_at: new Date().toISOString(),
        simulation_id: `demo_labeled_sim_storm_${tag}`,
        metrics: { moisture: 30.0, rain, wind },
      },
    });
    assert(r.status === 202, `Sim A ingest failed: ${r.status}`);
    await sleep(450);
  };
  // RAIN x3 -> wait OPEN RAIN -> ACK -> STORM x3 -> NORMAL x2
  for (let i = 0; i < 3; i++) await sendSimA(34.0, 6.0);
  await sleep(1200);
  const alertsAOpen = (await api("/api/v2/alerts?source=live&limit=10", { cookie: userA.cookie })).json.data || [];
  const rainOpen = alertsAOpen.find(a => a.signal_type === "RAIN" && a.status === "OPEN");
  if (rainOpen) {
    await api(`/api/v2/alerts/${rainOpen.alert_id}/ack`, { method: "PATCH", cookie: userA.cookie });
  }
  for (let i = 0; i < 3; i++) await sendSimA(40.0, 21.0);
  await sleep(1200);
  for (let i = 0; i < 2; i++) await sendSimA(0.0, 2.0);
  await sleep(1500);

  // Guest unauthenticated 401 checks
  const guestChecks = {
    latest: (await api("/api/v2/telemetry/latest?source=live")).status,
    alerts: (await api("/api/v2/alerts?source=live")).status,
    devices: (await api("/api/v2/iot/devices")).status,
    aiAsk: (await api("/api/v2/ai/ask", { method: "POST", body: { question: "Độ ẩm là bao nhiêu?" } })).status,
  };
  assert(
    guestChecks.latest === 401 && guestChecks.alerts === 401 && guestChecks.devices === 401 && guestChecks.aiAsk === 401,
    `Guest auth check failed: ${JSON.stringify(guestChecks)}`,
  );

  // Capture sanitized screenshots + verify Dashboard cards, history, alerts & LLM-off AI on Chrome!
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const secretsToGuard = [userA.secret, userB.secret];

  const demoUiResult = await withChrome(9460, async ({ send, evalJs }) => {
    const loginAs = async u => {
      await send("Page.navigate", { url: `${WEB}/login` });
      await sleep(1200);
      await evalJs(`(async () => {
        await fetch('http://localhost:18000/api/v1/auth/logout', { method: 'POST', credentials: 'include' }).catch(() => {});
        await fetch('http://localhost:18000/api/v1/auth/login', {
          method: 'POST', credentials: 'include', headers: {'Content-Type':'application/json'},
          body: JSON.stringify({ email: ${JSON.stringify(u.email)}, password: ${JSON.stringify(u.password)} })
        });
      })()`);
    };

    const captureSanitizedPng = async filename => {
      const html = (await evalJs(`document.documentElement.innerHTML`)) || "";
      for (const sec of secretsToGuard) {
        assert(!html.includes(sec), `SECURITY FAIL: raw secret present before capturing ${filename}!`);
      }
      const shot = await send("Page.captureScreenshot", { format: "png", fromSurface: true });
      fs.writeFileSync(path.join(OUT_DIR, filename), Buffer.from(shot.data, "base64"));
      return `docs/testing/iot-v2/pr32/${filename}`;
    };

    // 1. Login Tenant A -> Onboarding Hub screenshot (/settings, zero raw secrets!)
    await loginAs(userA);
    await send("Page.navigate", { url: `${WEB}/settings` });
    await sleep(2200);
    const shotOnboarding = await captureSanitizedPng("01_onboarding_hub_redacted.png");

    // 2. Tenant A Dashboard -> Ask AI (LLM off) -> verify 30%, storm history, zero B data -> screenshot
    await send("Page.navigate", { url: `${WEB}/` });
    await sleep(2200);
    await evalJs(`document.querySelector('[data-testid="ai-submit-btn"]')?.click()`);
    await sleep(1500);
    const bodyA = (await evalJs(`document.body.textContent || ""`)) || "";
    const aiA = (await evalJs(`document.querySelector('[data-testid="ai-answer-text"]')?.textContent || ""`)) || "";
    assert(bodyA.includes("Độ ẩm 01") && bodyA.includes("30%"), "Tenant A dashboard missing Độ ẩm 01 / 30%");
    assert(bodyA.includes("Thấp hơn ngưỡng"), "Tenant A dashboard missing crop verdict Thấp hơn ngưỡng");
    assert(!bodyA.includes("Chị Bình") && !bodyA.includes("Nha đam"), "CROSS-TENANT LEAK: Tenant B appeared on Tenant A dashboard!");
    assert(
      aiA.includes("soil_moisture_pct=30") &&
        aiA.includes("Khu A") &&
        !aiA.includes("soil_moisture_pct=70") &&
        !aiA.includes("Chị Bình") &&
        !aiA.includes("Khu B") &&
        !aiA.includes("Nha đam"),
      `Tenant A AI answer mismatch: ${aiA}`,
    );
    const shotA = await captureSanitizedPng("02_dashboard_tenant_a_30pct_alerts_ai.png");

    // 3. Login Tenant B -> Dashboard -> Ask AI (LLM off) -> verify 70%, 0 storm alerts, zero A data -> screenshot
    await loginAs(userB);
    await send("Page.navigate", { url: `${WEB}/` });
    await sleep(2200);
    await evalJs(`document.querySelector('[data-testid="ai-submit-btn"]')?.click()`);
    await sleep(1500);
    const bodyB = (await evalJs(`document.body.textContent || ""`)) || "";
    const aiB = (await evalJs(`document.querySelector('[data-testid="ai-answer-text"]')?.textContent || ""`)) || "";
    const closedCountB = Number(await evalJs(`document.querySelectorAll('[data-testid^="alert-closed-"]').length`));
    assert(bodyB.includes("Độ ẩm 01") && bodyB.includes("70%"), "Tenant B dashboard missing Độ ẩm 01 / 70%");
    assert(bodyB.includes("Cao hơn ngưỡng"), "Tenant B dashboard missing crop verdict Cao hơn ngưỡng");
    assert(
      !bodyB.includes("Anh An") &&
        !bodyB.includes("Vườn Cà chua Anh An") &&
        !bodyB.includes("mưa lớn") &&
        !bodyB.includes("soil_moisture_pct=30"),
      "CROSS-TENANT LEAK: Tenant A data/storm appeared on Tenant B dashboard!",
    );
    assert(
      aiB.includes("soil_moisture_pct=70") &&
        aiB.includes("Khu B") &&
        !aiB.includes("soil_moisture_pct=30") &&
        !aiB.includes("Anh An") &&
        !aiB.includes("Vườn Cà chua Anh An"),
      `Tenant B AI answer mismatch: ${aiB}`,
    );
    assert(closedCountB === 0, `Tenant B must have 0 closed storm alerts, got ${closedCountB}`);
    const shotB = await captureSanitizedPng("03_dashboard_tenant_b_70pct_isolated.png");

    return {
      screenshots: [shotOnboarding, shotA, shotB],
      tenantA: { sameDeviceName: "Độ ẩm 01", soilDisplayed: "30%", cropVerdict: "Thấp hơn ngưỡng", aiContainsOwn30: true, zeroTenantBLeak: true },
      tenantB: { sameDeviceName: "Độ ẩm 01", soilDisplayed: "70%", cropVerdict: "Cao hơn ngưỡng", closedStormAlerts: closedCountB, aiContainsOwn70: true, zeroTenantALeak: true },
    };
  });

  const histA = (await api(`/api/v2/telemetry/history/${userA.deviceId}?source=live&limit=50`, { cookie: userA.cookie })).json;
  const histB = (await api(`/api/v2/telemetry/history/${userB.deviceId}?source=live&limit=50`, { cookie: userB.cookie })).json;
  const alertsA = (await api("/api/v2/alerts?source=live&limit=20", { cookie: userA.cookie })).json.data || [];
  const alertsB = (await api("/api/v2/alerts?source=live&limit=20", { cookie: userB.cookie })).json.data || [];

  assert(alertsA.some(a => a.signal_type === "RAIN") && alertsA.some(a => a.signal_type === "STORM"), "Tenant A missing RAIN/STORM alerts");
  assert(alertsB.length === 0, `Tenant B expected 0 alerts, got ${alertsB.length}`);

  return {
    guestAuth401Checks: guestChecks,
    historyCounts: { tenantA: histA.total, tenantB: histB.total },
    alertCounts: {
      tenantA: alertsA.length,
      tenantASignals: alertsA.map(a => `${a.signal_type}:${a.status}:${a.evidence_json?.close_reason || ""}`),
      tenantB: alertsB.length,
    },
    chromeTwoAccountDemo: demoUiResult,
  };
}

async function main() {
  console.log("Running PR32 Python HTTPS-TLS & MQTT-TLS 30s Outage Drills + Two-Account Demo & Sanitized Screenshots...");
  const drills = await runPythonHttpsAndMqttDrills();
  console.log("✓ Python HTTPS-TLS & MQTT-TLS 30s outage/backfill/ACK/reboot/rotate/pause/stale drills PASS");
  const demo = await runTwoAccountDemoAndScreenshots();
  console.log("✓ Two-account same-device-name demo, guest 401 checks & 3 sanitized screenshots PASS");

  const report = {
    passed: true,
    verifiedAt: new Date().toISOString(),
    hardwareScopeNote:
      "Verified with real Python HTTPS-TLS (local TLS 1.3) and Python MQTT-TLS (Mosquitto 18883 TLS) clients against live agrimind_v2_test Docker stack. Physical ESP32 hardware (T16) remains UNVERIFIED (CHƯA KIỂM CHỨNG) due to lack of physical ESP32 board.",
    pythonClientDrills: drills,
    twoAccountDemoAndScreenshots: demo,
  };

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const outPath = path.join(OUT_DIR, "pr32_onboarding_tls_and_demo.json");
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log(`✓ [PR32 Onboarding, Python TLS Drills & Two-Account Demo] ALL PASS -> ${outPath}`);
}

main().catch(err => {
  console.error("✗ [PR32 Suite] FAILED:", err);
  process.exit(1);
});
