import { Injectable, Logger, OnModuleDestroy, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { Pool, type PoolClient } from 'pg';

export function isMultiTenantEnabled(): boolean {
  return ['true', '1', 'yes'].includes((process.env.MULTI_TENANT_MODE || '').trim().toLowerCase());
}

@Injectable()
export class PgService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PgService.name);
  private appPool: Pool | null = null;
  private workerPool: Pool | null = null;
  private ready = false;
  readonly workerPoolWaitMs: number[] = [];

  readonly enabled = isMultiTenantEnabled() || Boolean(process.env.PG_HOST);

  async onModuleInit() {
    if (!this.enabled) {
      this.logger.log('PostgreSQL v2 pool disabled (single-tenant demo mode).');
      return;
    }

    const host = process.env.PG_HOST || '127.0.0.1';
    const port = Number(process.env.PG_PORT || 5432);
    const database = process.env.PG_DATABASE || 'agrimind_v2';

    this.appPool = new Pool({
      host,
      port,
      database,
      user: process.env.PG_APP_USER || 'agrimind_app',
      password: process.env.PG_APP_PASSWORD || 'agrimind_v2_app_dev',
      max: Number(process.env.PG_APP_POOL_MAX || 30),
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    });

    this.workerPool = new Pool({
      host,
      port,
      database,
      user: process.env.PG_WORKER_USER || 'agrimind_worker',
      password: process.env.PG_WORKER_PASSWORD || 'agrimind_v2_worker_dev',
      max: Number(process.env.PG_WORKER_POOL_MAX || 32),
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    });

    this.appPool.on('error', err => this.logger.warn(`PG appPool error: ${err.message}`));
    this.workerPool.on('error', err => this.logger.warn(`PG workerPool error: ${err.message}`));

    try {
      const res = await this.workerPool.query('SELECT 1 AS ok');
      this.ready = res.rows[0]?.ok === 1;
      this.logger.log(`✓ PostgreSQL v2 connected (${host}:${port}/${database}, RLS appPool + workerPool)`);
    } catch (err: any) {
      this.ready = false;
      this.logger.warn(`PostgreSQL v2 not yet reachable: ${err?.message}`);
    }
  }

  async onModuleDestroy() {
    await Promise.allSettled([this.appPool?.end(), this.workerPool?.end()]);
  }

  async isReady(): Promise<boolean> {
    if (!this.workerPool || !this.appPool) return false;
    try {
      const res = await this.appPool.query('SELECT 1 AS ok');
      this.ready = res.rows[0]?.ok === 1;
      return this.ready;
    } catch {
      this.ready = false;
      return false;
    }
  }

  /**
   * Executes a callback inside a PostgreSQL transaction as `agrimind_app` (NOBYPASSRLS)
   * with `SET LOCAL app.tenant_id = $1`. Guarantees default-deny and zero pool leakage.
   */
  async withTenant<T>(tenantId: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
    if (!this.appPool) {
      throw new ServiceUnavailableException('Kho dữ liệu nhiều người dùng chưa được kích hoạt.');
    }
    const cleanTenant = typeof tenantId === 'string' ? tenantId.trim() : '';
    if (!cleanTenant) {
      throw new ServiceUnavailableException('Thiếu ngữ cảnh chủ sở hữu (tenant_id).');
    }

    const client = await this.appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [cleanTenant]);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      await client.query('RESET app.tenant_id').catch(() => {});
      client.release();
    }
  }

  /**
   * Executes a callback as `agrimind_worker` inside a transaction (for credential lookup,
   * tenant provisioning, durable ingest receipts/outbox, and background workers).
   */
  async withWorker<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    if (!this.workerPool) {
      throw new ServiceUnavailableException('Kho dữ liệu worker chưa sẵn sàng.');
    }
    const waitStart = Date.now();
    const client = await this.workerPool.connect();
    const waitMs = Date.now() - waitStart;
    this.workerPoolWaitMs.push(waitMs);
    if (this.workerPoolWaitMs.length > 500) this.workerPoolWaitMs.shift();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  getPoolMetrics() {
    const sorted = [...this.workerPoolWaitMs].sort((a, b) => a - b);
    const pct = (p: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : 0);
    return {
      workerPool: this.workerPool
        ? {
            total: this.workerPool.totalCount,
            idle: this.workerPool.idleCount,
            waiting: this.workerPool.waitingCount,
            waitMsP50: pct(0.5),
            waitMsP95: pct(0.95),
            waitMsP99: pct(0.99),
          }
        : null,
      appPool: this.appPool
        ? {
            total: this.appPool.totalCount,
            idle: this.appPool.idleCount,
            waiting: this.appPool.waitingCount,
          }
        : null,
    };
  }

  /** Non-transactional single query on worker pool (read-only/health/metrics). */
  async workerQuery<T = any>(sql: string, params: any[] = []): Promise<T[]> {
    if (!this.workerPool) {
      throw new ServiceUnavailableException('Kho dữ liệu worker chưa sẵn sàng.');
    }
    const res = await this.workerPool.query(sql, params);
    return res.rows as T[];
  }
}
