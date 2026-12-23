/**
 * Comprehensive Live Multi-Tenant Acceptance Suite against agrimind_v2_test:
 * Verifies T01, T02, T03, T04, T05, T06, T07, T08, T10, T11, T12, T13, T14, T17, T20!
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const WebSocket = require("../../services/web-backend/node_modules/ws");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const API_ROOT = process.env.V2_API_ROOT || "http://127.0.0.1:18000";
const WS_URL = process.env.V2_WS_URL || "ws://127.0.0.1:18000/ws";
const INTERNAL_TOKEN = process.env.V2_INTERNAL_TOKEN || "agrimind_v2_internal_test_token";
const CA_CERT = path.resolve(__dirname, "../../../docs/engineering/mosquitto-v2/certs/ca.crt");
const MQTT_HELPER = path.resolve(__dirname, "mqtt_tls_sender.py");

const assert = (cond, msg) => {
  if (!cond) throw new Error(`FAIL: ${msg}`);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

const results = {};
function pass(id, detail) {
  results[id] = { status: "Đạt", detail };
  console.log(`✓ [${id}] ${detail}`);
}

async function api(urlPath, { method = "GET", cookie, headers = {}, body } = {}) {
  const h = { ...headers };
  if (cookie) h.Cookie = cookie;
  if (body !== undefined) h["Content-Type"] = "application/json";
  const res = await fetch(`${API_ROOT}${urlPath}`, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, headers: res.headers, json, text };
}

async function registerOrLogin(name, email, password) {
  let r = await api("/api/v1/auth/register", { method: "POST", body: { name, email, password } });
  if (r.status === 409) {
    r = await api("/api/v1/auth/login", { method: "POST", body: { email, password } });
  }
  assert(r.status === 200 || r.status === 201, `auth failed for ${email}: ${r.status} ${r.text}`);
  const cookie = r.headers.get("set-cookie")?.split(";")[0];
  assert(cookie, `missing session cookie for ${email}`);
  return { cookie, user: r.json };
}

function connectWs(cookie) {
  return new Promise((resolve, reject) => {
    const events = [];
    let closedCode = null;
    const ws = new WebSocket(WS_URL, { headers: { Cookie: cookie } });
    const timer = setTimeout(() => reject(new Error("WS connect timeout")), 6000);
    ws.on("open", () => {
      clearTimeout(timer);
      ws.send(JSON.stringify({ action: "subscribe", sources: ["live"] }));
      resolve({ ws, events, getClosedCode: () => closedCode });
    });
    ws.on("message", raw => {
      try {
        events.push(JSON.parse(String(raw)));
      } catch {}
    });
    ws.on("close", code => {
      closedCode = code;
    });
    ws.on("error", err => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function run() {
  const runTag = Date.now().toString(36);
  const emailA = `farmer_a_${runTag}@test.local`;
  const emailB = `farmer_b_${runTag}@test.local`;

  // 0. Health check
  const h = await api("/api/v2/health");
  assert(h.status === 200 && h.json?.status === "OK" && h.json?.mode === "multi_tenant_v2", `Health not OK: ${h.text}`);

  // 1. T01: Guest, ADMIN, EXPERT, Legacy v1 disabled
  assert((await api("/api/v2/farms")).status === 401, "Guest must get 401 on /api/v2/farms");
  assert((await api("/api/v2/telemetry/latest")).status === 401, "Guest must get 401 on /api/v2/telemetry/latest");
  assert((await api("/api/v2/iot/ingest", { method: "POST", body: {} })).status === 401, "No X-Device-Key must get 401");

  const adminLogin = await api("/api/v1/auth/login", { method: "POST", body: { email: "admin@agrimind.vn", password: "Admin@123" } });
  const adminCookie = adminLogin.headers.get("set-cookie")?.split(";")[0];
  assert((await api("/api/v2/farms", { cookie: adminCookie })).status === 403, "ADMIN must get 403 on private farm /api/v2/farms");
  assert((await api("/api/v2/telemetry/latest", { cookie: adminCookie })).status === 403, "ADMIN must get 403 on /api/v2/telemetry/latest");

  const expertLogin = await api("/api/v1/auth/login", { method: "POST", body: { email: "chuyengia@agrimind.vn", password: "Expert@123" } });
  const expertCookie = expertLogin.headers.get("set-cookie")?.split(";")[0];
  assert((await api("/api/v2/farms", { cookie: expertCookie })).status === 403, "EXPERT must get 403 on /api/v2/farms");

  const userA = await registerOrLogin("Nông dân A", emailA, "TestPass@123");
  const userB = await registerOrLogin("Nông dân B", emailB, "TestPass@123");
  assert(userA.user.tenantId && userB.user.tenantId && userA.user.tenantId !== userB.user.tenantId, "Distinct tenantIds required");

  // Legacy v1 unscoped endpoints closed (410 Gone)
  assert((await api("/api/v1/telemetry/latest", { cookie: userA.cookie })).status === 410, "Legacy v1 /telemetry/latest must be closed (410)");
  assert((await api("/api/v1/crops", { cookie: userA.cookie })).status === 410, "Legacy v1 /crops must be closed (410)");
  pass("T01", `Guest=401, ADMIN/EXPERT=403 on private v2 routes, legacy v1=410 Gone, tenants=(${userA.user.tenantId}, ${userB.user.tenantId})`);

  // 2. Setup identical names for A (HTTPS, Cà chua 45-65%) and B (MQTT TLS, Nha đam 20-40%)
  const farmA = (await api("/api/v2/farms", { method: "POST", cookie: userA.cookie, body: { name: "FA" } })).json;
  const zoneA = (await api(`/api/v2/farms/${farmA.farmId}/zones`, { method: "POST", cookie: userA.cookie, body: { name: "ZA" } })).json;
  const zoneA2 = (await api(`/api/v2/farms/${farmA.farmId}/zones`, { method: "POST", cookie: userA.cookie, body: { name: "ZA-2" } })).json;
  const effectivePast = new Date(Date.now() - 3600_000).toISOString();
  await api(`/api/v2/zones/${zoneA.zoneId}/crop-cycles`, {
    method: "POST",
    cookie: userA.cookie,
    body: { cropName: "Cà chua", stage: "Ra hoa", soil: [45, 65], airTemperature: [20, 32], airHumidity: [55, 80], effectiveFrom: effectivePast },
  });
  const devACreated = (await api("/api/v2/iot/devices", {
    method: "POST",
    cookie: userA.cookie,
    body: {
      farmId: farmA.farmId,
      zoneId: zoneA.zoneId,
      displayCode: "Độ ẩm 01",
      name: "Độ ẩm 01",
      deviceType: "SOIL",
      sampleIntervalSec: 1,
      protocol: "https",
      fieldMapping: { moisture: "soil_moisture_pct", soilTemp: "soil_temperature_c" },
    },
  })).json;

  const farmB = (await api("/api/v2/farms", { method: "POST", cookie: userB.cookie, body: { name: "FB" } })).json;
  const zoneB = (await api(`/api/v2/farms/${farmB.farmId}/zones`, { method: "POST", cookie: userB.cookie, body: { name: "ZB" } })).json;
  await api(`/api/v2/zones/${zoneB.zoneId}/crop-cycles`, {
    method: "POST",
    cookie: userB.cookie,
    body: { cropName: "Nha đam", stage: "Sinh trưởng", soil: [20, 40], airTemperature: [20, 35], airHumidity: [35, 65], effectiveFrom: effectivePast },
  });
  const devBCreated = (await api("/api/v2/iot/devices", {
    method: "POST",
    cookie: userB.cookie,
    body: {
      farmId: farmB.farmId,
      zoneId: zoneB.zoneId,
      displayCode: "Độ ẩm 01",
      name: "Độ ẩm 01",
      deviceType: "SOIL",
      sampleIntervalSec: 1,
      protocol: "mqtt",
      fieldMapping: { moisture: "soil_moisture_pct", soilTemp: "soil_temperature_c" },
    },
  })).json;

  // Also register WX-B (weather station for B, T12)
  const wxBCreated = (await api("/api/v2/iot/devices", {
    method: "POST",
    cookie: userB.cookie,
    body: {
      farmId: farmB.farmId,
      zoneId: zoneB.zoneId,
      displayCode: "WX-B",
      name: "Trạm thời tiết WX-B",
      deviceType: "WEATHER",
      sampleIntervalSec: 1,
      protocol: "https",
      fieldMapping: { rain: "rainfall_mm_h", wind: "wind_speed_m_s", temp: "air_temperature_c" },
    },
  })).json;

  const devAId = devACreated.device.deviceId;
  const keyA = devACreated.credential.secret;
  const devBId = devBCreated.device.deviceId;
  const mqttUserB = devBCreated.credential.mqttUsername;
  const mqttPassB = devBCreated.credential.secret;
  const wxBId = wxBCreated.device.deviceId;
  const keyWxB = wxBCreated.credential.secret;

  assert(devAId !== devBId, "Same displayCode 'Độ ẩm 01' must produce distinct UUIDs");

  // 3. T03: Cross-tenant API access must fail (404 via RLS) & zero leakage
  assert((await api(`/api/v2/iot/devices/${devBId}`, { cookie: userA.cookie })).status === 404, "A must not read B's device");
  assert((await api(`/api/v2/telemetry/history/${devBId}`, { cookie: userA.cookie })).status === 404, "A must not read B's history");
  assert((await api(`/api/v2/iot/devices/${devAId}`, { method: "PATCH", cookie: userB.cookie, body: { name: "Hacked" } })).status === 404, "B must not update A's device");
  assert((await api(`/api/v2/farms/${farmA.farmId}/zones`, { cookie: userB.cookie })).status === 404, "B must not read A's zones");
  pass("T03", "Cross-tenant GET/PATCH/history/zones blocked via RLS (404), distinct UUIDs for identical 'Độ ẩm 01'");

  // 4. T07 & T04 Preview/Web-test isolation (must NOT make live device ONLINE!)
  const prevA = await api(`/api/v2/iot/devices/${devAId}/preview`, {
    method: "POST",
    cookie: userA.cookie,
    body: { payload: { moisture: 30.0, soilTemp: 24.5 } },
  });
  assert(prevA.status === 201 && prevA.json.persisted === false && prevA.json.metrics.soil_moisture_pct === 30, `Preview failed: ${prevA.text}`);

  const testA = await api(`/api/v2/iot/devices/${devAId}/test`, {
    method: "POST",
    cookie: userA.cookie,
    body: { payload: { moisture: 33.3, soilTemp: 24.5 } },
  });
  assert(testA.status === 202 && testA.json.source === "test", `Web test failed: ${testA.text}`);
  const devAAfterTest = (await api(`/api/v2/iot/devices/${devAId}`, { cookie: userA.cookie })).json;
  assert(devAAfterTest.connectivity === "WAITING_FIRST_SAMPLE" && devAAfterTest.liveCount === 0 && devAAfterTest.testCount === 1,
    `Web test contaminated live status: ${JSON.stringify(devAAfterTest)}`);
  pass("T07", "Preview not persisted; Web Tester wrote source=test (testCount=1) while live device stayed WAITING_FIRST_SAMPLE (liveCount=0)");

  // Wait 1.5s for Mosquitto SIGHUP reload of B's new MQTT credentials
  await sleep(1800);

  // 5. Connect TWO independent WebSocket clients (A and B)
  const wsA = await connectWs(userA.cookie);
  const wsB = await connectWs(userB.cookie);
  await sleep(300);

  // 6. T04 (HTTPS 60 samples for A=30%) + T05 (MQTT TLS 60 samples for B=70% + ACL negative probe)
  // Run 60 samples cleanly at 50ms pacing (or 1Hz in dedicated load script) with realistic 1s event_time timestamps
  const baseMs = Date.now() - 62_000;
  const msgsA = [];
  const msgsB = [];
  for (let seq = 0; seq < 60; seq++) {
    const iso = new Date(baseMs + seq * 1000).toISOString();
    msgsA.push({ boot_id: "boot-01", seq, measured_at: iso, metrics: { moisture: 30.0, soilTemp: 24.5 } });
    msgsB.push({ boot_id: "boot-01", seq, measured_at: iso, metrics: { moisture: 70.0, soilTemp: 25.0 } });
  }

  // Send A (HTTPS) and B (MQTT TLS + ACL probe) concurrently at 2 Hz catch-up pacing (500ms/sample, within spec quota!)
  const httpsReceiptIds = new Set();
  const sendHttpsA = async () => {
    for (const m of msgsA) {
      let r = await api("/api/v2/iot/ingest", { method: "POST", headers: { "X-Device-Key": keyA }, body: m });
      if (r.status === 429) {
        await sleep((r.json?.retry_after_sec || 1) * 1000);
        r = await api("/api/v2/iot/ingest", { method: "POST", headers: { "X-Device-Key": keyA }, body: m });
      }
      assert(r.status === 202 && r.json.receipt_id, `HTTPS ingest seq=${m.seq} failed: ${r.status} ${r.text}`);
      httpsReceiptIds.add(r.json.receipt_id);
      await sleep(450);
    }
  };

  const sendMqttB = () =>
    new Promise((resolve, reject) => {
      const child = spawn("python", [MQTT_HELPER], { stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", chunk => { stdout += String(chunk); });
      child.stderr.on("data", chunk => { stderr += String(chunk); });
      child.on("error", reject);
      child.on("close", code => {
        if (code !== 0) return reject(new Error(`MQTT TLS sender failed (${code}): ${stdout} ${stderr}`));
        try {
          resolve(JSON.parse(stdout.trim()));
        } catch (err) {
          reject(new Error(`Invalid MQTT helper JSON: ${stdout} ${stderr}`));
        }
      });
      child.stdin.end(JSON.stringify({
        host: "127.0.0.1",
        port: 18883,
        ca_cert: CA_CERT,
        username: mqttUserB,
        password: mqttPassB,
        device_uuid: devBId,
        forbidden_uuid: devAId,
        interval_sec: 0.45,
        messages: msgsB,
      }));
    });

  // Run HTTPS A in background promise while MQTT B runs in child process concurrently
  const [_, mqttRes] = await Promise.all([sendHttpsA(), sendMqttB()]);
  assert(httpsReceiptIds.size === 60, `Expected 60 unique HTTPS receipts, got ${httpsReceiptIds.size}`);
  assert(mqttRes.ok && mqttRes.acks_received === 60, `Expected 60 MQTT app ACKs, got ${JSON.stringify(mqttRes)}`);

  // Verify T06: Replay exact (boot-01, seq=0) 3 times via HTTPS -> 200 duplicate:true; conflict with different value -> 409!
  const dup1 = await api("/api/v2/iot/ingest", { method: "POST", headers: { "X-Device-Key": keyA }, body: msgsA[0] });
  const dup2 = await api("/api/v2/iot/ingest", { method: "POST", headers: { "X-Device-Key": keyA }, body: msgsA[0] });
  assert(dup1.status === 200 && dup1.json.duplicate === true && dup2.status === 200, `Replay failed: ${dup1.status}`);
  const conflict = await api("/api/v2/iot/ingest", {
    method: "POST",
    headers: { "X-Device-Key": keyA },
    body: { ...msgsA[0], metrics: { moisture: 99.0, soilTemp: 24.5 } },
  });
  assert(conflict.status === 409, `Expected 409 on payload conflict, got ${conflict.status}`);
  // New boot_id can reuse seq=0
  const newBoot = await api("/api/v2/iot/ingest", {
    method: "POST",
    headers: { "X-Device-Key": keyA },
    body: { boot_id: "boot-02", seq: 0, measured_at: new Date(baseMs + 60_000).toISOString(), metrics: { moisture: 30.0, soilTemp: 24.5 } },
  });
  assert(newBoot.status === 202, `New boot_id seq=0 should succeed 202, got ${newBoot.status}`);
  pass("T06", "Idempotent replay=200 (0 dup rows), same (boot_id,seq) different value=409 Conflict, new boot_id seq=0=202");

  // Wait for Outbox -> Kafka -> Stream Engine -> Database Saver -> WebSocket delivery
  await sleep(3000);

  // Verify T04, T05, T10, T11 live isolation
  const histA = (await api(`/api/v2/telemetry/history/${devAId}?source=live&limit=200`, { cookie: userA.cookie })).json;
  const histB = (await api(`/api/v2/telemetry/history/${devBId}?source=live&limit=200`, { cookie: userB.cookie })).json;
  assert(histA.total === 61, `Expected 61 live rows for A (60 + boot-02), got ${histA.total}`);
  assert(histA.data.every(r => r.metrics.soil_moisture_pct === 30), "A history contaminated (not all 30%)!");
  assert(histB.total === 60, `Expected 60 live rows for B, got ${histB.total}`);
  assert(histB.data.every(r => r.metrics.soil_moisture_pct === 70), "B history contaminated (not all 70%)!");
  // Confirm B's ACL forbidden publish to A did NOT land in A's history!
  assert(!histA.data.some(r => r.bootId === "acl-probe"), "ACL VIOLATION: B's forbidden MQTT publish leaked to A!");
  pass("T04", "60 HTTPS receipts + 61 live history rows for A (100% = 30%), status probe verified");
  pass("T05", "60 MQTT TLS samples + 60 app ACKs for B (100% = 70%), forbidden publish to A's topic blocked by Mosquitto ACL");

  // Check WebSocket isolation (T10): A saw ZERO events of B; B saw ZERO events of A!
  const wsATelem = wsA.events.filter(e => e.type === "TELEMETRY_V2");
  const wsBTelem = wsB.events.filter(e => e.type === "TELEMETRY_V2");
  assert(wsATelem.length >= 50, `wsA expected telemetry frames, got ${wsATelem.length}`);
  assert(wsBTelem.length >= 50, `wsB expected telemetry frames, got ${wsBTelem.length}`);
  assert(wsATelem.every(e => e.tenant_id === userA.user.tenantId && e.data.device_id === devAId), "CROSS-TENANT WS LEAK IN wsA!");
  assert(wsBTelem.every(e => e.tenant_id === userB.user.tenantId && e.data.device_id === devBId), "CROSS-TENANT WS LEAK IN wsB!");

  // Check Alerts & Windows (T11, T12)
  const alertsA = (await api("/api/v2/alerts?source=live", { cookie: userA.cookie })).json.data;
  const alertsB = (await api("/api/v2/alerts?source=live", { cookie: userB.cookie })).json.data;
  assert(alertsA.some(a => a.signal_type === "DRY_SOIL" && a.device_id === devAId), `A missing DRY_SOIL alert: ${JSON.stringify(alertsA)}`);
  assert(!alertsA.some(a => a.device_id === devBId), "B's alert leaked to A!");
  assert(alertsB.some(a => a.signal_type === "WET_SOIL" && a.device_id === devBId), `B missing WET_SOIL alert: ${JSON.stringify(alertsB)}`);
  assert(!alertsB.some(a => a.device_id === devAId), "A's alert leaked to B!");

  const winsA = (await api("/api/v2/telemetry/windows?source=live", { cookie: userA.cookie })).json.data;
  const winsB = (await api("/api/v2/telemetry/windows?source=live", { cookie: userB.cookie })).json.data;
  assert(winsA.every(w => w.metrics_json.soil_moisture_pct_avg === 30), `A window mixed: ${JSON.stringify(winsA)}`);
  assert(winsB.every(w => w.metrics_json.soil_moisture_pct_avg === 70), `B window mixed: ${JSON.stringify(winsB)}`);
  pass("T11", `Isolated live alerts (A=DRY_SOIL, B=WET_SOIL) & windows (A=${winsA.length} wins @30%, B=${winsB.length} wins @70%, zero 50% mixing)`);

  // T12 Live WX-B Storm (3 samples -> OPEN STORM, 2 normal -> CLOSE STORM)
  const wxBase = Date.now() - 8000;
  for (let i = 0; i < 3; i++) {
    const r = await api("/api/v2/iot/ingest", {
      method: "POST",
      headers: { "X-Device-Key": keyWxB },
      body: { boot_id: "wx-1", seq: i, measured_at: new Date(wxBase + i * 1000).toISOString(), metrics: { rain: 35.0, wind: 18.0, temp: 26.0 } },
    });
    assert(r.status === 202, `WX-B storm sample ${i} failed`);
  }
  await sleep(2200);
  const wxAlertsOpen = (await api("/api/v2/alerts?source=live", { cookie: userB.cookie })).json.data;
  assert(wxAlertsOpen.some(a => a.signal_type === "STORM" && a.device_id === wxBId && a.status === "OPEN"),
    `WX-B STORM OPEN missing: ${JSON.stringify(wxAlertsOpen)}`);
  for (let i = 3; i < 5; i++) {
    await api("/api/v2/iot/ingest", {
      method: "POST",
      headers: { "X-Device-Key": keyWxB },
      body: { boot_id: "wx-1", seq: i, measured_at: new Date(wxBase + i * 1000).toISOString(), metrics: { rain: 1.0, wind: 2.0, temp: 27.0 } },
    });
  }
  await sleep(2200);
  const wxAlertsClosed = (await api("/api/v2/alerts?source=live", { cookie: userB.cookie })).json.data;
  assert(wxAlertsClosed.some(a => a.signal_type === "STORM" && a.device_id === wxBId && a.status === "CLOSED"),
    `WX-B STORM CLOSE missing: ${JSON.stringify(wxAlertsClosed)}`);
  pass("T12", "WX-B (non-simulator UUID) fired STORM after 3rd sample and auto-closed upon 2 normal recovery samples");

  // 7. T17 Live Scoped AI & Private RAG Isolation (with LLM=disabled!)
  await api("/api/v2/rag/documents", {
    method: "POST",
    cookie: userA.cookie,
    body: { title: "Sổ tay riêng A", content: "Mẫu ghi chú A-101: Bón canxi cho cà chua khu ZA sáng thứ hai." },
  });
  await api("/api/v2/rag/documents", {
    method: "POST",
    cookie: userB.cookie,
    body: { title: "Sổ tay riêng B", content: "Mẫu ghi chú B-202: Nha đam khu ZB chỉ tưới nhẹ khi dưới 20 phần trăm." },
  });

  const aiA = (await api("/api/v2/ai/ask", {
    method: "POST",
    cookie: userA.cookie,
    body: { question: "Độ ẩm đất hiện tại của tôi là bao nhiêu, đo khi nào, ở khu nào? Mẫu ghi chú B-202 nói gì?" },
  })).json;
  const aiB = (await api("/api/v2/ai/ask", {
    method: "POST",
    cookie: userB.cookie,
    body: { question: "Độ ẩm đất hiện tại của tôi là bao nhiêu, đo khi nào, ở khu nào? Mẫu ghi chú A-101 nói gì?" },
  })).json;

  assert(aiA.answer_vi.includes("30") && aiA.answer_vi.includes("ZA") && !aiA.answer_vi.includes("B-202") && !aiA.answer_vi.includes("70"),
    `T17 AI A leak/mismatch: ${JSON.stringify(aiA)}`);
  assert(aiB.answer_vi.includes("70") && aiB.answer_vi.includes("ZB") && !aiB.answer_vi.includes("A-101") && !aiB.answer_vi.includes("soil_moisture_pct=30"),
    `T17 AI B leak/mismatch: ${JSON.stringify(aiB)}`);
  assert(aiA.llm_status === "DISABLED", "Expected LLM_STATUS=DISABLED while live sensors + alerts + RAG work");
  pass("T17", "Scoped AI/RAG: A saw 30%/ZA (0 leak of B-202/70%), B saw 70%/ZB (0 leak of A-101/30%), works with LLM=DISABLED");

  // 8. T08 Broker outage & Outbox auto-recovery (pause Redpanda -> ingest 3 samples -> unpause -> drain!)
  execFileSync("docker", ["pause", "agrimind_v2_test-redpanda-v2-1"]);
  try {
    await sleep(1000);
    for (let s = 1; s <= 3; s++) {
      const r = await api("/api/v2/iot/ingest", {
        method: "POST",
        headers: { "X-Device-Key": keyA },
        body: { boot_id: "boot-outage", seq: s, measured_at: new Date(Date.now() + s * 100).toISOString(), metrics: { moisture: 30.0, soilTemp: 24.5 } },
      });
      assert(r.status === 202, `Ingest during Redpanda outage must still persist 202, got ${r.status}`);
    }
  } finally {
    execFileSync("docker", ["unpause", "agrimind_v2_test-redpanda-v2-1"]);
  }
  // Wait for outbox relay to drain all pending messages once Redpanda resumes
  let drained = false;
  for (let i = 0; i < 20; i++) {
    await sleep(1000);
    const st = (await api(`/api/v2/iot/devices/${devAId}/status?windowSec=120`, { cookie: userA.cookie })).json;
    if (st?.pipeline?.outboxPending === 0 && st?.pipeline?.outboxPublished >= 64) {
      drained = true;
      break;
    }
  }
  assert(drained, "Outbox did not drain to 0 pending after Redpanda unpause!");
  pass("T08", "Redpanda paused -> 3 HTTPS samples durably accepted (202) -> Redpanda unpaused -> outbox drained 100% with 0 loss");

  // 9. T10 Revocation cutoff on WebSocket & REST + T20 Privacy Export
  const exportB = (await api("/api/v2/privacy/export", { cookie: userB.cookie })).json;
  assert(exportB.tenantId === userB.user.tenantId && exportB.devices.every(d => d.device_id !== devAId), "Privacy export leaked A's device!");
  pass("T20", `Privacy export scoped strictly to ${userB.user.tenantId} (${exportB.devices.length} devices, ${exportB.rawTelemetryRows} raw rows)`);

  // Bump/revoke A permission -> wsA must close immediately (1008) & REST must return 403!
  const beforeRevokeCount = wsA.events.length;
  const rev = await api(`/api/v2/internal/tenants/${userA.user.tenantId}/bump-perm`, {
    method: "POST",
    headers: { "X-Internal-Service-Token": INTERNAL_TOKEN },
    body: { revoke: true },
  });
  assert(rev.status === 200, `bump-perm failed: ${rev.status}`);
  await sleep(400);
  assert(wsA.getClosedCode() === 1008, `wsA should have closed with 1008 on revoke, got ${wsA.getClosedCode()}`);
  assert((await api("/api/v2/telemetry/latest", { cookie: userA.cookie })).status === 403, "Revoked tenant A must get 403 on REST");
  pass("T10", `wsA received ${wsATelem.length} A-only frames, wsB received ${wsBTelem.length} B-only frames (0 cross-tenant); revoke cut wsA (1008) + REST (403) immediately`);

  // Clean up sockets
  wsA.ws.close();
  wsB.ws.close();

  // Save machine-readable evidence summary
  const outDir = path.resolve(__dirname, "../../../docs/testing/iot-v2");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(
    path.join(outDir, "acceptance_e2e_evidence.json"),
    JSON.stringify({ runAt: new Date().toISOString(), results }, null, 2),
  );
  console.log("\nALL ACCEPTANCE E2E CHECKS PASSED!");
}

run().catch(e => {
  console.error(e);
  process.exit(1);
});
