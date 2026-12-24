#!/usr/bin/env node
/**
 * PR44 (GS12) Unit Tests for OutboxRelayService Millisecond Precision & Same-ID Lag Comparison.
 * Imports compiled functions from Smurf/services/web-backend/dist/modules/v2/outbox-relay.service.js
 * and verifies real `pg` timestamptz parser behavior for .000, .001, .925, .999 ms.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { parseOutboxCreatedAtMs, summarizeOutboxLagWindow } = require(
  "../../services/web-backend/dist/modules/v2/outbox-relay.service.js",
);
const { types } = require("../../services/web-backend/node_modules/pg");

const pgTimestamptzParser = types.getTypeParser(1184);

// 1. Real pg timestamptz parser + Date objects with .000, .001, .925, .999 ms
for (const frac of ["000", "001", "925", "999"]) {
  const pgStr = `2026-12-24 08:00:00.${frac}+00`;
  const pgDate = pgTimestamptzParser(pgStr);
  assert.ok(pgDate instanceof Date, `pg should parse ${pgStr} to Date`);
  const expectedMs = Date.UTC(2026, 11, 24, 8, 0, 0, Number(frac));
  const parsed = parseOutboxCreatedAtMs(pgDate);
  assert.equal(parsed, expectedMs, `Date .${frac} must preserve exact milliseconds (got ${parsed}, expected ${expectedMs})`);

  // Explicitly demonstrate the old bug we fixed for non-zero ms:
  if (frac !== "000") {
    assert.notEqual(
      Date.parse(pgDate),
      expectedMs,
      `Control check: Date.parse(Date) drops .${frac} ms`,
    );
    assert.equal(expectedMs - Date.parse(pgDate), Number(frac), `Old Date.parse lost exactly ${frac} ms`);
  }
}

// 2. ISO strings WITH explicit timezone (Z, +07:00, -05:00, +00, microseconds)
assert.equal(
  parseOutboxCreatedAtMs("2026-12-24T08:00:00.925Z"),
  Date.UTC(2026, 11, 24, 8, 0, 0, 925),
  "ISO Z with .925",
);
assert.equal(
  parseOutboxCreatedAtMs("2026-12-24T15:00:00.925+07:00"),
  Date.UTC(2026, 11, 24, 8, 0, 0, 925),
  "ISO +07:00 with .925 equals 08:00:00.925Z",
);
assert.equal(
  parseOutboxCreatedAtMs("2026-12-24 08:00:00.925431+00"),
  Date.UTC(2026, 11, 24, 8, 0, 0, 925),
  "PG-format string with microseconds and +00",
);
assert.equal(
  parseOutboxCreatedAtMs("2026-12-24T03:00:00.001-05:00"),
  Date.UTC(2026, 11, 24, 8, 0, 0, 1),
  "ISO -05:00 with .001",
);

// 3. Naive strings WITHOUT timezone & missing/invalid values MUST return null (never Date.now()!)
assert.equal(parseOutboxCreatedAtMs("2026-12-24 08:00:00.925"), null, "Naive PG string without TZ must return null");
assert.equal(parseOutboxCreatedAtMs("2026-12-24T08:00:00"), null, "Naive ISO string without TZ must return null");
assert.equal(parseOutboxCreatedAtMs(""), null, "Empty string must return null");
assert.equal(parseOutboxCreatedAtMs(null), null, "null must return null");
assert.equal(parseOutboxCreatedAtMs(undefined), null, "undefined must return null");
assert.equal(parseOutboxCreatedAtMs(new Date("invalid")), null, "Invalid Date must return null");
assert.equal(parseOutboxCreatedAtMs("not-a-timestamp"), null, "Garbage string must return null");

// 4. Same-ID, same-window comparison between DB mark lag and Node process ack lag
const samples = [
  { id: 101, dbMarkLagMs: 120.4, processAckLagMs: 124.0 },
  { id: 102, dbMarkLagMs: 150.2, processAckLagMs: 155.0 },
  { id: 103, dbMarkLagMs: 170.0, processAckLagMs: 174.5 },
  { id: 104, dbMarkLagMs: 165.0, processAckLagMs: null }, // missing process timestamp excluded from shared set
];
const summary = summarizeOutboxLagWindow(samples);
assert.equal(summary.comparisonWindow.sharedSampleCount, 3);
assert.equal(summary.comparisonWindow.totalWindowRows, 4);
assert.equal(summary.comparisonWindow.minId, 101);
assert.equal(summary.comparisonWindow.maxId, 103);
assert.equal(summary.dbMarkLagMs.samples, 3);
assert.equal(summary.processAckLagMs.samples, 3);
assert.equal(summary.dbMarkLagMs.p50, 150.2);
assert.equal(summary.processAckLagMs.p50, 155);
assert.equal(summary.comparisonWindow.medianDeltaProcessMinusDbMs, 4.5);

console.log("PR44_OUTBOX_DATE_UNIT_TESTS=PASS (pg .000/.001/.925/.999 ms, TZ strings, nulls, same-ID lag window verified)");
