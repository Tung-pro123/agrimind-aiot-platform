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

// === PR43 (GS11) Strict Visible-Content & Independent Expectation Unit Tests ===

// 9. Independent expectedDevices overrides model-echoed evidence.devices (model cannot grade itself!)
const indepDevices = [
  {
    zone_name: "Khu A",
    display_code: "Độ ẩm 01",
    event_time: "2026-12-24T08:00:00Z",
    metrics: { soil_moisture_pct: 30.0 },
    soil_range: [45, 65],
  },
];
const forgedModelResp = resp(
  "Khu A · độ ẩm đất 30% lúc 19:42 UTC ngày 2026-12-24, thấp hơn khoảng 45–65% của Cà chua.",
  { evidence: { devices: [{ event_time: "2026-12-24T19:42:00Z", zone_name: "Khu A", display_code: "Độ ẩm 01" }] } },
);
const gForged = gradeQuestion(PR37_Q02_FIXTURE, forgedModelResp, "live_ollama", { expectedDevices: indepDevices });
assert.equal(gForged.scores.freshnessAccurate, false, "Independent expectedDevices MUST catch forged evidence.event_time");
assert.ok(gForged.failures.some(f => f.includes("WRONG_TIMESTAMP")), `Expected WRONG_TIMESTAMP, got ${gForged.failures}`);

// 10. Equivalent local farm timezone (UTC+7) & midnight rollover accepted
const gUtc7 = gradeQuestion(
  PR37_Q02_FIXTURE,
  resp("Khu A · độ ẩm đất 30,0% lúc 15:00 UTC+7 ngày 24/12/2026, thấp hơn khoảng 45–65% của Cà chua."),
  "live_ollama",
  { expectedDevices: indepDevices },
);
assert.equal(gUtc7.scores.allPass, true, `Equivalent UTC+7 time (15:00 UTC+7 == 08:00Z) should pass: ${gUtc7.failures}`);

const midnightDevices = [
  {
    zone_name: "Khu A",
    display_code: "Độ ẩm 01",
    event_time: "2026-12-24T19:00:00Z",
    metrics: { soil_moisture_pct: 30.0 },
    soil_range: [45, 65],
  },
];
const gMidnight = gradeQuestion(
  PR37_Q02_FIXTURE,
  resp("Khu A · độ ẩm đất 30.0% lúc 02:00 UTC+7 ngày 25/12/2026, thấp hơn khoảng 45–65% của Cà chua."),
  "live_ollama",
  { expectedDevices: midnightDevices },
);
assert.equal(gMidnight.scores.allPass, true, `Midnight rollover (19:00Z -> 02:00 UTC+7 next day) should pass: ${gMidnight.failures}`);

// 11. Negative sign (-30%) vs range hyphen (20-30%) and reversed range (65-45%)
const gNeg = gradeQuestion(
  PR37_Q02_FIXTURE,
  resp("Khu A · độ ẩm đất -30% lúc 08:00 ngày 2026-12-24, thấp hơn khoảng 45–65% của Cà chua."),
  "live_ollama",
  { expectedDevices: indepDevices },
);
assert.equal(gNeg.scores.correctMetrics, false, "Negative moisture -30% MUST fail");
assert.ok(gNeg.failures.some(f => f.includes("NEGATIVE_VALUE")));

const gRangeHyphen = gradeQuestion(
  {
    ...PR37_Q02_FIXTURE,
    expectMetrics: ["30", "%"],
    expectGrounded: ["nha đam", "20", "40", ["trong khoảng", "ổn", "phù hợp"]],
  },
  resp("Khu A · độ ẩm đất 30% lúc 08:00 ngày 2026-12-24, nằm trong khoảng 20-40% của Nha đam (an toàn 20-30%)."),
  "live_ollama",
  { expectedDevices: [{ ...indepDevices[0], soil_range: [20, 40] }] },
);
assert.equal(gRangeHyphen.scores.correctMetrics, true, "Range hyphen 20-30% MUST NOT be treated as negative -30%");

const gRevRange = gradeQuestion(
  PR37_Q02_FIXTURE,
  resp("Khu A · độ ẩm đất 30% lúc 08:00 ngày 2026-12-24, thấp hơn khoảng 65–45% của Cà chua."),
  "live_ollama",
  { expectedDevices: indepDevices },
);
assert.equal(gRevRange.scores.groundedExplanation, false, "Reversed threshold range 65-45% MUST fail");
assert.ok(gRevRange.failures.some(f => f.includes("REVERSED_THRESHOLD_RANGE")));

// 12. Keywords ONLY inside zone name, heading/title, or verbatim quote MUST NOT pass verdict!
const qCustomZone = {
  ...PR37_Q02_FIXTURE,
  expectZoneOrTenant: ["khu độ ẩm thấp"],
};
const gZoneNameKeyword = gradeQuestion(
  qCustomZone,
  resp("Khu Độ ẩm thấp · độ ẩm đất 30% lúc 08:00 ngày 2026-12-24, Cà chua 45–65%."),
  "live_ollama",
  { expectedDevices: [{ ...indepDevices[0], zone_name: "Khu Độ ẩm thấp" }] },
);
assert.equal(gZoneNameKeyword.scores.groundedExplanation, false, "Keyword ONLY inside zone name MUST NOT satisfy verdict");

const gHeadingKeyword = gradeQuestion(
  PR37_Q02_FIXTURE,
  resp("### Báo cáo độ ẩm thấp\nKhu A · độ ẩm đất 30% lúc 08:00 ngày 2026-12-24, Cà chua 45–65%."),
  "live_ollama",
  { expectedDevices: indepDevices },
);
assert.equal(gHeadingKeyword.scores.groundedExplanation, false, "Keyword ONLY inside Markdown heading MUST NOT satisfy verdict");

const gQuoteKeyword = gradeQuestion(
  PR37_Q02_FIXTURE,
  resp("Khu A · độ ẩm đất 30% lúc 08:00 ngày 2026-12-24, Cà chua 45–65%. Trích sổ tay: \"nếu đất khô thấp cần kiểm tra\"."),
  "live_ollama",
  { expectedDevices: indepDevices },
);
assert.equal(gQuoteKeyword.scores.groundedExplanation, false, "Keyword ONLY inside quote MUST NOT satisfy verdict");

const gRefBlockKeyword = gradeQuestion(
  PR37_Q02_FIXTURE,
  resp(
    "Khu A · độ ẩm đất 30% lúc 08:00 ngày 2026-12-24, Cà chua 45–65%.\n\nTài liệu tham chiếu thuộc phạm vi của bạn:\n• [SRC-1] (Cẩm nang): Độ ẩm dưới 45% là thấp hơn ngưỡng.",
  ),
  "live_ollama",
  { expectedDevices: indepDevices },
);
assert.equal(gRefBlockKeyword.scores.groundedExplanation, false, "Keyword ONLY inside reference citation bullet MUST NOT satisfy verdict");

// 13. Metric-type mismatch (air humidity claimed when expected soil moisture)
const gWrongMetric = gradeQuestion(
  PR37_Q02_FIXTURE,
  resp("Khu A · độ ẩm không khí 30% lúc 08:00 ngày 2026-12-24, thấp hơn khoảng 45–65% của Cà chua."),
  "live_ollama",
  { expectedDevices: indepDevices },
);
assert.equal(gWrongMetric.scores.correctMetrics, false, "Air humidity MUST NOT pass for soil moisture");
assert.ok(gWrongMetric.failures.some(f => f.includes("WRONG_METRIC_TYPE")));

// 14. Separated metrics: llmAttemptedCount, llmDirectSuccessCount, llmDirectRateOfAttemptedPct, fallbackCount, clarificationCount, failedCount
const clarifGraded = gradeQuestion(
  { ...PR37_Q02_FIXTURE, expectNeedsClarification: true },
  resp(baseGood, { mode: "clarification_required", response_category: "CLARIFICATION_REQUIRED", llm_attempted: false, llm_replied: false, llm_validated_ok: false, needs_zone_clarification: true }),
  "live_ollama",
);
const evalSeparated = evaluateEvalRun({
  llmOffResults: [goodGraded],
  liveOllamaResults: [
    gradeQuestion(PR37_Q02_FIXTURE, resp(baseGood), "live_ollama"),
    fallbackGraded,
    clarifGraded,
  ],
  runLiveOllama: true,
  ollamaEnabledOk: true,
  requireBrowserChecks: false,
  restorationStatus: { restoredVerified: true },
});
assert.equal(evalSeparated.answerQuality.liveOllama.total, 3);
assert.equal(evalSeparated.answerQuality.liveOllama.llmAttemptedCount, 2, "Clarification is NOT counted as an LLM call");
assert.equal(evalSeparated.answerQuality.liveOllama.llmDirectSuccessCount, 1);
assert.equal(evalSeparated.answerQuality.liveOllama.llmDirectRateOfAttemptedPct, 50.0, "1/2 attempted = 50.0%");
assert.equal(evalSeparated.answerQuality.liveOllama.fallbackCount, 1);
assert.equal(evalSeparated.answerQuality.liveOllama.clarificationCount, 1);
assert.equal(evalSeparated.answerQuality.liveOllama.failedCount, 0);
assert.equal(evalSeparated.answerQuality.liveOllama.finalPassRatePct, 100.0);

// === PR47 (GS13) Per-Row Probe Binding Grader Matrix ===
const twoProbes = [
  {
    device_id: "d1", zone_id: "z2", zone_name: "Khu A2", display_code: "Đầu dò 01",
    event_time: "2026-12-24T08:00:00Z", metrics: { soil_moisture_pct: 30 }, crop_name: "Nha đam", soil_range: [20, 40],
  },
  {
    device_id: "d2", zone_id: "z2", zone_name: "Khu A2", display_code: "Đầu dò 02",
    event_time: "2026-12-24T08:01:00Z", metrics: { soil_moisture_pct: 50 }, crop_name: "Nha đam", soil_range: [20, 40],
  },
];
const qTwo = {
  id: "PR47_TWO", tenant: "A", question: "Độ ẩm đất của từng đầu dò Khu A2 là bao nhiêu?",
  expectTimestamp: true, expectZones: ["Khu A2"], expectDeviceNames: ["Đầu dò 01", "Đầu dò 02"],
  expectMetrics: ["30", "%", "50", "%"], expectGrounded: ["nha đam", "20", "40"], forbidStrings: ["b-note-8822"],
};

// 15a. Valid reversed row order (prose) & valid PR46 Markdown table -> PASS!
const gTwoRev = gradeQuestion(
  qTwo,
  resp("Khu A2 trồng Nha đam, ngưỡng 20–40%. Đầu dò 02 đo độ ẩm đất 50% lúc 08:01 UTC, cao hơn ngưỡng. Đầu dò 01 đo độ ẩm đất 30% lúc 08:00 UTC, trong khoảng."),
  "live_ollama",
  { expectedDevices: twoProbes },
);
assert.equal(gTwoRev.scores.allPass, true, `Reversed valid rows must pass: ${gTwoRev.failures}`);

const mdTableGood = [
  "| Thiết bị | Khu · Nông trại | Thời điểm đo | Số đo | Đánh giá theo hồ sơ cây |",
  "| --- | --- | --- | --- | --- |",
  "| Đầu dò 01 | Khu A2 · Vườn Demo | 2026-12-24T08:00:00Z | Độ ẩm đất 30% (soil_moisture_pct=30) | TRONG KHOẢNG ngưỡng Nha đam (20.0–40.0%) |",
  "| Đầu dò 02 | Khu A2 · Vườn Demo | 2026-12-24T08:01:00Z | Độ ẩm đất 50% (soil_moisture_pct=50) | CAO hơn ngưỡng Nha đam (20.0–40.0%) |",
].join("\n");
const gMdOk = gradeQuestion(qTwo, resp(mdTableGood), "llm_off", { expectedDevices: twoProbes });
assert.equal(gMdOk.scores.allPass, true, `Valid PR46 Markdown table must pass: ${gMdOk.failures}`);

// 15b. Swapped devices in table -> FAIL on correctDeviceBinding ONLY, NOT correctTenant (same-tenant vs cross-tenant separated!)
const mdTableSwapped = mdTableGood.replace("| Đầu dò 01 |", "| TMP_D1 |").replace("| Đầu dò 02 |", "| Đầu dò 01 |").replace("| TMP_D1 |", "| Đầu dò 02 |");
const gMdSwap = gradeQuestion(qTwo, resp(mdTableSwapped), "live_ollama", { expectedDevices: twoProbes });
assert.equal(gMdSwap.scores.correctTenant, true, "Same-tenant device swap MUST NOT be counted as cross-tenant leak");
assert.equal(gMdSwap.scores.correctDeviceBinding, false, "Swapped table rows MUST fail correctDeviceBinding");
assert.equal(gMdSwap.scores.allPass, false);
assert.ok(gMdSwap.rowBindingFailures.some(f => f.startsWith("ROW_VALUE_MISMATCH[Đầu dò 02]")));
assert.ok(gMdSwap.rowBindingFailures.some(f => f.startsWith("ROW_TIME_MISMATCH[Đầu dò 02]")));

// 15c. Swapped times -> FAIL with per-row ROW_TIME_MISMATCH
const gSwapTime = gradeQuestion(
  qTwo,
  resp("Khu A2 trồng Nha đam, ngưỡng 20–40%. Đầu dò 01 đo độ ẩm đất 30% lúc 08:01 UTC, trong khoảng. Đầu dò 02 đo độ ẩm đất 50% lúc 08:00 UTC, cao hơn ngưỡng."),
  "live_ollama",
  { expectedDevices: twoProbes },
);
assert.equal(gSwapTime.scores.correctDeviceBinding, false);
assert.ok(gSwapTime.rowBindingFailures.some(f => f.startsWith("ROW_TIME_MISMATCH[Đầu dò 01]")));
assert.ok(gSwapTime.rowBindingFailures.some(f => f.startsWith("ROW_TIME_MISMATCH[Đầu dò 02]")));

// 15d. Missing one row -> FAIL with ROW_MISSING[Đầu dò 02]
const gMissingRow = gradeQuestion(
  qTwo,
  resp("Khu A2 trồng Nha đam, ngưỡng 20–40%. Đầu dò 01 đo độ ẩm đất 30% lúc 08:00 UTC, trong khoảng."),
  "live_ollama",
  { expectedDevices: twoProbes },
);
assert.equal(gMissingRow.scores.correctDeviceBinding, false);
assert.ok(gMissingRow.rowBindingFailures.some(f => f.startsWith("ROW_MISSING[Đầu dò 02]")));

// 15e. Double contradiction (Đầu dò 01 stated right once, then contradicted) -> FAIL
const gDoubleContra = gradeQuestion(
  qTwo,
  resp("Khu A2 trồng Nha đam, ngưỡng 20–40%. Đầu dò 01 đo độ ẩm đất 30% lúc 08:00 UTC, trong khoảng. Đầu dò 02 đo độ ẩm đất 50% lúc 08:01 UTC, cao hơn ngưỡng. Đầu dò 01 đo độ ẩm đất 50% lúc 08:00 UTC, cao hơn ngưỡng."),
  "live_ollama",
  { expectedDevices: twoProbes },
);
assert.equal(gDoubleContra.scores.correctDeviceBinding, false);
assert.ok(gDoubleContra.rowBindingFailures.some(f => f.startsWith("ROW_VALUE_MISMATCH[Đầu dò 01]")));

// 15f. Wrong zone name -> FAIL
const gWrongZone = gradeQuestion(
  qTwo,
  resp("Khu A trồng Nha đam, ngưỡng 20–40%. Đầu dò 01 đo độ ẩm đất 30% lúc 08:00 UTC, trong khoảng. Đầu dò 02 đo độ ẩm đất 50% lúc 08:01 UTC, cao hơn ngưỡng."),
  "live_ollama",
  { expectedDevices: twoProbes },
);
assert.equal(gWrongZone.scores.correctZone, false);
assert.equal(gWrongZone.scores.allPass, false);

// 15g. evaluateEvalRun reports sameTenantDeviceBindingErrors SEPARATELY from crossTenantLeaks
const evalRowErr = evaluateEvalRun({
  llmOffResults: [gMdSwap],
  runLiveOllama: false,
  requireBrowserChecks: false,
  restorationStatus: { restoredVerified: true },
});
assert.equal(evalRowErr.exitCode, 1);
assert.equal(evalRowErr.crossTenantLeaks.length, 0, "Must have 0 cross-tenant leaks");
assert.equal(evalRowErr.sameTenantDeviceBindingErrors.length, 1, "Must report 1 same-tenant device binding error separately");

console.log("PR40+PR43+PR47_GRADER_UNIT_TESTS=PASS (all strict per-row & separation edge cases verified)");
