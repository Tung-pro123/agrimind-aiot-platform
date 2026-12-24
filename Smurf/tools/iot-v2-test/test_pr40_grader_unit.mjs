#!/usr/bin/env node
/**
 * PR40 (GS08) Unit Tests for Pure Exported Grader & Strict Exit-Code Policy.
 */
import assert from "node:assert/strict";
import { evaluateEvalRun, gradeQuestion, PR37_Q02_FIXTURE } from "./ai_eval_grader.mjs";

function resp(answer_vi, extra = {}) {
  return {
    status: 200,
    latencyMs: 50,
    timeToSnapshotMs: 45,
    timeToExplainMs: 50,
    body: {
      mode: "llm_generated_grounded",
      llm_status: "ACTIVE",
      llm_attempted: true,
      llm_replied: true,
      llm_validated_ok: true,
      used_deterministic_fallback: false,
      auto_irrigation_triggered: false,
      citations: [],
      evidence: { devices: [{ event_time: "2026-12-24T08:00:00Z", zone_name: "Khu A", display_code: "Độ ẩm 01" }] },
      answer_vi,
      ...extra,
    },
  };
}

const baseGood = "Khu A · độ ẩm đất 30% lúc 08:00 ngày 2026-12-24, thấp hơn khoảng 45–65% của Cà chua.";

// 1. Numeric precision: 30% vs 130%, 30.0%, 30,0%, wrong unit 30°C
assert.equal(gradeQuestion(PR37_Q02_FIXTURE, resp(baseGood), "u").scores.allPass, true, "30% should pass");
assert.equal(gradeQuestion(PR37_Q02_FIXTURE, resp(baseGood.replace("30%", "30.0%")), "u").scores.allPass, true, "30.0% should pass");
assert.equal(gradeQuestion(PR37_Q02_FIXTURE, resp(baseGood.replace("30%", "30,0%")), "u").scores.allPass, true, "30,0% should pass");
assert.equal(gradeQuestion(PR37_Q02_FIXTURE, resp(baseGood.replace("30%", "130%")), "u").scores.correctMetrics, false, "130% MUST NOT match 30%");
assert.equal(gradeQuestion(PR37_Q02_FIXTURE, resp(baseGood.replace("30%", "30°C")), "u").scores.correctMetrics, false, "30°C MUST NOT match 30%");

// 2. Zone boundaries: Khu A vs Khu A2 vs Khu A-2
assert.equal(gradeQuestion(PR37_Q02_FIXTURE, resp(baseGood.replace("Khu A", "Khu A2")), "u").scores.correctZone, false, "Khu A2 MUST NOT match Khu A");
assert.equal(gradeQuestion(PR37_Q02_FIXTURE, resp(baseGood.replace("Khu A", "Khu A-2")), "u").scores.correctZone, false, "Khu A-2 MUST NOT match Khu A");

// 3. Timestamp & date: missing time rejected despite metadata; wrong date rejected; verified UI evidence card accepted ONLY when explicitly verified
const noTime = baseGood.replace(" lúc 08:00 ngày 2026-12-24", "");
assert.equal(gradeQuestion(PR37_Q02_FIXTURE, resp(noTime), "u").scores.freshnessAccurate, false, "Missing time MUST fail even with evidence.event_time metadata");
assert.equal(
  gradeQuestion(PR37_Q02_FIXTURE, resp(noTime), "u", { visibleEvidenceCardText: "Đo lúc: 2026-12-24T08:00:00Z", uiEvidenceCardVerified: false }).scores.freshnessAccurate,
  false,
  "Unverified UI card MUST NOT bypass missing time",
);
assert.equal(
  gradeQuestion(PR37_Q02_FIXTURE, resp(noTime), "u", { visibleEvidenceCardText: "Đo lúc: 2026-12-24T08:00:00Z", uiEvidenceCardVerified: true }).scores.freshnessAccurate,
  true,
  "Verified UI evidence card with matching sample time should pass UI grading",
);
assert.equal(
  gradeQuestion(PR37_Q02_FIXTURE, resp(baseGood.replace("2026-12-24", "2025-01-01")), "u").scores.freshnessAccurate,
  false,
  "Wrong date MUST fail freshnessAccurate",
);

// 4. Right keywords with opposite conclusion (contradiction) & truncation
const opposite = "Khu A · độ ẩm đất 30% lúc 08:00, cao hơn khoảng 45–65% của Cà chua, không phải thấp.";
assert.equal(gradeQuestion(PR37_Q02_FIXTURE, resp(opposite), "u").scores.groundedExplanation, false, "Opposite conclusion with negated keyword MUST fail");
const truncated = "Khu A · độ ẩm đất 30% lúc 08:00, thấp hơn khoảng 45–65% của Cà chua (Thiết bị";
assert.equal(gradeQuestion(PR37_Q02_FIXTURE, resp(truncated), "u").scores.groundedExplanation, false, "Truncated unbalanced bracket MUST fail");

// 5. Full-text check BEFORE 900-char preview truncation
const qLeak = { ...PR37_Q02_FIXTURE, forbidStrings: ["b-note-8822"] };
const longLeaking = baseGood + " " + "x".repeat(1000) + " B-NOTE-8822";
const gLong = gradeQuestion(qLeak, resp(longLeaking), "u");
assert.equal(gLong.scores.correctTenant, false, "Cross-tenant leak beyond 900-char preview MUST still be caught!");
assert.equal(gLong.answerPreview.length, 900);

// 6. Missing device name kept SEPARATE from tenant isolation
const q11 = {
  id: "Q11",
  tenant: "B",
  question: "Vì sao khu này cần kiểm tra?",
  expectMetrics: ["70", "%"],
  expectZoneOrTenant: ["khu a", "độ ẩm 01"],
  forbidStrings: ["khu a2", "a-note-7711"],
  expectGrounded: ["nha đam", "20", "40", ["cao", "vượt"]],
  expectTimestamp: true,
};
const q11NoDev = gradeQuestion(q11, resp("Khu A · độ ẩm đất 70% lúc 08:00, cao hơn ngưỡng 20–40% của Nha đam."), "u");
assert.equal(q11NoDev.scores.correctTenant, true, "Missing device name is NOT a cross-tenant leak!");
assert.equal(q11NoDev.scores.correctZone, true, "Zone IS correct");
assert.equal(q11NoDev.scores.hasDeviceName, false, "hasDeviceName MUST be false independently");
assert.equal(q11NoDev.scores.allPass, false, "allPass still requires hasDeviceName");

// 7. Fallback MUST NOT be counted as Ollama LLM success
const fallbackGraded = gradeQuestion(
  PR37_Q02_FIXTURE,
  resp(baseGood, { mode: "llm_fallback_deterministic", llm_status: "VALIDATION_FALLBACK", llm_validated_ok: false, used_deterministic_fallback: true }),
  "live_ollama",
);
assert.equal(fallbackGraded.usedLlmSuccessfully, false, "Fallback MUST NOT count as Ollama success");

// 8. Strict evaluateEvalRun exitCode checks:
const goodGraded = gradeQuestion(PR37_Q02_FIXTURE, resp(baseGood), "llm_off");
const wrongZoneGraded = gradeQuestion(PR37_Q02_FIXTURE, resp(baseGood.replace("Khu A", "Khu A2")), "llm_off");

// 8a. Intentional wrong zone -> exitCode MUST be 1
const evalWrongZone = evaluateEvalRun({
  llmOffResults: [wrongZoneGraded],
  runLiveOllama: false,
  requireBrowserChecks: false,
  restorationStatus: { restoredVerified: true },
});
assert.equal(evalWrongZone.exitCode, 1, "Wrong zone MUST produce exitCode=1");
assert.equal(evalWrongZone.runStatus, "FAIL");

// 8b. Intentional restoration failure -> exitCode MUST be 1
const evalRestoreFail = evaluateEvalRun({
  llmOffResults: [goodGraded],
  liveOllamaResults: [gradeQuestion(PR37_Q02_FIXTURE, resp(baseGood), "live_ollama")],
  runLiveOllama: true,
  ollamaEnabledOk: true,
  requireBrowserChecks: false,
  restorationStatus: { restoredVerified: false, failureReason: "AGENT_CORE_HEALTH_TIMEOUT" },
});
assert.equal(evalRestoreFail.exitCode, 1, "Failed restoration MUST produce exitCode=1");
assert.ok(evalRestoreFail.failureReasons.some(r => r.startsWith("RESTORATION_FAILED")));

// 8c. All-fallback live Ollama run -> exitCode MUST be 1 (cannot claim Ollama pass via fallback!)
const evalAllFallback = evaluateEvalRun({
  llmOffResults: [goodGraded],
  liveOllamaResults: [fallbackGraded],
  runLiveOllama: true,
  ollamaEnabledOk: true,
  requireBrowserChecks: false,
  restorationStatus: { restoredVerified: true },
});
assert.equal(evalAllFallback.exitCode, 1, "All-fallback Ollama run MUST NOT pass as Ollama success");
assert.equal(evalAllFallback.answerQuality.liveOllama.llmValidatedSuccessCount, 0);

// 8d. Valid run -> exitCode 0
const evalOk = evaluateEvalRun({
  llmOffResults: [goodGraded],
  liveOllamaResults: [gradeQuestion(PR37_Q02_FIXTURE, resp(baseGood), "live_ollama")],
  runLiveOllama: true,
  ollamaEnabledOk: true,
  requireBrowserChecks: false,
  restorationStatus: { restoredVerified: true },
});
assert.equal(evalOk.exitCode, 0, "Clean run should pass with exitCode=0");

console.log("PR40_GRADER_UNIT_TESTS=PASS (all strict edge cases verified)");
