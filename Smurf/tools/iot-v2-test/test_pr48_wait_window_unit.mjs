#!/usr/bin/env node
/**
 * PR48 (GS14) Standalone Unit Tests for Strict Per-Question DOM Wait Window & Independent Emitter Ledger.
 */
import assert from "node:assert/strict";
import {
  buildIndependentExpectedDevicesFromLedger,
  evaluateDomWaitWindow,
} from "./test_pr45_concurrent_iot_browser_ai.mjs";

const t0 = 1_700_000_000_000;

// 1. Fast response (120 ms < 5,000 ms) with ticks AFTER response -> MUST report INSUFFICIENT_OBSERVATION_WINDOW, NEVER PASS!
{
  const res = evaluateDomWaitWindow({
    windowStartMs: t0,
    windowEndMs: t0 + 120,
    allTicks: [
      { eventId: "e1", atMs: t0 + 1000, receivedAt: new Date(t0 + 900).toISOString() },
      { eventId: "e2", atMs: t0 + 2000, receivedAt: new Date(t0 + 1900).toISOString() },
    ],
    emittedForProbe: [],
  });
  assert.equal(res.status, "INSUFFICIENT_OBSERVATION_WINDOW");
  assert.equal(res.passed, null, "Fast response MUST NOT claim continuous observation passed");
  assert.equal(res.ticksInWindowCount, 0, "Post-response ticks MUST NOT be counted in wait window");
  assert.equal(res.postWindowTicksIgnored, 2);
}

// 2. Smooth 5.5s wait with 1 Hz ticks strictly inside [t0, t0 + 5500] -> CONTINUOUS_VERIFIED (PASS)!
{
  const emitted = [1, 2, 3, 4].map(i => ({
    eventId: `e${i}`,
    confirmedAtMs: t0 + i * 1000 - 200,
    measuredAt: new Date(t0 + i * 1000 - 250).toISOString(),
  }));
  const ticks = [1, 2, 3, 4, 5].map(i => ({
    eventId: `e${i}`,
    atMs: t0 + i * 1000,
    receivedAt: new Date(t0 + i * 1000 - 150).toISOString(),
    coalescedIds: "",
  }));
  const res = evaluateDomWaitWindow({
    windowStartMs: t0,
    windowEndMs: t0 + 5500,
    allTicks: ticks,
    emittedForProbe: emitted,
  });
  assert.equal(res.status, "CONTINUOUS_VERIFIED");
  assert.equal(res.passed, true);
  assert.equal(res.ticksInWindowCount, 5);
  assert.equal(res.maxInterTickGapMs, 1000);
  assert.equal(res.directObservedCount, 4);
  assert.equal(res.missingCount, 0);
}

// 3. Frozen DOM during 5.5s wait, then 1 tick at the VERY LAST second (5.1s) -> MUST FAIL (DOM_FROZEN_DURING_WAIT)!
{
  const emitted = [1, 2, 3, 4].map(i => ({
    eventId: `e${i}`,
    confirmedAtMs: t0 + i * 1000 - 200,
    measuredAt: new Date(t0 + i * 1000 - 250).toISOString(),
  }));
  const ticks = [
    { eventId: "e5", atMs: t0 + 5100, receivedAt: new Date(t0 + 5000).toISOString(), coalescedIds: "" },
  ];
  const res = evaluateDomWaitWindow({
    windowStartMs: t0,
    windowEndMs: t0 + 5500,
    allTicks: ticks,
    emittedForProbe: emitted,
  });
  assert.equal(res.status, "FROZEN_OR_DEGRADED");
  assert.equal(res.passed, false, "Frozen DOM with 1 tick at final second MUST FAIL");
  assert.equal(res.maxInterTickGapMs, 5100);
  assert.ok(res.failureReasons.some(r => r.startsWith("DOM_FROZEN_DURING_WAIT")));
  assert.ok(res.failureReasons.some(r => r.startsWith("DOM_TOO_FEW_TICKS_DURING_WAIT")));
}

// 4. Independent emitter ledger lookup ignores future samples after askCompletedAtMs
{
  const ledger = [
    { tenant: "A", deviceId: "d1", eventId: "e-old", measuredAt: "2026-12-25T08:00:00Z", moisture: 30, confirmedAtMs: t0 - 2000 },
    { tenant: "A", deviceId: "d1", eventId: "e-cur", measuredAt: "2026-12-25T08:01:00Z", moisture: 30, confirmedAtMs: t0 + 500 },
    { tenant: "A", deviceId: "d1", eventId: "e-future", measuredAt: "2026-12-25T08:05:00Z", moisture: 30, confirmedAtMs: t0 + 9000 },
  ];
  const exp = buildIndependentExpectedDevicesFromLedger({
    emittedSamples: ledger,
    tenantLabel: "A",
    zoneName: "Khu A",
    farmName: "Vườn Demo",
    primaryDeviceId: "d1",
    primaryDisplayCode: "Độ ẩm 01",
    soilRange: [45, 65],
    askSentAtMs: t0,
    askCompletedAtMs: t0 + 1000,
  });
  assert.equal(exp.devices.length, 1);
  assert.equal(exp.devices[0].event_id, "e-cur");
  assert.equal(exp.devices[0].event_time, "2026-12-25T08:01:00Z");
}

console.log("PR48_WAIT_WINDOW_UNIT_TESTS=PASS (fast insufficient, smooth 5.5s, final-second freeze fail, independent ledger verified)");
