import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PgService, isMultiTenantEnabled } from '../pg/pg.service';
import { KafkaService } from '../kafka/kafka.service';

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
    publishLagMs: [] as number[],
    batchFlushMs: [] as number[],
  };

  resetLatencyWindows() {
    this.metrics.publishLagMs.length = 0;
    this.metrics.batchFlushMs.length = 0;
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
        created_at: string;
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

      const byTopic = new Map<string, { id: string; key: string; value: string; attempts: number; createdAtMs: number }[]>();
      for (const r of rows) {
        const list = byTopic.get(r.topic) || [];
        const payload = typeof r.payload_json === 'string' ? r.payload_json : JSON.stringify(r.payload_json);
        const createdAtMs = r.created_at ? Date.parse(r.created_at) : Date.now();
        list.push({ id: r.id, key: r.partition_key, value: payload, attempts: Number(r.attempts || 0), createdAtMs });
        byTopic.set(r.topic, list);
      }

      let publishedCount = 0;
      for (const [topic, batch] of byTopic.entries()) {
        const ok = await this.kafkaService.publishBatch(
          topic,
          batch.map(item => ({ key: item.key, value: item.value })),
        );
        const ids = batch.map(item => Number(item.id));
        if (ok) {
          await client.query(
            `UPDATE outbox SET status = 'PUBLISHED', published_at = now(), attempts = attempts + 1
             WHERE id = ANY($1::bigint[])`,
            [ids],
          );
          const nowMs = Date.now();
          for (const item of batch) {
            if (Number.isFinite(item.createdAtMs)) {
              this.metrics.publishLagMs.push(Math.max(0, nowMs - item.createdAtMs));
              if (this.metrics.publishLagMs.length > 2000) this.metrics.publishLagMs.shift();
            }
          }
          publishedCount += batch.length;
          this.metrics.publishedTotal += batch.length;
          this.metrics.lastBatchSize = batch.length;
          this.metrics.lastRunAt = nowMs;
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
    const pct = (arr: number[], p: number) => {
      if (!arr.length) return 0;
      const s = [...arr].sort((a, b) => a - b);
      return s[Math.min(s.length - 1, Math.floor(s.length * p))];
    };
    return {
      ...(rows[0] || { pending: 0, published: 0, dead_letter: 0, oldest_pending_sec: 0 }),
      publishLagMs: {
        p50: pct(this.metrics.publishLagMs, 0.5),
        p95: pct(this.metrics.publishLagMs, 0.95),
        p99: pct(this.metrics.publishLagMs, 0.99),
        samples: this.metrics.publishLagMs.length,
      },
      batchFlushMs: {
        p50: pct(this.metrics.batchFlushMs, 0.5),
        p95: pct(this.metrics.batchFlushMs, 0.95),
        p99: pct(this.metrics.batchFlushMs, 0.99),
        samples: this.metrics.batchFlushMs.length,
      },
      relay: {
        publishedTotal: this.metrics.publishedTotal,
        failedBatches: this.metrics.failedBatches,
        lastBatchSize: this.metrics.lastBatchSize,
        lastRunAt: this.metrics.lastRunAt,
      },
    };
  }
}
