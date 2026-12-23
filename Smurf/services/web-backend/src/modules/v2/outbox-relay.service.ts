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
  };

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
      }>(
        `SELECT id, topic, partition_key, event_id, payload_json, attempts
         FROM outbox
         WHERE status = 'PENDING' AND next_retry_at <= now()
         ORDER BY id ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED`,
        [limit],
      );
      const rows = res.rows;
      if (!rows.length) return 0;

      const byTopic = new Map<string, { id: string; key: string; value: string; attempts: number }[]>();
      for (const r of rows) {
        const list = byTopic.get(r.topic) || [];
        const payload = typeof r.payload_json === 'string' ? r.payload_json : JSON.stringify(r.payload_json);
        list.push({ id: r.id, key: r.partition_key, value: payload, attempts: Number(r.attempts || 0) });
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
          publishedCount += batch.length;
          this.metrics.publishedTotal += batch.length;
          this.metrics.lastBatchSize = batch.length;
          this.metrics.lastRunAt = Date.now();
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
    return {
      ...(rows[0] || { pending: 0, published: 0, dead_letter: 0, oldest_pending_sec: 0 }),
      relay: this.metrics,
    };
  }
}
