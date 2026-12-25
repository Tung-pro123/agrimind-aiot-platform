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

/**
 * PR29 Chunked WebSocket Telemetry Tracker with strict post-takeChunk late-frame accounting
 * (zero memory leak after chunk close, zero silently dropped late frames).
 */
export class ChunkedWsTracker {
  constructor({ expectedTenant, bootId, chunkSize, mismatchLog = null, onTelemetryEvent = null }) {
    this.expectedTenant = expectedTenant;
    this.bootId = bootId;
    this.chunkSize = chunkSize;
    this.mismatchLog = mismatchLog;
    this.onTelemetryEvent = onTelemetryEvent;

    this.chunkSeen = new Map(); // chunkIdx -> Set<event_id>
    this.chunkDups = new Map(); // chunkIdx -> count
    this.closedChunks = new Set(); // evicted chunk indices
    this.latencyHist = new LatencyHistogram();
    this.alertArrivals = [];
    this.crossTenantLeaks = 0;
    this.lateAfterTakeChunkCount = 0;
    this.lateAfterTakeChunkSamples = [];
  }

  handleMessage(msg, nowMs = Date.now()) {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "TELEMETRY_V2") {
      if (msg.tenant_id !== this.expectedTenant) {
        this.crossTenantLeaks += 1;
        return;
      }
      const d = msg.data;
      if (d?.boot_id === this.bootId && d?.event_id && Number.isInteger(d?.seq)) {
        const cIdx = Math.floor(d.seq / this.chunkSize);
        if (d.received_at) {
          this.latencyHist.record(Math.max(0, nowMs - Date.parse(d.received_at)));
        }
        if (this.onTelemetryEvent) {
          this.onTelemetryEvent({
            eventId: String(d.event_id),
            deviceId: String(d.device_id || ""),
            bootId: String(d.boot_id),
            seq: Number(d.seq),
            receivedAtMs: d.received_at ? Date.parse(d.received_at) : null,
            wsServerEmittedAtMs: typeof msg.timestamp === "number" ? msg.timestamp : null,
            arrivedAtMs: nowMs,
          });
        }
        if (this.closedChunks.has(cIdx)) {
          this.lateAfterTakeChunkCount += 1;
          const sample = {
            eventId: String(d.event_id),
            deviceId: String(d.device_id || ""),
            seq: Number(d.seq),
            chunkIdx: cIdx,
            arrivedAtMs: nowMs,
          };
          if (this.lateAfterTakeChunkSamples.length < 50) {
            this.lateAfterTakeChunkSamples.push(sample);
          }
          if (this.mismatchLog) {
            this.mismatchLog.add({
              kind: "WS_LATE_AFTER_TAKE_CHUNK",
              tenantId: this.expectedTenant,
              ...sample,
            });
          }
          return;
        }
        let set = this.chunkSeen.get(cIdx);
        if (!set) {
          set = new Set();
          this.chunkSeen.set(cIdx, set);
        }
        if (set.has(d.event_id)) {
          this.chunkDups.set(cIdx, (this.chunkDups.get(cIdx) || 0) + 1);
        } else {
          set.add(d.event_id);
        }
      }
    } else if (msg.type === "ALERT_V2") {
      if (msg.tenant_id !== this.expectedTenant) {
        this.crossTenantLeaks += 1;
        return;
      }
      this.alertArrivals.push({
        now: nowMs,
        alert_id: msg.data?.alert_id || null,
        signal_type: msg.data?.signal_type,
        action: msg.data?.action,
        device_id: msg.data?.device_id,
        close_reason: msg.data?.close_reason || null,
      });
    }
  }

  getChunkCount(idx) {
    return this.chunkSeen.get(idx) ? this.chunkSeen.get(idx).size : 0;
  }

  takeChunk(idx) {
    const seen = this.chunkSeen.get(idx) || new Set();
    const dups = this.chunkDups.get(idx) || 0;
    this.chunkSeen.delete(idx);
    this.chunkDups.delete(idx);
    this.closedChunks.add(idx);
    return { seen, dups };
  }

  getLateStats() {
    return {
      lateAfterTakeChunkCount: this.lateAfterTakeChunkCount,
      lateAfterTakeChunkSamples: this.lateAfterTakeChunkSamples,
      activeChunkMapSize: this.chunkSeen.size,
    };
  }
}

/**
 * PR29 Exact Sample-ID DOM Observation Accountant.
 *
 * Replaces fragile decimal string matching ("70,10%" vs "70,1%" and 99s value wraparound)
 * with exact `(event_id, boot_id, seq)` tracking from server ingest -> PostgreSQL -> WS -> Chrome DOM.
 *
 * Disjoint accounting invariant for every accepted probe sample:
 *   `domObserved + timedOut + provenCoalesced + unexplainedMissing === accepted`
 *
 * A sample may ONLY be classified as `provenCoalesced` when `data-coalesced-ids` provides a verified
 * superseding chain `event_id -> ... -> targetEventId` whose `targetEventId` ACTUALLY appeared in DOM
 * and belongs to a newer sample (`target.seq > sample.seq` or `target.eventTimeMs >= sample.eventTimeMs`).
 */
export class DomObservationAccountant {
  constructor({ deviceId, bootId, domDeadlineMs = 5000 } = {}) {
    this.deviceId = deviceId || "";
    this.bootId = bootId || "";
    this.domDeadlineMs = domDeadlineMs;

    this.samplesBySeq = new Map(); // seq -> record
    this.seqByEventId = new Map(); // eventId -> seq
    this.domObservedByEventId = new Map(); // eventId -> { observedAtNodeMs, receivedAtMs, eventTimeMs, bootId, seq }
    this.coalescedEdges = new Map(); // oldEventId -> newEventId
    this.unmatchedDomEvents = [];

    this.clockSkewSamples = [];
    this.newestValueAgeHist = new LatencyHistogram();
    this.newestValueAgeSamples = []; // bounded per-second snapshots (max 300)
    this.sentCount = 0;
    this.persistedEventIds = new Set();
    this.wsArrivedByEventId = new Map(); // eventId -> { arrivedAtMs, serverReceivedAtMs, wsServerEmittedAtMs }
    this.browserTrace = null;
  }

  attachBrowserTrace(trace) {
    if (trace && typeof trace === "object") {
      this.browserTrace = trace;
    }
  }

  recordSent({ seq, bootId, sentAtMs, eventTimeIso, metrics = null }) {
    this.sentCount += 1;
    const rec = this.samplesBySeq.get(seq) || {
      seq,
      bootId: bootId || this.bootId,
      sentAtMs,
      eventTimeMs: eventTimeIso ? Date.parse(eventTimeIso) : null,
      eventId: null,
      serverReceivedAtMs: null,
      persisted: false,
      wsArrivedAtMs: null,
      metrics,
    };
    rec.sentAtMs = sentAtMs;
    if (eventTimeIso) rec.eventTimeMs = Date.parse(eventTimeIso);
    if (bootId) rec.bootId = bootId;
    if (metrics) rec.metrics = metrics;
    this.samplesBySeq.set(seq, rec);
  }

  recordAccepted({ seq, bootId, eventId, serverReceivedAtMs, serverProcessingMs = null, eventTimeIso }) {
    if (!eventId) return;
    const id = String(eventId);
    const rec = this.samplesBySeq.get(seq) || {
      seq,
      bootId: bootId || this.bootId,
      sentAtMs: serverReceivedAtMs || Date.now(),
      eventTimeMs: eventTimeIso ? Date.parse(eventTimeIso) : null,
      eventId: id,
      serverReceivedAtMs: serverReceivedAtMs ?? null,
      serverProcessingMs: serverProcessingMs ?? null,
      persisted: false,
      wsServerEmittedAtMs: null,
      wsArrivedAtMs: null,
      metrics: null,
    };
    rec.eventId = id;
    if (bootId) rec.bootId = bootId;
    if (serverReceivedAtMs != null && Number.isFinite(serverReceivedAtMs)) {
      rec.serverReceivedAtMs = serverReceivedAtMs;
    }
    if (serverProcessingMs != null && Number.isFinite(serverProcessingMs)) {
      rec.serverProcessingMs = serverProcessingMs;
    }
    if (eventTimeIso) rec.eventTimeMs = Date.parse(eventTimeIso);
    if (this.persistedEventIds.has(id)) rec.persisted = true;
    const earlyWs = this.wsArrivedByEventId.get(id);
    if (earlyWs) {
      if (rec.wsArrivedAtMs == null) rec.wsArrivedAtMs = earlyWs.arrivedAtMs;
      if (rec.wsServerEmittedAtMs == null && earlyWs.wsServerEmittedAtMs != null) {
        rec.wsServerEmittedAtMs = earlyWs.wsServerEmittedAtMs;
      }
      if (rec.serverReceivedAtMs == null && earlyWs.serverReceivedAtMs != null) {
        rec.serverReceivedAtMs = earlyWs.serverReceivedAtMs;
      }
    }
    this.samplesBySeq.set(seq, rec);
    this.seqByEventId.set(id, seq);
  }

  recordPersisted(eventId) {
    if (!eventId) return;
    const id = String(eventId);
    this.persistedEventIds.add(id);
    const seq = this.seqByEventId.get(id);
    if (seq !== undefined) {
      const rec = this.samplesBySeq.get(seq);
      if (rec) rec.persisted = true;
    }
  }

  recordWsArrival({ eventId, arrivedAtMs, serverReceivedAtMs = null, wsServerEmittedAtMs = null }) {
    if (!eventId) return;
    const id = String(eventId);
    if (!this.wsArrivedByEventId.has(id)) {
      this.wsArrivedByEventId.set(id, { arrivedAtMs, serverReceivedAtMs, wsServerEmittedAtMs });
    }
    const seq = this.seqByEventId.get(id);
    if (seq !== undefined) {
      const rec = this.samplesBySeq.get(seq);
      if (rec) {
        if (rec.wsArrivedAtMs == null) rec.wsArrivedAtMs = arrivedAtMs;
        if (rec.wsServerEmittedAtMs == null && wsServerEmittedAtMs != null) {
          rec.wsServerEmittedAtMs = wsServerEmittedAtMs;
        }
        if (rec.serverReceivedAtMs == null && serverReceivedAtMs != null) {
          rec.serverReceivedAtMs = serverReceivedAtMs;
        }
      }
    }
  }

  getMedianClockSkewMs() {
    if (!this.clockSkewSamples.length) return 0;
    const sorted = [...this.clockSkewSamples].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  }

  recordClockSkew(browserNowMs, nodeNowMs) {
    if (!Number.isFinite(browserNowMs) || !Number.isFinite(nodeNowMs)) return;
    const skew = Math.round(browserNowMs - nodeNowMs);
    this.clockSkewSamples.push(skew);
    if (this.clockSkewSamples.length > 500) this.clockSkewSamples.shift();
  }

  recordDomMutation({
    eventId,
    bootId = "",
    seq = null,
    receivedAtIso = "",
    eventTimeIso = "",
    coalescedIdsStr = "",
    observedAtBrowserMs,
    clockSkewMs = 0,
  }) {
    if (coalescedIdsStr) {
      for (const pair of String(coalescedIdsStr).split(",")) {
        const idx = pair.indexOf("->");
        if (idx > 0) {
          const oldId = pair.slice(0, idx).trim();
          const newId = pair.slice(idx + 2).trim();
          if (oldId && newId && oldId !== newId) {
            this.coalescedEdges.set(oldId, newId);
          }
        }
      }
    }
    if (!eventId) return;
    const id = String(eventId).trim();
    if (!id) return;
    if (this.bootId && bootId && bootId !== this.bootId) return;

    const observedAtNodeMs = Math.round(observedAtBrowserMs - (Number(clockSkewMs) || 0));
    if (!this.domObservedByEventId.has(id)) {
      this.domObservedByEventId.set(id, {
        eventId: id,
        bootId: bootId || "",
        seq: seq !== null && seq !== "" && Number.isFinite(Number(seq)) ? Number(seq) : null,
        receivedAtMs: receivedAtIso ? Date.parse(receivedAtIso) : null,
        eventTimeMs: eventTimeIso ? Date.parse(eventTimeIso) : null,
        observedAtNodeMs,
      });
    }
  }

  recordNewestValueAgeTick({ sec, nowNodeMs, cardEventId, cardEventTimeIso, cardReceivedAtIso }) {
    const evMs = cardEventTimeIso ? Date.parse(cardEventTimeIso) : NaN;
    const rxMs = cardReceivedAtIso ? Date.parse(cardReceivedAtIso) : NaN;
    const ageMs = Number.isFinite(evMs) ? Math.max(0, Math.round(nowNodeMs - evMs)) : null;
    const rxAgeMs = Number.isFinite(rxMs) ? Math.max(0, Math.round(nowNodeMs - rxMs)) : null;
    if (ageMs !== null) this.newestValueAgeHist.record(ageMs);
    if (this.newestValueAgeSamples.length < 300) {
      this.newestValueAgeSamples.push({
        sec,
        cardEventId: cardEventId || null,
        newestValueAgeMs: ageMs,
        newestReceivedAgeMs: rxAgeMs,
      });
    }
  }

  _resolveProvenSuperseder(sample) {
    if (!sample.eventId) return null;
    let cur = sample.eventId;
    const visited = new Set([cur]);
    for (let hop = 0; hop < 25; hop++) {
      const next = this.coalescedEdges.get(cur);
      if (!next || visited.has(next)) return null;
      visited.add(next);
      const obs = this.domObservedByEventId.get(next);
      if (obs) {
        // GS02: Match MultiTenantDashboard.tsx exact time-first ordering:
        //   1. Strictly newer event_time -> valid superseder
        //   2. Same event_time -> valid ONLY if boot changed or (same boot and strictly higher seq)
        //   3. Strictly older event_time -> NEVER valid, even with higher seq!
        const targetSeq = obs.seq ?? this.seqByEventId.get(next);
        const targetBoot = obs.bootId || this.bootId;
        const sameBoot = Boolean(targetBoot && sample.bootId && targetBoot === sample.bootId);
        const hasBothTimes = Number.isFinite(obs.eventTimeMs) && Number.isFinite(sample.eventTimeMs);
        let isStrictlyNewer = false;
        if (hasBothTimes) {
          if (obs.eventTimeMs > sample.eventTimeMs) {
            isStrictlyNewer = true;
          } else if (obs.eventTimeMs === sample.eventTimeMs) {
            isStrictlyNewer = sameBoot ? targetSeq != null && targetSeq > sample.seq : true;
          } else {
            isStrictlyNewer = false;
          }
        } else {
          isStrictlyNewer = sameBoot && targetSeq != null && targetSeq > sample.seq;
        }
        if (isStrictlyNewer) {
          return {
            supersededEventId: sample.eventId,
            supersededSeq: sample.seq,
            byEventId: next,
            bySeq: targetSeq ?? null,
            hops: hop + 1,
          };
        }
        return null;
      }
      cur = next;
    }
    return null;
  }

  summarize() {
    const serverReceivedToDomHist = new LatencyHistogram();
    const clientSentToDomHist = new LatencyHistogram();
    const wsToDomHist = new LatencyHistogram();
    const dbToWsEmitHist = new LatencyHistogram();
    const wsEmitToBrowserWsHist = new LatencyHistogram();
    const browserWsToReactFlushHist = new LatencyHistogram();
    const reactFlushToDomHist = new LatencyHistogram();

    let accepted = 0;
    let persisted = 0;
    let wsArrived = 0;
    let domObserved = 0;
    let timedOut = 0;
    let provenCoalesced = 0;
    let unexplainedMissing = 0;

    const provenCoalescedSamples = [];
    const timedOutSamples = [];
    const unexplainedMissingSamples = [];
    const skew = this.getMedianClockSkewMs();
    const perEventTrace = this.browserTrace?.perEvent || {};

    const buildTimeline = (s, obs) => {
      const bt = s.eventId ? perEventTrace[s.eventId] || null : null;
      const wsEmitMs = s.wsServerEmittedAtMs ?? bt?.wsServerEmittedAtMs ?? null;
      const bWsRxNodeMs = bt?.browserWsReceivedAtMs != null ? Math.round(bt.browserWsReceivedAtMs - skew) : null;
      const reactFlushNodeMs = bt?.reactFlushAtMs != null ? Math.round(bt.reactFlushAtMs - skew) : null;
      const snapAppliedNodeMs = bt?.appliedViaSnapshotAtMs != null ? Math.round(bt.appliedViaSnapshotAtMs - skew) : null;
      const domObsNodeMs = obs?.observedAtNodeMs ?? null;
      return {
        seq: s.seq,
        eventId: s.eventId,
        sentAtMs: s.sentAtMs ?? null,
        serverReceivedAtMs: s.serverReceivedAtMs ?? null,
        serverProcessingMs: s.serverProcessingMs ?? null,
        wsServerEmittedAtMs: wsEmitMs,
        nodeWsArrivedAtMs: s.wsArrivedAtMs ?? null,
        browserWsReceivedAtMs: bWsRxNodeMs,
        pendingReplacedBy: bt?.pendingReplacedBy || null,
        rejectedAtPendingBy: bt?.rejectedAtPendingBy || null,
        appliedViaSnapshotAtMs: snapAppliedNodeMs,
        snapshotOverwrotePrevSeq: bt?.snapshotOverwrotePrevSeq ?? null,
        reactFlushAtMs: reactFlushNodeMs,
        reactFlushAccepted: bt?.reactFlushAccepted ?? null,
        reactFlushTickGapMs: bt?.reactFlushTickGapMs ?? null,
        reactFlushBatchSize: bt?.reactFlushBatchSize ?? null,
        reactFlushNewlyCoalescedCount: Array.isArray(bt?.reactFlushNewlyCoalesced) ? bt.reactFlushNewlyCoalesced.length : 0,
        domObservedAtNodeMs: domObsNodeMs,
        coalescedEdgeOut: this.coalescedEdges.get(s.eventId) || null,
        deltasMs: {
          dbToWsEmit: s.serverReceivedAtMs != null && wsEmitMs != null ? Math.max(0, wsEmitMs - s.serverReceivedAtMs) : null,
          wsEmitToBrowserWs: wsEmitMs != null && bWsRxNodeMs != null ? Math.max(0, bWsRxNodeMs - wsEmitMs) : null,
          browserWsToReactFlush: bWsRxNodeMs != null && reactFlushNodeMs != null ? Math.max(0, reactFlushNodeMs - bWsRxNodeMs) : null,
          reactFlushToDom: reactFlushNodeMs != null && domObsNodeMs != null ? Math.max(0, domObsNodeMs - reactFlushNodeMs) : null,
          serverReceivedToDom: s.serverReceivedAtMs != null && domObsNodeMs != null ? Math.max(0, domObsNodeMs - s.serverReceivedAtMs) : null,
        },
      };
    };

    const ordered = Array.from(this.samplesBySeq.values()).sort((a, b) => a.seq - b.seq);
    for (const s of ordered) {
      if (!s.eventId) continue;
      accepted += 1;
      if (s.persisted || this.persistedEventIds.has(s.eventId)) persisted += 1;
      if (s.wsArrivedAtMs != null) wsArrived += 1;

      const obs = this.domObservedByEventId.get(s.eventId);
      const tl = buildTimeline(s, obs);
      if (tl.deltasMs.dbToWsEmit != null) dbToWsEmitHist.record(tl.deltasMs.dbToWsEmit);
      if (tl.deltasMs.wsEmitToBrowserWs != null) wsEmitToBrowserWsHist.record(tl.deltasMs.wsEmitToBrowserWs);
      if (tl.deltasMs.browserWsToReactFlush != null) browserWsToReactFlushHist.record(tl.deltasMs.browserWsToReactFlush);
      if (tl.deltasMs.reactFlushToDom != null) reactFlushToDomHist.record(tl.deltasMs.reactFlushToDom);

      if (obs) {
        const baseServerMs = s.serverReceivedAtMs ?? obs.receivedAtMs ?? s.sentAtMs;
        const srvToDom = Math.max(0, obs.observedAtNodeMs - baseServerMs);
        const sentToDom = Math.max(0, obs.observedAtNodeMs - s.sentAtMs);
        serverReceivedToDomHist.record(srvToDom);
        clientSentToDomHist.record(sentToDom);
        if (s.wsArrivedAtMs != null) {
          wsToDomHist.record(Math.max(0, obs.observedAtNodeMs - s.wsArrivedAtMs));
        }
        if (srvToDom > this.domDeadlineMs) {
          timedOut += 1;
          if (timedOutSamples.length < 120) {
            timedOutSamples.push({ ...tl, serverReceivedToDomMs: srvToDom });
          }
        } else {
          domObserved += 1;
        }
        continue;
      }

      const proof = this._resolveProvenSuperseder(s);
      if (proof) {
        provenCoalesced += 1;
        if (provenCoalescedSamples.length < 30) provenCoalescedSamples.push(proof);
      } else {
        unexplainedMissing += 1;
        if (unexplainedMissingSamples.length < 120) {
          unexplainedMissingSamples.push({
            ...tl,
            wsArrived: s.wsArrivedAtMs != null,
            persisted: Boolean(s.persisted || this.persistedEventIds.has(s.eventId)),
          });
        }
      }
    }

    const sortedSkew = [...this.clockSkewSamples].sort((a, b) => a - b);
    const clockSkewMs = sortedSkew.length
      ? {
          samples: sortedSkew.length,
          min: sortedSkew[0],
          median: sortedSkew[Math.floor(sortedSkew.length / 2)],
          max: sortedSkew[sortedSkew.length - 1],
        }
      : { samples: 0, min: 0, median: 0, max: 0 };

    const directDomObservedPct = accepted > 0 ? Number(((domObserved / accepted) * 100).toFixed(2)) : 0;
    const accountedCoveragePct =
      accepted > 0 ? Number((((domObserved + provenCoalesced) / accepted) * 100).toFixed(2)) : 0;

    return {
      deviceId: this.deviceId,
      bootId: this.bootId,
      domDeadlineMs: this.domDeadlineMs,
      counts: {
        sent: this.sentCount,
        accepted,
        persisted,
        wsArrived,
        domObserved,
        provenCoalesced,
        timedOut,
        unexplainedMissing,
      },
      accountingInvariantHolds: domObserved + provenCoalesced + timedOut + unexplainedMissing === accepted,
      directDomObservedPct,
      accountedCoveragePct,
      serverReceivedToDomMs: serverReceivedToDomHist.summary(),
      clientSentToDomMs: clientSentToDomHist.summary(),
      wsToDomMs: wsToDomHist.summary(),
      stageLatencySummaryMs: {
        dbToWsEmit: dbToWsEmitHist.summary(),
        wsEmitToBrowserWs: wsEmitToBrowserWsHist.summary(),
        browserWsToReactFlush: browserWsToReactFlushHist.summary(),
        reactFlushToDom: reactFlushToDomHist.summary(),
      },
      newestValueAgePerSecMs: this.newestValueAgeHist.summary(),
      newestValueAgeSampleCount: this.newestValueAgeSamples.length,
      clockSkewMs,
      provenCoalescedSamples,
      timedOutSamples,
      unexplainedMissingSamples,
      browserTraceSummary: this.browserTrace
        ? {
            wsEvents: this.browserTrace.wsEvents || [],
            snapshotEvents: this.browserTrace.snapshotEvents || [],
            intervalStats: this.browserTrace.intervalStats || null,
            tracedEventCount: Object.keys(perEventTrace).length,
          }
        : null,
    };
  }
}

/**
 * PR29 Strict DOM Acceptance Gate.
 * - When `measureDom === false`: NEVER claims PASS and NEVER conflates skipped measurement with packet loss;
 *   explicitly returns `status: "NOT_MEASURED"`. If `requireDomMeasurement === true`, rejects acceptance!
 * - When `measureDom === true`: rejects PASS if ANY sample is `unexplainedMissing > 0` or `timedOut > 0`,
 *   if direct DOM observation ratio is below floor, or if p95/p99 exceed thresholds.
 */
export function evaluateDomAcceptance({
  measureDom,
  summary,
  requireDomMeasurement = false,
  minDirectObservedRatio = 0.5,
  targetP95Ms = 2000,
  targetP99Ms = 5000,
}) {
  if (!measureDom) {
    return {
      status: "NOT_MEASURED",
      measured: false,
      passed: requireDomMeasurement ? false : null,
      reason: "Chưa đo giao diện DOM (MEASURE_DOM=0). Không suy diễn là mất bản tin.",
      targetP95Ms,
      targetP99Ms,
      actual: null,
    };
  }
  const failures = [];
  if (!summary || !summary.counts || summary.counts.accepted === 0) {
    failures.push("NO_ACCEPTED_PROBE_SAMPLES");
  } else {
    const c = summary.counts;
    if (c.domObserved === 0) failures.push("ZERO_DOM_OBSERVATIONS");
    if (c.unexplainedMissing > 0) failures.push(`UNEXPLAINED_MISSING_DOM:${c.unexplainedMissing}`);
    if (c.timedOut > 0) failures.push(`TIMED_OUT_DOM:${c.timedOut}`);
    if (summary.directDomObservedPct < minDirectObservedRatio * 100) {
      failures.push(`LOW_DIRECT_DOM_COVERAGE:${summary.directDomObservedPct}%<${minDirectObservedRatio * 100}%`);
    }
    if (summary.serverReceivedToDomMs.p95 > targetP95Ms) {
      failures.push(`DOM_P95_EXCEEDED:${summary.serverReceivedToDomMs.p95}ms>${targetP95Ms}ms`);
    }
    if (summary.serverReceivedToDomMs.p99 > targetP99Ms) {
      failures.push(`DOM_P99_EXCEEDED:${summary.serverReceivedToDomMs.p99}ms>${targetP99Ms}ms`);
    }
  }
  const passed = failures.length === 0;
  return {
    status: passed ? "PASS" : "FAIL",
    measured: true,
    passed,
    failures,
    targetP95Ms,
    targetP99Ms,
    actual: summary,
  };
}

/**
 * PR35 (GS05) Strict Multi-Browser Soak Acceptance Gate.
 *
 * Shared directly by `run_multi_browser_soak.mjs` AND `docs/testing/iot-v2/review_pr31_gate.mjs` /
 * `test_pr35_soak_gate.mjs`. Evaluates every completeness, latency, isolation, duration,
 * continuous-browser DOM, and disconnect/reconnect proof criterion, explicitly marking missing
 * metrics as `NOT_MEASURED` (never silently passing).
 */
export function evaluateMultiBrowserSoakAcceptance(report, requirements = {}) {
  const req = {
    targetScheduleLagP95Ms: 250,
    targetServerPersistP95Ms: 500,
    targetWsP95Ms: 2000,
    targetWsP99Ms: 5000,
    targetDomP95Ms: 2000,
    targetDomP99Ms: 5000,
    minDirectObservedPct: 50,
    minOutageMs: 1000,
    maxReconnectRecoveryMs: 15000,
    allowZeroBrowsers: false,
    requireContinuousSessions: true,
    requireDisconnectProof: false,
    requireLateWsMetric: false,
    ...requirements,
  };

  const failures = [];
  const notMeasured = [];
  const fail = (arr, code) => {
    arr.push(code);
    failures.push(code);
  };
  const markNotMeasured = (arr, code) => {
    arr.push(`NOT_MEASURED:${code}`);
    notMeasured.push(code);
    failures.push(`NOT_MEASURED:${code}`);
  };
  const isFiniteNum = v => typeof v === "number" && Number.isFinite(v);

  // 1. Disk guard & duration completeness
  const diskReasons = [];
  if (!report || typeof report !== "object") {
    fail(diskReasons, "INVALID_REPORT");
    return { passed: false, status: "FAIL", failures, notMeasured, criteria: { diskAndDuration: { passed: false, status: "FAIL", reasons: diskReasons } } };
  }
  if (report.abortedEarlyForDisk === true) {
    fail(diskReasons, "ABORTED_EARLY_FOR_DISK");
  }
  const cfg = report.config || {};
  const durReq = req.minDurationSec ?? cfg.durationSecRequested;
  const durExec = cfg.durationSecExecuted;
  if (!isFiniteNum(durExec) || durExec <= 0) {
    markNotMeasured(diskReasons, "DURATION_EXECUTED");
  } else if (isFiniteNum(durReq) && durReq > 0 && durExec < durReq) {
    fail(diskReasons, `INSUFFICIENT_DURATION:${durExec}s<${durReq}s`);
  }

  // 2. Cross-tenant isolation (WS + DOM)
  const isoReasons = [];
  const comp = report.completeness;
  if (!comp || typeof comp !== "object") {
    markNotMeasured(isoReasons, "COMPLETENESS_BLOCK");
  } else {
    if (!isFiniteNum(comp.wsLeaks)) markNotMeasured(isoReasons, "WS_LEAKS");
    else if (comp.wsLeaks > 0) fail(isoReasons, `WS_CROSS_TENANT_LEAKS:${comp.wsLeaks}`);
    if (comp.anyForeignDomLeak === true) fail(isoReasons, "DOM_FOREIGN_TEXT_LEAK");
  }

  // 3. Per-tenant ID completeness (receipts, raw, outbox, WS, extras, dups, collisions, late frames)
  const compReasons = [];
  const tenantDetails = {};
  const checkTenant = (label, t, expectedDeviceCount) => {
    const tReasons = [];
    if (!t || typeof t !== "object") {
      markNotMeasured(tReasons, `${label}_TOTALS`);
      compReasons.push(...tReasons);
      return { passed: false, reasons: tReasons };
    }
    const requiredNums = [
      "nominal",
      "accepted",
      "unacceptedNominalCount",
      "serverEventIdCollisions",
      "receiptsInPg",
      "persistedInPg",
      "outboxInPg",
      "wsDeliveredUnique",
      "missingInReceiptsCount",
      "extraInReceiptsCount",
      "dupInReceiptsCount",
      "missingInPgCount",
      "extraInPgCount",
      "dupInPgCount",
      "missingInOutboxCount",
      "extraInOutboxCount",
      "dupInOutboxCount",
      "missingInWsCount",
      "extraInWsCount",
      "failed",
    ];
    for (const k of requiredNums) {
      if (!isFiniteNum(t[k])) {
        markNotMeasured(tReasons, `${label}.${k}`);
      }
    }
    if (isFiniteNum(t.nominal) && t.nominal <= 0) fail(tReasons, `${label}:ZERO_NOMINAL`);
    if (isFiniteNum(expectedDeviceCount) && isFiniteNum(durReq) && durReq > 0 && isFiniteNum(t.nominal)) {
      const expectedNominal = expectedDeviceCount * durReq;
      if (t.nominal < expectedNominal) fail(tReasons, `${label}:NOMINAL_BELOW_EXPECTED:${t.nominal}<${expectedNominal}`);
    }
    if (isFiniteNum(t.accepted) && t.accepted <= 0) fail(tReasons, `${label}:ZERO_ACCEPTED`);
    if (isFiniteNum(t.failed) && t.failed > 0) fail(tReasons, `${label}:HTTP_FAILED:${t.failed}`);
    if (isFiniteNum(t.unacceptedNominalCount) && t.unacceptedNominalCount > 0) {
      fail(tReasons, `${label}:UNACCEPTED_NOMINAL:${t.unacceptedNominalCount}`);
    }
    if (isFiniteNum(t.nominal) && isFiniteNum(t.accepted) && t.accepted !== t.nominal) {
      fail(tReasons, `${label}:ACCEPTED_NE_NOMINAL:${t.accepted}!=${t.nominal}`);
    }
    if (isFiniteNum(t.serverEventIdCollisions) && t.serverEventIdCollisions > 0) {
      fail(tReasons, `${label}:SERVER_EVENT_ID_COLLISIONS:${t.serverEventIdCollisions}`);
    }

    // Exact 4-layer counts + missing/extra/business-duplicate checks (idempotent HTTP retries are NOT business dups)
    if (isFiniteNum(t.accepted)) {
      if (isFiniteNum(t.receiptsInPg) && t.receiptsInPg !== t.accepted) {
        fail(tReasons, `${label}:RECEIPTS_COUNT_MISMATCH:${t.receiptsInPg}!=${t.accepted}`);
      }
      if (isFiniteNum(t.persistedInPg) && t.persistedInPg !== t.accepted) {
        fail(tReasons, `${label}:RAW_COUNT_MISMATCH:${t.persistedInPg}!=${t.accepted}`);
      }
      if (isFiniteNum(t.outboxInPg) && t.outboxInPg !== t.accepted) {
        fail(tReasons, `${label}:OUTBOX_COUNT_MISMATCH:${t.outboxInPg}!=${t.accepted}`);
      }
      if (isFiniteNum(t.wsDeliveredUnique) && t.wsDeliveredUnique !== t.accepted) {
        fail(tReasons, `${label}:WS_UNIQUE_MISMATCH:${t.wsDeliveredUnique}!=${t.accepted}`);
      }
    }
    const zeroChecks = [
      ["missingInReceiptsCount", "MISSING_RECEIPTS"],
      ["extraInReceiptsCount", "EXTRA_RECEIPTS"],
      ["dupInReceiptsCount", "DUP_RECEIPTS"],
      ["missingInPgCount", "MISSING_RAW"],
      ["extraInPgCount", "EXTRA_RAW"],
      ["dupInPgCount", "DUP_RAW"],
      ["missingInOutboxCount", "MISSING_OUTBOX"],
      ["extraInOutboxCount", "EXTRA_OUTBOX"],
      ["dupInOutboxCount", "DUP_OUTBOX"],
      ["missingInWsCount", "MISSING_WS"],
      ["extraInWsCount", "EXTRA_WS"],
    ];
    for (const [field, code] of zeroChecks) {
      if (isFiniteNum(t[field]) && t[field] > 0) {
        fail(tReasons, `${label}:${code}:${t[field]}`);
      }
    }

    // Late WS frames after takeChunk
    const lateCount = t.lateAfterTakeChunkCount;
    if (lateCount === undefined || lateCount === null) {
      if (req.requireLateWsMetric) markNotMeasured(tReasons, `${label}.lateAfterTakeChunkCount`);
    } else if (!isFiniteNum(lateCount)) {
      markNotMeasured(tReasons, `${label}.lateAfterTakeChunkCount`);
    } else if (lateCount > 0) {
      fail(tReasons, `${label}:WS_LATE_AFTER_TAKE_CHUNK:${lateCount}`);
    }

    compReasons.push(...tReasons);
    return { passed: tReasons.length === 0, reasons: tReasons };
  };

  if (comp && typeof comp === "object") {
    tenantDetails.tenantA = checkTenant("tenantA", comp.tenantA, cfg.devicesA);
    tenantDetails.tenantB = checkTenant("tenantB", comp.tenantB, cfg.devicesB);
  }

  // 4. Latencies (scheduleLag, serverPersist A/B, wsEndToEnd A/B)
  const latReasons = [];
  const lats = report.latenciesMs;
  const checkHist = (name, hist, { maxP95, maxP99 }) => {
    if (!hist || typeof hist !== "object" || !isFiniteNum(hist.count) || hist.count <= 0) {
      markNotMeasured(latReasons, `latenciesMs.${name}`);
      return;
    }
    if (maxP95 != null) {
      if (!isFiniteNum(hist.p95)) markNotMeasured(latReasons, `latenciesMs.${name}.p95`);
      else if (hist.p95 > maxP95) fail(latReasons, `LATENCY_P95_EXCEEDED:${name}:${hist.p95}ms>${maxP95}ms`);
    }
    if (maxP99 != null) {
      if (!isFiniteNum(hist.p99)) markNotMeasured(latReasons, `latenciesMs.${name}.p99`);
      else if (hist.p99 > maxP99) fail(latReasons, `LATENCY_P99_EXCEEDED:${name}:${hist.p99}ms>${maxP99}ms`);
    }
  };
  if (!lats || typeof lats !== "object") {
    markNotMeasured(latReasons, "latenciesMs");
  } else {
    checkHist("scheduleLag", lats.scheduleLag, { maxP95: req.targetScheduleLagP95Ms });
    checkHist("serverPersistA", lats.serverPersistA, { maxP95: req.targetServerPersistP95Ms });
    checkHist("serverPersistB", lats.serverPersistB, { maxP95: req.targetServerPersistP95Ms });
    checkHist("wsEndToEndA", lats.wsEndToEndA, { maxP95: req.targetWsP95Ms, maxP99: req.targetWsP99Ms });
    checkHist("wsEndToEndB", lats.wsEndToEndB, { maxP95: req.targetWsP95Ms, maxP99: req.targetWsP99Ms });
  }

  // 5. Real isolated browser sessions (count, continuous DOM SLAs, disconnect/reconnect proof, identity match)
  const browserReasons = [];
  const sessions = Array.isArray(report.perBrowserSessions) ? report.perBrowserSessions : null;
  const expectedSessions = req.expectedSessions ?? cfg.realIsolatedChromeSessions;
  const continuousDetails = [];
  const disconnectDetails = [];
  let browserStatus = "PASS";

  if (expectedSessions === 0 && req.allowZeroBrowsers) {
    browserStatus = "NOT_MEASURED";
  } else if (!sessions) {
    markNotMeasured(browserReasons, "perBrowserSessions");
    browserStatus = "NOT_MEASURED";
  } else {
    if (!isFiniteNum(expectedSessions) || expectedSessions <= 0) {
      fail(browserReasons, `INVALID_EXPECTED_BROWSER_SESSIONS:${expectedSessions}`);
    } else if (sessions.length !== expectedSessions) {
      fail(browserReasons, `BROWSER_SESSION_COUNT_MISMATCH:actual=${sessions.length}!=expected=${expectedSessions}`);
    }

    const continuous = sessions.filter(s => !s.testedDisconnectReconnect);
    const disconnected = sessions.filter(s => Boolean(s.testedDisconnectReconnect));
    const expectedDisc = req.expectedDisconnectSessions ?? cfg.disconnectReconnectTestedSessions;
    if (isFiniteNum(expectedDisc) && disconnected.length !== expectedDisc) {
      fail(browserReasons, `DISCONNECT_SESSION_COUNT_MISMATCH:actual=${disconnected.length}!=expected=${expectedDisc}`);
    }
    if (req.requireContinuousSessions && continuous.length === 0) {
      fail(browserReasons, "NO_CONTINUOUS_BROWSER_SESSION");
    }

    const checkSessionIdentity = (s, sReasons) => {
      const tag = `session#${s.sessionIdx ?? "?"}`;
      if (s.foreignTextLeak === true) fail(sReasons, `${tag}:FOREIGN_DOM_TEXT_LEAK`);
      if (s.expectedBootId && s.observedBootId && s.observedBootId !== s.expectedBootId) {
        fail(sReasons, `${tag}:WRONG_BOOT_ID:${s.observedBootId}!=${s.expectedBootId}`);
      }
      if (s.expectedBootId && Array.isArray(s.observedBootIds)) {
        const foreignBoots = s.observedBootIds.filter(b => b && b !== s.expectedBootId);
        if (foreignBoots.length > 0) {
          fail(sReasons, `${tag}:FOREIGN_BOOT_IDS:${foreignBoots.join(",")}`);
        }
      }
      if (s.expectedDeviceId && s.observedDeviceId && s.observedDeviceId !== s.expectedDeviceId) {
        fail(sReasons, `${tag}:WRONG_DEVICE_ID:${s.observedDeviceId}!=${s.expectedDeviceId}`);
      }
    };

    for (const s of continuous) {
      const sReasons = [];
      const tag = `continuous#${s.sessionIdx ?? "?"}`;
      checkSessionIdentity(s, sReasons);
      const c = s.counts || s.dom?.counts;
      const lat = s.serverReceivedToDomMs || s.dom?.serverReceivedToDomMs;
      const directPct = s.directDomObservedPct ?? s.dom?.directDomObservedPct;

      if (!c || !isFiniteNum(c.accepted) || c.accepted <= 0) {
        fail(sReasons, `${tag}:ZERO_ACCEPTED_SAMPLES`);
      } else {
        if (!isFiniteNum(c.domObserved) || c.domObserved <= 0) fail(sReasons, `${tag}:ZERO_DOM_OBSERVATIONS`);
        const sum = (c.domObserved || 0) + (c.provenCoalesced || 0) + (c.timedOut || 0) + (c.unexplainedMissing || 0);
        if (sum !== c.accepted) fail(sReasons, `${tag}:ACCOUNTING_INVARIANT_BROKEN:${sum}!=${c.accepted}`);
        if ((c.unexplainedMissing || 0) > 0) fail(sReasons, `${tag}:UNEXPLAINED_MISSING:${c.unexplainedMissing}`);
        if ((c.timedOut || 0) > 0) fail(sReasons, `${tag}:TIMED_OUT:${c.timedOut}`);
      }
      if (!isFiniteNum(directPct)) markNotMeasured(sReasons, `${tag}.directDomObservedPct`);
      else if (directPct < req.minDirectObservedPct) {
        fail(sReasons, `${tag}:LOW_DIRECT_DOM_COVERAGE:${directPct}%<${req.minDirectObservedPct}%`);
      }
      if (!lat || !isFiniteNum(lat.count) || lat.count <= 0) {
        markNotMeasured(sReasons, `${tag}.serverReceivedToDomMs`);
      } else {
        if (!isFiniteNum(lat.p95)) markNotMeasured(sReasons, `${tag}.domP95`);
        else if (lat.p95 > req.targetDomP95Ms) fail(sReasons, `${tag}:DOM_P95_EXCEEDED:${lat.p95}ms>${req.targetDomP95Ms}ms`);
        if (!isFiniteNum(lat.p99)) markNotMeasured(sReasons, `${tag}.domP99`);
        else if (lat.p99 > req.targetDomP99Ms) fail(sReasons, `${tag}:DOM_P99_EXCEEDED:${lat.p99}ms>${req.targetDomP99Ms}ms`);
      }
      browserReasons.push(...sReasons);
      continuousDetails.push({ sessionIdx: s.sessionIdx, owner: s.owner, passed: sReasons.length === 0, reasons: sReasons });
    }

    for (const s of disconnected) {
      const sReasons = [];
      const tag = `disconnect#${s.sessionIdx ?? "?"}`;
      checkSessionIdentity(s, sReasons);
      const c = s.counts || s.dom?.counts;
      if (!c || !isFiniteNum(c.accepted) || c.accepted <= 0) fail(sReasons, `${tag}:ZERO_ACCEPTED_SAMPLES`);
      else {
        if (!isFiniteNum(c.domObserved) || c.domObserved <= 0) fail(sReasons, `${tag}:ZERO_DOM_OBSERVATIONS`);
        if ((c.unexplainedMissing || 0) > 0) fail(sReasons, `${tag}:UNEXPLAINED_MISSING:${c.unexplainedMissing}`);
      }
      if (s.caughtUpAfterReconnect !== true) {
        fail(sReasons, `${tag}:NOT_CAUGHT_UP_AFTER_RECONNECT`);
      }
      const proof = s.disconnectProof;
      if (proof != null || req.requireDisconnectProof) {
        if (!proof || typeof proof !== "object") {
          markNotMeasured(sReasons, `${tag}.disconnectProof`);
        } else {
          if (proof.offlineCommandCompleted !== true) fail(sReasons, `${tag}:OFFLINE_COMMAND_NOT_COMPLETED`);
          if (proof.reconnectCommandCompleted !== true) fail(sReasons, `${tag}:RECONNECT_COMMAND_NOT_COMPLETED`);
          if (!isFiniteNum(proof.outageDurationMs) || proof.outageDurationMs < req.minOutageMs) {
            fail(sReasons, `${tag}:DISCONNECT_OUTAGE_TOO_SHORT:${proof.outageDurationMs ?? "null"}ms<${req.minOutageMs}ms`);
          }
          if (!proof.firstPostReconnectEventId || !proof.firstPostReconnectObservedAt) {
            fail(sReasons, `${tag}:MISSING_FIRST_POST_RECONNECT_EVENT`);
          }
          if (proof.expectedBootId && proof.firstPostReconnectBootId !== proof.expectedBootId) {
            fail(sReasons, `${tag}:WRONG_POST_RECONNECT_BOOT_ID:${proof.firstPostReconnectBootId}!=${proof.expectedBootId}`);
          }
          if (proof.expectedBootId && proof.finalBootId !== proof.expectedBootId) {
            fail(sReasons, `${tag}:WRONG_FINAL_BOOT_ID:${proof.finalBootId}!=${proof.expectedBootId}`);
          }
          if (!proof.finalEventId) {
            fail(sReasons, `${tag}:MISSING_FINAL_EVENT_ID`);
          }
          if (!isFiniteNum(proof.recoveryMs)) {
            markNotMeasured(sReasons, `${tag}.recoveryMs`);
          } else if (proof.recoveryMs > req.maxReconnectRecoveryMs) {
            fail(sReasons, `${tag}:RECONNECT_RECOVERY_SLOW:${proof.recoveryMs}ms>${req.maxReconnectRecoveryMs}ms`);
          }
        }
      }
      browserReasons.push(...sReasons);
      disconnectDetails.push({ sessionIdx: s.sessionIdx, owner: s.owner, passed: sReasons.length === 0, reasons: sReasons });
    }
    browserStatus = browserReasons.length === 0 ? "PASS" : "FAIL";
  }

  const passed = failures.length === 0;
  return {
    passed,
    status: passed ? "PASS" : "FAIL",
    failures,
    notMeasured,
    criteria: {
      diskAndDuration: { passed: diskReasons.length === 0, status: diskReasons.length === 0 ? "PASS" : "FAIL", reasons: diskReasons },
      isolation: { passed: isoReasons.length === 0, status: isoReasons.length === 0 ? "PASS" : "FAIL", reasons: isoReasons },
      completeness: { passed: compReasons.length === 0, status: compReasons.length === 0 ? "PASS" : "FAIL", reasons: compReasons, ...tenantDetails },
      latencies: { passed: latReasons.length === 0, status: latReasons.length === 0 ? "PASS" : "FAIL", reasons: latReasons },
      browserSessions: {
        passed: browserReasons.length === 0,
        status: browserStatus,
        reasons: browserReasons,
        continuous: continuousDetails,
        disconnect: disconnectDetails,
      },
    },
  };
}
