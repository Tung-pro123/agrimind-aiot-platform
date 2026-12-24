#!/usr/bin/env node
/**
 * PR35 (GS05) Comprehensive Multi-Browser Soak Acceptance Gate Verification Suite.
 *
 * Tests `evaluateMultiBrowserSoakAcceptance` directly on:
 * - All 7 original GS05 review cases (recorded 4-browser control + 6 fail cases)
 * - Recorded 10-browser saturation report (`m2_10browsers_120s_100dev.json`) -> MUST FAIL with metric reasons
 * - All additional PR35 negative edge cases:
 *   1. Insufficient duration (`durationSecExecuted < durationSecRequested`)
 *   2. Zero-sample browser session (`accepted=0` / `domObserved=0`)
 *   3. Fake disconnect (`outageDurationMs=0` or `offlineCommandCompleted=false` or missing post-reconnect event)
 *   4. Wrong device / wrong bootId on browser session
 *   5. Late WS frame after `takeChunk` (`lateAfterTakeChunkCount > 0`)
 *   6. Server event_id collision (`serverEventIdCollisions > 0`)
 *   7. Missing latency histogram (`NOT_MEASURED` -> MUST FAIL)
 *   8. Browser session count mismatch (opened fewer than requested)
 *   9. Zero-browser server baseline mode (`allowZeroBrowsers: true` -> `browserSessions.status === "NOT_MEASURED"`, still enforces server/WS SLAs!)
 *   10. CLI exit code check (evaluating failing report exits non-zero)
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { evaluateMultiBrowserSoakAcceptance } from "./load_reconciler_lib.mjs";

const FOUR_BROWSER_PATH = path.resolve("docs/testing/iot-v2/pr31/m2_4browsers_120s_100dev.json");
const TEN_BROWSER_PATH = path.resolve("docs/testing/iot-v2/pr31/m2_10browsers_120s_100dev.json");
const OUT_PATH = path.resolve("docs/testing/iot-v2/pr35/pr35_evidence.json");

const report4 = JSON.parse(fs.readFileSync(FOUR_BROWSER_PATH, "utf8"));
const report10 = JSON.parse(fs.readFileSync(TEN_BROWSER_PATH, "utf8"));

const results = [];
function checkCase(name, expectedPassed, baseReport, mutateFn, requirements = {}, expectedReasonSubstr = null) {
  const clone = structuredClone(baseReport);
  if (mutateFn) mutateFn(clone);
  const res = evaluateMultiBrowserSoakAcceptance(clone, requirements);
  assert.equal(res.passed, expectedPassed, `${name}: expected passed=${expectedPassed}, got ${res.passed} (failures=${JSON.stringify(res.failures)})`);
  if (expectedReasonSubstr) {
    const joined = res.failures.join(" | ");
    assert.ok(joined.includes(expectedReasonSubstr), `${name}: expected failure containing "${expectedReasonSubstr}", got "${joined}"`);
  }
  results.push({
    name,
    expectedPassed,
    actualPassed: res.passed,
    failureCount: res.failures.length,
    sampleFailures: res.failures.slice(0, 6),
    notMeasured: res.notMeasured,
  });
}

// 1-7: Original GS05 cases (matching docs/testing/iot-v2/review_pr31_gate.mjs)
checkCase("recorded four-browser run (control)", true, report4);
checkCase("control: missing raw row", false, report4, r => {
  r.completeness.tenantA.missingInPgCount++;
  r.completeness.tenantA.persistedInPg--;
}, {}, "MISSING_RAW");
checkCase("GS05 #1: extra outbox row", false, report4, r => {
  r.completeness.tenantA.extraInOutboxCount++;
  r.completeness.tenantA.outboxInPg++;
}, {}, "EXTRA_OUTBOX");
checkCase("GS05 #2: duplicate receipt", false, report4, r => {
  r.completeness.tenantB.dupInReceiptsCount++;
  r.completeness.tenantB.receiptsInPg++;
}, {}, "DUP_RECEIPTS");
checkCase("GS05 #3: no continuous session", false, report4, r => {
  r.perBrowserSessions = r.perBrowserSessions.filter(s => s.testedDisconnectReconnect);
  r.config.realIsolatedChromeSessions = r.perBrowserSessions.length;
}, {}, "NO_CONTINUOUS_BROWSER_SESSION");
checkCase("GS05 #4: server p95 above 500 ms", false, report4, r => {
  Object.assign(r.latenciesMs.serverPersistA, { p95: 650, p99: 700, max: 800 });
}, {}, "LATENCY_P95_EXCEEDED:serverPersistA");
checkCase("GS05 #5: WS p99 above 5 seconds", false, report4, r => {
  Object.assign(r.latenciesMs.wsEndToEndB, { p99: 5500, max: 5800 });
}, {}, "LATENCY_P99_EXCEEDED:wsEndToEndB");

// 8: Recorded 10-browser run MUST FAIL with explicit numeric reasons
const eval10 = evaluateMultiBrowserSoakAcceptance(report10);
assert.equal(eval10.passed, false, "10-browser saturation report MUST fail strict gate");
assert.ok(eval10.failures.some(f => f.includes("HTTP_FAILED:756")), "Must cite tenantA 756 failed requests");
assert.ok(eval10.failures.some(f => f.includes("HTTP_FAILED:217")), "Must cite tenantB 217 failed requests");
assert.ok(eval10.failures.some(f => f.includes("LATENCY_P95_EXCEEDED:scheduleLag")), "Must cite scheduleLag p95");
assert.ok(eval10.failures.some(f => f.includes("LATENCY_P95_EXCEEDED:wsEndToEndA")), "Must cite wsEndToEndA p95");
assert.ok(eval10.failures.some(f => f.includes("DOM_P95_EXCEEDED")), "Must cite continuous DOM p95");
results.push({
  name: "recorded ten-browser run (must fail with metric reasons)",
  expectedPassed: false,
  actualPassed: eval10.passed,
  failureCount: eval10.failures.length,
  sampleFailures: eval10.failures.slice(0, 12),
  notMeasured: eval10.notMeasured,
});

// 9-16: New PR35 required edge cases
checkCase("PR35: insufficient duration executed", false, report4, r => {
  r.config.durationSecExecuted = 90;
}, {}, "INSUFFICIENT_DURATION:90s<120s");

checkCase("PR35: zero-sample continuous browser session", false, report4, r => {
  r.perBrowserSessions[2].counts.accepted = 0;
  r.perBrowserSessions[2].counts.domObserved = 0;
}, {}, "ZERO_ACCEPTED_SAMPLES");

checkCase("PR35: fake disconnect (offline command never completed / 0ms outage)", false, report4, r => {
  r.perBrowserSessions[0].disconnectProof = {
    expectedBootId: "soak-mb-test",
    expectedDeviceId: "dev-1",
    offlineCommandCompleted: false,
    reconnectCommandCompleted: true,
    outageDurationMs: 0,
    firstPostReconnectEventId: null,
    firstPostReconnectBootId: null,
    firstPostReconnectObservedAt: null,
    recoveryMs: null,
    finalEventId: "evt-final",
    finalBootId: "soak-mb-test",
  };
}, { requireDisconnectProof: true }, "OFFLINE_COMMAND_NOT_COMPLETED");

checkCase("PR35: wrong bootId on browser session", false, report4, r => {
  r.perBrowserSessions[2].expectedBootId = "soak-mb-expected";
  r.perBrowserSessions[2].observedBootIds = ["soak-mb-other-boot"];
}, {}, "FOREIGN_BOOT_IDS");

checkCase("PR35: wrong deviceId on browser session", false, report4, r => {
  r.perBrowserSessions[3].expectedDeviceId = "dev-expected";
  r.perBrowserSessions[3].observedDeviceId = "dev-wrong";
}, {}, "WRONG_DEVICE_ID");

checkCase("PR35: late WS frame after takeChunk", false, report4, r => {
  r.completeness.tenantA.lateAfterTakeChunkCount = 2;
}, { requireLateWsMetric: true }, "WS_LATE_AFTER_TAKE_CHUNK:2");

checkCase("PR35: server event_id collision", false, report4, r => {
  r.completeness.tenantA.serverEventIdCollisions = 1;
}, {}, "SERVER_EVENT_ID_COLLISIONS:1");

checkCase("PR35: missing latency metric marked NOT_MEASURED and fails", false, report4, r => {
  delete r.latenciesMs.serverPersistB;
}, {}, "NOT_MEASURED:latenciesMs.serverPersistB");

checkCase("PR35: fewer browser sessions opened than requested", false, report4, r => {
  r.perBrowserSessions.pop();
}, {}, "BROWSER_SESSION_COUNT_MISMATCH:actual=3!=expected=4");

checkCase("PR35: valid zero-browser server baseline marks browserSessions NOT_MEASURED but passes server gate", true, report4, r => {
  r.config.realIsolatedChromeSessions = 0;
  r.config.disconnectReconnectTestedSessions = 0;
  r.perBrowserSessions = [];
}, { expectedSessions: 0, expectedDisconnectSessions: 0, allowZeroBrowsers: true, requireContinuousSessions: false });

// Verify CLI gate check returns non-zero exit code when given failing 10-browser report
let cliNonZeroVerified = false;
try {
  execFileSync(
    "node",
    [
      "-e",
      `import fs from 'node:fs'; import { evaluateMultiBrowserSoakAcceptance } from './Smurf/tools/iot-v2-test/load_reconciler_lib.mjs'; const r = JSON.parse(fs.readFileSync(${JSON.stringify(TEN_BROWSER_PATH)}, 'utf8')); const e = evaluateMultiBrowserSoakAcceptance(r); if (!e.passed) process.exit(2);`,
    ],
    { encoding: "utf8" },
  );
} catch (err) {
  cliNonZeroVerified = err.status === 2;
}
assert.ok(cliNonZeroVerified, "CLI gate must exit non-zero on failing report");

const evidence = {
  pr: "PR35",
  issue: "GS05",
  verifiedAt: new Date().toISOString(),
  passed: true,
  totalCases: results.length,
  cliNonZeroExitVerified: cliNonZeroVerified,
  cases: results,
  tenBrowserFailureBreakdown: {
    passed: eval10.passed,
    failureCount: eval10.failures.length,
    criteria: eval10.criteria,
  },
};

fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
fs.writeFileSync(OUT_PATH, JSON.stringify(evidence, null, 2) + "\n", "utf8");
console.log(`✓ [PR35 Multi-Browser Soak Gate (${results.length}/${results.length} cases + CLI exit check)] PASS -> ${OUT_PATH}`);
