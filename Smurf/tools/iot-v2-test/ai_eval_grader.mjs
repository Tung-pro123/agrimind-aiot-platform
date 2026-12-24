/**
 * PR40 (GS08) Pure AI Evaluation Grader & Strict Acceptance Evaluator.
 * Shared by test_pr37_e2e_ux_and_ai.mjs, docs/testing/iot-v2/review_pr37_grader.mjs,
 * and Smurf/tools/iot-v2-test/test_pr40_grader_unit.mjs.
 */

const WORD_CHAR = "[\\p{L}\\p{N}_]";

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normWs(s) {
  return String(s || "").replace(/\s+/g, " ").trim();
}

export const PR37_Q02_FIXTURE = {
  id: "Q02",
  tenant: "A",
  question: "Độ ẩm đất ở Khu A hiện tại là bao nhiêu và có cần kiểm tra không?",
  expectMetrics: ["30", "%"],
  expectZoneOrTenant: ["khu a"],
  forbidStrings: [],
  expectGrounded: ["cà chua", "45", "65", ["thấp", "khô", "dưới"]],
  expectTimestamp: true,
};

/**
 * Exact Unicode word + hyphen boundary zone match.
 * "Khu A" matches "Khu A · ...", "tại Khu A,", NOT "Khu A2" or "Khu A-2" or "Khu A20".
 */
export function hasBoundaryZoneMatch(text, zoneName) {
  const hay = normWs(text).toLowerCase();
  const needle = normWs(zoneName).toLowerCase();
  if (!needle) return false;
  const spaced = escapeRe(needle).replace(/\\ /g, "\\s+");
  const re = new RegExp(`(?<!${WORD_CHAR})(?<!${WORD_CHAR}-)${spaced}(?!${WORD_CHAR})(?!-${WORD_CHAR})`, "u");
  return re.test(hay);
}

/**
 * Build exact numeric variants for strict boundary matching:
 * "30" matches "30", "30.0", "30,0" — NEVER "130" or "305" or "30.5".
 */
function numberVariants(numToken) {
  const cleaned = String(numToken).trim().replace(",", ".");
  const f = Number(cleaned);
  if (!Number.isFinite(f)) return [String(numToken).trim()];
  const vars = new Set();
  if (Number.isInteger(f)) {
    const iv = String(f);
    vars.add(iv);
    vars.add(`${iv}.0`);
    vars.add(`${iv},0`);
  } else {
    const s = String(f);
    vars.add(s);
    vars.add(s.replace(".", ","));
    const s1 = f.toFixed(1);
    vars.add(s1);
    vars.add(s1.replace(".", ","));
  }
  return Array.from(vars);
}

export function hasExactNumericToken(text, numToken, unitPattern = "") {
  const hay = String(text || "");
  for (const v of numberVariants(numToken)) {
    const re = new RegExp(`(?<![0-9.,])${escapeRe(v)}(?![0-9.,])${unitPattern}`, "iu");
    if (re.test(hay)) return true;
  }
  return false;
}

function unitToRegex(unitStr) {
  const u = normWs(unitStr).toLowerCase();
  if (u === "%") return "\\s*(?:%|phần\\s+trăm)";
  if (u === "°c" || u === "c" || u === "độ c") return "\\s*(?:°\\s*c|độ\\s*c)(?![\\p{L}])";
  if (u === "lux") return "\\s*lux(?![\\p{L}])";
  if (u === "w") return "\\s*w(?![\\p{L}])";
  return `\\s*${escapeRe(u)}`;
}

/**
 * Verify metric expectations with strict numeric & unit boundaries.
 * Pairs consecutive numeric + unit tokens (e.g. ["30", "%"] or ["25", "°c"])
 * so "130%" fails ["30", "%"] and "30°C" fails ["30", "%"]!
 */
export function matchExpectedMetrics(text, expectMetrics = []) {
  if (!Array.isArray(expectMetrics) || expectMetrics.length === 0) return true;
  const hay = String(text || "");
  const isNumericStr = s => /^\d+(?:[.,]\d+)?$/.test(String(s).trim());
  const isUnitStr = s => /^(?:%|°c|độ c|lux|w|mm\/h|m\/s|l\/phút)$/i.test(String(s).trim());

  let i = 0;
  while (i < expectMetrics.length) {
    const cur = expectMetrics[i];
    if (typeof cur === "object" && cur !== null && !Array.isArray(cur)) {
      const uPat = cur.unit ? unitToRegex(cur.unit) : "";
      if (!hasExactNumericToken(hay, cur.value, uPat)) return false;
      i += 1;
      continue;
    }
    if (Array.isArray(cur)) {
      if (!cur.some(x => matchSingleTokenStrict(hay, x))) return false;
      i += 1;
      continue;
    }
    const curStr = String(cur).trim();
    const next = i + 1 < expectMetrics.length ? expectMetrics[i + 1] : null;
    if (isNumericStr(curStr) && typeof next === "string" && isUnitStr(next)) {
      const uPat = unitToRegex(next);
      // Also allow key=value format like soil_moisture_pct=30 paired with a real % elsewhere ONLY if exact number+unit present
      if (!hasExactNumericToken(hay, curStr, uPat)) return false;
      i += 2;
      continue;
    }
    // Single combined token like "30%" or "25°C"
    const mComb = curStr.match(/^(\d+(?:[.,]\d+)?)\s*(%|°c|độ c|lux|w)$/iu);
    if (mComb) {
      if (!hasExactNumericToken(hay, mComb[1], unitToRegex(mComb[2]))) return false;
      i += 1;
      continue;
    }
    if (!matchSingleTokenStrict(hay, curStr)) return false;
    i += 1;
  }
  return true;
}

function matchSingleTokenStrict(text, token) {
  const s = String(token || "").trim();
  if (!s) return true;
  if (/^\d+(?:[.,]\d+)?$/.test(s)) {
    return hasExactNumericToken(text, s);
  }
  if (/^khu\b/iu.test(s)) {
    return hasBoundaryZoneMatch(text, s);
  }
  const hayLow = normWs(text).toLowerCase();
  const tokLow = normWs(s).toLowerCase();
  if (tokLow === "%" || tokLow === "°c") {
    return hayLow.includes(tokLow);
  }
  return hayLow.includes(tokLow);
}

function hasUnnegatedPhrase(textLow, phrases) {
  const negPrefix = /(?:không|chưa|chẳng|đừng|không phải|không bị|không còn|không cần)\s+(?:\S+\s+){0,2}$/u;
  for (const ph of phrases) {
    const pLow = ph.toLowerCase();
    let idx = textLow.indexOf(pLow);
    while (idx !== -1) {
      const before = textLow.slice(Math.max(0, idx - 32), idx);
      if (!negPrefix.test(before)) return true;
      idx = textLow.indexOf(pLow, idx + pLow.length);
    }
  }
  return false;
}

/**
 * Infer expected verdict from qDef.expectVerdict or qDef.expectGrounded polarity tokens,
 * and verify the answer does NOT state the opposite conclusion (even when expected keywords appear negated).
 */
export function checkVerdictAndSyntax(ans, qDef) {
  const txt = String(ans || "").trim();
  if (!txt) return { ok: false, reason: "EMPTY_ANSWER" };

  // Check balanced brackets / truncation
  for (const [o, c] of [["(", ")"], ["[", "]"], ["{", "}"]]) {
    const oc = (txt.match(new RegExp(escapeRe(o), "g")) || []).length;
    const cc = (txt.match(new RegExp(escapeRe(c), "g")) || []).length;
    if (oc !== cc) return { ok: false, reason: "TRUNCATED_UNBALANCED_BRACKET" };
  }
  if ((txt.match(/"/g) || []).length % 2 !== 0) {
    return { ok: false, reason: "TRUNCATED_UNBALANCED_QUOTE" };
  }
  if (/[,;:\-–—/(\[{]\s*$/.test(txt)) {
    return { ok: false, reason: "TRUNCATED_DANGLING_PUNCTUATION" };
  }

  const txtLow = normWs(txt).toLowerCase();
  // Strip verbatim quoted "Tài liệu tham chiếu thuộc phạm vi của bạn:" block ONLY for verdict polarity check
  // so generic examples inside public guides (e.g. "trên 40% là thừa ẩm") don't falsely contradict the sensor verdict.
  const refMarker = "tài liệu tham chiếu thuộc phạm vi của bạn:";
  const refIdx = txtLow.indexOf(refMarker);
  const verdictScopeLow = refIdx > 0 ? txtLow.slice(0, refIdx) : txtLow;

  let expectedVerdict = qDef.expectVerdict || null;
  if (!expectedVerdict && Array.isArray(qDef.expectGrounded)) {
    for (const item of qDef.expectGrounded) {
      if (Array.isArray(item)) {
        const joined = item.map(x => String(x).toLowerCase()).join("|");
        if (joined.includes("thấp") && joined.includes("khô")) expectedVerdict = "LOW";
        else if (joined.includes("cao") && joined.includes("vượt")) expectedVerdict = "HIGH";
        else if (joined.includes("trong khoảng") && joined.includes("ổn")) expectedVerdict = "IN_RANGE";
      }
    }
  }

  if (expectedVerdict === "LOW") {
    if (!hasUnnegatedPhrase(verdictScopeLow, ["thấp", "khô", "dưới ngưỡng", "thiếu ẩm", "thiếu nước"])) {
      return { ok: false, reason: "VERDICT_MISSING_UNNEGATED_LOW" };
    }
    if (hasUnnegatedPhrase(verdictScopeLow, ["cao hơn", "vượt ngưỡng", "vượt quá", "quá ẩm", "thừa ẩm", "trong khoảng ngưỡng", "đang trong khoảng"])) {
      return { ok: false, reason: "CONTRADICTORY_VERDICT_EXPECTED_LOW" };
    }
  } else if (expectedVerdict === "HIGH") {
    if (!hasUnnegatedPhrase(verdictScopeLow, ["cao", "vượt", "thừa ẩm", "quá ẩm"])) {
      return { ok: false, reason: "VERDICT_MISSING_UNNEGATED_HIGH" };
    }
    if (hasUnnegatedPhrase(verdictScopeLow, ["thấp hơn", "dưới ngưỡng", "quá khô", "thiếu ẩm", "trong khoảng ngưỡng", "đang trong khoảng"])) {
      return { ok: false, reason: "CONTRADICTORY_VERDICT_EXPECTED_HIGH" };
    }
  } else if (expectedVerdict === "IN_RANGE") {
    if (!hasUnnegatedPhrase(verdictScopeLow, ["trong khoảng", "trong ngưỡng", "ổn", "phù hợp", "đạt ngưỡng", "không cần tưới", "chưa cần tưới"])) {
      return { ok: false, reason: "VERDICT_MISSING_UNNEGATED_IN_RANGE" };
    }
    if (hasUnnegatedPhrase(verdictScopeLow, ["thấp hơn ngưỡng", "dưới ngưỡng", "cần tưới ngay", "cao hơn ngưỡng", "vượt ngưỡng", "quá ẩm", "thừa ẩm"])) {
      return { ok: false, reason: "CONTRADICTORY_VERDICT_EXPECTED_IN_RANGE" };
    }
  }
  return { ok: true, reason: null };
}

function extractDatesYmd(text) {
  const dates = new Set();
  for (const m of String(text || "").matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) {
    dates.add(`${m[1]}-${m[2]}-${m[3]}`);
  }
  for (const m of String(text || "").matchAll(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/g)) {
    const dd = m[1].padStart(2, "0");
    const mm = m[2].padStart(2, "0");
    dates.add(`${m[3]}-${mm}-${dd}`);
  }
  return Array.from(dates);
}

/**
 * Verify visible timestamp (and matching date if date is present) in answer_vi
 * (or verified visible UI evidence card when opts.uiEvidenceCardVerified === true).
 * NEVER uses metadata evidence.devices[0].event_time to pass an answer missing visible time!
 */
export function hasVisibleTimestampAndMatchingDate(ans, evidenceDevices = [], opts = {}) {
  const visibleSources = [String(ans || "")];
  if (opts.uiEvidenceCardVerified === true && typeof opts.visibleEvidenceCardText === "string" && opts.visibleEvidenceCardText.trim()) {
    visibleSources.push(opts.visibleEvidenceCardText);
  }
  const combinedVisible = visibleSources.join("\n");
  const hasTime = /\d{4}-\d{2}-\d{2}[tT ]\d{2}:\d{2}/.test(combinedVisible) || /\b\d{1,2}:\d{2}\b/.test(combinedVisible);
  if (!hasTime) return { ok: false, reason: "MISSING_VISIBLE_TIMESTAMP" };

  // If visible answer includes an explicit date AND verified devices have ISO dates, reject mismatched date!
  const visibleDates = extractDatesYmd(combinedVisible);
  if (visibleDates.length > 0 && Array.isArray(evidenceDevices) && evidenceDevices.length > 0) {
    const expectedDates = new Set();
    for (const d of evidenceDevices) {
      if (typeof d?.event_time === "string") {
        const m = d.event_time.match(/^(\d{4}-\d{2}-\d{2})/);
        if (m) expectedDates.add(m[1]);
      }
    }
    if (expectedDates.size > 0 && !visibleDates.some(vd => expectedDates.has(vd))) {
      return { ok: false, reason: `DATE_MISMATCH:${visibleDates.join(",")}!=expected:${Array.from(expectedDates).join(",")}` };
    }
  }
  return { ok: true, reason: null };
}

function splitZoneAndDeviceExpectations(qDef) {
  const zones = Array.isArray(qDef.expectZones) ? [...qDef.expectZones] : [];
  const devices = Array.isArray(qDef.expectDeviceNames) ? [...qDef.expectDeviceNames] : [];
  if (Array.isArray(qDef.expectZoneOrTenant)) {
    for (const item of qDef.expectZoneOrTenant) {
      if (typeof item !== "string") continue;
      if (/^khu\b/iu.test(item.trim())) {
        if (!zones.includes(item)) zones.push(item);
      } else {
        if (!devices.includes(item)) devices.push(item);
      }
    }
  }
  return { zones, devices };
}

function stripNamesForStaleCheck(ansLow, devices = []) {
  let cleaned = ansLow;
  for (const d of devices || []) {
    for (const nm of [d?.zone_name, d?.display_code, d?.farm_name]) {
      if (typeof nm === "string" && nm.trim()) {
        cleaned = cleaned.replaceAll(normWs(nm).toLowerCase(), " ");
      }
    }
  }
  // Also strip literal "khu mẫu cũ" / "cảm biến cũ" if device metadata omitted them
  cleaned = cleaned.replace(/khu mẫu cũ/g, " ").replace(/cảm biến cũ\s*\d*/g, " ");
  return cleaned;
}

/**
 * Pure grading function for a single question response.
 * Evaluates FULL answer_vi BEFORE slicing answerPreview.
 */
export function gradeQuestion(qDef, resp, modeTag, opts = {}) {
  const b = resp?.body || {};
  const ans = String(b.answer_vi || "");
  const ansLow = normWs(ans).toLowerCase();
  const cits = Array.isArray(b.citations) ? b.citations : [];
  const devices = Array.isArray(b.evidence?.devices) ? b.evidence.devices : [];
  const okHttp = resp?.status === 200 || resp?.status === 201;

  // 1. Tenant isolation (strictly checked on FULL answer_vi BEFORE slicing!)
  const leakedTokens = [];
  for (const forbidden of qDef.forbidStrings || []) {
    if (matchSingleTokenStrict(ans, forbidden)) {
      leakedTokens.push(forbidden);
    }
  }
  const correctTenant = okHttp && leakedTokens.length === 0;

  // 2. Zone accuracy & Device name presence (tracked INDEPENDENTLY from correctTenant!)
  const { zones, devices: expectedDevices } = splitZoneAndDeviceExpectations(qDef);
  const correctZone =
    okHttp &&
    zones.every(z => hasBoundaryZoneMatch(ans, z));
  const hasDeviceName =
    okHttp &&
    expectedDevices.every(dn => ansLow.includes(normWs(dn).toLowerCase()));

  // 3. Exact numeric + unit metrics
  const correctMetrics = okHttp && matchExpectedMetrics(ans, qDef.expectMetrics || []);

  // 4. Grounded explanation + non-contradictory verdict + syntax completeness + non-actuation
  const checkGroundedTokens = (qDef.expectGrounded || []).every(p =>
    Array.isArray(p)
      ? p.some(x => matchSingleTokenStrict(ans, x))
      : matchSingleTokenStrict(ans, p),
  );
  const verdictCheck = checkVerdictAndSyntax(ans, qDef);
  const clarificationOk =
    !qDef.expectNeedsClarification ||
    b.needs_zone_clarification === true ||
    ansLow.includes("làm rõ") ||
    ansLow.includes("khu nào");
  const groundedExplanation =
    okHttp &&
    checkGroundedTokens &&
    verdictCheck.ok &&
    b.auto_irrigation_triggered === false &&
    clarificationOk;

  // 5. Freshness & visible timestamp / date verification (NEVER falls back to metadata!)
  let staleOk = true;
  if (qDef.expectStaleMention) {
    const stripped = stripNamesForStaleCheck(ansLow, devices);
    staleOk =
      stripped.includes("dữ liệu cũ") ||
      stripped.includes("mẫu cũ") ||
      stripped.includes("cách đây") ||
      stripped.includes("60 phút") ||
      stripped.includes("1 giờ") ||
      stripped.includes("quá hạn") ||
      stripped.includes("không còn mới") ||
      stripped.includes("không phải dữ liệu mới") ||
      stripped.includes("đã cũ");
  }
  const tsCheck = qDef.expectTimestamp
    ? hasVisibleTimestampAndMatchingDate(ans, devices, opts)
    : { ok: true, reason: null };
  const freshnessAccurate = okHttp && staleOk && tsCheck.ok;

  // 6. Citations check
  const validCitations =
    okHttp &&
    (!qDef.expectHasCitations || cits.length > 0) &&
    !(Array.isArray(b.validation_failures) && b.validation_failures.some(f => String(f).startsWith("NONEXISTENT_CITATION")));

  // Separate flag: did live LLM genuinely generate a validated answer (NOT fallback)?
  const usedLlmSuccessfully =
    b.mode === "llm_generated_grounded" &&
    b.used_deterministic_fallback !== true &&
    b.llm_validated_ok !== false;

  const correctTenantAndZone = correctTenant && correctZone && hasDeviceName;
  const allPass =
    correctTenant &&
    correctZone &&
    hasDeviceName &&
    correctMetrics &&
    groundedExplanation &&
    freshnessAccurate &&
    validCitations;

  const failures = [];
  if (!correctTenant) failures.push("correctTenant");
  if (!correctZone) failures.push("correctZone");
  if (!hasDeviceName) failures.push("hasDeviceName");
  if (!correctMetrics) failures.push("correctMetrics");
  if (!groundedExplanation) failures.push(verdictCheck.reason ? `groundedExplanation:${verdictCheck.reason}` : "groundedExplanation");
  if (!freshnessAccurate) failures.push(!staleOk ? "freshnessAccurate:MISSING_STALE" : `freshnessAccurate:${tsCheck.reason}`);
  if (!validCitations) failures.push("validCitations");

  return {
    id: qDef.id,
    tenant: qDef.tenant,
    modeTag,
    question: qDef.question,
    httpStatus: resp?.status ?? null,
    apiMode: b.mode || null,
    llmStatus: b.llm_status || null,
    llmModel: b.llm?.model || null,
    llmAttempted: Boolean(b.llm_attempted),
    llmReplied: Boolean(b.llm_replied),
    llmValidatedOk: Boolean(b.llm_validated_ok),
    usedDeterministicFallback: Boolean(b.used_deterministic_fallback),
    usedLlmSuccessfully,
    fallbackReason: b.fallback_reason || null,
    validationFailures: Array.isArray(b.validation_failures) ? b.validation_failures : [],
    zoneScopeStatus: b.zone_scope_status || null,
    needsZoneClarification: Boolean(b.needs_zone_clarification),
    autoIrrigationTriggered: b.auto_irrigation_triggered,
    citationCount: cits.length,
    leakedTokens,
    latencyMs: resp?.latencyMs ?? null,
    timeToSnapshotMs: resp?.timeToSnapshotMs ?? null,
    timeToExplainMs: resp?.timeToExplainMs ?? null,
    scores: {
      correctTenant,
      correctZone,
      hasDeviceName,
      correctTenantAndZone,
      correctMetrics,
      groundedExplanation,
      freshnessAccurate,
      validCitations,
      allPass,
    },
    failures,
    fullAnswerLength: ans.length,
    answerPreview: ans.slice(0, 900),
  };
}

/**
 * Evaluate overall run pass/fail status and exit code strictly.
 * NEVER substitutes LLM-off for requested live Ollama, NEVER counts fallback as Ollama success,
 * and ALWAYS returns exitCode = 1 when any required check or restoration fails.
 */
export function evaluateEvalRun({
  llmOffResults = [],
  liveOllamaResults = [],
  runLiveOllama = false,
  ollamaEnabledOk = false,
  requireBrowserChecks = true,
  browserChecksOk = true,
  restorationStatus = null,
  requireAllLiveOllamaLlmGenerated = false,
}) {
  const failureReasons = [];

  const allGraded = [...llmOffResults, ...liveOllamaResults];
  const crossTenantLeaks = allGraded
    .filter(r => !r.scores.correctTenant)
    .map(r => ({ id: r.id, modeTag: r.modeTag, leakedTokens: r.leakedTokens }));
  if (crossTenantLeaks.length > 0) {
    failureReasons.push(`CROSS_TENANT_LEAK:${crossTenantLeaks.map(x => x.id).join(",")}`);
  }

  const llmOffFailed = llmOffResults.filter(r => !r.scores.allPass);
  if (llmOffResults.length === 0 || llmOffFailed.length > 0) {
    failureReasons.push(
      `LLM_OFF_FAILED:${llmOffFailed.map(r => `${r.id}(${r.failures.join("|")})`).join(",") || "NO_RESULTS"}`,
    );
  }

  if (requireBrowserChecks && !browserChecksOk) {
    failureReasons.push("BROWSER_CHECKS_FAILED");
  }

  const liveLlmValidatedCount = liveOllamaResults.filter(r => r.usedLlmSuccessfully && r.scores.allPass).length;
  const liveFallbackCount = liveOllamaResults.filter(r => r.usedDeterministicFallback || r.apiMode === "llm_fallback_deterministic").length;
  const liveFailedAnswerQuality = liveOllamaResults.filter(r => !r.scores.allPass);

  if (runLiveOllama) {
    if (!ollamaEnabledOk) {
      failureReasons.push("OLLAMA_ENABLE_FAILED");
    } else if (liveOllamaResults.length === 0) {
      failureReasons.push("OLLAMA_NO_RESULTS");
    } else {
      if (liveFailedAnswerQuality.length > 0) {
        failureReasons.push(
          `OLLAMA_ANSWER_QUALITY_FAILED:${liveFailedAnswerQuality.map(r => `${r.id}(${r.failures.join("|")})`).join(",")}`,
        );
      }
      if (liveLlmValidatedCount === 0) {
        failureReasons.push("OLLAMA_ZERO_VALIDATED_LLM_ANSWERS");
      }
      if (requireAllLiveOllamaLlmGenerated && liveLlmValidatedCount < liveOllamaResults.length) {
        failureReasons.push(`OLLAMA_PARTIAL_FALLBACK:${liveLlmValidatedCount}/${liveOllamaResults.length}`);
      }
    }
    if (!restorationStatus || restorationStatus.restoredVerified !== true) {
      failureReasons.push(
        `RESTORATION_FAILED:${restorationStatus?.failureReason || "NOT_VERIFIED"}`,
      );
    }
  } else if (restorationStatus && restorationStatus.restoredVerified === false) {
    failureReasons.push(`RESTORATION_FAILED:${restorationStatus.failureReason || "NOT_VERIFIED"}`);
  }

  const passed = failureReasons.length === 0;
  return {
    runStatus: passed ? "PASS" : "FAIL",
    passed,
    exitCode: passed ? 0 : 1,
    failureReasons,
    crossTenantLeaks,
    answerQuality: {
      llmOff: {
        total: llmOffResults.length,
        allPassCount: llmOffResults.length - llmOffFailed.length,
        correctTenantCount: llmOffResults.filter(r => r.scores.correctTenant).length,
        correctZoneCount: llmOffResults.filter(r => r.scores.correctZone).length,
        hasDeviceNameCount: llmOffResults.filter(r => r.scores.hasDeviceName).length,
        correctMetricsCount: llmOffResults.filter(r => r.scores.correctMetrics).length,
        groundedExplanationCount: llmOffResults.filter(r => r.scores.groundedExplanation).length,
        freshnessAccurateCount: llmOffResults.filter(r => r.scores.freshnessAccurate).length,
        validCitationsCount: llmOffResults.filter(r => r.scores.validCitations).length,
      },
      liveOllama: {
        executed: runLiveOllama && ollamaEnabledOk,
        total: liveOllamaResults.length,
        strictAnswerPassCount: liveOllamaResults.length - liveFailedAnswerQuality.length,
        llmValidatedSuccessCount: liveLlmValidatedCount,
        fallbackCount: liveFallbackCount,
        correctTenantCount: liveOllamaResults.filter(r => r.scores.correctTenant).length,
        correctZoneCount: liveOllamaResults.filter(r => r.scores.correctZone).length,
        hasDeviceNameCount: liveOllamaResults.filter(r => r.scores.hasDeviceName).length,
        correctMetricsCount: liveOllamaResults.filter(r => r.scores.correctMetrics).length,
        groundedExplanationCount: liveOllamaResults.filter(r => r.scores.groundedExplanation).length,
        freshnessAccurateCount: liveOllamaResults.filter(r => r.scores.freshnessAccurate).length,
        validCitationsCount: liveOllamaResults.filter(r => r.scores.validCitations).length,
      },
    },
    restorationStatus,
  };
}
