#!/usr/bin/env node
/**
 * PR44 (GS12) Standalone CI Fixture Tests for Post-Load Reconciliation & Strict Exit Codes.
 * Runs 100% independently of PostgreSQL historical state.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  detectReportSchema,
  evaluateAuditAcceptance,
  reconcileReportWithPgAudit,
} from "./audit_boot_reconciliation.mjs";

function makeCleanPgAudit(bootId, count = 12000, overrides = {}) {
  return {
    bootId,
    tables: {
      ingest_receipts: { rows: count, uniqueEventIds: count, duplicateBizKeys: 0, duplicateEventIds: 0 },
      telemetry_raw: { rows: count, uniqueEventIds: count, duplicateBizKeys: 0, duplicateEventIds: 0 },
      outbox: { rows: count, uniqueEventIds: count, duplicateBizKeys: 0, pendingRows: 0, publishedRows: count, deadLetterRows: 0, duplicateEventIds: 0 },
    },
    crossTableParity: { inReceiptsNotRaw: 0, inRawNotReceipts: 0, inReceiptsNotOutbox: 0, inOutboxNotReceipts: 0 },
    tupleParity: {
      committedAll3Tables: count,
      inReceiptsNotRawTuples: 0,
      inRawNotReceiptsTuples: 0,
      inReceiptsNotOutboxTuples: 0,
      inOutboxNotReceiptsTuples: 0,
      swappedEventIdMismatches: 0,
      crossTenantTableMismatches: 0,
    },
    sequenceAudit: { devicesSeen: 100, devicesWithInternalGaps: 0, totalInternalSeqGaps: 0, devicesMissingSeq0: 0, minSeqObserved: 0, maxSeqObserved: 119 },
    perTenant: [
      { tenant_id: "tenant-A", receipts_rows: Math.round(count * 0.8), receipts_unique_events: Math.round(count * 0.8), distinct_devices: 80 },
      { tenant_id: "tenant-B", receipts_rows: count - Math.round(count * 0.8), receipts_unique_events: count - Math.round(count * 0.8), distinct_devices: 20 },
    ],
    ...overrides,
  };
}

function makePr41Report(bootId, accOverrides = {}, cfgOverrides = {}) {
  return {
    pr: "PR41",
    bootId,
    config: {
      deviceCount: 100,
      durationSecRequested: 120,
      durationSecExecuted: 120,
      browsersOpened: 0,
      ...cfgOverrides,
    },
    accounting: {
      nominalExpected: 12000,
      notSent: 0,
      clientAttempted: 12000,
      clientConfirmed: 12000,
      httpFailuresByCode: {},
      uniquePersistedInPg: 12000,
      savedButClientTimedOut: 0,
      wsDeliveredA: 9600,
      wsDeliveredB: 2400,
      wsDuplicates: 0,
      crossTenantWsLeaks: 0,
      ...accOverrides,
    },
  };
}

function makePr36Report(bootId, overrides = {}) {
  return {
    bootId,
    config: { devicesTotal: 100, durationSecRequested: 120, durationSecExecuted: 120, browsersOpened: 10 },
    completeness: {
      tenantA: { nominal: 9600, accepted: 494, failed: 9106, wsDeliveredUnique: 494, extraInWsCount: 724, wsDuplicateFrames: 0, crossTenantWsLeaks: 0 },
      tenantB: { nominal: 2400, accepted: 124, failed: 2276, wsDeliveredUnique: 124, extraInWsCount: 182, wsDuplicateFrames: 0, crossTenantWsLeaks: 0 },
    },
    perBrowserSessions: Array.from({ length: 10 }, (_, i) => ({ sessionIdx: i, dom: { domObserved: 0, provenCoalesced: 0 } })),
    ...overrides,
  };
}

// 1. PR41 schema fixture (12,000 / 12,000, 0 browsers -> domObservedTotal=null, serverReceived=null)
{
  const bootId = "pr41-fixture-ok";
  const pg = makeCleanPgAudit(bootId, 12000);
  const rep = makePr41Report(bootId);
  assert.equal(detectReportSchema(rep), "pr41_profiler");
  const rec = reconcileReportWithPgAudit(pg, rep, { bootId });
  const acc = evaluateAuditAcceptance(pg, rec);
  assert.equal(rec.bootIdMatches, true);
  assert.equal(rec.nominalExpected, 12000);
  assert.equal(rec.clientAttempted, 12000);
  assert.equal(rec.clientConfirmed, 12000);
  assert.equal(rec.notSent, 0);
  assert.equal(rec.savedButClientTimedOut, 0);
  assert.equal(rec.unpersistedAfterAttempt, 0);
  assert.equal(rec.wsDelivered, 12000);
  assert.equal(rec.serverReceived, null, "Unmeasured serverReceived must be null, NOT 0");
  assert.equal(rec.serverReceivedStatus, "NOT_MEASURED");
  assert.equal(rec.domObservedTotal, null, "Zero-browser run must record domObservedTotal=null, NOT 0");
  assert.equal(rec.domStatus, "NOT_MEASURED_ZERO_BROWSERS");
  assert.equal(rec.accountingEquationCheck, true);
  assert.equal(acc.passed, true);
  assert.equal(acc.exitCode, 0);
}

// 2. PR36 historical schema fixture (618 confirmed, 1,524 persisted, 906 savedButClientTimedOut, 10,476 UNDETERMINED drop location!)
{
  const bootId = "soak-mb-fixture-pr36";
  const pg = makeCleanPgAudit(bootId, 1524);
  const rep = makePr36Report(bootId);
  assert.equal(detectReportSchema(rep), "pr36_multi_browser");
  const rec = reconcileReportWithPgAudit(pg, rep, { bootId });
  const acc = evaluateAuditAcceptance(pg, rec);
  assert.equal(rec.clientConfirmed, 618);
  assert.equal(rec.uniquePersistedInPg, 1524);
  assert.equal(rec.savedButClientTimedOut, 906);
  assert.equal(rec.unpersistedAfterAttempt, 10476);
  assert.equal(rec.sentNotSeenAtServer, null, "Cannot blame network/server without server ingress log!");
  assert.equal(rec.dropLocationStatus, "UNDETERMINED_NO_SERVER_INGRESS_LOG");
  assert.equal(rec.accountingEquationCheck, true, "618 + 906 + 10476 + 0 == 12000");
  assert.equal(rec.domObservedTotal, 0);
  assert.equal(rec.domStatus, "MEASURED");
  assert.equal(acc.passed, false);
  assert.equal(acc.exitCode, 1);
  assert.ok(acc.failureReasons.some(r => r.includes("UNDETERMINED_NO_SERVER_INGRESS_LOG")));
}

// 3. Unknown / malformed report schema rejected
{
  const bootId = "boot-unknown";
  const pg = makeCleanPgAudit(bootId, 100);
  const rec = reconcileReportWithPgAudit(pg, { bootId, config: {}, randomField: 123 }, { bootId });
  const acc = evaluateAuditAcceptance(pg, rec);
  assert.equal(rec.reportSchema, "UNKNOWN_SCHEMA");
  assert.equal(rec.accountingEquationCheck, false);
  assert.equal(rec.clientAttempted, null);
  assert.equal(acc.exitCode, 1);
  assert.ok(acc.failureReasons.includes("REPORT_SCHEMA_UNSUPPORTED"));
}

// 4. Mismatched bootId & missing bootId rejected
{
  const pg = makeCleanPgAudit("boot-actual", 12000);
  const recWrong = reconcileReportWithPgAudit(pg, makePr41Report("boot-other"), { bootId: "boot-actual" });
  assert.equal(recWrong.bootIdMatches, false);
  assert.equal(evaluateAuditAcceptance(pg, recWrong).exitCode, 1);

  const repNoBoot = makePr41Report("boot-actual");
  delete repNoBoot.bootId;
  const recMissing = reconcileReportWithPgAudit(pg, repNoBoot, { bootId: "boot-actual" });
  assert.equal(recMissing.bootIdMatches, false, "Missing report bootId MUST NOT match");
  assert.equal(evaluateAuditAcceptance(pg, recMissing).exitCode, 1);
}

// 5. Missing numeric field -> null (never silently 0!) -> strict FAIL
{
  const bootId = "boot-missing-field";
  const pg = makeCleanPgAudit(bootId, 12000);
  const rep = makePr41Report(bootId, { wsDeliveredB: undefined });
  const rec = reconcileReportWithPgAudit(pg, rep, { bootId });
  const acc = evaluateAuditAcceptance(pg, rec);
  assert.equal(rec.wsDelivered, null, "Missing wsDeliveredB must produce null, NOT partial sum or 0");
  assert.equal(rec.accountingEquationCheck, false);
  assert.equal(acc.exitCode, 1);
  assert.ok(acc.failureReasons.includes("MISSING_REQUIRED_METRIC:wsDelivered"));
}

// 6. Duplicate rows in PG
{
  const bootId = "boot-dup";
  const pg = makeCleanPgAudit(bootId, 12000);
  pg.tables.ingest_receipts.duplicateBizKeys = 2;
  const rec = reconcileReportWithPgAudit(pg, makePr41Report(bootId), { bootId });
  const acc = evaluateAuditAcceptance(pg, rec);
  assert.equal(acc.exitCode, 1);
  assert.ok(acc.failureReasons.some(r => r.startsWith("DUPLICATES_IN_RECEIPTS")));
}

// 7. Missing row / sequence gap
{
  const bootId = "boot-gap";
  const pg = makeCleanPgAudit(bootId, 11999);
  pg.sequenceAudit.totalInternalSeqGaps = 1;
  const rec = reconcileReportWithPgAudit(pg, makePr41Report(bootId, { clientConfirmed: 11999, wsDeliveredA: 9599 }), { bootId });
  const acc = evaluateAuditAcceptance(pg, rec);
  assert.equal(acc.exitCode, 1);
  assert.ok(acc.failureReasons.some(r => r.startsWith("SEQUENCE_GAPS")));
}

// 8. SWAPPED event_id between two (device_id, seq) rows with EQUAL total counts AND EQUAL distinct event_id sets!
{
  const bootId = "boot-swapped-id";
  const pg = makeCleanPgAudit(bootId, 12000);
  // Row counts and event_id EXCEPT sets are all 0, ONLY tupleParity catches the swap!
  pg.tupleParity.committedAll3Tables = 11998;
  pg.tupleParity.inReceiptsNotRawTuples = 2;
  pg.tupleParity.inRawNotReceiptsTuples = 2;
  pg.tupleParity.swappedEventIdMismatches = 2;
  const rec = reconcileReportWithPgAudit(pg, makePr41Report(bootId), { bootId });
  const acc = evaluateAuditAcceptance(pg, rec);
  assert.equal(acc.exitCode, 1, "Swapped event_id with equal row counts MUST fail strict audit!");
  assert.ok(acc.failureReasons.some(r => r.startsWith("CROSS_TABLE_TUPLE_OR_SWAPPED_ID_MISMATCH")));
}

// 9. HTTP error, lost response after commit, late arrival, early abort, cross-tenant leak
{
  const bootId = "boot-http-err";
  const pg = makeCleanPgAudit(bootId, 11990);
  const rec = reconcileReportWithPgAudit(
    pg,
    makePr41Report(bootId, { clientConfirmed: 11990, httpFailuresByCode: { HTTP_503: 10 }, wsDeliveredA: 9590 }),
    { bootId },
  );
  const acc = evaluateAuditAcceptance(pg, rec);
  assert.equal(rec.httpFailed, 10);
  assert.equal(acc.exitCode, 1);
  assert.ok(acc.failureReasons.includes("HTTP_ERRORS:10"));
}
{
  const bootId = "boot-lost-resp";
  const pg = makeCleanPgAudit(bootId, 12000);
  const rec = reconcileReportWithPgAudit(
    pg,
    makePr41Report(bootId, { clientConfirmed: 11995, httpFailuresByCode: { NET_TimeoutError: 5 } }),
    { bootId },
  );
  const acc = evaluateAuditAcceptance(pg, rec);
  assert.equal(rec.savedButClientTimedOut, 5);
  assert.equal(rec.accountingEquationCheck, true);
  assert.equal(acc.exitCode, 1);
  assert.ok(acc.failureReasons.includes("LOST_RESPONSE_AFTER_COMMIT:5"));
}
{
  const bootId = "boot-late";
  const pg = makeCleanPgAudit(bootId, 12000);
  const rec = reconcileReportWithPgAudit(pg, makePr41Report(bootId, { lateArrivals: 3 }), { bootId });
  const acc = evaluateAuditAcceptance(pg, rec);
  assert.equal(rec.lateArrivalsCount, 3);
  assert.equal(acc.exitCode, 1);
  assert.ok(acc.failureReasons.includes("LATE_ARRIVALS:3"));
}
{
  const bootId = "boot-early-abort";
  const pg = makeCleanPgAudit(bootId, 6000);
  const rec = reconcileReportWithPgAudit(
    pg,
    makePr41Report(bootId, { clientAttempted: 6000, clientConfirmed: 6000, notSent: 6000, wsDeliveredA: 4800, wsDeliveredB: 1200 }, { durationSecExecuted: 60 }),
    { bootId },
  );
  const acc = evaluateAuditAcceptance(pg, rec);
  assert.equal(rec.notSent, 6000);
  assert.equal(rec.accountingEquationCheck, true);
  assert.equal(acc.exitCode, 1);
  assert.ok(acc.failureReasons.includes("EARLY_ABORT_NOT_SENT:6000"));
}
{
  const bootId = "boot-with-ingress-log";
  const pg = makeCleanPgAudit(bootId, 11900);
  const rec = reconcileReportWithPgAudit(
    pg,
    makePr41Report(bootId, { clientAttempted: 12000, serverReceived: 11950, clientConfirmed: 11900, wsDeliveredA: 9500 }),
    { bootId },
  );
  assert.equal(rec.dropLocationStatus, "MEASURED_WITH_SERVER_INGRESS_LOG");
  assert.equal(rec.sentNotSeenAtServer, 50);
  assert.equal(rec.serverReceivedNotPersisted, 50);
  assert.equal(rec.accountingEquationCheck, true);
}
{
  const bootId = "boot-cross-tenant";
  const pg = makeCleanPgAudit(bootId, 12000);
  pg.tupleParity.crossTenantTableMismatches = 1;
  const rec = reconcileReportWithPgAudit(pg, makePr41Report(bootId, { crossTenantWsLeaks: 1 }), { bootId });
  const acc = evaluateAuditAcceptance(pg, rec);
  assert.equal(acc.exitCode, 1);
  assert.ok(acc.failureReasons.includes("CROSS_TENANT_TABLE_MISMATCH:1"));
  assert.ok(acc.failureReasons.includes("CROSS_TENANT_WS_LEAK:1"));
}

// 10. Offline CLI negative exit-code proof (PR48: ZERO Docker dependency!): saves JSON BEFORE exiting non-zero on unknown schema!
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr44_audit_cli_"));
  const badReportPath = path.join(tmpDir, "bad_report.json");
  const pgFixturePath = path.join(tmpDir, "pg_audit_fixture.json");
  const outJsonPath = path.join(tmpDir, "audit_out.json");
  fs.writeFileSync(badReportPath, JSON.stringify({ hello: "world" }), "utf8");
  fs.writeFileSync(pgFixturePath, JSON.stringify(makeCleanPgAudit("offline-pr44-cli-boot", 100)), "utf8");
  let exitStatus = 0;
  try {
    execFileSync(
      process.execPath,
      [
        path.resolve("Smurf/tools/iot-v2-test/audit_boot_reconciliation.mjs"),
        "--boot-id",
        "offline-pr44-cli-boot",
        "--pg-audit-file",
        pgFixturePath,
        "--report",
        badReportPath,
        "--out",
        outJsonPath,
      ],
      { encoding: "utf8", stdio: "pipe" },
    );
  } catch (err) {
    exitStatus = err.status ?? 1;
  }
  assert.notEqual(exitStatus, 0, "Strict CLI MUST exit non-zero on unknown report schema!");
  assert.ok(fs.existsSync(outJsonPath), "Strict CLI MUST save --out JSON BEFORE exiting non-zero!");
  const saved = JSON.parse(fs.readFileSync(outJsonPath, "utf8"));
  assert.equal(saved.acceptance.passed, false);
  assert.equal(saved.clientReconciliation.reportSchema, "UNKNOWN_SCHEMA");
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log("PR44_AUDIT_FIXTURES_TESTS=PASS (14 fixture matrices + offline strict CLI JSON-before-exit verified)");
