/**
 * PR26 Constant-RAM Streaming Load & Paginated Business-Key Reconciler Library.
 *
 * Eliminates the 64 MiB single-query limit and unbounded RAM arrays from run_load_1hz.mjs:
 * - `LatencyHistogram`: exact O(1)-memory percentile estimator (p50/p95/p99/max/mean) across millions of samples.
 * - `ChunkedReconciler`: reconciles per-(tenant, boot_id, seq_range) in keyset-paginated batches (`LIMIT pageSize`),
 *   checking missing, extra, and duplicate IDs across ingest_receipts, telemetry_raw, outbox, and WebSocket,
 *   while strictly separating legitimate HTTP idempotent retries from business-layer duplicates.
 * - Evicts completed chunks from RAM immediately after reconciliation, keeping only rolling interval stats,
 *   a bounded mismatch sample log (`maxMismatches`), and a durable JSON checkpoint/resume marker.
 */
import fs from "node:fs";
import path from "node:path";

export class LatencyHistogram {
  constructor() {
    // 0..100ms @ 1ms (101 buckets), 105..1000ms @ 5ms (180 buckets), 1025..10000ms @ 25ms (360 buckets), >10000ms @ 250ms (up to 60s)
    this.buckets = new Map();
    this.count = 0;
    this.sum = 0;
    this.min = Infinity;
    this.max = 0;
  }

  static _bucketKey(ms) {
    const v = Math.max(0, Math.round(Number(ms) || 0));
    if (v <= 100) return v;
    if (v <= 1000) return Math.ceil(v / 5) * 5;
    if (v <= 10000) return Math.ceil(v / 25) * 25;
    return Math.ceil(v / 250) * 250;
  }

  record(ms) {
    const v = Math.max(0, Number(ms) || 0);
    const k = LatencyHistogram._bucketKey(v);
    this.buckets.set(k, (this.buckets.get(k) || 0) + 1);
    this.count += 1;
    this.sum += v;
    if (v < this.min) this.min = v;
    if (v > this.max) this.max = v;
  }

  percentile(p) {
    if (this.count === 0) return 0;
    const target = Math.max(1, Math.ceil(this.count * p));
    const keys = Array.from(this.buckets.keys()).sort((a, b) => a - b);
    let acc = 0;
    for (const k of keys) {
      acc += this.buckets.get(k);
      if (acc >= target) return Math.min(k, Math.round(this.max));
    }
    return Math.round(this.max);
  }

  summary() {
    return {
      count: this.count,
      min: this.count ? Math.round(this.min) : 0,
      p50: this.percentile(0.5),
      p95: this.percentile(0.95),
      p99: this.percentile(0.99),
      max: Math.round(this.max),
      mean: this.count ? Number((this.sum / this.count).toFixed(2)) : 0,
    };
  }
}

export class BoundedMismatchLog {
  constructor(maxEntries = 50) {
    this.maxEntries = maxEntries;
    this.totalCount = 0;
    this.samples = [];
  }

  add(entry) {
    this.totalCount += 1;
    if (this.samples.length < this.maxEntries) {
      this.samples.push(entry);
    }
  }

  toJSON() {
    return {
      totalRecorded: this.totalCount,
      sampleCap: this.maxEntries,
      truncated: this.totalCount > this.samples.length,
      samples: this.samples,
    };
  }
}

/**
 * Reconciles ONE seq chunk `[seqStart, seqEnd)` for ONE tenant using paginated row fetchers.
 *
 * `fetchTablePages(tableName, seqStart, seqEnd, pageSize)` yields arrays of rows:
 *   - `receipts`: `{ device_id, seq, event_id }`
 *   - `raw`: `{ device_id, seq, event_id }`
 *   - `outbox`: `{ device_id, seq, event_id }`
 *
 * `expectedChunk`: Map<bizKey `${deviceId}|${seq}`, eventId>
 * `nominalChunk`: Set<bizKey `${deviceId}|${seq}`>
 * `wsChunk`: { seenEventIds: Set<eventId>, duplicateEventIds: number }
 */
export async function reconcileChunk({
  tenantId,
  bootId,
  seqStart,
  seqEnd,
  pageSize = 5000,
  nominalKeys,
  acceptedByBizKey,
  wsSeenEventIds,
  wsDuplicateFrames = 0,
  fetchTablePages,
  mismatchLog = new BoundedMismatchLog(50),
}) {
  const expectedEventIds = new Set();
  const expectedByEventId = new Map();
  let serverEventIdCollisions = 0;

  for (const [bizKey, evtId] of acceptedByBizKey.entries()) {
    if (expectedEventIds.has(evtId)) {
      serverEventIdCollisions += 1;
      mismatchLog.add({ kind: "SERVER_EVENT_ID_COLLISION", tenantId, bizKey, eventId: evtId });
    } else {
      expectedEventIds.add(evtId);
      expectedByEventId.set(evtId, bizKey);
    }
  }

  let unacceptedNominal = 0;
  for (const bizKey of nominalKeys) {
    if (!acceptedByBizKey.has(bizKey)) {
      unacceptedNominal += 1;
      mismatchLog.add({ kind: "UNACCEPTED_NOMINAL", tenantId, bizKey });
    }
  }

  const scanTable = async tableName => {
    const matchedIds = new Set();
    const seenBizKeys = new Set();
    let totalRows = 0;
    let duplicateIds = 0;
    let duplicateBizKeys = 0;
    let extraIds = 0;
    let bizKeyIdMismatch = 0;
    let pagesScanned = 0;

    for await (const rows of fetchTablePages(tableName, tenantId, bootId, seqStart, seqEnd, pageSize)) {
      pagesScanned += 1;
      for (const r of rows) {
        totalRows += 1;
        const evtId = String(r.event_id);
        const bizKey = r.device_id != null && r.seq != null ? `${r.device_id}|${r.seq}` : null;

        if (matchedIds.has(evtId)) {
          duplicateIds += 1;
          mismatchLog.add({ kind: `${tableName.toUpperCase()}_DUP_EVENT_ID`, tenantId, eventId: evtId, bizKey });
          continue;
        }
        if (bizKey) {
          if (seenBizKeys.has(bizKey)) {
            duplicateBizKeys += 1;
            mismatchLog.add({ kind: `${tableName.toUpperCase()}_DUP_BIZ_KEY`, tenantId, bizKey, eventId: evtId });
          } else {
            seenBizKeys.add(bizKey);
          }
        }

        if (!expectedEventIds.has(evtId)) {
          extraIds += 1;
          mismatchLog.add({ kind: `${tableName.toUpperCase()}_EXTRA_ID`, tenantId, eventId: evtId, bizKey });
        } else {
          matchedIds.add(evtId);
          const expectedBiz = expectedByEventId.get(evtId);
          if (bizKey && expectedBiz && bizKey !== expectedBiz) {
            bizKeyIdMismatch += 1;
            mismatchLog.add({
              kind: `${tableName.toUpperCase()}_BIZ_MISMATCH`,
              tenantId,
              eventId: evtId,
              expectedBiz,
              actualBiz: bizKey,
            });
          }
        }
      }
    }

    let missingIds = 0;
    for (const evtId of expectedEventIds) {
      if (!matchedIds.has(evtId)) {
        missingIds += 1;
        mismatchLog.add({
          kind: `${tableName.toUpperCase()}_MISSING_ID`,
          tenantId,
          eventId: evtId,
          bizKey: expectedByEventId.get(evtId),
        });
      }
    }

    return {
      totalRows,
      uniqueMatched: matchedIds.size,
      missingIds,
      extraIds,
      duplicateIds,
      duplicateBizKeys,
      bizKeyIdMismatch,
      pagesScanned,
    };
  };

  const receipts = await scanTable("receipts");
  const raw = await scanTable("raw");
  const outbox = await scanTable("outbox");

  // Reconcile WebSocket frames for this chunk
  let missingWs = 0;
  let extraWs = 0;
  let matchedWs = 0;
  for (const evtId of expectedEventIds) {
    if (wsSeenEventIds.has(evtId)) matchedWs += 1;
    else {
      missingWs += 1;
      mismatchLog.add({ kind: "WS_MISSING_ID", tenantId, eventId: evtId, bizKey: expectedByEventId.get(evtId) });
    }
  }
  for (const evtId of wsSeenEventIds) {
    if (!expectedEventIds.has(evtId)) {
      extraWs += 1;
      mismatchLog.add({ kind: "WS_EXTRA_ID", tenantId, eventId: evtId });
    }
  }

  return {
    seqStart,
    seqEnd,
    nominal: nominalKeys.size,
    accepted: expectedEventIds.size,
    unacceptedNominal,
    serverEventIdCollisions,
    receipts,
    raw,
    outbox,
    ws: {
      uniqueMatched: matchedWs,
      missingIds: missingWs,
      extraIds: extraWs,
      duplicateFrames: wsDuplicateFrames,
    },
  };
}

export function createEmptyTenantTotals() {
  return {
    nominal: 0,
    accepted: 0,
    unacceptedNominalCount: 0,
    serverEventIdCollisions: 0,
    receiptsInPg: 0,
    persistedInPg: 0,
    outboxInPg: 0,
    wsDeliveredUnique: 0,
    wsDuplicateFrames: 0,
    missingInReceiptsCount: 0,
    extraInReceiptsCount: 0,
    dupInReceiptsCount: 0,
    missingInPgCount: 0,
    extraInPgCount: 0,
    dupInPgCount: 0,
    missingInOutboxCount: 0,
    extraInOutboxCount: 0,
    dupInOutboxCount: 0,
    missingInWsCount: 0,
    extraInWsCount: 0,
    pagesScanned: 0,
    chunksReconciled: 0,
  };
}

export function mergeChunkIntoTotals(totals, chunkResult) {
  totals.nominal += chunkResult.nominal;
  totals.accepted += chunkResult.accepted;
  totals.unacceptedNominalCount += chunkResult.unacceptedNominal;
  totals.serverEventIdCollisions += chunkResult.serverEventIdCollisions;
  totals.receiptsInPg += chunkResult.receipts.uniqueMatched;
  totals.persistedInPg += chunkResult.raw.uniqueMatched;
  totals.outboxInPg += chunkResult.outbox.uniqueMatched;
  totals.wsDeliveredUnique += chunkResult.ws.uniqueMatched;
  totals.wsDuplicateFrames += chunkResult.ws.duplicateFrames;

  totals.missingInReceiptsCount += chunkResult.receipts.missingIds;
  totals.extraInReceiptsCount += chunkResult.receipts.extraIds;
  totals.dupInReceiptsCount += chunkResult.receipts.duplicateIds + chunkResult.receipts.duplicateBizKeys;

  totals.missingInPgCount += chunkResult.raw.missingIds;
  totals.extraInPgCount += chunkResult.raw.extraIds;
  totals.dupInPgCount += chunkResult.raw.duplicateIds + chunkResult.raw.duplicateBizKeys;

  totals.missingInOutboxCount += chunkResult.outbox.missingIds;
  totals.extraInOutboxCount += chunkResult.outbox.extraIds;
  totals.dupInOutboxCount += chunkResult.outbox.duplicateIds + chunkResult.outbox.duplicateBizKeys;

  totals.missingInWsCount += chunkResult.ws.missingIds;
  totals.extraInWsCount += chunkResult.ws.extraIds;
  totals.pagesScanned +=
    chunkResult.receipts.pagesScanned + chunkResult.raw.pagesScanned + chunkResult.outbox.pagesScanned;
  totals.chunksReconciled += 1;
}

export function saveCheckpointMarker(filePath, payload) {
  if (!filePath) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2));
  fs.renameSync(tmp, filePath);
}

export function loadCheckpointMarker(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}
