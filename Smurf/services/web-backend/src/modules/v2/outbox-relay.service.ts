import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PgService, isMultiTenantEnabled } from '../pg/pg.service';
import { KafkaService } from '../kafka/kafka.service';

const ISO_WITH_TZ_RE =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}(?::?\d{2})?)$/i;

/**
 * PR44 (GS12): Preserve exact millisecond precision from `pg` timestamptz values.
 * - `Date` instances use `.getTime()` directly (never `Date.parse(DateObject)`, which strips ms!).
 * - Strings are parsed ONLY when they carry an explicit timezone (`Z` or `[+-]HH[:MM]`).
 * - Missing, naive (timezone-less), or invalid values return `null` (never silently coerced to `Date.now()`).
 */
export function parseOutboxCreatedAtMs(value: unknown): number | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed || !ISO_WITH_TZ_RE.test(trimmed)) return null;
    // Normalize space separator & short offset (+00 -> +00:00) for consistent V8 Date.parse
    let normalized = trimmed.replace(' ', 'T');
    if (/[+-]\d{2}$/.test(normalized)) normalized += ':00';
    // Truncate sub-millisecond microseconds (e.g. .925431 -> .925) if present so Date.parse stays exact
    normalized = normalized.replace(/(\.\d{3})\d+/, '$1');
    const ms = Date.parse(normalized);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

export interface OutboxLagSample {
  id: number;
  dbMarkLagMs: number | null;
  processAckLagMs: number | null;
}

function summarizeNumericSeries(arr: number[]) {
  if (!arr.length) {
    return { p50: null as number | null, p95: null as number | null, p99: null as number | null, samples: 0 };
  }
  const s = [...arr].sort((a, b) => a - b);
  const pick = (p: number) => Number(s[Math.min(s.length - 1, Math.floor(s.length * p))].toFixed(2));
  return {
    p50: pick(0.5),
    p95: pick(0.95),
    p99: pick(0.99),
    samples: s.length,
  };
}

/**
 * Compare DB-side mark lag (`published_at - created_at`) and Node process-side ack lag
 * (`processAckMs - created_at.getTime()`) strictly over the EXACT SAME published row IDs and window.
 */
export function summarizeOutboxLagWindow(samples: OutboxLagSample[]) {
  const shared = samples.filter(
    s =>
      typeof s.dbMarkLagMs === 'number' &&
      Number.isFinite(s.dbMarkLagMs) &&
      typeof s.processAckLagMs === 'number' &&
      Number.isFinite(s.processAckLagMs),
  );
  const dbSeries = shared.map(s => Math.max(0, s.dbMarkLagMs as number));
  const procSeries = shared.map(s => Math.max(0, s.processAckLagMs as number));
  const deltas = shared.map(s => Number(((s.processAckLagMs as number) - (s.dbMarkLagMs as number)).toFixed(2)));
  const sortedDeltas = [...deltas].sort((a, b) => a - b);
  const medianDelta = sortedDeltas.length ? sortedDeltas[Math.floor(sortedDeltas.length / 2)] : null;
  const ids = shared.map(s => s.id);
  const minId = ids.length ? Math.min(...ids) : null;
  const maxId = ids.length ? Math.max(...ids) : null;

  return {
    dbMarkLagMs: summarizeNumericSeries(dbSeries),
    processAckLagMs: summarizeNumericSeries(procSeries),
    comparisonWindow: {
      sharedSampleCount: shared.length,
      totalWindowRows: samples.length,
      minId,
      maxId,
      medianDeltaProcessMinusDbMs: medianDelta,
      definitions: {
        dbMarkLagMs: 'PostgreSQL EXTRACT(EPOCH FROM (published_at - created_at)) * 1000',
        processAckLagMs: 'Node process (ackAtMs - created_at.getTime()) after UPDATE ... RETURNING',
      },
    },
  };
}

@Injectable()
export class OutboxRelayService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OutboxRelayService.name);
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private stopping = false;

  readonly metrics = {
    publishedTotal: 0,
    failedBatches: 0,
    lastBatchSize: 0,
    lastRunAt: 0,
    missingCreatedAtCount: 0,
    publishLagMs: [] as number[],
    lagSamples: [] as OutboxLagSample[],
    batchFlushMs: [] as number[],
  };

  resetLatencyWindows() {
    this.metrics.publishLagMs.length = 0;
    this.metrics.lagSamples.length = 0;
    this.metrics.batchFlushMs.length = 0;
    this.metrics.missingCreatedAtCount = 0;
  }

  constructor(
    private readonly pg: PgService,
    private readonly kafkaService: KafkaService,
  ) {}

  onModuleInit() {
    if (!isMultiTenantEnabled() && !this.pg.enabled) return;
    if (process.env.OUTBOX_RELAY_ENABLED === 'false') {
      this.logger.log('OutboxRelayService disabled on this replica (OUTBOX_RELAY_ENABLED=false).');
      return;
    }
    this.scheduleNext(300);
    this.logger.log('✓ OutboxRelayService started (multi-replica SKIP LOCKED PG outbox -> Redpanda v2)');
  }

  onModuleDestroy() {
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
  }

  private scheduleNext(delayMs: number) {
    if (this.stopping) return;
    this.timer = setTimeout(() => void this.tick(), delayMs);
    this.timer.unref();
  }

  private async tick() {
    if (this.running || this.stopping) return;
    this.running = true;
    let nextDelay = 150;
    try {
      const processed = await this.flushOnce(200);
      if (processed >= 50) nextDelay = 30; // Drain backlog swiftly during catch-up / 100-device load
    } catch (err: any) {
      this.metrics.failedBatches++;
      this.logger.warn(`Outbox tick error: ${err?.message}`);
      nextDelay = 1000;
    } finally {
      this.running = false;
      this.scheduleNext(nextDelay);
    }
  }

  async flushOnce(limit = 200): Promise<number> {
    if (!this.kafkaService.getConnectionStatus().producer) {
      return 0;
    }
    const flushStartedMs = Date.now();
    // PR21: Atomic row-level lock with FOR UPDATE SKIP LOCKED ensures multi-replica gateways
    // never claim or double-publish the exact same pending outbox rows!
    return this.pg.withWorker(async client => {
      const res = await client.query<{
        id: string;
        topic: string;
        partition_key: string;
        event_id: string;
        payload_json: any;
        attempts: number;
        created_at: Date | string | null;
      }>(
        `SELECT id, topic, partition_key, event_id, payload_json, attempts, created_at
         FROM outbox
         WHERE status = 'PENDING' AND next_retry_at <= now()
         ORDER BY id ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED`,
        [limit],
      );
      const rows = res.rows;
      if (!rows.length) return 0;

      const byTopic = new Map<
        string,
        { id: number; key: string; value: string; attempts: number; createdAtMs: number | null }[]
      >();
      for (const r of rows) {
        const list = byTopic.get(r.topic) || [];
        const payload = typeof r.payload_json === 'string' ? r.payload_json : JSON.stringify(r.payload_json);
        const createdAtMs = parseOutboxCreatedAtMs(r.created_at);
        if (createdAtMs === null) this.metrics.missingCreatedAtCount++;
        list.push({
          id: Number(r.id),
          key: r.partition_key,
          value: payload,
          attempts: Number(r.attempts || 0),
          createdAtMs,
        });
        byTopic.set(r.topic, list);
      }

      let publishedCount = 0;
      for (const [topic, batch] of byTopic.entries()) {
        const ok = await this.kafkaService.publishBatch(
          topic,
          batch.map(item => ({ key: item.key, value: item.value })),
        );
        const ids = batch.map(item => item.id);
        if (ok) {
          // Record DB-side (published_at - created_at) AND process-side (ackAtMs - createdAtMs)
          // over the EXACT SAME row IDs in one atomic RETURNING query (PR44 / GS12).
          const upd = await client.query<{ id: string; db_mark_lag_ms: number | null }>(
            `UPDATE outbox
             SET status = 'PUBLISHED', published_at = now(), attempts = attempts + 1
             WHERE id = ANY($1::bigint[])
             RETURNING id, EXTRACT(EPOCH FROM (published_at - created_at)) * 1000.0 AS db_mark_lag_ms`,
            [ids],
          );
          const processAckMs = Date.now();
          const dbLagById = new Map<number, number | null>();
          for (const u of upd.rows) {
            const v = u.db_mark_lag_ms !== null && u.db_mark_lag_ms !== undefined ? Number(u.db_mark_lag_ms) : null;
            dbLagById.set(Number(u.id), v !== null && Number.isFinite(v) ? Math.max(0, v) : null);
          }

          for (const item of batch) {
            const procLag =
              item.createdAtMs !== null && Number.isFinite(item.createdAtMs)
                ? Math.max(0, processAckMs - item.createdAtMs)
                : null;
            const dbLag = dbLagById.has(item.id) ? (dbLagById.get(item.id) ?? null) : null;
            if (procLag !== null) {
              this.metrics.publishLagMs.push(procLag);
              if (this.metrics.publishLagMs.length > 2000) this.metrics.publishLagMs.shift();
            }
            this.metrics.lagSamples.push({ id: item.id, dbMarkLagMs: dbLag, processAckLagMs: procLag });
            if (this.metrics.lagSamples.length > 2000) this.metrics.lagSamples.shift();
          }
          publishedCount += batch.length;
          this.metrics.publishedTotal += batch.length;
          this.metrics.lastBatchSize = batch.length;
          this.metrics.lastRunAt = processAckMs;
        } else {
          this.metrics.failedBatches++;
          await client.query(
            `UPDATE outbox
             SET attempts = attempts + 1,
                 last_error = 'Kafka producer unavailable',
                 next_retry_at = now() + (LEAST(10, POWER(2, LEAST(attempts, 4))) * interval '1 second')
             WHERE id = ANY($1::bigint[])`,
            [ids],
          );
        }
      }
      if (publishedCount > 0) {
        this.metrics.batchFlushMs.push(Date.now() - flushStartedMs);
        if (this.metrics.batchFlushMs.length > 2000) this.metrics.batchFlushMs.shift();
      }
      return publishedCount;
    });
  }

  async getOutboxStats() {
    const rows = await this.pg.workerQuery(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'PENDING')::int AS pending,
         COUNT(*) FILTER (WHERE status = 'PUBLISHED')::int AS published,
         COUNT(*) FILTER (WHERE status = 'DEAD_LETTER')::int AS dead_letter,
         COALESCE(EXTRACT(EPOCH FROM (now() - MIN(created_at) FILTER (WHERE status = 'PENDING'))), 0)::double precision AS oldest_pending_sec
       FROM outbox`,
    );
    const windowSummary = summarizeOutboxLagWindow(this.metrics.lagSamples);
    const batchSummary = summarizeNumericSeries(this.metrics.batchFlushMs);
    return {
      ...(rows[0] || { pending: 0, published: 0, dead_letter: 0, oldest_pending_sec: 0 }),
      // Backward-compatible key aligned strictly to processAckLagMs (with exact ms precision!)
      publishLagMs: windowSummary.processAckLagMs,
      dbMarkLagMs: windowSummary.dbMarkLagMs,
      processAckLagMs: windowSummary.processAckLagMs,
      lagComparisonWindow: {
        ...windowSummary.comparisonWindow,
        missingCreatedAtCount: this.metrics.missingCreatedAtCount,
      },
      batchFlushMs: batchSummary,
      relay: {
        publishedTotal: this.metrics.publishedTotal,
        failedBatches: this.metrics.failedBatches,
        lastBatchSize: this.metrics.lastBatchSize,
        lastRunAt: this.metrics.lastRunAt,
      },
    };
  }
}
