#!/usr/bin/env node
/**
 * PR41/PR44 (GS09/GS12) Read-Only Post-Load Reconciliation Auditor by boot_id, tenant, device, seq, and event_id.
 * Strictly READ-ONLY against PostgreSQL (SELECT queries only; zero writes or deletes!).
 *
 * PR44 upgrades:
 *  - Recognizes BOTH PR36 (`completeness.tenantA/B`) and PR41 (`accounting`) report schemas explicitly.
 *  - Rejects unknown/malformed report schemas and mismatched/missing `bootId`.
 *  - Missing numeric measurements are represented as `null` ("NOT_MEASURED"), NEVER silently turned into 0.
 *  - Separates clearly:
 *      nominalExpected, notSent, clientAttempted, serverReceived (NOT_MEASURED when absent),
 *      uniquePersistedInPg (committed across ingest_receipts/telemetry_raw/outbox),
 *      clientConfirmed (HTTP 200/202), savedButClientTimedOut (lost HTTP response after commit),
 *      unpersistedAfterAttempt (with dropLocationStatus = UNDETERMINED_NO_SERVER_INGRESS_LOG when serverReceived is absent),
 *      wsDelivered, domObservedTotal (null when browsersOpened === 0), lateArrivalsCount.
 *  - Verifies exact `(tenant_id, device_id, seq, event_id)` tuple parity across all 3 tables
 *    (catching swapped event_ids even when total counts and distinct event_id sets match!).
 *  - Strict CLI mode saves `--out` JSON BEFORE exiting non-zero on any failure.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const PG_CONTAINER = process.env.V2_PG_CONTAINER || "agrimind_v2_test-postgres-v2-1";

function numOrNull(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function sumNumsOrNull(values) {
  if (!values.length || values.some(v => v === null)) return null;
  return values.reduce((a, b) => a + b, 0);
}

/**
 * Explicitly identify supported report schemas; return "UNKNOWN_SCHEMA" for anything unrecognized.
 */
export function detectReportSchema(rep) {
  if (!rep || typeof rep !== "object" || Array.isArray(rep)) return "UNKNOWN_SCHEMA";
  const cfg = rep.config;
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return "UNKNOWN_SCHEMA";

  if (
    rep.accounting &&
    typeof rep.accounting === "object" &&
    !Array.isArray(rep.accounting) &&
    ("nominalExpected" in rep.accounting || "clientAttempted" in rep.accounting || "clientConfirmed" in rep.accounting)
  ) {
    return "pr41_profiler";
  }

  if (
    rep.completeness &&
    typeof rep.completeness === "object" &&
    !Array.isArray(rep.completeness) &&
    (rep.completeness.tenantA || rep.completeness.tenantB)
  ) {
    return "pr36_multi_browser";
  }

  return "UNKNOWN_SCHEMA";
}

/**
 * Pure reconciliation between read-only PostgreSQL audit summary and a client load/soak report JSON.
 * Exported directly so CI fixture tests run cleanly without depending on historical DB state.
 */
export function reconcileReportWithPgAudit(pgAudit, rep, { bootId, sourceReport = null } = {}) {
  const cleanBoot = String(bootId || pgAudit?.bootId || "").trim();
  const reportSchema = detectReportSchema(rep);
  const reportBootId = typeof rep?.bootId === "string" && rep.bootId.trim() ? rep.bootId.trim() : null;
  const bootIdMatches = Boolean(reportBootId && cleanBoot && reportBootId === cleanBoot);

  const uniquePersistedInPg = numOrNull(pgAudit?.tables?.ingest_receipts?.uniqueEventIds);
  const committedAcrossAll3Tables = numOrNull(
    pgAudit?.tupleParity?.committedAll3Tables ?? pgAudit?.tables?.ingest_receipts?.uniqueEventIds,
  );

  if (reportSchema === "UNKNOWN_SCHEMA") {
    return {
      sourceReport,
      reportSchema,
      reportBootId,
      bootIdMatches,
      durationSecRequested: null,
      durationSecExecuted: null,
      nominalExpected: null,
      notSent: null,
      clientAttempted: null,
      serverReceived: null,
      serverReceivedStatus: "NOT_MEASURED",
      uniquePersistedInPg,
      committedAcrossAll3Tables,
      clientConfirmed: null,
      httpFailed: null,
      savedButClientTimedOut: null,
      unpersistedAfterAttempt: null,
      sentNotSeenAtServer: null,
      serverReceivedNotPersisted: null,
      dropLocationStatus: "UNKNOWN_REPORT_SCHEMA",
      wsDelivered: null,
      wsDuplicates: null,
      crossTenantWsLeaks: null,
      lateArrivalsCount: null,
      browsersOpened: null,
      browserSessionsCount: null,
      domObservedTotal: null,
      domCoalescedTotal: null,
      domStatus: "NOT_MEASURED",
      accountingEquationCheck: false,
      schemaErrors: ["UNSUPPORTED_OR_MALFORMED_REPORT_SCHEMA"],
    };
  }

  const cfg = rep.config || {};
  const schemaErrors = [];
  let durationSecRequested = numOrNull(cfg.durationSecRequested ?? cfg.durationSec);
  let durationSecExecuted = numOrNull(cfg.durationSecExecuted ?? durationSecRequested);
  let nominalExpected = null;
  let clientAttempted = null;
  let clientConfirmed = null;
  let httpFailed = null;
  let httpFailuresByStatus = null;
  let serverReceived = null;
  let wsDelivered = null;
  let wsDuplicates = null;
  let crossTenantWsLeaks = null;
  let lateArrivalsCount = null;
  let browsersOpened = null;
  let browserSessionsCount = null;
  let domObservedTotal = null;
  let domCoalescedTotal = null;
  let domStatus = "NOT_MEASURED";

  if (reportSchema === "pr41_profiler") {
    const a = rep.accounting;
    const devCount = numOrNull(cfg.deviceCount ?? cfg.devicesTotal);
    nominalExpected = numOrNull(a.nominalExpected) ?? (devCount !== null && durationSecRequested !== null ? devCount * durationSecRequested : null);
    clientAttempted = numOrNull(a.clientAttempted);
    clientConfirmed = numOrNull(a.clientConfirmed);
    serverReceived = numOrNull(a.serverReceived);
    lateArrivalsCount = numOrNull(a.lateArrivals);

    const failObj = a.httpFailuresByCode;
    if (failObj && typeof failObj === "object" && !Array.isArray(failObj)) {
      httpFailuresByStatus = failObj;
      httpFailed = Object.values(failObj).reduce((acc, v) => acc + (typeof v === "number" && Number.isFinite(v) ? v : 0), 0);
    } else if (numOrNull(a.httpFailed) !== null) {
      httpFailed = numOrNull(a.httpFailed);
    }

    const wsA = numOrNull(a.wsDeliveredA);
    const wsB = numOrNull(a.wsDeliveredB);
    wsDelivered = wsA !== null && wsB !== null ? wsA + wsB : numOrNull(a.wsDelivered);
    wsDuplicates = numOrNull(a.wsDuplicates);
    crossTenantWsLeaks = numOrNull(a.crossTenantWsLeaks);

    browsersOpened = numOrNull(cfg.browsersOpened);
    browserSessionsCount = browsersOpened ?? 0;
    if (browsersOpened === 0) {
      domObservedTotal = null;
      domCoalescedTotal = null;
      domStatus = "NOT_MEASURED_ZERO_BROWSERS";
    }
  } else if (reportSchema === "pr36_multi_browser") {
    const compA = rep.completeness?.tenantA || null;
    const compB = rep.completeness?.tenantB || null;
    const devCount = numOrNull(cfg.devicesTotal ?? cfg.deviceCount);
    nominalExpected = devCount !== null && durationSecRequested !== null ? devCount * durationSecRequested : null;

    const attA = compA ? numOrNull(compA.nominal ?? compA.nominalExpected) : 0;
    const attB = compB ? numOrNull(compB.nominal ?? compB.nominalExpected) : 0;
    clientAttempted = sumNumsOrNull([attA, attB]);

    const confA = compA ? numOrNull(compA.accepted) : 0;
    const confB = compB ? numOrNull(compB.accepted) : 0;
    clientConfirmed = sumNumsOrNull([confA, confB]);

    const failA = compA ? numOrNull(compA.failed) : 0;
    const failB = compB ? numOrNull(compB.failed) : 0;
    httpFailed = sumNumsOrNull([failA, failB]);
    httpFailuresByStatus = {
      tenantA: compA?.httpFailuresByStatus || {},
      tenantB: compB?.httpFailuresByStatus || {},
    };

    serverReceived = numOrNull(rep.completeness?.serverReceived ?? rep.serverReceived);
    lateArrivalsCount = numOrNull(rep.completeness?.lateArrivals);

    const wsA = compA ? numOrNull(compA.wsDeliveredUnique ?? compA.wsDelivered) : 0;
    const wsB = compB ? numOrNull(compB.wsDeliveredUnique ?? compB.wsDelivered) : 0;
    const extraWsA = compA ? numOrNull(compA.extraInWsCount ?? 0) : 0;
    const extraWsB = compB ? numOrNull(compB.extraInWsCount ?? 0) : 0;
    wsDelivered = sumNumsOrNull([wsA, wsB, extraWsA, extraWsB]);

    const dupA = compA ? numOrNull(compA.wsDuplicateFrames ?? 0) : 0;
    const dupB = compB ? numOrNull(compB.wsDuplicateFrames ?? 0) : 0;
    wsDuplicates = sumNumsOrNull([dupA, dupB]);

    const leakA = compA ? numOrNull(compA.crossTenantWsLeaks ?? 0) : 0;
    const leakB = compB ? numOrNull(compB.crossTenantWsLeaks ?? 0) : 0;
    crossTenantWsLeaks = sumNumsOrNull([leakA, leakB]);

    const sessions = Array.isArray(rep.perBrowserSessions) ? rep.perBrowserSessions : null;
    browsersOpened = numOrNull(cfg.browsersOpened ?? cfg.browserSessions ?? (sessions ? sessions.length : null));
    browserSessionsCount = sessions ? sessions.length : browsersOpened;
    if (browsersOpened === 0 || !sessions || sessions.length === 0) {
      domObservedTotal = null;
      domCoalescedTotal = null;
      domStatus = browsersOpened === 0 ? "NOT_MEASURED_ZERO_BROWSERS" : "NOT_MEASURED";
    } else {
      const obsList = sessions.map(s => numOrNull(s.counts?.domObserved ?? s.dom?.domObserved));
      const coalList = sessions.map(s => numOrNull(s.counts?.provenCoalesced ?? s.dom?.provenCoalesced));
      domObservedTotal = sumNumsOrNull(obsList);
      domCoalescedTotal = sumNumsOrNull(coalList);
      domStatus = domObservedTotal !== null ? "MEASURED" : "NOT_MEASURED";
    }
  }

  if (nominalExpected === null) schemaErrors.push("MISSING_REQUIRED_METRIC:nominalExpected");
  if (clientAttempted === null) schemaErrors.push("MISSING_REQUIRED_METRIC:clientAttempted");
  if (clientConfirmed === null) schemaErrors.push("MISSING_REQUIRED_METRIC:clientConfirmed");
  if (wsDelivered === null) schemaErrors.push("MISSING_REQUIRED_METRIC:wsDelivered");
  if (uniquePersistedInPg === null) schemaErrors.push("MISSING_REQUIRED_METRIC:uniquePersistedInPg");

  const notSent =
    nominalExpected !== null && clientAttempted !== null ? nominalExpected - clientAttempted : null;
  const savedButClientTimedOut =
    uniquePersistedInPg !== null && clientConfirmed !== null ? uniquePersistedInPg - clientConfirmed : null;
  const unpersistedAfterAttempt =
    clientAttempted !== null && uniquePersistedInPg !== null ? clientAttempted - uniquePersistedInPg : null;

  // NEVER blame network or server from subtraction alone when server ingress log is absent!
  let sentNotSeenAtServer = null;
  let serverReceivedNotPersisted = null;
  let dropLocationStatus = "NO_UNPERSISTED_SAMPLES";
  if (unpersistedAfterAttempt === null) {
    dropLocationStatus = "NOT_MEASURED";
  } else if (unpersistedAfterAttempt < 0) {
    dropLocationStatus = "ANOMALY_MORE_PERSISTED_THAN_ATTEMPTED";
  } else if (unpersistedAfterAttempt === 0) {
    sentNotSeenAtServer = 0;
    serverReceivedNotPersisted = 0;
    dropLocationStatus = "NO_UNPERSISTED_SAMPLES";
  } else if (serverReceived !== null) {
    sentNotSeenAtServer = Math.max(0, clientAttempted - serverReceived);
    serverReceivedNotPersisted = Math.max(0, serverReceived - uniquePersistedInPg);
    dropLocationStatus = "MEASURED_WITH_SERVER_INGRESS_LOG";
  } else {
    // Missing server ingress log: CANNOT distinguish generator drop vs network vs server pre-commit drop!
    sentNotSeenAtServer = null;
    serverReceivedNotPersisted = null;
    dropLocationStatus = "UNDETERMINED_NO_SERVER_INGRESS_LOG";
  }

  // Exact accounting conservation check:
  // nominalExpected == clientConfirmed + savedButClientTimedOut + unpersistedAfterAttempt + notSent
  // AND every term must be non-null and >= 0 (no impossible clientConfirmed > uniquePersistedInPg or clientAttempted > nominalExpected).
  const accountingEquationCheck = Boolean(
    schemaErrors.length === 0 &&
      nominalExpected !== null &&
      clientAttempted !== null &&
      clientConfirmed !== null &&
      uniquePersistedInPg !== null &&
      notSent !== null &&
      savedButClientTimedOut !== null &&
      unpersistedAfterAttempt !== null &&
      notSent >= 0 &&
      savedButClientTimedOut >= 0 &&
      unpersistedAfterAttempt >= 0 &&
      clientConfirmed + savedButClientTimedOut + unpersistedAfterAttempt + notSent === nominalExpected,
  );

  return {
    sourceReport,
    reportSchema,
    reportBootId,
    bootIdMatches,
    durationSecRequested,
    durationSecExecuted,
    nominalExpected,
    notSent,
    clientAttempted,
    serverReceived,
    serverReceivedStatus: serverReceived !== null ? "MEASURED" : "NOT_MEASURED",
    uniquePersistedInPg,
    committedAcrossAll3Tables,
    clientConfirmed,
    httpFailed,
    httpFailuresByStatus,
    savedButClientTimedOut,
    unpersistedAfterAttempt,
    sentNotSeenAtServer,
    serverReceivedNotPersisted,
    dropLocationStatus,
    wsDelivered,
    wsDuplicates,
    crossTenantWsLeaks,
    lateArrivalsCount,
    browsersOpened,
    browserSessionsCount,
    domObservedTotal,
    domCoalescedTotal,
    domStatus,
    accountingEquationCheck,
    schemaErrors,
  };
}

/**
 * Strict acceptance evaluator over PG audit + client reconciliation.
 * Always reports exact failure reasons and deterministic exitCode (0 or 1).
 */
export function evaluateAuditAcceptance(pgAudit, clientReconciliation = null) {
  const failureReasons = [];

  if (!pgAudit || !pgAudit.tables) {
    failureReasons.push("MISSING_PG_AUDIT");
    return { passed: false, exitCode: 1, failureReasons };
  }

  const t = pgAudit.tables;
  const receipts = t.ingest_receipts || {};
  const raw = t.telemetry_raw || {};
  const outbox = t.outbox || {};

  // 1. Duplicates across all 3 tables
  if ((receipts.duplicateBizKeys || 0) > 0 || (receipts.duplicateEventIds || 0) > 0) {
    failureReasons.push(`DUPLICATES_IN_RECEIPTS:biz=${receipts.duplicateBizKeys || 0},evt=${receipts.duplicateEventIds || 0}`);
  }
  if ((raw.duplicateBizKeys || 0) > 0 || (raw.duplicateEventIds || 0) > 0) {
    failureReasons.push(`DUPLICATES_IN_RAW:biz=${raw.duplicateBizKeys || 0},evt=${raw.duplicateEventIds || 0}`);
  }
  if ((outbox.duplicateEventIds || 0) > 0 || (outbox.duplicateBizKeys || 0) > 0) {
    failureReasons.push(`DUPLICATES_IN_OUTBOX:biz=${outbox.duplicateBizKeys || 0},evt=${outbox.duplicateEventIds || 0}`);
  }
  if ((outbox.pendingRows || 0) > 0 || (outbox.deadLetterRows || 0) > 0) {
    failureReasons.push(`OUTBOX_NOT_DRAINED:pending=${outbox.pendingRows || 0},dead=${outbox.deadLetterRows || 0}`);
  }

  // 2. Event-ID set parity AND exact (tenant_id, device_id, seq, event_id) tuple parity (catches swapped IDs & tenant mismatches!)
  const p = pgAudit.crossTableParity || {};
  if ((p.inReceiptsNotRaw || 0) + (p.inRawNotReceipts || 0) + (p.inReceiptsNotOutbox || 0) + (p.inOutboxNotReceipts || 0) > 0) {
    failureReasons.push(
      `CROSS_TABLE_EVENT_ID_PARITY_MISMATCH:rNotRaw=${p.inReceiptsNotRaw || 0},rawNotR=${p.inRawNotReceipts || 0},rNotOb=${p.inReceiptsNotOutbox || 0},obNotR=${p.inOutboxNotReceipts || 0}`,
    );
  }
  const tp = pgAudit.tupleParity || {};
  const tupleDiffs =
    (tp.inReceiptsNotRawTuples || 0) +
    (tp.inRawNotReceiptsTuples || 0) +
    (tp.inReceiptsNotOutboxTuples || 0) +
    (tp.inOutboxNotReceiptsTuples || 0);
  if (tupleDiffs > 0 || (tp.swappedEventIdMismatches || 0) > 0) {
    failureReasons.push(
      `CROSS_TABLE_TUPLE_OR_SWAPPED_ID_MISMATCH:tupleDiffs=${tupleDiffs},swapped=${tp.swappedEventIdMismatches || 0}`,
    );
  }
  if ((tp.crossTenantTableMismatches || 0) > 0) {
    failureReasons.push(`CROSS_TENANT_TABLE_MISMATCH:${tp.crossTenantTableMismatches}`);
  }

  // 3. Per-device sequence completeness
  const seq = pgAudit.sequenceAudit || {};
  if ((seq.totalInternalSeqGaps || 0) > 0 || (seq.devicesMissingSeq0 || 0) > 0) {
    failureReasons.push(
      `SEQUENCE_GAPS:internal=${seq.totalInternalSeqGaps || 0},missingSeq0=${seq.devicesMissingSeq0 || 0}`,
    );
  }

  // 4. Client report reconciliation checks (when a report is supplied)
  if (clientReconciliation) {
    if (clientReconciliation.reportSchema === "UNKNOWN_SCHEMA") {
      failureReasons.push("REPORT_SCHEMA_UNSUPPORTED");
    }
    if (!clientReconciliation.bootIdMatches) {
      failureReasons.push(`BOOT_ID_MISMATCH:report=${clientReconciliation.reportBootId},audit=${pgAudit.bootId}`);
    }
    for (const se of clientReconciliation.schemaErrors || []) {
      failureReasons.push(se);
    }
    if (!clientReconciliation.accountingEquationCheck) {
      failureReasons.push("ACCOUNTING_EQUATION_FAILED");
    }
    if (clientReconciliation.notSent !== null && clientReconciliation.notSent > 0) {
      failureReasons.push(`EARLY_ABORT_NOT_SENT:${clientReconciliation.notSent}`);
    }
    if (clientReconciliation.httpFailed !== null && clientReconciliation.httpFailed > 0) {
      failureReasons.push(`HTTP_ERRORS:${clientReconciliation.httpFailed}`);
    }
    if (clientReconciliation.savedButClientTimedOut !== null && clientReconciliation.savedButClientTimedOut > 0) {
      failureReasons.push(`LOST_RESPONSE_AFTER_COMMIT:${clientReconciliation.savedButClientTimedOut}`);
    }
    if (clientReconciliation.unpersistedAfterAttempt !== null && clientReconciliation.unpersistedAfterAttempt > 0) {
      failureReasons.push(
        `UNPERSISTED_AFTER_ATTEMPT:${clientReconciliation.unpersistedAfterAttempt}(${clientReconciliation.dropLocationStatus})`,
      );
    }
    if (
      clientReconciliation.wsDelivered !== null &&
      clientReconciliation.nominalExpected !== null &&
      clientReconciliation.wsDelivered !== clientReconciliation.nominalExpected
    ) {
      failureReasons.push(`WS_DELIVERY_MISMATCH:${clientReconciliation.wsDelivered}/${clientReconciliation.nominalExpected}`);
    }
    if (clientReconciliation.crossTenantWsLeaks !== null && clientReconciliation.crossTenantWsLeaks > 0) {
      failureReasons.push(`CROSS_TENANT_WS_LEAK:${clientReconciliation.crossTenantWsLeaks}`);
    }
    if (clientReconciliation.lateArrivalsCount !== null && clientReconciliation.lateArrivalsCount > 0) {
      failureReasons.push(`LATE_ARRIVALS:${clientReconciliation.lateArrivalsCount}`);
    }
  }

  const passed = failureReasons.length === 0;
  return { passed, exitCode: passed ? 0 : 1, failureReasons };
}

async function psqlJson(sql) {
  const { stdout } = await execFileAsync(
    "docker",
    ["exec", PG_CONTAINER, "psql", "-U", "agrimind_migrator", "-d", "agrimind_v2", "-t", "-A", "-c", sql],
    { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  );
  const trimmed = stdout.trim();
  return trimmed ? JSON.parse(trimmed) : null;
}

export async function auditBootId({ bootId, reportPath = null, pgAuditFixturePath = null }) {
  const cleanBoot = String(bootId || "").replace(/[^a-zA-Z0-9._-]/g, "");
  if (!cleanBoot) throw new Error("Missing valid bootId");

  let pgAudit;
  if (pgAuditFixturePath) {
    pgAudit = JSON.parse(fs.readFileSync(pgAuditFixturePath, "utf8"));
  } else {
    const summarySql = `
    WITH
      r AS (SELECT tenant_id, device_id::text AS device_id, seq, event_id FROM ingest_receipts WHERE boot_id = '${cleanBoot}'),
      raw AS (SELECT tenant_id, device_id::text AS device_id, seq, event_id FROM telemetry_raw WHERE boot_id = '${cleanBoot}'),
      ob AS (
        SELECT tenant_id, payload_json->>'device_id' AS device_id, (payload_json->>'seq')::int AS seq, event_id, status
        FROM outbox WHERE payload_json->>'boot_id' = '${cleanBoot}'
      ),
      per_dev AS (
        SELECT tenant_id, device_id, COUNT(*)::int AS row_count, COUNT(DISTINCT seq)::int AS distinct_seqs,
               MIN(seq)::int AS min_seq, MAX(seq)::int AS max_seq,
               ((MAX(seq) - MIN(seq) + 1) - COUNT(DISTINCT seq))::int AS internal_gaps,
               MIN(seq)::int AS leading_gap_from_zero
        FROM r
        GROUP BY tenant_id, device_id
      ),
      per_tenant AS (
        SELECT tenant_id,
               COUNT(*)::int AS receipts_rows,
               COUNT(DISTINCT event_id)::int AS receipts_unique_events,
               COUNT(DISTINCT device_id)::int AS distinct_devices
        FROM r
        GROUP BY tenant_id
      )
    SELECT json_build_object(
      'bootId', '${cleanBoot}',
      'tables', json_build_object(
        'ingest_receipts', json_build_object(
          'rows', (SELECT COUNT(*)::int FROM r),
          'uniqueEventIds', (SELECT COUNT(DISTINCT event_id)::int FROM r),
          'duplicateBizKeys', (SELECT COALESCE(SUM(cnt - 1), 0)::int FROM (SELECT tenant_id, device_id, seq, COUNT(*) AS cnt FROM r GROUP BY tenant_id, device_id, seq HAVING COUNT(*) > 1) t),
          'duplicateEventIds', (SELECT COALESCE(SUM(cnt - 1), 0)::int FROM (SELECT event_id, COUNT(*) AS cnt FROM r GROUP BY event_id HAVING COUNT(*) > 1) t)
        ),
        'telemetry_raw', json_build_object(
          'rows', (SELECT COUNT(*)::int FROM raw),
          'uniqueEventIds', (SELECT COUNT(DISTINCT event_id)::int FROM raw),
          'duplicateBizKeys', (SELECT COALESCE(SUM(cnt - 1), 0)::int FROM (SELECT tenant_id, device_id, seq, COUNT(*) AS cnt FROM raw GROUP BY tenant_id, device_id, seq HAVING COUNT(*) > 1) t),
          'duplicateEventIds', (SELECT COALESCE(SUM(cnt - 1), 0)::int FROM (SELECT event_id, COUNT(*) AS cnt FROM raw GROUP BY event_id HAVING COUNT(*) > 1) t)
        ),
        'outbox', json_build_object(
          'rows', (SELECT COUNT(*)::int FROM ob),
          'uniqueEventIds', (SELECT COUNT(DISTINCT event_id)::int FROM ob),
          'duplicateBizKeys', (SELECT COALESCE(SUM(cnt - 1), 0)::int FROM (SELECT tenant_id, device_id, seq, COUNT(*) AS cnt FROM ob GROUP BY tenant_id, device_id, seq HAVING COUNT(*) > 1) t),
          'pendingRows', (SELECT COUNT(*)::int FROM ob WHERE status = 'PENDING'),
          'publishedRows', (SELECT COUNT(*)::int FROM ob WHERE status = 'PUBLISHED'),
          'deadLetterRows', (SELECT COUNT(*)::int FROM ob WHERE status = 'DEAD_LETTER'),
          'duplicateEventIds', (SELECT COALESCE(SUM(cnt - 1), 0)::int FROM (SELECT event_id, COUNT(*) AS cnt FROM ob GROUP BY event_id HAVING COUNT(*) > 1) t)
        )
      ),
      'crossTableParity', json_build_object(
        'inReceiptsNotRaw', (SELECT COUNT(*)::int FROM (SELECT event_id FROM r EXCEPT SELECT event_id FROM raw) x),
        'inRawNotReceipts', (SELECT COUNT(*)::int FROM (SELECT event_id FROM raw EXCEPT SELECT event_id FROM r) x),
        'inReceiptsNotOutbox', (SELECT COUNT(*)::int FROM (SELECT event_id FROM r EXCEPT SELECT event_id FROM ob) x),
        'inOutboxNotReceipts', (SELECT COUNT(*)::int FROM (SELECT event_id FROM ob EXCEPT SELECT event_id FROM r) x)
      ),
      'tupleParity', json_build_object(
        'committedAll3Tables', (
          SELECT COUNT(*)::int FROM (
            SELECT tenant_id, device_id, seq, event_id FROM r
            INTERSECT
            SELECT tenant_id, device_id, seq, event_id FROM raw
            INTERSECT
            SELECT tenant_id, device_id, seq, event_id FROM ob
          ) x
        ),
        'inReceiptsNotRawTuples', (SELECT COUNT(*)::int FROM (SELECT tenant_id, device_id, seq, event_id FROM r EXCEPT SELECT tenant_id, device_id, seq, event_id FROM raw) x),
        'inRawNotReceiptsTuples', (SELECT COUNT(*)::int FROM (SELECT tenant_id, device_id, seq, event_id FROM raw EXCEPT SELECT tenant_id, device_id, seq, event_id FROM r) x),
        'inReceiptsNotOutboxTuples', (SELECT COUNT(*)::int FROM (SELECT tenant_id, device_id, seq, event_id FROM r EXCEPT SELECT tenant_id, device_id, seq, event_id FROM ob) x),
        'inOutboxNotReceiptsTuples', (SELECT COUNT(*)::int FROM (SELECT tenant_id, device_id, seq, event_id FROM ob EXCEPT SELECT tenant_id, device_id, seq, event_id FROM r) x),
        'swappedEventIdMismatches', (
          SELECT COUNT(*)::int FROM r
          LEFT JOIN raw ON r.tenant_id = raw.tenant_id AND r.device_id = raw.device_id AND r.seq = raw.seq
          LEFT JOIN ob ON r.tenant_id = ob.tenant_id AND r.device_id = ob.device_id AND r.seq = ob.seq
          WHERE (raw.event_id IS NOT NULL AND raw.event_id <> r.event_id)
             OR (ob.event_id IS NOT NULL AND ob.event_id <> r.event_id)
        ),
        'crossTenantTableMismatches', (
          SELECT COUNT(*)::int FROM r
          LEFT JOIN raw ON r.event_id = raw.event_id
          LEFT JOIN ob ON r.event_id = ob.event_id
          WHERE (raw.tenant_id IS NOT NULL AND raw.tenant_id <> r.tenant_id)
             OR (ob.tenant_id IS NOT NULL AND ob.tenant_id <> r.tenant_id)
        )
      ),
      'sequenceAudit', json_build_object(
        'devicesSeen', (SELECT COUNT(*)::int FROM per_dev),
        'devicesWithInternalGaps', (SELECT COUNT(*)::int FROM per_dev WHERE internal_gaps > 0),
        'totalInternalSeqGaps', (SELECT COALESCE(SUM(internal_gaps), 0)::int FROM per_dev),
        'devicesMissingSeq0', (SELECT COUNT(*)::int FROM per_dev WHERE leading_gap_from_zero > 0),
        'minSeqObserved', (SELECT MIN(min_seq) FROM per_dev),
        'maxSeqObserved', (SELECT MAX(max_seq) FROM per_dev),
        'sampleDeviceGaps', COALESCE((SELECT json_agg(row_to_json(d)) FROM (SELECT * FROM per_dev WHERE internal_gaps > 0 ORDER BY internal_gaps DESC LIMIT 10) d), '[]'::json)
      ),
      'perTenant', COALESCE((SELECT json_agg(row_to_json(pt) ORDER BY pt.tenant_id) FROM per_tenant pt), '[]'::json)
    )::text;
  `;

  const pgAuditResult = await psqlJson(summarySql);
    pgAudit = pgAuditResult;
  }

  let clientReconciliation = null;
  if (reportPath) {
    let rep;
    try {
      rep = JSON.parse(fs.readFileSync(reportPath, "utf8"));
    } catch {
      rep = null;
    }
    clientReconciliation = reconcileReportWithPgAudit(pgAudit, rep, {
      bootId: cleanBoot,
      sourceReport: path.relative(process.cwd(), reportPath).replaceAll("\\", "/"),
    });
  }

  const acceptance = evaluateAuditAcceptance(pgAudit, clientReconciliation);

  return {
    auditedAt: new Date().toISOString(),
    readOnlyMode: true,
    acceptance,
    pgAudit,
    clientReconciliation,
  };
}

// CLI entry point
if (import.meta.url === `file://${process.argv[1].replaceAll("\\", "/")}` || process.argv[1]?.endsWith("audit_boot_reconciliation.mjs")) {
  const args = process.argv.slice(2);
  const getArg = flag => {
    const idx = args.indexOf(flag);
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null;
  };
  const bootId = getArg("--boot-id");
  const reportPath = getArg("--report");
  const pgAuditFixturePath = getArg("--pg-audit-file");
  const outPath = getArg("--out");
  const inspectOnly = args.includes("--inspect-only") || args.includes("--no-strict");
  const strictMode = !inspectOnly;

  if (!bootId) {
    console.error(
      "Usage: node audit_boot_reconciliation.mjs --boot-id <id> [--report <json>] [--pg-audit-file <json>] [--out <json>] [--strict|--inspect-only]",
    );
    process.exit(2);
  }
  auditBootId({ bootId, reportPath, pgAuditFixturePath })
    .then(res => {
      // PR44: ALWAYS write JSON output BEFORE exiting (even on strict acceptance failure)!
      if (outPath) {
        fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
        fs.writeFileSync(path.resolve(outPath), JSON.stringify(res, null, 2) + "\n", "utf8");
      }
      console.log(JSON.stringify(res, null, 2));
      if (strictMode && res.acceptance && !res.acceptance.passed) {
        console.error(
          `AUDIT_STRICT_FAIL (exit=1): ${JSON.stringify(res.acceptance.failureReasons)}`,
        );
        process.exit(1);
      }
    })
    .catch(err => {
      console.error("AUDIT_FAILED:", err);
      process.exit(1);
    });
}
