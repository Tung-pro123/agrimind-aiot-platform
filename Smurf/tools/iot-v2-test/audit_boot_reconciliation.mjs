#!/usr/bin/env node
/**
 * PR41 (GS09) Read-Only Post-Load Reconciliation Auditor by boot_id, tenant, device, and seq.
 * Strictly READ-ONLY against PostgreSQL (SELECT queries only; zero writes or deletes!).
 *
 * Separates and accounts for:
 *  - nominalExpected (devices * durationSec)
 *  - notSent (nominalExpected - clientAttempted)
 *  - clientConfirmed (HTTP 200/202 confirmed with event_id)
 *  - savedButClientTimedOut (unique IDs persisted in PG beyond clientConfirmed)
 *  - sentNotSeenAtServer (clientAttempted - unique IDs persisted in PG)
 *  - wsDelivered & domObserved (when paired with a soak report JSON)
 *  - Exact 3-table parity across ingest_receipts, telemetry_raw, outbox
 *  - Exact duplicate records & per-device sequence gaps
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const PG_CONTAINER = process.env.V2_PG_CONTAINER || "agrimind_v2_test-postgres-v2-1";

async function psqlJson(sql) {
  const { stdout } = await execFileAsync(
    "docker",
    ["exec", PG_CONTAINER, "psql", "-U", "agrimind_migrator", "-d", "agrimind_v2", "-t", "-A", "-c", sql],
    { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  );
  const trimmed = stdout.trim();
  return trimmed ? JSON.parse(trimmed) : null;
}

export async function auditBootId({ bootId, reportPath = null }) {
  const cleanBoot = String(bootId || "").replace(/[^a-zA-Z0-9._-]/g, "");
  if (!cleanBoot) throw new Error("Missing valid bootId");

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
          'duplicateBizKeys', (SELECT COALESCE(SUM(cnt - 1), 0)::int FROM (SELECT device_id, seq, COUNT(*) AS cnt FROM r GROUP BY device_id, seq HAVING COUNT(*) > 1) t),
          'duplicateEventIds', (SELECT COALESCE(SUM(cnt - 1), 0)::int FROM (SELECT event_id, COUNT(*) AS cnt FROM r GROUP BY event_id HAVING COUNT(*) > 1) t)
        ),
        'telemetry_raw', json_build_object(
          'rows', (SELECT COUNT(*)::int FROM raw),
          'uniqueEventIds', (SELECT COUNT(DISTINCT event_id)::int FROM raw),
          'duplicateBizKeys', (SELECT COALESCE(SUM(cnt - 1), 0)::int FROM (SELECT device_id, seq, COUNT(*) AS cnt FROM raw GROUP BY device_id, seq HAVING COUNT(*) > 1) t),
          'duplicateEventIds', (SELECT COALESCE(SUM(cnt - 1), 0)::int FROM (SELECT event_id, COUNT(*) AS cnt FROM raw GROUP BY event_id HAVING COUNT(*) > 1) t)
        ),
        'outbox', json_build_object(
          'rows', (SELECT COUNT(*)::int FROM ob),
          'uniqueEventIds', (SELECT COUNT(DISTINCT event_id)::int FROM ob),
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

  const pgAudit = await psqlJson(summarySql);

  let clientReconciliation = null;
  if (reportPath) {
    const rep = JSON.parse(fs.readFileSync(reportPath, "utf8"));
    const cfg = rep.config || {};
    const compA = rep.completeness?.tenantA || {};
    const compB = rep.completeness?.tenantB || {};
    const devCount = Number(cfg.devicesTotal || cfg.deviceCount || 0);
    const durReq = Number(cfg.durationSecRequested || cfg.durationSec || 0);
    const durExec = Number(cfg.durationSecExecuted ?? durReq);
    const nominalExpected = devCount * durReq;
    const totalAttempted = Number(compA.nominal ?? compA.nominalExpected ?? 0) + Number(compB.nominal ?? compB.nominalExpected ?? 0);
    const notSent = Math.max(0, nominalExpected - totalAttempted);
    const clientConfirmed = Number(compA.accepted || 0) + Number(compB.accepted || 0);
    const httpFailed = Number(compA.failed || 0) + Number(compB.failed || 0);
    const uniquePersistedInPg = Number(pgAudit?.tables?.ingest_receipts?.uniqueEventIds || 0);
    const savedButClientTimedOut = Math.max(0, uniquePersistedInPg - clientConfirmed);
    const sentNotSeenAtServer = Math.max(0, totalAttempted - uniquePersistedInPg);
    const wsDelivered =
      Number(compA.wsDeliveredUnique ?? compA.wsDelivered ?? 0) +
      Number(compB.wsDeliveredUnique ?? compB.wsDelivered ?? 0) +
      Number(compA.extraInWsCount || 0) +
      Number(compB.extraInWsCount || 0);
    const sessions = Array.isArray(rep.perBrowserSessions) ? rep.perBrowserSessions : [];
    const domObservedTotal = sessions.reduce((acc, s) => acc + Number(s.counts?.domObserved ?? s.dom?.domObserved ?? 0), 0);
    const domCoalescedTotal = sessions.reduce((acc, s) => acc + Number(s.counts?.provenCoalesced ?? s.dom?.provenCoalesced ?? 0), 0);

    clientReconciliation = {
      sourceReport: path.relative(process.cwd(), reportPath).replaceAll("\\", "/"),
      reportBootId: rep.bootId || null,
      bootIdMatches: !rep.bootId || rep.bootId === cleanBoot,
      durationSecRequested: durReq,
      durationSecExecuted: durExec,
      nominalExpected,
      notSent,
      clientAttempted: totalAttempted,
      clientConfirmed,
      httpFailed,
      httpFailuresByStatusA: compA.httpFailuresByStatus || {},
      httpFailuresByStatusB: compB.httpFailuresByStatus || {},
      uniquePersistedInPg,
      savedButClientTimedOut,
      sentNotSeenAtServer,
      wsDelivered,
      browserSessionsCount: sessions.length,
      domObservedTotal,
      domCoalescedTotal,
      accountingEquationCheck: clientConfirmed + savedButClientTimedOut + sentNotSeenAtServer + notSent === nominalExpected,
    };
  }

  return {
    auditedAt: new Date().toISOString(),
    readOnlyMode: true,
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
  const outPath = getArg("--out");
  if (!bootId) {
    console.error("Usage: node audit_boot_reconciliation.mjs --boot-id <id> [--report <json>] [--out <json>]");
    process.exit(2);
  }
  auditBootId({ bootId, reportPath })
    .then(res => {
      if (outPath) {
        fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
        fs.writeFileSync(path.resolve(outPath), JSON.stringify(res, null, 2) + "\n", "utf8");
      }
      console.log(JSON.stringify(res, null, 2));
    })
    .catch(err => {
      console.error("AUDIT_FAILED:", err);
      process.exit(1);
    });
}
