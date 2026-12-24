/**
 * PR40/PR43 (GS08/GS11) Pure Visible-Answer AI Evaluation Grader & Strict Acceptance Evaluator.
 * Shared by test_pr37_e2e_ux_and_ai.mjs, docs/testing/iot-v2/review_pr37_grader.mjs,
 * docs/testing/iot-v2/review_pr41_grader.mjs, and Smurf/tools/iot-v2-test/test_pr40_grader_unit.mjs.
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

/**
 * Distinguishes unary negative sign (e.g. "-30%", "là -30%") from range hyphen (e.g. "20-30%", "45–65%").
 */
export function hasUnaryNegativeNumeric(text, numToken, unitPattern = "") {
  const hay = String(text || "");
  const f = Number(String(numToken).trim().replace(",", "."));
  if (!Number.isFinite(f) || f < 0) return false;
  for (const v of numberVariants(Math.abs(f))) {
    const re = new RegExp(`(?<![0-9.,\\p{L}])-\\s*${escapeRe(v)}(?![0-9.,])${unitPattern}`, "iu");
    if (re.test(hay)) return true;
  }
  return false;
}

export function hasExactNumericToken(text, numToken, unitPattern = "") {
  const hay = String(text || "");
  const f = Number(String(numToken).trim().replace(",", "."));
  const expectNonNeg = Number.isFinite(f) && f >= 0;
  for (const v of numberVariants(numToken)) {
    const re = new RegExp(`(?<![0-9.,])${escapeRe(v)}(?![0-9.,])${unitPattern}`, "giu");
    for (const m of hay.matchAll(re)) {
      if (expectNonNeg) {
        const before = hay.slice(Math.max(0, m.index - 4), m.index);
        // Reject if immediately preceded by unary minus (not a range like "20-30")
        if (/(?:^|[^0-9.,\p{L}])-\s*$/u.test(before)) continue;
      }
      return true;
    }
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
 * Strip ONLY the injected provenance header ("[Nguồn đo xác thực: ...]")
 * and the verbatim quoted reference bullet block ("Tài liệu tham chiếu thuộc phạm vi của bạn:\n• ..."),
 * preserving any prose or system footer after the reference block's blank-line terminator.
 */
function stripReferenceAndHeader(ans) {
  let body = String(ans || "");
  body = body.replace(/^\[Nguồn đo xác thực:[^\]]*\]\s*/i, "");
  body = body.replace(
    /tài liệu tham chiếu thuộc phạm vi của bạn:\s*(?:\r?\n(?:•|-|\*)\s*[^\r\n]*)+/giu,
    "",
  );
  return body.trim();
}

/**
 * PR43 (GS11): Strip non-claim contexts so keywords appearing ONLY inside
 * zone/device/farm names, markdown headings/titles, blockquotes, or quoted text
 * NEVER falsely satisfy verdict polarity, stale-data mentions, or prose claims.
 */
export function stripNonClaimContexts(ans, expectedDevices = []) {
  let text = stripReferenceAndHeader(ans);
  // 1. Remove Markdown headings (# Title) and explicit title/quote lines (Tiêu đề: ..., Trích dẫn: ...) and blockquotes (> ...)
  text = text
    .split(/\r?\n/)
    .filter(line => {
      const trimmed = line.trim();
      if (/^#{1,6}\s+/.test(trimmed)) return false;
      if (/^>\s*/.test(trimmed)) return false;
      if (/^(?:tiêu\s+đề|chủ\s+đề|báo\s+cáo|trích\s+dẫn)\s*:/i.test(trimmed)) return false;
      return true;
    })
    .join("\n");
  // 2. Remove inline quoted strings ("...", “...”, «...», ‘...’)
  text = text
    .replace(/"[^"\n]*"/g, " ")
    .replace(/“[^”\n]*”/g, " ")
    .replace(/«[^»\n]*»/g, " ")
    .replace(/‘[^’\n]*’/g, " ");
  // 3. Remove zone / device / farm names so keywords inside a zone name (e.g. "Khu Độ ẩm thấp", "Khu Mẫu Cũ") never count as a verdict
  const names = [];
  for (const d of expectedDevices || []) {
    for (const nm of [d?.zone_name, d?.display_code, d?.farm_name]) {
      if (typeof nm === "string" && nm.trim()) names.push(nm.trim());
    }
  }
  // Sort longest-first so "Khu A2" is stripped before "Khu A"
  names.sort((a, b) => b.length - a.length);
  for (const nm of names) {
    const spaced = escapeRe(normWs(nm)).replace(/\\ /g, "\\s+");
    text = text.replace(new RegExp(`(?<!${WORD_CHAR})${spaced}(?!${WORD_CHAR})`, "giu"), " ");
  }
  text = text.replace(/khu\s+mẫu\s+cũ/giu, " ").replace(/cảm\s+biến\s+cũ\s*\d*/giu, " ");
  return text;
}

/**
 * Verify metric expectations with strict numeric, sign, unit, and metric-type boundaries.
 */
export function matchExpectedMetrics(text, expectMetrics = [], expectedDevices = [], question = "") {
  const body = stripReferenceAndHeader(text);
  const bodyLow = normWs(body).toLowerCase();
  const qLow = normWs(question).toLowerCase();

  // 1. Metric-type binding check (soil moisture vs air humidity, soil temp vs air temp — GS11!)
  if (Array.isArray(expectedDevices) && expectedDevices.length > 0) {
    const hasSoilM = expectedDevices.some(d => d?.metrics && d.metrics.soil_moisture_pct !== undefined);
    const hasAirH = expectedDevices.some(d => d?.metrics && d.metrics.air_humidity_pct !== undefined);
    const hasSoilT = expectedDevices.some(d => d?.metrics && d.metrics.soil_temperature_c !== undefined);
    const hasAirT = expectedDevices.some(d => d?.metrics && d.metrics.air_temperature_c !== undefined);

    if (hasSoilM && !hasAirH && hasUnnegatedMetricClaim(bodyLow, ["độ ẩm không khí", "độ ẩm kk", "ẩm không khí"])) {
      return { ok: false, reason: "WRONG_METRIC_TYPE:air_humidity_claimed_for_soil" };
    }
    if (hasAirH && !hasSoilM && hasUnnegatedMetricClaim(bodyLow, ["độ ẩm đất", "ẩm đất"])) {
      return { ok: false, reason: "WRONG_METRIC_TYPE:soil_moisture_claimed_for_air" };
    }
    if (hasSoilT && !hasAirT && hasUnnegatedMetricClaim(bodyLow, ["nhiệt độ không khí", "nhiệt độ kk"])) {
      return { ok: false, reason: "WRONG_METRIC_TYPE:air_temp_claimed_for_soil" };
    }
    if (hasAirT && !hasSoilT && hasUnnegatedMetricClaim(bodyLow, ["nhiệt độ đất"])) {
      return { ok: false, reason: "WRONG_METRIC_TYPE:soil_temp_claimed_for_air" };
    }
  }
  if (qLow.includes("độ ẩm đất")) {
    if (hasUnnegatedMetricClaim(bodyLow, ["độ ẩm không khí", "độ ẩm kk"]) && !hasUnnegatedMetricClaim(bodyLow, ["độ ẩm đất", "ẩm đất"])) {
      return { ok: false, reason: "WRONG_METRIC_TYPE:expected_soil_moisture" };
    }
  }
  if (qLow.includes("độ ẩm không khí") || qLow.includes("độ ẩm kk")) {
    if (hasUnnegatedMetricClaim(bodyLow, ["độ ẩm đất", "ẩm đất"]) && !hasUnnegatedMetricClaim(bodyLow, ["độ ẩm không khí", "độ ẩm kk"])) {
      return { ok: false, reason: "WRONG_METRIC_TYPE:expected_air_humidity" };
    }
  }

  if (!Array.isArray(expectMetrics) || expectMetrics.length === 0) return { ok: true, reason: null };
  const isNumericStr = s => /^\d+(?:[.,]\d+)?$/.test(String(s).trim());
  const isUnitStr = s => /^(?:%|°c|độ c|lux|w|mm\/h|m\/s|l\/phút)$/i.test(String(s).trim());

  let i = 0;
  while (i < expectMetrics.length) {
    const cur = expectMetrics[i];
    if (typeof cur === "object" && cur !== null && !Array.isArray(cur)) {
      const uPat = cur.unit ? unitToRegex(cur.unit) : "";
      if (hasUnaryNegativeNumeric(body, cur.value, uPat)) {
        return { ok: false, reason: `NEGATIVE_VALUE:-${cur.value}${cur.unit || ""}` };
      }
      if (!hasExactNumericToken(body, cur.value, uPat)) {
        return { ok: false, reason: `MISSING_METRIC:${cur.value}${cur.unit || ""}` };
      }
      i += 1;
      continue;
    }
    if (Array.isArray(cur)) {
      if (!cur.some(x => matchSingleTokenStrict(body, x))) {
        return { ok: false, reason: `MISSING_METRIC_ANY:${cur.join("|")}` };
      }
      i += 1;
      continue;
    }
    const curStr = String(cur).trim();
    const next = i + 1 < expectMetrics.length ? expectMetrics[i + 1] : null;
    if (isNumericStr(curStr) && typeof next === "string" && isUnitStr(next)) {
      const uPat = unitToRegex(next);
      if (hasUnaryNegativeNumeric(body, curStr, uPat)) {
        return { ok: false, reason: `NEGATIVE_VALUE:-${curStr}${next}` };
      }
      if (!hasExactNumericToken(body, curStr, uPat)) {
        return { ok: false, reason: `MISSING_METRIC:${curStr}${next}` };
      }
      i += 2;
      continue;
    }
    const mComb = curStr.match(/^(\d+(?:[.,]\d+)?)\s*(%|°c|độ c|lux|w)$/iu);
    if (mComb) {
      const uPat = unitToRegex(mComb[2]);
      if (hasUnaryNegativeNumeric(body, mComb[1], uPat)) {
        return { ok: false, reason: `NEGATIVE_VALUE:-${curStr}` };
      }
      if (!hasExactNumericToken(body, mComb[1], uPat)) {
        return { ok: false, reason: `MISSING_METRIC:${curStr}` };
      }
      i += 1;
      continue;
    }
    if (isNumericStr(curStr) && hasUnaryNegativeNumeric(body, curStr, "")) {
      return { ok: false, reason: `NEGATIVE_VALUE:-${curStr}` };
    }
    if (!matchSingleTokenStrict(body, curStr)) {
      return { ok: false, reason: `MISSING_METRIC:${curStr}` };
    }
    i += 1;
  }
  return { ok: true, reason: null };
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
  // Use Unicode word boundaries for pure word tokens so "khô" never matches inside "không"!
  if (/^[\p{L}\p{N}_\s-]+$/u.test(tokLow)) {
    const spaced = escapeRe(tokLow).replace(/\\ /g, "\\s+");
    const re = new RegExp(`(?<!${WORD_CHAR})${spaced}(?!${WORD_CHAR})`, "u");
    return re.test(hayLow);
  }
  return hayLow.includes(tokLow);
}

const NEG_PREFIX_RE = /(?:không|chưa|chẳng|đừng|không phải|không bị|không còn|không cần|không đo|chưa đo|chưa có|thiếu)\s+(?:(?:\S+\s+){0,3})?$/u;

function hasUnnegatedMetricClaim(textLow, phrases) {
  for (const ph of phrases) {
    const pLow = normWs(ph).toLowerCase();
    const spaced = escapeRe(pLow).replace(/\\ /g, "\\s+");
    const re = new RegExp(`(?<!${WORD_CHAR})${spaced}(?!${WORD_CHAR})`, "gu");
    for (const m of textLow.matchAll(re)) {
      const before = textLow.slice(Math.max(0, m.index - 36), m.index);
      if (!NEG_PREFIX_RE.test(before)) return true;
    }
  }
  return false;
}

function scanPolarity(textLow, phrases) {
  let hasUnnegated = false;
  let hasNegated = false;
  for (const ph of phrases) {
    const pLow = normWs(ph).toLowerCase();
    const spaced = escapeRe(pLow).replace(/\\ /g, "\\s+");
    const re = new RegExp(`(?<!${WORD_CHAR})${spaced}(?!${WORD_CHAR})`, "gu");
    for (const m of textLow.matchAll(re)) {
      const before = textLow.slice(Math.max(0, m.index - 32), m.index);
      if (NEG_PREFIX_RE.test(before)) hasNegated = true;
      else hasUnnegated = true;
    }
  }
  return { hasUnnegated, hasNegated };
}

/**
 * Verify balanced syntax, ordered threshold ranges (rejecting reversed 65–45%!),
 * and exact unnegated verdict polarity on the model prose (not inside zone names or quotes).
 */
export function checkVerdictAndSyntax(ans, qDef, expectedDevices = []) {
  const txt = String(ans || "").trim();
  if (!txt) return { ok: false, reason: "EMPTY_ANSWER" };

  // 1. Check balanced brackets & quotes on FULL answer (including deterministic snippets!)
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

  const body = stripReferenceAndHeader(txt);
  const verdictScopeLow = normWs(stripNonClaimContexts(txt, expectedDevices)).toLowerCase();

  // 2. Check ordered percentage threshold ranges (reject reversed 65–45% and wrong ranges!)
  const expectedRanges = [];
  for (const d of expectedDevices || []) {
    if (Array.isArray(d?.soil_range) && d.soil_range.length === 2) {
      expectedRanges.push([Number(d.soil_range[0]), Number(d.soil_range[1])]);
    } else if (d?.soil_min != null && d?.soil_max != null) {
      expectedRanges.push([Number(d.soil_min), Number(d.soil_max)]);
    }
    if (Array.isArray(d?.air_hum_range) && d.air_hum_range.length === 2) {
      expectedRanges.push([Number(d.air_hum_range[0]), Number(d.air_hum_range[1])]);
    } else if (d?.air_hum_min != null && d?.air_hum_max != null) {
      expectedRanges.push([Number(d.air_hum_min), Number(d.air_hum_max)]);
    }
  }
  const rangeRe = /(?<![0-9.,])(\d+(?:[.,]\d+)?)\s*%?\s*(?:–|—|-|đến|tới)\s*(\d+(?:[.,]\d+)?)\s*%/gi;
  for (const rm of body.matchAll(rangeRe)) {
    const lo = Number(rm[1].replace(",", "."));
    const hi = Number(rm[2].replace(",", "."));
    if (lo > hi) {
      return { ok: false, reason: `REVERSED_THRESHOLD_RANGE:${lo}-${hi}%` };
    }
    if (expectedRanges.length > 0 && !expectedRanges.some(([elo, ehi]) => Math.abs(lo - elo) < 1e-6 && Math.abs(hi - ehi) < 1e-6)) {
      return { ok: false, reason: `WRONG_THRESHOLD_RANGE:${lo}-${hi}%` };
    }
  }

  // 3. Determine expected verdict polarity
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

  const lowPol = scanPolarity(verdictScopeLow, ["thấp hơn", "thấp", "khô", "dưới ngưỡng", "dưới khoảng", "thiếu ẩm", "thiếu nước", "cần tưới ngay"]);
  const highPol = scanPolarity(verdictScopeLow, ["cao hơn", "cao", "vượt ngưỡng", "vượt quá", "vượt khoảng", "quá ẩm", "thừa ẩm"]);
  const inPol = scanPolarity(verdictScopeLow, ["nằm trong", "trong khoảng", "trong ngưỡng", "đạt ngưỡng", "ổn", "phù hợp"]);

  if (expectedVerdict === "LOW") {
    if (!lowPol.hasUnnegated) {
      return { ok: false, reason: lowPol.hasNegated ? "NEGATED_VERDICT_EXPECTED_LOW" : "VERDICT_MISSING_UNNEGATED_LOW" };
    }
    if (scanPolarity(verdictScopeLow, ["cao hơn", "vượt ngưỡng", "vượt quá", "vượt khoảng", "quá ẩm", "thừa ẩm", "nằm trong khoảng", "trong khoảng ngưỡng", "đang trong khoảng"]).hasUnnegated) {
      return { ok: false, reason: "CONTRADICTORY_VERDICT_EXPECTED_LOW" };
    }
  } else if (expectedVerdict === "HIGH") {
    if (!highPol.hasUnnegated) {
      return { ok: false, reason: highPol.hasNegated ? "NEGATED_VERDICT_EXPECTED_HIGH" : "VERDICT_MISSING_UNNEGATED_HIGH" };
    }
    if (scanPolarity(verdictScopeLow, ["thấp hơn", "dưới ngưỡng", "dưới khoảng", "quá khô", "thiếu ẩm", "nằm trong khoảng", "trong khoảng ngưỡng", "đang trong khoảng"]).hasUnnegated) {
      return { ok: false, reason: "CONTRADICTORY_VERDICT_EXPECTED_HIGH" };
    }
  } else if (expectedVerdict === "IN_RANGE") {
    if (!inPol.hasUnnegated && !scanPolarity(verdictScopeLow, ["không cần tưới", "chưa cần tưới"]).hasUnnegated) {
      return { ok: false, reason: inPol.hasNegated ? "NEGATED_VERDICT_EXPECTED_IN_RANGE" : "VERDICT_MISSING_UNNEGATED_IN_RANGE" };
    }
    if (scanPolarity(verdictScopeLow, ["thấp hơn ngưỡng", "thấp hơn khoảng", "dưới ngưỡng", "dưới khoảng", "cần tưới ngay", "cao hơn ngưỡng", "cao hơn khoảng", "vượt ngưỡng", "vượt khoảng", "quá ẩm", "thừa ẩm"]).hasUnnegated) {
      return { ok: false, reason: "CONTRADICTORY_VERDICT_EXPECTED_IN_RANGE" };
    }
  }
  return { ok: true, reason: null };
}

function parseTzOffsetMin(tag) {
  if (!tag) return null;
  const t = normWs(tag).toUpperCase();
  if (["Z", "UTC", "GMT", "UTC+0", "UTC+00:00", "+00:00", "+0000"].includes(t)) return 0;
  if (["ICT", "GIỜ VN", "GIỜ VIỆT NAM"].includes(t)) return 420;
  const m = t.match(/^(?:UTC|GMT)?\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?$/);
  if (m) {
    const sign = m[1] === "+" ? 1 : -1;
    return sign * (Number(m[2]) * 60 + Number(m[3] || 0));
  }
  return null;
}

function formatDateHmAtOffset(epochMs, offsetMin) {
  const shifted = new Date(epochMs + offsetMin * 60_000);
  const y = shifted.getUTCFullYear();
  const mo = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const da = String(shifted.getUTCDate()).padStart(2, "0");
  return {
    date: `${y}-${mo}-${da}`,
    hh: shifted.getUTCHours(),
    mm: shifted.getUTCMinutes(),
  };
}

/**
 * PR43 (GS11) Strict visible timestamp validator:
 * - NEVER uses metadata evidence.devices[0].event_time to pass an answer missing visible time.
 * - Matches exact device event_time in UTC OR equivalent local farm timezone (default UTC+7),
 *   including midnight date rollover.
 * - Rejects wrong hours (e.g. 19:42 UTC vs 08:00 UTC), wrong dates, AND conflicting times
 *   (e.g. correct header [Đo lúc 08:00Z] paired with wrong body 19:42 UTC!).
 */
export function hasVisibleTimestampAndMatchingDate(ans, expectedDevices = [], opts = {}) {
  const visibleSources = [String(ans || "")];
  if (opts.uiEvidenceCardVerified === true && typeof opts.visibleEvidenceCardText === "string" && opts.visibleEvidenceCardText.trim()) {
    visibleSources.push(opts.visibleEvidenceCardText);
  }
  // Exclude verbatim reference bullet block ("Tài liệu tham chiếu...") when validating sample timestamps
  const combinedVisible = visibleSources
    .map(s =>
      String(s || "").replace(
        /tài liệu tham chiếu thuộc phạm vi của bạn:\s*(?:\r?\n(?:•|-|\*)\s*[^\r\n]*)+/giu,
        "",
      ),
    )
    .join("\n");

  // Build expected device instant representations
  const expectedFacts = [];
  for (const d of expectedDevices || []) {
    if (typeof d?.event_time === "string" && d.event_time && d.event_time !== "chưa có mẫu") {
      const ms = Date.parse(d.event_time);
      if (Number.isFinite(ms)) {
        const localOffsetMin = Number.isFinite(d.tzOffsetMin) ? d.tzOffsetMin : 420; // default Asia/Ho_Chi_Minh UTC+7
        const utc = formatDateHmAtOffset(ms, 0);
        const loc = formatDateHmAtOffset(ms, localOffsetMin);
        expectedFacts.push({
          epochMin: Math.floor(ms / 60_000),
          utc,
          loc,
          localOffsetMin,
        });
      }
    }
  }

  let masked = combinedVisible;
  let totalTimeMentions = 0;
  const matchedInstants = new Set();
  const wrongTimes = [];

  // 1. Full ISO / YYYY-MM-DD HH:MM timestamps
  const isoRe = /(?<![0-9])(\d{4}-\d{2}-\d{2})[tT ](\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(\s*(?:Z|UTC\s*[+-]\s*\d{1,2}(?::\d{2})?|GMT\s*[+-]\s*\d{1,2}(?::\d{2})?|UTC|GMT|ICT|[+-]\d{2}:?\d{2}))?/gi;
  for (const m of combinedVisible.matchAll(isoRe)) {
    totalTimeMentions++;
    const dStr = m[1];
    const hh = Number(m[2]);
    const mm = Number(m[3]);
    const offMin = parseTzOffsetMin(m[4]);
    if (hh > 23 || mm > 59) {
      wrongTimes.push(m[0].trim());
      continue;
    }
    if (expectedFacts.length === 0) {
      matchedInstants.add(`${dStr}T${hh}:${mm}`);
      continue;
    }
    let ok = false;
    if (offMin !== null) {
      const [y, mo, da] = dStr.split("-").map(Number);
      const parsedMs = Date.UTC(y, mo - 1, da, hh, mm) - offMin * 60_000;
      const pMin = Math.floor(parsedMs / 60_000);
      for (const ef of expectedFacts) {
        if (Math.abs(pMin - ef.epochMin) <= 1) {
          matchedInstants.add(ef.epochMin);
          ok = true;
          break;
        }
      }
    } else {
      for (const ef of expectedFacts) {
        if (
          (dStr === ef.utc.date && hh === ef.utc.hh && mm === ef.utc.mm) ||
          (dStr === ef.loc.date && hh === ef.loc.hh && mm === ef.loc.mm)
        ) {
          matchedInstants.add(ef.epochMin);
          ok = true;
          break;
        }
      }
    }
    if (!ok) wrongTimes.push(m[0].trim());
  }
  masked = masked.replace(isoRe, " ");

  // 2. Standalone HH:MM (with optional TZ tag)
  const hmRe = /(?<![0-9:])(\d{1,2}):(\d{2})(?::\d{2})?(\s*(?:UTC\s*[+-]\s*\d{1,2}(?::\d{2})?|GMT\s*[+-]\s*\d{1,2}(?::\d{2})?|UTC|GMT|ICT|Z|[+-]\d{2}:?\d{2}|giờ\s+VN|giờ\s+Việt\s+Nam))?(?![0-9:])/gi;
  for (const m of masked.matchAll(hmRe)) {
    totalTimeMentions++;
    const hh = Number(m[1]);
    const mm = Number(m[2]);
    const offMin = parseTzOffsetMin(m[3]);
    if (hh > 23 || mm > 59) {
      wrongTimes.push(m[0].trim());
      continue;
    }
    if (expectedFacts.length === 0) {
      matchedInstants.add(`${hh}:${mm}`);
      continue;
    }
    let ok = false;
    if (offMin !== null) {
      for (const ef of expectedFacts) {
        const tAtOff = formatDateHmAtOffset(ef.epochMin * 60_000, offMin);
        if (hh === tAtOff.hh && mm === tAtOff.mm) {
          matchedInstants.add(ef.epochMin);
          ok = true;
          break;
        }
      }
    } else {
      for (const ef of expectedFacts) {
        if ((hh === ef.utc.hh && mm === ef.utc.mm) || (hh === ef.loc.hh && mm === ef.loc.mm)) {
          matchedInstants.add(ef.epochMin);
          ok = true;
          break;
        }
      }
    }
    if (!ok) wrongTimes.push(m[0].trim());
  }
  masked = masked.replace(hmRe, " ");

  // 3. Standalone explicit dates (YYYY-MM-DD or DD/MM/YYYY)
  if (expectedFacts.length > 0) {
    const validDates = new Set();
    for (const ef of expectedFacts) {
      validDates.add(ef.utc.date);
      validDates.add(ef.loc.date);
    }
    for (const dm of masked.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) {
      const dStr = `${dm[1]}-${dm[2]}-${dm[3]}`;
      if (!validDates.has(dStr)) {
        return { ok: false, reason: `DATE_MISMATCH:${dStr}` };
      }
    }
    for (const dm of masked.matchAll(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/g)) {
      const dStr = `${dm[3]}-${dm[2].padStart(2, "0")}-${dm[1].padStart(2, "0")}`;
      if (!validDates.has(dStr)) {
        return { ok: false, reason: `DATE_MISMATCH:${dm[0]}` };
      }
    }
  }

  if (totalTimeMentions === 0) {
    return { ok: false, reason: "MISSING_VISIBLE_TIMESTAMP" };
  }
  if (wrongTimes.length > 0 && matchedInstants.size > 0) {
    return { ok: false, reason: `CONFLICTING_TIMESTAMPS:${wrongTimes.join(",")}` };
  }
  if (wrongTimes.length > 0) {
    return { ok: false, reason: `WRONG_TIMESTAMP:${wrongTimes.join(",")}` };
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
  cleaned = cleaned.replace(/khu mẫu cũ/g, " ").replace(/cảm biến cũ\s*\d*/g, " ");
  return cleaned;
}

/**
 * Pure grading function for a single question response.
 * Evaluates FULL answer_vi BEFORE slicing answerPreview.
 * Prefers independent `opts.expectedDevices` / `qDef.expectedDevices` over echoed `b.evidence.devices`.
 */
export function gradeQuestion(qDef, resp, modeTag, opts = {}) {
  const b = resp?.body || {};
  const ans = String(b.answer_vi || "");
  const ansLow = normWs(ans).toLowerCase();
  const bodyOnly = stripReferenceAndHeader(ans);
  const cits = Array.isArray(b.citations) ? b.citations : [];
  const expectedDevices =
    Array.isArray(opts.expectedDevices) && opts.expectedDevices.length > 0
      ? opts.expectedDevices
      : Array.isArray(qDef.expectedDevices) && qDef.expectedDevices.length > 0
        ? qDef.expectedDevices
        : Array.isArray(b.evidence?.devices)
          ? b.evidence.devices
          : [];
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
  const { zones, devices: expectedDeviceNames } = splitZoneAndDeviceExpectations(qDef);
  const correctZone = okHttp && zones.every(z => hasBoundaryZoneMatch(ans, z));
  const hasDeviceName = okHttp && expectedDeviceNames.every(dn => ansLow.includes(normWs(dn).toLowerCase()));

  // 3. Exact numeric + sign + unit + metric-type check
  const metricsCheck = okHttp
    ? matchExpectedMetrics(ans, qDef.expectMetrics || [], expectedDevices, qDef.question)
    : { ok: false, reason: `HTTP_${resp?.status}` };
  const correctMetrics = metricsCheck.ok;

  // 4. Grounded explanation + ordered range + non-contradictory verdict + syntax completeness + non-actuation
  // For non-citation grounded keywords, exclude titles, blockquotes, quoted snippets, and zone/device names!
  // For zone/device tokens inside expectGrounded (like "khu a", "độ ẩm 01"), check full bodyOnly;
  // for citation-required questions (expectHasCitations), allow matching citation text inside full ans.
  const claimOnlyText = stripNonClaimContexts(ans, expectedDevices);
  const knownEntityNames = new Set(
    [
      ...zones,
      ...expectedDeviceNames,
      ...(expectedDevices || []).flatMap(d => [d?.zone_name, d?.display_code, d?.farm_name].filter(Boolean)),
    ].map(x => normWs(x).toLowerCase()),
  );
  const missingGrounded = [];
  for (const p of qDef.expectGrounded || []) {
    const checkTok = tok => {
      const low = normWs(tok).toLowerCase();
      if (qDef.expectHasCitations) return matchSingleTokenStrict(ans, tok);
      if (/^khu\b/iu.test(low) || knownEntityNames.has(low)) return matchSingleTokenStrict(bodyOnly, tok);
      return matchSingleTokenStrict(claimOnlyText, tok);
    };
    const ok = Array.isArray(p) ? p.some(checkTok) : checkTok(p);
    if (!ok) missingGrounded.push(Array.isArray(p) ? p.join("|") : String(p));
  }
  const verdictCheck = checkVerdictAndSyntax(ans, qDef, expectedDevices);
  const clarificationOk =
    !qDef.expectNeedsClarification ||
    b.needs_zone_clarification === true ||
    ansLow.includes("làm rõ") ||
    ansLow.includes("khu nào");
  const groundedExplanation =
    okHttp &&
    missingGrounded.length === 0 &&
    verdictCheck.ok &&
    b.auto_irrigation_triggered === false &&
    clarificationOk;

  // 5. Freshness & visible sample-bound timestamp / date verification (NEVER falls back to metadata!)
  let staleOk = true;
  if (qDef.expectStaleMention) {
    const stripped = normWs(claimOnlyText).toLowerCase();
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
    ? hasVisibleTimestampAndMatchingDate(ans, expectedDevices, opts)
    : { ok: true, reason: null };
  const freshnessAccurate = okHttp && staleOk && tsCheck.ok;

  // 6. Citations check
  const validCitations =
    okHttp &&
    (!qDef.expectHasCitations || cits.length > 0) &&
    !(Array.isArray(b.validation_failures) && b.validation_failures.some(f => String(f).startsWith("NONEXISTENT_CITATION")));

  // Separate flag: did live LLM genuinely generate a validated answer (NOT fallback / NOT clarification)?
  const usedLlmSuccessfully =
    b.mode === "llm_generated_grounded" &&
    b.used_deterministic_fallback !== true &&
    b.llm_validated_ok !== false;

  const responseCategory =
    b.response_category ||
    (b.mode === "clarification_required"
      ? "CLARIFICATION_REQUIRED"
      : usedLlmSuccessfully
        ? "LLM_DIRECT"
        : b.used_deterministic_fallback || b.mode === "llm_fallback_deterministic"
          ? "DETERMINISTIC_FALLBACK"
          : "DETERMINISTIC_LLM_OFF");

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
  if (!correctTenant) failures.push(`correctTenant:LEAK(${leakedTokens.join(",")})`);
  if (!correctZone) failures.push("correctZone:MISMATCH");
  if (!hasDeviceName) failures.push("hasDeviceName:MISSING");
  if (!correctMetrics) failures.push(`correctMetrics:${metricsCheck.reason || "MISMATCH"}`);
  if (!groundedExplanation) {
    const reasons = [];
    if (!verdictCheck.ok && verdictCheck.reason) reasons.push(verdictCheck.reason);
    if (missingGrounded.length) reasons.push(`MISSING(${missingGrounded.join(",")})`);
    if (b.auto_irrigation_triggered !== false) reasons.push("AUTO_IRRIGATION_FLAG");
    if (!clarificationOk) reasons.push("MISSING_CLARIFICATION");
    failures.push(`groundedExplanation:${reasons.join("+") || "MISMATCH"}`);
  }
  if (!freshnessAccurate) failures.push(!staleOk ? "freshnessAccurate:MISSING_STALE" : `freshnessAccurate:${tsCheck.reason}`);
  if (!validCitations) failures.push("validCitations:INVALID_OR_MISSING");

  return {
    id: qDef.id,
    tenant: qDef.tenant,
    modeTag,
    question: qDef.question,
    httpStatus: resp?.status ?? null,
    apiMode: b.mode || null,
    responseCategory,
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
 * Separates final answer accuracy from LLM direct success rate over actual LLM calls.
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

  const liveAttemptedCount = liveOllamaResults.filter(r => r.llmAttempted || r.responseCategory === "LLM_DIRECT" || r.responseCategory === "DETERMINISTIC_FALLBACK").length;
  const liveDirectSuccessCount = liveOllamaResults.filter(r => r.usedLlmSuccessfully && r.scores.allPass).length;
  const liveFallbackCount = liveOllamaResults.filter(r => r.usedDeterministicFallback || r.apiMode === "llm_fallback_deterministic").length;
  const liveClarificationCount = liveOllamaResults.filter(r => r.responseCategory === "CLARIFICATION_REQUIRED" || r.apiMode === "clarification_required").length;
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
      if (liveDirectSuccessCount === 0) {
        failureReasons.push("OLLAMA_ZERO_VALIDATED_LLM_ANSWERS");
      }
      if (requireAllLiveOllamaLlmGenerated && liveDirectSuccessCount < liveAttemptedCount) {
        failureReasons.push(`OLLAMA_PARTIAL_FALLBACK:${liveDirectSuccessCount}/${liveAttemptedCount}`);
      }
    }
    if (!restorationStatus || restorationStatus.restoredVerified !== true) {
      failureReasons.push(`RESTORATION_FAILED:${restorationStatus?.failureReason || "NOT_VERIFIED"}`);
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
        finalPassRatePct: llmOffResults.length ? Number((((llmOffResults.length - llmOffFailed.length) / llmOffResults.length) * 100).toFixed(1)) : 0,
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
        llmAttemptedCount: liveAttemptedCount,
        llmDirectSuccessCount: liveDirectSuccessCount,
        llmValidatedSuccessCount: liveDirectSuccessCount,
        llmDirectRateOfAttemptedPct: liveAttemptedCount ? Number(((liveDirectSuccessCount / liveAttemptedCount) * 100).toFixed(1)) : 0,
        fallbackCount: liveFallbackCount,
        clarificationCount: liveClarificationCount,
        failedCount: liveFailedAnswerQuality.length,
        strictAnswerPassCount: liveOllamaResults.length - liveFailedAnswerQuality.length,
        finalPassRatePct: liveOllamaResults.length ? Number((((liveOllamaResults.length - liveFailedAnswerQuality.length) / liveOllamaResults.length) * 100).toFixed(1)) : 0,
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
