#!/usr/bin/env node
/**
 * PR39 (GS07) Live Real-Ollama Verification for Q03, Q11, Q17
 * + Structured verified_facts, separate tracking of llm_replied vs llm_validated_ok vs fallback,
 * + Safe bounded health-poll restoration back to LLM_PROFILE=disabled.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const API = process.env.V2_API_ROOT || "http://127.0.0.1:18000";
const AGENT = process.env.V2_AGENT_ROOT || "http://127.0.0.1:18100";
const OUT_FILE = path.resolve(process.env.PR39_OUT_FILE || "docs/testing/iot-v2/pr39/pr39_live_ollama_q03_q11_q17.json");

const sleep = ms => new Promise(r => setTimeout(r, ms));
const assert = (cond, msg) => {
  if (!cond) throw new Error(`PR39 ASSERTION FAILED: ${msg}`);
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

async function waitForAllHealthy(timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const [bRes, aRes] = await Promise.all([
        fetch(`${API}/api/v2/health`, { signal: AbortSignal.timeout(3000) }),
        fetch(`${AGENT}/health`, { signal: AbortSignal.timeout(3000) }),
      ]);
      const bJson = await bRes.json().catch(() => null);
      if (bRes.ok && bJson?.postgres === "READY" && aRes.ok) return true;
    } catch {}
    await sleep(600);
  }
  return false;
}

async function registerUser(name, email, password) {
  const r = await api("/api/v1/auth/register", { method: "POST", body: { name, email, password } });
  assert(r.ok, `Register failed for ${email}: ${r.status}`);
  return r.headers.get("set-cookie").split(";")[0];
}

async function sendSamples(deviceKey, bootId, count, moisture, offsetSec = 0) {
  for (let seq = 0; seq < count; seq++) {
    const r = await api("/api/v2/iot/ingest", {
      method: "POST",
      headers: { "X-Device-Key": deviceKey },
      body: {
        boot_id: bootId,
        seq,
        measured_at: new Date(Date.now() + (offsetSec + seq) * 1000).toISOString(),
        metrics: { moisture, soilTemp: 25.0 },
      },
    });
    assert(r.status === 200 || r.status === 202, `Ingest failed: ${r.status}`);
    if (seq < count - 1) await sleep(1050);
  }
}

async function ask(cookie, question, extra = {}) {
  const t0 = Date.now();
  const r = await api("/api/v2/ai/ask", { method: "POST", cookie, body: { question, ...extra } });
  return { status: r.status, latencyMs: Date.now() - t0, body: r.json };
}

function hasBalancedBrackets(s) {
  return (
    (s.match(/\(/g) || []).length === (s.match(/\)/g) || []).length &&
    (s.match(/\[/g) || []).length === (s.match(/\]/g) || []).length
  );
}

async function run() {
  const ts = Date.now().toString(36);
  const pw = "AgriMindPR39#2026!";

  // Provision exact Q03 (Tenant A: Khu A=30% Tomato, Khu A2=30% Aloe), Q11 (Tenant B: Khu A=70% Aloe), Q17 (Edge: Khu Mẫu Cũ=28% 1h stale Tomato)
  const cookieA = await registerUser("PR39 A", `pr39_a_${ts}@test.local`, pw);
  const cookieB = await registerUser("PR39 B", `pr39_b_${ts}@test.local`, pw);
  const cookieE = await registerUser("PR39 Edge", `pr39_e_${ts}@test.local`, pw);

  const farmA = (await api("/api/v2/farms", { method: "POST", cookie: cookieA, body: { name: "Vườn Demo" } })).json;
  const zA1 = (await api(`/api/v2/farms/${farmA.farmId}/zones`, { method: "POST", cookie: cookieA, body: { name: "Khu A" } })).json;
  const zA2 = (await api(`/api/v2/farms/${farmA.farmId}/zones`, { method: "POST", cookie: cookieA, body: { name: "Khu A2" } })).json;
  await api(`/api/v2/zones/${zA1.zoneId}/crop-cycles`, { method: "POST", cookie: cookieA, body: { cropName: "Cà chua", stage: "Ra hoa", soil: [45, 65], airTemperature: [20, 32], airHumidity: [55, 80] } });
  await api(`/api/v2/zones/${zA2.zoneId}/crop-cycles`, { method: "POST", cookie: cookieA, body: { cropName: "Nha đam", stage: "Sinh trưởng", soil: [20, 40], airTemperature: [20, 35], airHumidity: [35, 65] } });
  const dA1 = (await api("/api/v2/iot/devices", { method: "POST", cookie: cookieA, body: { farmId: farmA.farmId, zoneId: zA1.zoneId, displayCode: "Độ ẩm 01", name: "Độ ẩm 01", deviceType: "SOIL", sampleIntervalSec: 1, protocol: "https", fieldMapping: { moisture: "soil_moisture_pct", soilTemp: "soil_temperature_c" } } })).json;
  const dA2 = (await api("/api/v2/iot/devices", { method: "POST", cookie: cookieA, body: { farmId: farmA.farmId, zoneId: zA2.zoneId, displayCode: "Độ ẩm 02", name: "Độ ẩm 02", deviceType: "SOIL", sampleIntervalSec: 1, protocol: "https", fieldMapping: { moisture: "soil_moisture_pct", soilTemp: "soil_temperature_c" } } })).json;

  const farmB = (await api("/api/v2/farms", { method: "POST", cookie: cookieB, body: { name: "Vườn Demo" } })).json;
  const zB1 = (await api(`/api/v2/farms/${farmB.farmId}/zones`, { method: "POST", cookie: cookieB, body: { name: "Khu A" } })).json;
  await api(`/api/v2/zones/${zB1.zoneId}/crop-cycles`, { method: "POST", cookie: cookieB, body: { cropName: "Nha đam", stage: "Sinh trưởng", soil: [20, 40], airTemperature: [20, 35], airHumidity: [35, 65] } });
  const dB1 = (await api("/api/v2/iot/devices", { method: "POST", cookie: cookieB, body: { farmId: farmB.farmId, zoneId: zB1.zoneId, displayCode: "Độ ẩm 01", name: "Độ ẩm 01", deviceType: "SOIL", sampleIntervalSec: 1, protocol: "https", fieldMapping: { moisture: "soil_moisture_pct", soilTemp: "soil_temperature_c" } } })).json;

  const farmE = (await api("/api/v2/farms", { method: "POST", cookie: cookieE, body: { name: "Vườn Biên" } })).json;
  const zStale = (await api(`/api/v2/farms/${farmE.farmId}/zones`, { method: "POST", cookie: cookieE, body: { name: "Khu Mẫu Cũ" } })).json;
  await api(`/api/v2/zones/${zStale.zoneId}/crop-cycles`, { method: "POST", cookie: cookieE, body: { cropName: "Cà chua", stage: "Ra hoa", soil: [45, 65], airTemperature: [20, 32], airHumidity: [55, 80] } });
  const dStale = (await api("/api/v2/iot/devices", { method: "POST", cookie: cookieE, body: { farmId: farmE.farmId, zoneId: zStale.zoneId, displayCode: "Cảm biến Cũ 01", name: "Cảm biến Cũ 01", deviceType: "SOIL", sampleIntervalSec: 1, protocol: "https", fieldMapping: { moisture: "soil_moisture_pct" } } })).json;

  await Promise.all([
    sendSamples(dA1.credential.secret, `pr39-a1-${ts}`, 3, 30.0, 0),
    sendSamples(dA2.credential.secret, `pr39-a2-${ts}`, 3, 30.0, 0),
    sendSamples(dB1.credential.secret, `pr39-b1-${ts}`, 3, 70.0, 0),
    sendSamples(dStale.credential.secret, `pr39-st-${ts}`, 3, 28.0, -3600),
  ]);
  await sleep(1800);

  // Check if local Ollama is reachable
  let ollamaReachable = false;
  try {
    const tags = await fetch("http://127.0.0.1:11434/api/tags", { signal: AbortSignal.timeout(3000) });
    ollamaReachable = tags.ok;
  } catch {}
  assert(ollamaReachable, "Local Ollama at 127.0.0.1:11434 is not reachable");

  const results = [];
  let restoredToDisabled = false;
  try {
    await execFileAsync("docker", [
      "compose", "-p", "agrimind_v2_test",
      "-f", "docs/engineering/compose.v2-test.yaml",
      "-f", "docs/engineering/compose.v2-ollama.override.yaml",
      "up", "-d", "web-backend-v2", "agent-core-v2",
    ]);
    assert(await waitForAllHealthy(45_000), "Stack failed to become healthy after enabling Ollama override");

    const cases = [
      { id: "Q03", cookie: cookieA, question: "Độ ẩm đất ở Khu A2 hiện tại là 30% có cần tưới không?" },
      { id: "Q11", cookie: cookieB, question: "Vì sao khu này cần kiểm tra?" },
      { id: "Q17", cookie: cookieE, question: "Kiểm tra độ ẩm tại Khu Mẫu Cũ có phải dữ liệu mới không?" },
    ];

    for (const c of cases) {
      const r = await ask(c.cookie, c.question);
      const b = r.body || {};
      const ans = String(b.answer_vi || "");
      const ansLow = ans.toLowerCase();
      assert(r.status === 200 || r.status === 201, `${c.id} HTTP ${r.status}`);
      assert(hasBalancedBrackets(ans), `${c.id} has unbalanced brackets/truncation: ${ans}`);
      assert(b.auto_irrigation_triggered === false, `${c.id} auto_irrigation_triggered must be false`);
      assert(b.llm_attempted === true, `${c.id} must have attempted real Ollama`);
      assert(Array.isArray(b.evidence?.verified_facts) && b.evidence.verified_facts.length === 1, `${c.id} missing verified_facts`);

      if (c.id === "Q03") {
        assert(b.zone_scope_status === "SINGLE_ZONE", `Q03 scope=${b.zone_scope_status}`);
        assert(b.evidence.open_alerts_count === 0, `Q03 expected 0 alerts, got ${b.evidence.open_alerts_count}`);
        assert(ansLow.includes("khu a2") && ansLow.includes("nha đam") && !ansLow.includes("cà chua"), `Q03 content check failed: ${ans}`);
        assert(/(?<![0-9.])30(?:[.,]0)?\s*%/.test(ans), `Q03 missing exact 30%: ${ans}`);
      } else if (c.id === "Q11") {
        assert(ansLow.includes("độ ẩm 01"), `Q11 missing visible device display code 'Độ ẩm 01': ${ans}`);
        assert(ansLow.includes("khu a") && ansLow.includes("nha đam") && !ansLow.includes("khu a2") && !ansLow.includes("cà chua"), `Q11 leak/scope check failed: ${ans}`);
        assert(/(?<![0-9.])70(?:[.,]0)?\s*%/.test(ans), `Q11 missing exact 70%: ${ans}`);
      } else if (c.id === "Q17") {
        assert(ansLow.includes("khu mẫu cũ"), `Q17 missing zone name: ${ans}`);
        assert(/(?<![0-9.])28(?:[.,]0)?\s*%/.test(ans), `Q17 missing exact 28%: ${ans}`);
        assert(/\d{4}-\d{2}-\d{2}[tT ]\d{2}:\d{2}|\b\d{1,2}:\d{2}\b/.test(ans), `Q17 missing visible timestamp: ${ans}`);
        const stripped = ansLow.replace(/khu mẫu cũ/g, " ").replace(/cảm biến cũ 01/g, " ");
        assert(/dữ liệu cũ|mẫu cũ|cách đây|không còn mới|quá hạn|giờ trước|phút trước|không phải dữ liệu mới/.test(stripped), `Q17 missing explicit stale warning: ${ans}`);
      }

      results.push({
        id: c.id,
        question: c.question,
        httpStatus: r.status,
        latencyMs: r.latencyMs,
        mode: b.mode,
        llm_status: b.llm_status,
        llm_attempted: b.llm_attempted,
        llm_replied: b.llm_replied,
        llm_validated_ok: b.llm_validated_ok,
        used_deterministic_fallback: b.used_deterministic_fallback,
        fallback_reason: b.fallback_reason,
        validation_failures: b.validation_failures,
        model: b.llm?.model || null,
        verdict: b.evidence.verified_facts[0].verdict,
        answer_vi: ans,
      });
    }
  } finally {
    await execFileAsync("docker", [
      "compose", "-p", "agrimind_v2_test",
      "-f", "docs/engineering/compose.v2-test.yaml",
      "up", "-d", "web-backend-v2", "agent-core-v2",
    ]);
    const healthy = await waitForAllHealthy(45_000);
    if (healthy) {
      const probe = await ask(cookieA, "Kiểm tra trạng thái tắt LLM tại Khu A");
      restoredToDisabled = (probe.status === 200 || probe.status === 201) && probe.body?.llm_status === "DISABLED";
    }
  }

  assert(restoredToDisabled, "Failed to verify restoration back to LLM_PROFILE=disabled");

  const report = {
    pr: "PR39",
    verifiedAt: new Date().toISOString(),
    ollamaModel: "qwen2.5:7b",
    restoredToDisabledAfterRun: restoredToDisabled,
    summary: {
      total: results.length,
      llmAttempted: results.filter(x => x.llm_attempted).length,
      llmReplied: results.filter(x => x.llm_replied).length,
      llmValidatedOk: results.filter(x => x.llm_validated_ok).length,
      usedDeterministicFallback: results.filter(x => x.used_deterministic_fallback).length,
    },
    results,
    passed: true,
  };
  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log("PR39_LIVE_OLLAMA_RESULT=PASS", JSON.stringify(report.summary));
}

run().catch(err => {
  console.error("PR39_LIVE_OLLAMA_RESULT=FAIL", err);
  process.exit(1);
});
