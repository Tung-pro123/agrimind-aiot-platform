import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { PgService } from '../pg/pg.service';
import {
  CANONICAL_METRICS_V2,
  assertUuid,
  hashSecret,
} from '../pg/tenant.repository';
import { KafkaService } from '../kafka/kafka.service';

const METRIC_META = new Map<string, (typeof CANONICAL_METRICS_V2)[number]>(
  CANONICAL_METRICS_V2.map(m => [m.key, m]),
);

const ISO_TZ_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
const MAX_PAYLOAD_BYTES = 64 * 1024;
const MAX_OUTBOX_BACKLOG = Number(process.env.MAX_OUTBOX_BACKLOG || 50000);

// Token-bucket rate limits: 1 Hz nominal, 2/sec catch-up, burst 5 per device; fair cap per tenant
interface TokenBucket {
  tokens: number;
  lastRefillMs: number;
}

export interface IngestInput {
  boot_id?: unknown;
  seq?: unknown;
  measured_at?: unknown;
  event_time?: unknown;
  timestamp?: unknown;
  metrics?: unknown;
  simulation_id?: unknown;
  [key: string]: unknown;
}

@Injectable()
export class IngestV2Service {
  private readonly logger = new Logger(IngestV2Service.name);
  private readonly deviceBuckets = new Map<string, TokenBucket>();
  private readonly tenantBuckets = new Map<string, TokenBucket>();
  // PR20: Throttle credential last_used_at write (once per 30s) & cache pending outbox check (1s TTL)
  private readonly credLastUsedFlush = new Map<string, number>();
  private cachedOutboxPending = 0;
  private cachedOutboxPendingAt = 0;

  // Lightweight runtime telemetry metrics (PR09 / PR19 / PR20)
  readonly stats = {
    accepted: 0,
    duplicates: 0,
    conflicts: 0,
    rejected: 0,
    rateLimited: 0,
    outboxIntegrityErrors: 0,
    ingestLatenciesMs: [] as number[],
    txLatenciesMs: [] as number[],
  };

  resetLatencyWindows() {
    this.stats.ingestLatenciesMs.length = 0;
    this.stats.txLatenciesMs.length = 0;
  }

  constructor(
    private readonly pg: PgService,
    private readonly kafkaService: KafkaService,
  ) {}

  private consumeToken(
    map: Map<string, TokenBucket>,
    key: string,
    ratePerSec: number,
    burst: number,
  ): { allowed: boolean; retryAfterSec: number } {
    const now = Date.now();
    const b = map.get(key) || { tokens: burst, lastRefillMs: now };
    const elapsedSec = Math.max(0, (now - b.lastRefillMs) / 1000);
    b.tokens = Math.min(burst, b.tokens + elapsedSec * ratePerSec);
    b.lastRefillMs = now;
    if (b.tokens < 1) {
      map.set(key, b);
      const waitSec = Math.max(1, Math.ceil((1 - b.tokens) / ratePerSec));
      return { allowed: false, retryAfterSec: waitSec };
    }
    b.tokens -= 1;
    map.set(key, b);
    return { allowed: true, retryAfterSec: 0 };
  }

  private enforceQuotas(tenantId: string, deviceId: string, source: 'live' | 'test' | 'sim') {
    if (source === 'test') return;
    const devRate = Number(process.env.DEVICE_INGEST_RATE_PER_SEC || 2.5);
    const devBurst = Number(process.env.DEVICE_INGEST_BURST || 8);
    const tenantRate = Number(process.env.TENANT_INGEST_RATE_PER_SEC || 250);
    const tenantBurst = Number(process.env.TENANT_INGEST_BURST || 500);

    const dCheck = this.consumeToken(this.deviceBuckets, deviceId, devRate, devBurst);
    if (!dCheck.allowed) {
      this.stats.rateLimited++;
      throw new HttpException(
        {
          message: `Thiết bị gửi vượt ngưỡng tốc độ cho phép. Thử lại sau ${dCheck.retryAfterSec}s.`,
          retry_after_sec: dCheck.retryAfterSec,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const tCheck = this.consumeToken(this.tenantBuckets, tenantId, tenantRate, tenantBurst);
    if (!tCheck.allowed) {
      this.stats.rateLimited++;
      throw new HttpException(
        {
          message: `Không gian dữ liệu vượt ngưỡng tốc độ tiếp nhận chung. Thử lại sau ${tCheck.retryAfterSec}s.`,
          retry_after_sec: tCheck.retryAfterSec,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  normalizeAndValidatePayload(
    rawPayload: IngestInput,
    fieldMapping: Record<string, string>,
    options: { requireBootSeq: boolean; defaultBootId?: string; defaultSeq?: number },
  ): {
    bootId: string;
    seq: number;
    eventTimeIso: string;
    metrics: Record<string, number>;
    warnings: string[];
  } {
    if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
      throw new BadRequestException('Payload phải là đối tượng JSON hợp lệ.');
    }
    if (Buffer.byteLength(JSON.stringify(rawPayload), 'utf8') > MAX_PAYLOAD_BYTES) {
      throw new HttpException('Payload vượt quá giới hạn 64 KB.', HttpStatus.PAYLOAD_TOO_LARGE);
    }

    const bootIdRaw =
      typeof rawPayload.boot_id === 'string' && rawPayload.boot_id.trim()
        ? rawPayload.boot_id.trim().slice(0, 64)
        : options.defaultBootId || '';
    if (!bootIdRaw && options.requireBootSeq) {
      throw new HttpException(
        { message: 'Thiếu trường bắt buộc boot_id (chuỗi nhận diện phiên khởi động thiết bị).', field: 'boot_id' },
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }

    const seqRaw = rawPayload.seq !== undefined ? Number(rawPayload.seq) : options.defaultSeq;
    if (!Number.isInteger(seqRaw) || (seqRaw as number) < 0) {
      throw new HttpException(
        { message: 'Trường seq phải là số nguyên không âm (>= 0).', field: 'seq' },
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }

    // Parse measured_at / event_time (strict UTC ISO with TZ or unix epoch)
    const timeCandidate = rawPayload.measured_at ?? rawPayload.event_time ?? rawPayload.timestamp;
    let eventTimeMs: number;
    if (timeCandidate === undefined || timeCandidate === null || timeCandidate === '') {
      eventTimeMs = Date.now();
    } else if (typeof timeCandidate === 'string') {
      if (!ISO_TZ_RE.test(timeCandidate.trim())) {
        throw new HttpException(
          {
            message: 'Thời gian đo (measured_at) phải theo chuẩn ISO-8601 có múi giờ UTC (VD: 2026-12-23T08:00:00.000Z).',
            field: 'measured_at',
          },
          HttpStatus.UNPROCESSABLE_ENTITY,
        );
      }
      eventTimeMs = Date.parse(timeCandidate.trim());
    } else if (typeof timeCandidate === 'number' && Number.isFinite(timeCandidate)) {
      eventTimeMs = timeCandidate > 1e11 ? timeCandidate : timeCandidate * 1000;
    } else {
      throw new HttpException(
        { message: 'Định dạng thời gian đo (measured_at) không hợp lệ.', field: 'measured_at' },
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }

    if (!Number.isFinite(eventTimeMs)) {
      throw new HttpException({ message: 'Thời gian đo không hợp lệ.', field: 'measured_at' }, HttpStatus.UNPROCESSABLE_ENTITY);
    }
    if (eventTimeMs > Date.now() + MAX_FUTURE_SKEW_MS) {
      throw new HttpException(
        { message: 'Đồng hồ thiết bị chạy nhanh hơn máy chủ quá 5 phút. Hãy đồng bộ NTP.', field: 'measured_at' },
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }

    // Flatten source metrics (support nested `metrics: {...}` or flat object)
    const sourceDict: Record<string, unknown> = {};
    const nestedMetrics = rawPayload.metrics;
    if (nestedMetrics && typeof nestedMetrics === 'object' && !Array.isArray(nestedMetrics)) {
      Object.assign(sourceDict, nestedMetrics);
    }
    for (const [k, v] of Object.entries(rawPayload)) {
      if (!['boot_id', 'seq', 'measured_at', 'event_time', 'timestamp', 'metrics', 'simulation_id'].includes(k)) {
        if (!(k in sourceDict)) sourceDict[k] = v;
      }
    }

    const mapped: Record<string, number> = {};
    const warnings: string[] = [];

    const readSource = (srcKey: string): unknown => {
      if (srcKey in sourceDict) return sourceDict[srcKey];
      if (srcKey.includes('.')) {
        let cur: any = rawPayload;
        for (const part of srcKey.split('.')) {
          if (!cur || typeof cur !== 'object' || !(part in cur)) return undefined;
          cur = cur[part];
        }
        return cur;
      }
      return undefined;
    };

    const assignCanonical = (targetKey: string, rawVal: unknown, originField: string) => {
      const meta = METRIC_META.get(targetKey);
      if (!meta) return;
      if (rawVal === undefined || rawVal === null || rawVal === '') return; // never turn missing into 0
      if (typeof rawVal === 'boolean') {
        if (targetKey === 'pump_on') {
          mapped[targetKey] = rawVal ? 1 : 0;
          return;
        }
        throw new HttpException(
          {
            message: `Trường "${originField}" -> "${targetKey}" phải là số thực (${meta.unit || 'số'}), không nhận boolean.`,
            field: originField,
            expected_metric: targetKey,
            expected_unit: meta.unit,
          },
          HttpStatus.UNPROCESSABLE_ENTITY,
        );
      }
      if (targetKey === 'pump_on' && typeof rawVal === 'string') {
        const up = rawVal.trim().toUpperCase();
        if (['ON', '1', 'TRUE'].includes(up)) {
          mapped[targetKey] = 1;
          return;
        }
        if (['OFF', '0', 'FALSE'].includes(up)) {
          mapped[targetKey] = 0;
          return;
        }
      }
      const num = typeof rawVal === 'number' ? rawVal : typeof rawVal === 'string' ? Number(rawVal) : NaN;
      if (!Number.isFinite(num)) {
        throw new HttpException(
          {
            message: `Giá trị của "${originField}" không phải số hữu hạn hợp lệ cho ${meta.label} (${meta.unit}).`,
            field: originField,
            expected_metric: targetKey,
            expected_unit: meta.unit,
          },
          HttpStatus.UNPROCESSABLE_ENTITY,
        );
      }
      if (num < meta.min || num > meta.max) {
        throw new HttpException(
          {
            message: `Giá trị ${originField}=${num} vượt phạm vi kỹ thuật của ${meta.label} [${meta.min}, ${meta.max}]${meta.unit}.`,
            field: originField,
            expected_metric: targetKey,
            expected_unit: meta.unit,
            expected_range: [meta.min, meta.max],
          },
          HttpStatus.UNPROCESSABLE_ENTITY,
        );
      }
      mapped[targetKey] = Number(num.toFixed(4));
    };

    // 1. Apply configured field mappings
    for (const [srcKey, targetKey] of Object.entries(fieldMapping || {})) {
      const val = readSource(srcKey);
      if (val !== undefined) {
        assignCanonical(targetKey, val, srcKey);
      }
    }

    // 2. Accept already-canonical metric keys directly if not yet populated
    for (const [k, v] of Object.entries(sourceDict)) {
      if (METRIC_META.has(k) && !(k in mapped)) {
        assignCanonical(k, v, k);
      }
    }

    if (Object.keys(mapped).length === 0) {
      throw new HttpException(
        {
          message:
            'Không trích xuất được chỉ số cảm biến hợp lệ nào. Hãy kiểm tra lại bảng ánh xạ trường JSON và đơn vị.',
          field: 'metrics',
          expected_mapping: fieldMapping,
        },
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }

    for (const [srcKey, targetKey] of Object.entries(fieldMapping || {})) {
      if (!(targetKey in mapped)) {
        warnings.push(`Chưa thấy trường "${srcKey}" (${targetKey}) trong mẫu.`);
      }
    }

    return {
      bootId: bootIdRaw || `auto-${randomUUID().slice(0, 8)}`,
      seq: seqRaw as number,
      eventTimeIso: new Date(eventTimeMs).toISOString(),
      metrics: mapped,
      warnings,
    };
  }

  /** Dry-run mapping preview: never persists to telemetry_raw or latest_telemetry. */
  async previewMapping(tenantId: string, deviceId: string, body: { payload?: IngestInput; fieldMapping?: Record<string, string> }) {
    const cleanId = assertUuid(deviceId, 'Mã thiết bị');
    const device = await this.pg.withTenant(tenantId, async client => {
      const res = await client.query(
        `SELECT d.device_id, d.display_code, d.name, d.device_type, d.farm_id, d.zone_id, d.mapping_version,
                mm.mapping_json
         FROM devices d
         LEFT JOIN metric_mappings mm ON mm.device_id = d.device_id AND mm.version = d.mapping_version
         WHERE d.device_id = $1`,
        [cleanId],
      );
      if (!res.rows.length) throw new NotFoundException('Không tìm thấy thiết bị.');
      return res.rows[0];
    });

    const effectiveMapping =
      body?.fieldMapping && typeof body.fieldMapping === 'object' ? body.fieldMapping : device.mapping_json || {};
    const normalized = this.normalizeAndValidatePayload(
      (body?.payload ?? body) as IngestInput,
      effectiveMapping,
      { requireBootSeq: false, defaultBootId: 'preview-01', defaultSeq: 0 },
    );

    return {
      previewOnly: true,
      persisted: false,
      deviceId: cleanId,
      displayCode: device.display_code,
      event_time: normalized.eventTimeIso,
      boot_id: normalized.bootId,
      seq: normalized.seq,
      metrics: normalized.metrics,
      warnings: normalized.warnings,
    };
  }

  /** Public HTTPS hardware endpoint authenticated strictly by X-Device-Key SHA-256.
   * PR26: Executes auth lookup + durable write inside a SINGLE workerPool connection checkout,
   * halving PG pool contention under 100 Hz bursts while keeping instant real-time key revocation! */
  async ingestByHttpsKey(apiKey: string | undefined, rawPayload: IngestInput) {
    const cleanKey = (apiKey || '').trim();
    if (!cleanKey) {
      this.stats.rejected++;
      throw new UnauthorizedException('Thiếu khóa xác thực thiết bị (X-Device-Key).');
    }
    const keyHash = hashSecret(cleanKey);

    return this.commitIngestFromHttpsKey(keyHash, rawPayload);
  }

  private async commitIngestFromHttpsKey(keyHash: string, rawPayload: IngestInput) {
    const startedMs = Date.now();
    const txStartedMs = Date.now();
    let rejectRecord: { tenantId: string | null; deviceId: string | null; code: string; detail: string } | null = null;
    try {
      const txResult = await this.pg.withWorker(async client => {
        const lookupRes = await client.query(
          `SELECT c.credential_id, c.status AS cred_status, c.expires_at,
                  d.device_id, d.tenant_id, d.farm_id, d.zone_id, d.display_code, d.name, d.device_type,
                  d.status AS device_status, d.binding_version, d.mapping_version, d.sample_interval_sec,
                  t.status AS tenant_status,
                  mm.mapping_json,
                  db.effective_from AS binding_effective_from
           FROM device_credentials c
           JOIN devices d ON d.device_id = c.device_id AND d.tenant_id = c.tenant_id
           JOIN tenants t ON t.tenant_id = d.tenant_id
           LEFT JOIN metric_mappings mm ON mm.device_id = d.device_id AND mm.version = d.mapping_version
           LEFT JOIN device_bindings db ON db.device_id = d.device_id AND db.tenant_id = d.tenant_id AND db.version = d.binding_version AND db.effective_to IS NULL
           WHERE c.key_hash = $1 AND c.transport = 'https'
           LIMIT 1`,
          [keyHash],
        );
        if (!lookupRes.rows.length) {
          this.stats.rejected++;
          rejectRecord = { tenantId: null, deviceId: null, code: 'INVALID_KEY', detail: 'Unknown X-Device-Key' };
          throw new UnauthorizedException('API Key thiết bị không hợp lệ hoặc đã bị thu hồi.');
        }
        const row = lookupRes.rows[0];
        if (row.cred_status !== 'ACTIVE' || (row.expires_at && Date.parse(row.expires_at) <= Date.now())) {
          this.stats.rejected++;
          throw new UnauthorizedException('API Key thiết bị đã hết hạn hoặc bị thu hồi.');
        }
        if (row.tenant_status !== 'ACTIVE' || row.device_status !== 'ACTIVE') {
          this.stats.rejected++;
          throw new ForbiddenException('Thiết bị hoặc không gian dữ liệu đang tạm ngưng.');
        }
        this.enforceQuotas(row.tenant_id, row.device_id, 'live');
        let normalized;
        try {
          normalized = this.normalizeAndValidatePayload(rawPayload, row.mapping_json || {}, {
            requireBootSeq: true,
          });
        } catch (err: any) {
          this.stats.rejected++;
          rejectRecord = {
            tenantId: row.tenant_id,
            deviceId: row.device_id,
            code: 'VALIDATION_FAILED',
            detail: err?.message || 'Validation failed',
          };
          throw err;
        }
        const out = await this.executeIngestTxOnClient(client, row, rawPayload, normalized, {
          source: 'live',
          transport: 'https',
          credentialId: row.credential_id,
        });
        return { ...out, deviceId: row.device_id };
      });

      const txElapsed = Date.now() - txStartedMs;
      const elapsed = Date.now() - startedMs;
      this.stats.txLatenciesMs.push(txElapsed);
      if (this.stats.txLatenciesMs.length > 2000) this.stats.txLatenciesMs.shift();
      this.stats.ingestLatenciesMs.push(elapsed);
      if (this.stats.ingestLatenciesMs.length > 2000) this.stats.ingestLatenciesMs.shift();

      if (txResult.kind === 'CONFLICT') {
        this.stats.conflicts++;
        throw new ConflictException({
          message: 'Trùng (boot_id, seq) nhưng nội dung khác với mẫu đã ghi nhận trước đó.',
          receipt_id: txResult.receiptId,
          event_id: txResult.eventId,
        });
      }
      if (txResult.kind === 'DUPLICATE') {
        this.stats.duplicates++;
        return {
          httpStatus: HttpStatus.OK,
          body: {
            status: 'DUPLICATE_IGNORED',
            duplicate: true,
            receipt_id: txResult.receiptId,
            event_id: txResult.eventId,
            device_id: txResult.deviceId,
            source: 'live',
          },
        };
      }
      this.stats.accepted++;
      const kafkaReady = this.kafkaService.getConnectionStatus().producer;
      return {
        httpStatus: HttpStatus.ACCEPTED,
        body: {
          status: 'ACCEPTED',
          duplicate: false,
          receipt_id: txResult.receiptId,
          event_id: txResult.eventId,
          device_id: txResult.deviceId,
          source: 'live',
          processing_state: kafkaReady ? 'QUEUED_FOR_STREAM' : 'SAVED_PENDING_STREAM',
          received_at: txResult.receivedAtIso,
          persisted_at: txResult.persistedAt,
          server_processing_ms: elapsed,
          event: txResult.eventV2,
        },
      };
    } catch (err: any) {
      if (rejectRecord) {
        await this.recordRejected(rejectRecord.tenantId, rejectRecord.deviceId, 'https', rejectRecord.code, rejectRecord.detail);
      }
      if (err instanceof HttpException) throw err;
      this.logger.error(`Durable HTTPS ingest DB transaction failed: ${err?.message}`);
      throw new ServiceUnavailableException(
        'Kho lưu trữ tiếp nhận tạm thời chưa sẵn sàng. Mẫu chưa được lưu, thiết bị hãy thử gửi lại.',
      );
    }
  }

  /** Internal MQTT Bridge endpoint (PR06): trusts verified deviceUuid from broker ACL + internal service token. */
  async ingestFromInternalMqttBridge(deviceUuid: string, rawPayload: IngestInput) {
    const cleanId = assertUuid(deviceUuid, 'Device UUID');
    const lookup = await this.pg.workerQuery(
      `SELECT d.device_id, d.tenant_id, d.farm_id, d.zone_id, d.display_code, d.name, d.device_type,
              d.status AS device_status, d.binding_version, d.mapping_version, d.sample_interval_sec,
              t.status AS tenant_status,
              mm.mapping_json
       FROM devices d
       JOIN tenants t ON t.tenant_id = d.tenant_id
       LEFT JOIN metric_mappings mm ON mm.device_id = d.device_id AND mm.version = d.mapping_version
       WHERE d.device_id = $1
       LIMIT 1`,
      [cleanId],
    );

    if (!lookup.length) {
      this.stats.rejected++;
      await this.recordRejected(null, cleanId, 'mqtt', 'UNKNOWN_DEVICE', 'Device UUID not registered');
      throw new NotFoundException('Thiết bị MQTT chưa được đăng ký.');
    }
    const row = lookup[0];
    if (row.tenant_status !== 'ACTIVE' || row.device_status !== 'ACTIVE') {
      this.stats.rejected++;
      throw new ForbiddenException('Thiết bị đang tạm ngưng hoặc không hoạt động.');
    }

    // Ensure device still has an active MQTT credential
    const activeCred = await this.pg.workerQuery(
      `SELECT credential_id FROM device_credentials
       WHERE device_id = $1 AND tenant_id = $2 AND transport = 'mqtt' AND status = 'ACTIVE'
       LIMIT 1`,
      [cleanId, row.tenant_id],
    );
    if (!activeCred.length) {
      this.stats.rejected++;
      throw new UnauthorizedException('Thiết bị không còn chứng thực MQTT đang hoạt động.');
    }

    return this.commitIngest(row, rawPayload, {
      source: 'live',
      transport: 'mqtt',
      requireBootSeq: true,
      credentialId: activeCred[0].credential_id,
    });
  }

  /** Authenticated web test endpoint: writes strictly under source='test' (NEVER affects live online state!). */
  async ingestWebTest(tenantId: string, deviceId: string, rawPayload: IngestInput) {
    const cleanId = assertUuid(deviceId, 'Mã thiết bị');
    const row = await this.pg.withTenant(tenantId, async client => {
      const res = await client.query(
        `SELECT d.device_id, d.tenant_id, d.farm_id, d.zone_id, d.display_code, d.name, d.device_type,
                d.status AS device_status, d.binding_version, d.mapping_version, d.sample_interval_sec,
                mm.mapping_json
         FROM devices d
         LEFT JOIN metric_mappings mm ON mm.device_id = d.device_id AND mm.version = d.mapping_version
         WHERE d.device_id = $1`,
        [cleanId],
      );
      if (!res.rows.length) throw new NotFoundException('Không tìm thấy thiết bị.');
      return res.rows[0];
    });

    if (row.device_status === 'DECOMMISSIONED') {
      throw new ForbiddenException('Thiết bị đã ngừng đăng ký.');
    }

    return this.commitIngest(row, rawPayload, {
      source: 'test',
      transport: 'web_tester',
      requireBootSeq: false,
      defaultBootId: `webtest-${Date.now()}`,
      defaultSeq: 0,
    });
  }

  private async commitIngest(
    deviceRow: any,
    rawPayload: IngestInput,
    opts: {
      source: 'live' | 'test' | 'sim';
      transport: 'https' | 'mqtt' | 'web_tester' | 'simulator';
      requireBootSeq: boolean;
      defaultBootId?: string;
      defaultSeq?: number;
      credentialId?: string;
    },
  ) {
    const startedMs = Date.now();
    this.enforceQuotas(deviceRow.tenant_id, deviceRow.device_id, opts.source);

    let normalized;
    try {
      normalized = this.normalizeAndValidatePayload(rawPayload, deviceRow.mapping_json || {}, {
        requireBootSeq: opts.requireBootSeq,
        defaultBootId: opts.defaultBootId,
        defaultSeq: opts.defaultSeq,
      });
    } catch (err: any) {
      this.stats.rejected++;
      await this.recordRejected(
        deviceRow.tenant_id,
        deviceRow.device_id,
        opts.transport,
        'VALIDATION_FAILED',
        err?.message || 'Validation failed',
      );
      throw err;
    }

    const txStartedMs = Date.now();
    try {
      const txResult = await this.pg.withWorker(async client =>
        this.executeIngestTxOnClient(client, deviceRow, rawPayload, normalized, {
          source: opts.source,
          transport: opts.transport,
          credentialId: opts.credentialId,
        }),
      );

      const txElapsed = Date.now() - txStartedMs;
      const elapsed = Date.now() - startedMs;
      this.stats.txLatenciesMs.push(txElapsed);
      if (this.stats.txLatenciesMs.length > 2000) this.stats.txLatenciesMs.shift();
      this.stats.ingestLatenciesMs.push(elapsed);
      if (this.stats.ingestLatenciesMs.length > 2000) this.stats.ingestLatenciesMs.shift();

      if (txResult.kind === 'CONFLICT') {
        this.stats.conflicts++;
        throw new ConflictException({
          message: 'Trùng (boot_id, seq) nhưng nội dung khác với mẫu đã ghi nhận trước đó.',
          receipt_id: txResult.receiptId,
          event_id: txResult.eventId,
        });
      }

      if (txResult.kind === 'DUPLICATE') {
        this.stats.duplicates++;
        return {
          httpStatus: HttpStatus.OK,
          body: {
            status: 'DUPLICATE_IGNORED',
            duplicate: true,
            receipt_id: txResult.receiptId,
            event_id: txResult.eventId,
            device_id: deviceRow.device_id,
            source: opts.source,
          },
        };
      }

      this.stats.accepted++;
      const kafkaReady = this.kafkaService.getConnectionStatus().producer;
      return {
        httpStatus: HttpStatus.ACCEPTED,
        body: {
          status: 'ACCEPTED',
          duplicate: false,
          receipt_id: txResult.receiptId,
          event_id: txResult.eventId,
          device_id: deviceRow.device_id,
          source: opts.source,
          processing_state: kafkaReady ? 'QUEUED_FOR_STREAM' : 'SAVED_PENDING_STREAM',
          received_at: txResult.receivedAtIso,
          persisted_at: txResult.persistedAt,
          server_processing_ms: elapsed,
          event: txResult.eventV2,
        },
      };
    } catch (err: any) {
      if (err instanceof HttpException) throw err;
      this.logger.error(`Durable ingest DB transaction failed: ${err?.message}`);
      throw new ServiceUnavailableException(
        'Kho lưu trữ tiếp nhận tạm thời chưa sẵn sàng. Mẫu chưa được lưu, thiết bị hãy thử gửi lại.',
      );
    }
  }

  private async executeIngestTxOnClient(
    client: any,
    deviceRow: any,
    rawPayload: IngestInput,
    normalized: { bootId: string; seq: number; eventTimeIso: string; metrics: Record<string, number> },
    opts: {
      source: 'live' | 'test' | 'sim';
      transport: 'https' | 'mqtt' | 'web_tester' | 'simulator';
      credentialId?: string;
    },
  ) {
    const receivedAtIso = new Date().toISOString();
    const canonicalPayloadForHash = JSON.stringify({
      event_time: normalized.eventTimeIso,
      metrics: Object.keys(normalized.metrics)
        .sort()
        .reduce((acc, k) => {
          acc[k] = normalized.metrics[k];
          return acc;
        }, {} as Record<string, number>),
    });
    const payloadHash = hashSecret(canonicalPayloadForHash);
    const topicRawV2 = process.env.TOPIC_RAW_V2 || 'telemetry.raw.v2';
    const partitionKey = `${deviceRow.tenant_id}:${opts.source}:${deviceRow.device_id}`;

    // Backpressure check on pending outbox (PR20: 1s TTL cache cuts hot COUNT(*) query under 100 Hz load!)
    const nowWall = Date.now();
    if (nowWall - this.cachedOutboxPendingAt >= 1000) {
      const pendingRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM outbox WHERE status = 'PENDING'`);
      this.cachedOutboxPending = Number(pendingRes.rows[0]?.cnt || 0);
      this.cachedOutboxPendingAt = nowWall;
    }
    if (this.cachedOutboxPending >= MAX_OUTBOX_BACKLOG) {
      throw new ServiceUnavailableException(
        'Hàng đợi tiếp nhận đang đầy tải. Vui lòng giữ mẫu và thử lại sau ít giây.',
      );
    }

    // Fast-path active binding when event_time >= current binding effective_from;
    // falls back to historical device_bindings lookup for older backfill samples (T14!).
    let resolvedFarmId = deviceRow.farm_id;
    let resolvedZoneId = deviceRow.zone_id;
    let resolvedBindingVer = Number(deviceRow.binding_version ?? 1);
    const activeEffMs = deviceRow.binding_effective_from ? Date.parse(deviceRow.binding_effective_from) : NaN;
    const evMs = Date.parse(normalized.eventTimeIso);
    if (!Number.isFinite(activeEffMs) || !Number.isFinite(evMs) || evMs < activeEffMs) {
      const bindingRes = await client.query(
        `SELECT farm_id, zone_id, version FROM device_bindings
         WHERE tenant_id = $1 AND device_id = $2
           AND effective_from <= $3::timestamptz
           AND (effective_to IS NULL OR effective_to > $3::timestamptz)
         ORDER BY version DESC LIMIT 1`,
        [deviceRow.tenant_id, deviceRow.device_id, normalized.eventTimeIso],
      );
      if (bindingRes.rows[0]) {
        resolvedFarmId = bindingRes.rows[0].farm_id;
        resolvedZoneId = bindingRes.rows[0].zone_id;
        resolvedBindingVer = Number(bindingRes.rows[0].version);
      }
    }

    // Idempotent receipt check with concurrency-safe ON CONFLICT DO NOTHING (PR19 R10: globally unique UUID event_id!)
    const candidateEventId = `evt-${randomUUID()}`;
    const insertReceipt = await client.query(
      `INSERT INTO ingest_receipts (
         tenant_id, source, device_id, boot_id, seq, event_id, payload_hash, transport, status, event_time, received_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'ACCEPTED',$9::timestamptz,$10::timestamptz)
       ON CONFLICT (tenant_id, source, device_id, boot_id, seq) DO NOTHING
       RETURNING receipt_id, event_id, received_at`,
      [
        deviceRow.tenant_id,
        opts.source,
        deviceRow.device_id,
        normalized.bootId,
        normalized.seq,
        candidateEventId,
        payloadHash,
        opts.transport,
        normalized.eventTimeIso,
        receivedAtIso,
      ],
    );

    if (!insertReceipt.rows.length) {
      const existingRes = await client.query(
        `SELECT receipt_id, event_id, payload_hash, received_at FROM ingest_receipts
         WHERE tenant_id = $1 AND source = $2 AND device_id = $3 AND boot_id = $4 AND seq = $5`,
        [deviceRow.tenant_id, opts.source, deviceRow.device_id, normalized.bootId, normalized.seq],
      );
      const existing = existingRes.rows[0];
      if (existing.payload_hash !== payloadHash) {
        await client.query(
          `INSERT INTO rejected_events (tenant_id, device_id, transport, reason_code, detail, payload_preview)
           VALUES ($1,$2,$3,'SEQ_CONFLICT',$4,$5)`,
          [
            deviceRow.tenant_id,
            deviceRow.device_id,
            opts.transport,
            `Same (boot_id=${normalized.bootId}, seq=${normalized.seq}) with different payload`,
            canonicalPayloadForHash.slice(0, 300),
          ],
        );
        return { kind: 'CONFLICT' as const, receiptId: existing.receipt_id, eventId: existing.event_id };
      }
      return {
        kind: 'DUPLICATE' as const,
        receiptId: existing.receipt_id,
        eventId: existing.event_id,
        receivedAt: existing.received_at,
      };
    }

    const receiptId = insertReceipt.rows[0].receipt_id as string;
    const eventId = insertReceipt.rows[0].event_id as string;

    const eventV2 = {
      schema_version: 2,
      event_id: eventId,
      tenant_id: deviceRow.tenant_id,
      farm_id: resolvedFarmId,
      zone_id: resolvedZoneId,
      device_id: deviceRow.device_id,
      display_code: deviceRow.display_code,
      device_name: deviceRow.name,
      device_type: deviceRow.device_type,
      binding_version: resolvedBindingVer,
      mapping_version: Number(deviceRow.mapping_version || 1),
      sample_interval_sec: Number(deviceRow.sample_interval_sec || 1),
      source: opts.source,
      transport: opts.transport,
      boot_id: normalized.bootId,
      seq: normalized.seq,
      event_time: normalized.eventTimeIso,
      received_at: receivedAtIso,
      metrics: normalized.metrics,
      quality: 'valid',
      ...(typeof rawPayload.simulation_id === 'string' ? { simulation_id: rawPayload.simulation_id } : {}),
    };

    await client.query(
      `INSERT INTO telemetry_raw (
         event_id, tenant_id, farm_id, zone_id, device_id, binding_version, mapping_version,
         source, transport, boot_id, seq, event_time, received_at, metrics_json, raw_json, quality
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::timestamptz,$13::timestamptz,$14::jsonb,$15::jsonb,'valid')`,
      [
        eventId,
        deviceRow.tenant_id,
        resolvedFarmId,
        resolvedZoneId,
        deviceRow.device_id,
        resolvedBindingVer,
        Number(deviceRow.mapping_version || 1),
        opts.source,
        opts.transport,
        normalized.bootId,
        normalized.seq,
        normalized.eventTimeIso,
        receivedAtIso,
        JSON.stringify(normalized.metrics),
        JSON.stringify(rawPayload),
      ],
    );

    await client.query(
      `INSERT INTO latest_telemetry (
         tenant_id, source, device_id, farm_id, zone_id, event_id, event_time, received_at,
         metrics_json, seq, boot_id, transport, quality
       ) VALUES ($1,$2,$3,$4,$5,$6,$7::timestamptz,$8::timestamptz,$9::jsonb,$10,$11,$12,'valid')
       ON CONFLICT (tenant_id, source, device_id) DO UPDATE SET
         farm_id = EXCLUDED.farm_id,
         zone_id = EXCLUDED.zone_id,
         event_id = EXCLUDED.event_id,
         event_time = EXCLUDED.event_time,
         received_at = EXCLUDED.received_at,
         metrics_json = EXCLUDED.metrics_json,
         seq = EXCLUDED.seq,
         boot_id = EXCLUDED.boot_id,
         transport = EXCLUDED.transport,
         quality = EXCLUDED.quality,
         cursor_seq = nextval(pg_get_serial_sequence('latest_telemetry', 'cursor_seq'))
       WHERE EXCLUDED.event_time >= latest_telemetry.event_time`,
      [
        deviceRow.tenant_id,
        opts.source,
        deviceRow.device_id,
        resolvedFarmId,
        resolvedZoneId,
        eventId,
        normalized.eventTimeIso,
        receivedAtIso,
        JSON.stringify(normalized.metrics),
        normalized.seq,
        normalized.bootId,
        opts.transport,
      ],
    );

    let outboxRes;
    try {
      outboxRes = await client.query(
        `INSERT INTO outbox (tenant_id, topic, partition_key, event_id, payload_json, status)
         VALUES ($1,$2,$3,$4,$5::jsonb,'PENDING')
         RETURNING id`,
        [deviceRow.tenant_id, topicRawV2, partitionKey, eventId, JSON.stringify(eventV2)],
      );
    } catch (outboxErr: any) {
      this.stats.outboxIntegrityErrors++;
      this.logger.error(
        `PR19 outbox integrity violation for receipt=${receiptId} event_id=${eventId}: ${outboxErr?.message}`,
      );
      throw outboxErr;
    }
    if (outboxRes.rows.length !== 1) {
      this.stats.outboxIntegrityErrors++;
      throw new Error(`Outbox row not created for new receipt=${receiptId} event_id=${eventId}`);
    }

    if (opts.credentialId) {
      const nowMs = Date.now();
      const lastUpd = this.credLastUsedFlush.get(opts.credentialId) || 0;
      if (nowMs - lastUpd >= 30_000) {
        this.credLastUsedFlush.set(opts.credentialId, nowMs);
        await client.query(`UPDATE device_credentials SET last_used_at = now() WHERE credential_id = $1`, [
          opts.credentialId,
        ]);
      }
    }

    return {
      kind: 'ACCEPTED' as const,
      receiptId,
      eventId,
      eventV2,
      receivedAtIso,
      persistedAt: new Date().toISOString(),
    };
  }

  private async recordRejected(
    tenantId: string | null,
    deviceId: string | null,
    transport: string,
    reasonCode: string,
    detail: string,
  ) {
    try {
      await this.pg.workerQuery(
        `INSERT INTO rejected_events (tenant_id, device_id, transport, reason_code, detail)
         VALUES ($1,$2,$3,$4,$5)`,
        [tenantId, deviceId, transport, reasonCode, detail.slice(0, 240)],
      );
    } catch {
      // Never mask original error if quarantine write fails
    }
  }
}
