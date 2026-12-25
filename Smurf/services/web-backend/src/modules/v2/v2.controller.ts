import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  NotFoundException,
  Optional,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { Sessions, type SessionUser } from '../../session';
import { PgService, isMultiTenantEnabled } from '../pg/pg.service';
import {
  CANONICAL_METRICS_V2,
  PRESET_MAPPINGS_V2,
  TenantRepository,
  assertUuid,
  type TransportV2,
} from '../pg/tenant.repository';
import { KafkaService } from '../kafka/kafka.service';
import { EventsGateway } from '../websocket/events.gateway';
import { IngestV2Service } from './ingest-v2.service';
import { OutboxRelayService } from './outbox-relay.service';
import { MqttAclService } from './mqtt-acl.service';
import { resolveZoneScope, type ResolvedZoneScope, type ZoneCatalogEntry } from './zone-scope.util';

interface TenantRequestContext {
  user: SessionUser;
  tenantId: string;
  permVersion: number;
}

@Controller('api/v2')
export class V2Controller {
  private readonly internalToken = process.env.INTERNAL_SERVICE_TOKEN || 'agrimind_v2_internal_test_token';
  private readonly agentCoreUrl = (process.env.AGENT_CORE_URL || 'http://localhost:8100').replace(/\/+$/, '');
  private readonly eventLoopMonitor = monitorEventLoopDelay({ resolution: 20 });

  constructor(
    private readonly pg: PgService,
    private readonly repo: TenantRepository,
    private readonly ingest: IngestV2Service,
    private readonly outboxRelay: OutboxRelayService,
    private readonly mqttAcl: MqttAclService,
    private readonly kafkaService: KafkaService,
    private readonly eventsGateway: EventsGateway,
    @Optional() private readonly sessions?: Sessions,
  ) {
    this.eventLoopMonitor.enable();
  }

  private requireTenant(req: Request): TenantRequestContext {
    const ctx = (req as any).tenantContext as TenantRequestContext | undefined;
    if (!ctx || !ctx.tenantId || !ctx.user) {
      throw new UnauthorizedException('Vui lòng đăng nhập.');
    }
    return ctx;
  }

  private requireInternalService(token?: string) {
    if (!token || token.trim() !== this.internalToken) {
      throw new UnauthorizedException('Thiếu hoặc sai mã xác thực dịch vụ nội bộ.');
    }
  }

  // =========================================================================
  // 1. HEALTH & OBSERVABILITY
  // =========================================================================

  @Get('health')
  async health() {
    const pgReady = await this.pg.isReady();
    const kafka = this.kafkaService.getConnectionStatus();
    return {
      status: pgReady && kafka.consumer ? 'OK' : pgReady ? 'DEGRADED_KAFKA' : 'DEGRADED_DB',
      mode: isMultiTenantEnabled() ? 'multi_tenant_v2' : 'single_tenant_demo',
      postgres: pgReady ? 'READY' : 'UNAVAILABLE',
      kafka,
      mqttTlsEnabled: process.env.MQTT_V2_ENABLED === 'true',
      publicIngestBaseUrl: process.env.PUBLIC_INGEST_BASE_URL || null,
      wsClients: this.eventsGateway.getClientCount(),
      timestamp: Date.now(),
    };
  }

  @Get('metrics')
  async getMetrics(@Req() req: Request, @Query('reset') resetRaw?: string) {
    this.requireTenant(req);
    const outbox = await this.outboxRelay.getOutboxStats();
    const sorted = [...this.ingest.stats.ingestLatenciesMs].sort((a, b) => a - b);
    const sortedTx = [...this.ingest.stats.txLatenciesMs].sort((a, b) => a - b);
    const pct = (arr: number[], p: number) => (arr.length ? arr[Math.min(arr.length - 1, Math.floor(arr.length * p))] : 0);
    const nsToMs = (ns: number) => Number((Math.max(0, ns) / 1e6).toFixed(2));
    let aiRagMetrics: any = null;
    try {
      const mRes = await fetch(`${this.agentCoreUrl}/api/v2/rag/metrics`, {
        headers: { 'X-Internal-Service-Token': this.internalToken },
        signal: AbortSignal.timeout(2500),
      });
      if (mRes.ok) aiRagMetrics = await mRes.json().catch(() => null);
    } catch {
      aiRagMetrics = null;
    }
    const snapshot = {
      ingest: {
        accepted: this.ingest.stats.accepted,
        duplicates: this.ingest.stats.duplicates,
        conflicts: this.ingest.stats.conflicts,
        rejected: this.ingest.stats.rejected,
        rateLimited: this.ingest.stats.rateLimited,
        outboxIntegrityErrors: this.ingest.stats.outboxIntegrityErrors,
        latencyMs: { p50: pct(sorted, 0.5), p95: pct(sorted, 0.95), p99: pct(sorted, 0.99), samples: sorted.length },
        txLatencyMs: { p50: pct(sortedTx, 0.5), p95: pct(sortedTx, 0.95), p99: pct(sortedTx, 0.99), samples: sortedTx.length },
      },
      pgPool: this.pg.getPoolMetrics(),
      outbox,
      aiRagMetrics,
      eventLoopDelayMs: {
        p50: nsToMs(this.eventLoopMonitor.percentile(50)),
        p95: nsToMs(this.eventLoopMonitor.percentile(95)),
        p99: nsToMs(this.eventLoopMonitor.percentile(99)),
        max: nsToMs(this.eventLoopMonitor.max),
      },
      processMemoryMb: {
        rss: Number((process.memoryUsage().rss / 1024 ** 2).toFixed(2)),
        heapUsed: Number((process.memoryUsage().heapUsed / 1024 ** 2).toFixed(2)),
      },
      wsClients: this.eventsGateway.getClientCount(),
      wsStats: this.eventsGateway.getStats(),
      kafka: this.kafkaService.getConnectionStatus(),
      timestamp: new Date().toISOString(),
    };
    if (resetRaw === '1' || resetRaw === 'true') {
      this.ingest.resetLatencyWindows();
      this.pg.resetPoolMetrics();
      this.outboxRelay.resetLatencyWindows();
      this.eventsGateway.resetStats();
      this.eventLoopMonitor.reset();
    }
    return snapshot;
  }

  // =========================================================================
  // 2. FARMS, ZONES & VERSIONED CROP CYCLES
  // =========================================================================

  @Get('farms')
  async listFarms(@Req() req: Request) {
    const { tenantId } = this.requireTenant(req);
    const farms = await this.repo.listFarms(tenantId);
    return { tenantId, total: farms.length, data: farms };
  }

  @Post('farms')
  async createFarm(@Req() req: Request, @Body() body: { name?: unknown; timezone?: unknown }) {
    const { tenantId, user } = this.requireTenant(req);
    return this.repo.createFarm(tenantId, user.id, body);
  }

  @Get('farms/:farmId/zones')
  async listZones(@Req() req: Request, @Param('farmId') farmId: string) {
    const { tenantId } = this.requireTenant(req);
    const zones = await this.repo.listZones(tenantId, farmId);
    return { total: zones.length, data: zones };
  }

  @Post('farms/:farmId/zones')
  async createZone(@Req() req: Request, @Param('farmId') farmId: string, @Body() body: { name?: unknown }) {
    const { tenantId, user } = this.requireTenant(req);
    return this.repo.createZone(tenantId, user.id, farmId, body);
  }

  @Get('zones/:zoneId/crop-cycles')
  async listCropCycles(@Req() req: Request, @Param('zoneId') zoneId: string) {
    const { tenantId } = this.requireTenant(req);
    const data = await this.repo.listZoneCropCycles(tenantId, zoneId);
    return { total: data.length, data };
  }

  @Post('zones/:zoneId/crop-cycles')
  async setCropCycle(@Req() req: Request, @Param('zoneId') zoneId: string, @Body() body: any) {
    const { tenantId, user } = this.requireTenant(req);
    const created = await this.repo.createOrUpdateZoneCropCycle(tenantId, user.id, zoneId, body);
    await this.pg.notifyGatewayControl({
      action: 'EMIT_TENANT',
      tenantId,
      type: 'CROP_PROFILE_V2_UPDATED',
      data: created,
      scope: { zoneId: created.zoneId },
    });
    return created;
  }

  // =========================================================================
  // 3. DEVICES, CREDENTIALS, PREVIEW, TEST, STATUS & LOGS
  // =========================================================================

  @Get('iot/devices')
  async listDevices(@Req() req: Request) {
    const { tenantId } = this.requireTenant(req);
    const [farms, devices] = await Promise.all([this.repo.listFarms(tenantId), this.repo.listDevices(tenantId)]);
    return {
      tenantId,
      farms,
      devices,
      canonicalMetrics: CANONICAL_METRICS_V2,
      presets: PRESET_MAPPINGS_V2,
      transports: {
        https: {
          enabled: true,
          path: '/api/v2/iot/ingest',
          publicBaseUrl: process.env.PUBLIC_INGEST_BASE_URL || null,
          localOnly: !process.env.PUBLIC_INGEST_BASE_URL || process.env.PUBLIC_INGEST_BASE_URL.includes('127.0.0.1') || process.env.PUBLIC_INGEST_BASE_URL.includes('localhost'),
        },
        mqtt: {
          enabled: process.env.MQTT_V2_ENABLED === 'true',
          brokerHost: process.env.MQTT_PUBLIC_BROKER || '127.0.0.1',
          brokerPort: Number(process.env.MQTT_PUBLIC_PORT || 18883),
          tls: process.env.MQTT_PUBLIC_TLS !== 'false',
          topicPattern: 'agrimind/v2/devices/{device_uuid}/telemetry',
          ackPattern: 'agrimind/v2/devices/{device_uuid}/ack',
        },
      },
    };
  }

  @Post('iot/devices')
  async createDevice(@Req() req: Request, @Body() body: any) {
    const { tenantId, user } = this.requireTenant(req);
    const created = await this.repo.createDevice(tenantId, user.id, body);
    if (created.credential.transport === 'mqtt' && created.credential.mqttUsername) {
      await this.mqttAcl.syncBrokerFiles({
        username: created.credential.mqttUsername,
        password: created.credential.secret,
      });
    }
    return created;
  }

  @Get('iot/devices/:id')
  async getDevice(@Req() req: Request, @Param('id') id: string) {
    const { tenantId } = this.requireTenant(req);
    return this.repo.getDevice(tenantId, id);
  }

  @Patch('iot/devices/:id')
  async updateDevice(@Req() req: Request, @Param('id') id: string, @Body() body: any) {
    const { tenantId, user } = this.requireTenant(req);
    const updated = await this.repo.updateDevice(tenantId, user.id, id, body);
    if (body?.status !== undefined) {
      await this.mqttAcl.syncBrokerFiles();
    }
    return updated;
  }

  @Delete('iot/devices/:id')
  async deleteDevice(@Req() req: Request, @Param('id') id: string) {
    const { tenantId, user } = this.requireTenant(req);
    const res = await this.repo.decommissionDevice(tenantId, user.id, id);
    await this.mqttAcl.syncBrokerFiles();
    return res;
  }

  @Post('iot/devices/:id/credentials')
  async createCredential(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() body: { transport?: string },
  ) {
    const { tenantId, user } = this.requireTenant(req);
    const transport: TransportV2 = String(body?.transport || 'https').toLowerCase() === 'mqtt' ? 'mqtt' : 'https';
    const cred = await this.repo.issueCredential(tenantId, user.id, id, transport, false);
    if (transport === 'mqtt' && cred.mqttUsername) {
      await this.mqttAcl.syncBrokerFiles({ username: cred.mqttUsername, password: cred.secret });
    }
    return cred;
  }

  @Post('iot/devices/:id/rotate-key')
  async rotateKey(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() body?: { transport?: string },
  ) {
    const { tenantId, user } = this.requireTenant(req);
    const dev = await this.repo.getDevice(tenantId, id);
    const transport: TransportV2 =
      body?.transport ? (String(body.transport).toLowerCase() === 'mqtt' ? 'mqtt' : 'https') : dev.protocol;
    const cred = await this.repo.issueCredential(tenantId, user.id, id, transport, true);
    if (transport === 'mqtt' && cred.mqttUsername) {
      await this.mqttAcl.syncBrokerFiles({ username: cred.mqttUsername, password: cred.secret });
    } else {
      await this.mqttAcl.syncBrokerFiles();
    }
    return cred;
  }

  @Post('iot/devices/:id/revoke')
  async revokeKey(@Req() req: Request, @Param('id') id: string, @Body() body?: { credentialId?: string }) {
    const { tenantId, user } = this.requireTenant(req);
    const res = await this.repo.revokeCredentials(tenantId, user.id, id, body?.credentialId);
    await this.mqttAcl.syncBrokerFiles();
    return res;
  }

  @Post('iot/devices/:id/preview')
  async preview(@Req() req: Request, @Param('id') id: string, @Body() body: any) {
    const { tenantId } = this.requireTenant(req);
    return this.ingest.previewMapping(tenantId, id, body);
  }

  @Post('iot/devices/:id/test')
  async testIngest(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() body: any,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { tenantId } = this.requireTenant(req);
    const payload = body?.payload !== undefined ? body.payload : body;
    const result = await this.ingest.ingestWebTest(tenantId, id, payload);
    res.status(result.httpStatus);
    return result.body;
  }

  @Get('iot/devices/:id/status')
  async deviceStatus(
    @Req() req: Request,
    @Param('id') id: string,
    @Query('windowSec') windowSecRaw = '60',
    @Query('source') sourceRaw = 'live',
  ) {
    const { tenantId } = this.requireTenant(req);
    const cleanId = assertUuid(id, 'Mã thiết bị');
    const source = ['live', 'test', 'sim'].includes(sourceRaw) ? sourceRaw : 'live';
    const windowSec = Math.min(Math.max(Number(windowSecRaw) || 60, 10), 3600);
    const device = await this.repo.getDevice(tenantId, cleanId);

    const probe = await this.pg.withTenant(tenantId, async client => {
      const receipts = await client.query(
        `SELECT boot_id, seq, event_time, received_at, event_id
         FROM ingest_receipts
         WHERE device_id = $1 AND source = $2 AND received_at >= now() - ($3::int * interval '1 second')
         ORDER BY received_at ASC, seq ASC`,
        [cleanId, source, windowSec],
      );
      const savedRaw = await client.query(
        `SELECT COUNT(*)::int AS cnt
         FROM telemetry_raw
         WHERE device_id = $1 AND source = $2 AND received_at >= now() - ($3::int * interval '1 second')`,
        [cleanId, source, windowSec],
      );
      const outbox = await client.query(
        `SELECT COUNT(*) FILTER (WHERE status = 'PENDING')::int AS pending,
                COUNT(*) FILTER (WHERE status = 'PUBLISHED')::int AS published
         FROM outbox
         WHERE payload_json->>'device_id' = $1`,
        [cleanId],
      );
      return {
        receipts: receipts.rows,
        savedInWindow: Number(savedRaw.rows[0]?.cnt || 0),
        outbox: outbox.rows[0],
      };
    });

    const rows = probe.receipts;
    const receivedIntervalsMs: number[] = [];
    const deviceIntervalsMs: number[] = [];
    const latenciesMs: number[] = [];
    let missingSeq = 0;

    for (let i = 0; i < rows.length; i++) {
      const evMs = Date.parse(rows[i].event_time);
      const rxMs = Date.parse(rows[i].received_at);
      if (Number.isFinite(evMs) && Number.isFinite(rxMs)) {
        latenciesMs.push(Math.max(0, rxMs - evMs));
      }
      if (i > 0) {
        const prev = rows[i - 1];
        const prevRxMs = Date.parse(prev.received_at);
        if (Number.isFinite(rxMs) && Number.isFinite(prevRxMs) && rxMs > prevRxMs) {
          receivedIntervalsMs.push(rxMs - prevRxMs);
        }
      }
    }

    // Device-clock cadence & sequence continuity sorted by device event_time + seq
    const byDeviceTime = [...rows].sort((a, b) => Date.parse(a.event_time) - Date.parse(b.event_time) || Number(a.seq) - Number(b.seq));
    for (let i = 1; i < byDeviceTime.length; i++) {
      const prev = byDeviceTime[i - 1];
      const cur = byDeviceTime[i];
      const prevEvMs = Date.parse(prev.event_time);
      const curEvMs = Date.parse(cur.event_time);
      if (Number.isFinite(curEvMs) && Number.isFinite(prevEvMs) && curEvMs > prevEvMs) {
        deviceIntervalsMs.push(curEvMs - prevEvMs);
      }
      if (prev.boot_id === cur.boot_id && Number(cur.seq) > Number(prev.seq) + 1) {
        missingSeq += Number(cur.seq) - Number(prev.seq) - 1;
      }
    }

    receivedIntervalsMs.sort((a, b) => a - b);
    deviceIntervalsMs.sort((a, b) => a - b);
    latenciesMs.sort((a, b) => a - b);
    const medianReceivedIntervalMs = receivedIntervalsMs.length
      ? receivedIntervalsMs[Math.floor(receivedIntervalsMs.length / 2)]
      : null;
    const medianDeviceIntervalMs = deviceIntervalsMs.length
      ? deviceIntervalsMs[Math.floor(deviceIntervalsMs.length / 2)]
      : null;
    const receivedEffectiveHz =
      medianReceivedIntervalMs && medianReceivedIntervalMs > 0
        ? Number((1000 / medianReceivedIntervalMs).toFixed(2))
        : 0;
    const deviceEffectiveHz =
      medianDeviceIntervalMs && medianDeviceIntervalMs > 0
        ? Number((1000 / medianDeviceIntervalMs).toFixed(2))
        : 0;
    const p95LatencyMs = latenciesMs.length
      ? latenciesMs[Math.min(latenciesMs.length - 1, Math.floor(latenciesMs.length * 0.95))]
      : null;

    return {
      device,
      source,
      windowSec,
      probe: {
        uniqueSamples: rows.length,
        savedSamples: probe.savedInWindow,
        missingSeqCount: missingSeq,
        // PR13: Separate real arrival rate (server received_at) from device measurement cadence (event_time)
        medianReceivedIntervalMs,
        receivedEffectiveHz,
        medianDeviceIntervalMs,
        deviceEffectiveHz,
        // Backward-compatible aliases reflecting actual server-received rate
        medianIntervalMs: medianReceivedIntervalMs ?? medianDeviceIntervalMs,
        effectiveHz: receivedEffectiveHz || deviceEffectiveHz,
        p95IngestLatencyMs: p95LatencyMs,
        firstSampleAt: rows[0]?.received_at ?? null,
        lastSampleAt: rows.length ? rows[rows.length - 1].received_at : null,
      },
      pipeline: {
        connectivity: device.connectivity,
        savedSamples: probe.savedInWindow,
        outboxPending: Number(probe.outbox?.pending || 0),
        outboxPublished: Number(probe.outbox?.published || 0),
        processingState:
          Number(probe.outbox?.pending || 0) > 0 ? 'SAVED_PENDING_STREAM' : 'CONFIRMED_IN_STREAM',
      },
    };
  }

  @Get('iot/devices/:id/logs')
  async deviceLogs(
    @Req() req: Request,
    @Param('id') id: string,
    @Query('source') sourceRaw?: string,
    @Query('limit') limitRaw = '50',
  ) {
    const { tenantId } = this.requireTenant(req);
    const cleanId = assertUuid(id, 'Mã thiết bị');
    const limit = Math.min(Math.max(Number(limitRaw) || 50, 1), 200);
    // Verify device ownership first
    await this.repo.getDevice(tenantId, cleanId);

    const rows = await this.pg.withTenant(tenantId, async client => {
      const res = sourceRaw
        ? await client.query(
            `SELECT r.receipt_id, r.event_id, r.source, r.transport, r.boot_id, r.seq, r.status,
                    r.event_time, r.received_at, t.metrics_json, o.status AS outbox_status, o.published_at
             FROM ingest_receipts r
             LEFT JOIN telemetry_raw t ON t.event_id = r.event_id AND t.tenant_id = r.tenant_id
             LEFT JOIN outbox o ON o.event_id = r.event_id AND o.tenant_id = r.tenant_id
             WHERE r.device_id = $1 AND r.source = $2
             ORDER BY r.received_at DESC LIMIT $3`,
            [cleanId, sourceRaw, limit],
          )
        : await client.query(
            `SELECT r.receipt_id, r.event_id, r.source, r.transport, r.boot_id, r.seq, r.status,
                    r.event_time, r.received_at, t.metrics_json, o.status AS outbox_status, o.published_at
             FROM ingest_receipts r
             LEFT JOIN telemetry_raw t ON t.event_id = r.event_id AND t.tenant_id = r.tenant_id
             LEFT JOIN outbox o ON o.event_id = r.event_id AND o.tenant_id = r.tenant_id
             WHERE r.device_id = $1
             ORDER BY r.received_at DESC LIMIT $2`,
            [cleanId, limit],
          );
      return res.rows;
    });
    return { total: rows.length, data: rows };
  }

  // =========================================================================
  // 4. HARDWARE INGEST (HTTPS PUBLIC KEY & INTERNAL MQTT BRIDGE)
  // =========================================================================

  @Post('iot/ingest')
  async ingestHttps(
    @Headers('x-device-key') keyHeader: string | undefined,
    @Headers('authorization') authHeader: string | undefined,
    @Body() body: any,
    @Res({ passthrough: true }) res: Response,
  ) {
    let apiKey = keyHeader?.trim();
    if (!apiKey && authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
      apiKey = authHeader.slice(7).trim();
    }
    const result = await this.ingest.ingestByHttpsKey(apiKey, body);
    res.status(result.httpStatus);
    return result.body;
  }

  @Post('internal/mqtt-ingest')
  async ingestInternalMqtt(
    @Headers('x-internal-service-token') serviceToken: string | undefined,
    @Body() body: { device_uuid?: string; payload?: any },
    @Res({ passthrough: true }) res: Response,
  ) {
    this.requireInternalService(serviceToken);
    const result = await this.ingest.ingestFromInternalMqttBridge(String(body?.device_uuid || ''), body?.payload);
    res.status(result.httpStatus);
    return result.body;
  }

  // =========================================================================
  // 5. TENANT-SCOPED TELEMETRY, HISTORY, WINDOWS, ALERTS, PLANS, TASKS
  // =========================================================================

  @Get('telemetry/latest')
  async getLatestTelemetry(
    @Req() req: Request,
    @Query('source') sourceRaw = 'live',
    @Query('zoneId') zoneIdRaw?: string,
    @Query('sinceCursor') sinceCursorRaw?: string,
  ) {
    const { tenantId } = this.requireTenant(req);
    const source = ['live', 'test', 'sim'].includes(sourceRaw) ? sourceRaw : 'live';
    const zoneId = zoneIdRaw ? assertUuid(zoneIdRaw, 'Mã khu') : null;
    const sinceCursor = sinceCursorRaw ? Math.max(0, Number(sinceCursorRaw) || 0) : 0;

    const data = await this.pg.withTenant(tenantId, async client => {
      const devicesRes = await client.query(
        `SELECT d.device_id, d.farm_id, d.zone_id, d.display_code, d.name, d.device_type,
                d.sample_interval_sec, d.protocol, d.status, d.mapping_version,
                f.name AS farm_name, z.name AS zone_name, mm.mapping_json,
                lt.event_id, lt.event_time, lt.received_at, lt.metrics_json, lt.seq, lt.boot_id, lt.cursor_seq,
                cp.crop_name, cp.stage, cp.soil_min, cp.soil_max, cp.air_temp_min, cp.air_temp_max,
                cp.air_hum_min, cp.air_hum_max, cp.version AS crop_profile_version
         FROM devices d
         JOIN farms f ON f.farm_id = d.farm_id
         LEFT JOIN zones z ON z.zone_id = d.zone_id
         LEFT JOIN metric_mappings mm ON mm.device_id = d.device_id AND mm.version = d.mapping_version
         LEFT JOIN latest_telemetry lt ON lt.device_id = d.device_id AND lt.source = $1
         LEFT JOIN LATERAL (
           SELECT * FROM crop_profiles cp2
           WHERE cp2.zone_id = d.zone_id AND cp2.effective_to IS NULL
           ORDER BY cp2.version DESC LIMIT 1
         ) cp ON true
         WHERE d.status != 'DECOMMISSIONED'
           AND ($2::uuid IS NULL OR d.zone_id = $2::uuid)
           AND ($3::bigint = 0 OR COALESCE(lt.cursor_seq, 0) > $3::bigint)
         ORDER BY d.created_at ASC`,
        [source, zoneId, sinceCursor],
      );

      let maxCursor = sinceCursor;
      const items = devicesRes.rows.map(r => {
        const cur = Number(r.cursor_seq || 0);
        if (cur > maxCursor) maxCursor = cur;
        const evMs = r.event_time ? Date.parse(r.event_time) : 0;
        const ageSec = evMs ? Math.max(0, (Date.now() - evMs) / 1000) : null;
        const interval = Number(r.sample_interval_sec || 1);
        const staleThresholdSec = Math.max(300, interval * 10);
        const isStale = ageSec !== null && ageSec > staleThresholdSec;
        let connectivity = 'WAITING_FIRST_SAMPLE';
        if (r.status === 'PAUSED') connectivity = 'PAUSED';
        else if (ageSec !== null) {
          connectivity =
            ageSec <= Math.max(interval * 3, 5)
              ? 'ONLINE'
              : ageSec <= Math.max(interval * 10, 15)
              ? 'LAGGING'
              : 'OFFLINE';
        }
        return {
          deviceId: r.device_id,
          displayCode: r.display_code,
          name: r.name,
          deviceType: r.device_type,
          farmId: r.farm_id,
          farmName: r.farm_name,
          zoneId: r.zone_id,
          zoneName: r.zone_name,
          protocol: r.protocol,
          sampleIntervalSec: interval,
          staleThresholdSec,
          isStale,
          status: r.status,
          connectivity,
          source,
          eventId: r.event_id || null,
          eventTime: r.event_time || null,
          receivedAt: r.received_at || null,
          ageSec: ageSec !== null ? Number(ageSec.toFixed(2)) : null,
          seq: r.seq !== null && r.seq !== undefined ? Number(r.seq) : null,
          bootId: r.boot_id || null,
          cursorSeq: cur,
          fieldMapping: r.mapping_json || {},
          metrics: r.metrics_json || {},
          cropProfile: r.crop_name
            ? {
                cropName: r.crop_name,
                stage: r.stage,
                soil: [Number(r.soil_min), Number(r.soil_max)],
                airTemperature: [Number(r.air_temp_min), Number(r.air_temp_max)],
                airHumidity: [Number(r.air_hum_min), Number(r.air_hum_max)],
                version: Number(r.crop_profile_version),
              }
            : null,
        };
      });

      return { cursor: maxCursor, items };
    });

    return {
      tenantId,
      source,
      cursor: data.cursor,
      total: data.items.length,
      data: data.items,
    };
  }

  @Get('telemetry/history/:deviceId')
  async getDeviceHistory(
    @Req() req: Request,
    @Param('deviceId') deviceId: string,
    @Query('source') sourceRaw = 'live',
    @Query('limit') limitRaw = '120',
    @Query('since') sinceRaw?: string,
  ) {
    const { tenantId } = this.requireTenant(req);
    const cleanId = assertUuid(deviceId, 'Mã thiết bị');
    const source = ['live', 'test', 'sim'].includes(sourceRaw) ? sourceRaw : 'live';
    const limit = Math.min(Math.max(Number(limitRaw) || 120, 1), 1000);

    // Explicitly verify ownership under RLS so cross-tenant deviceId gets clean 404
    const device = await this.repo.getDevice(tenantId, cleanId);

    const rows = await this.pg.withTenant(tenantId, async client => {
      const res = sinceRaw && Number.isFinite(Date.parse(sinceRaw))
        ? await client.query(
            `SELECT event_id, zone_id, binding_version, source, transport, boot_id, seq,
                    event_time, received_at, metrics_json, quality
             FROM telemetry_raw
             WHERE device_id = $1 AND source = $2 AND event_time >= $3::timestamptz
             ORDER BY event_time DESC LIMIT $4`,
            [cleanId, source, new Date(sinceRaw).toISOString(), limit],
          )
        : await client.query(
            `SELECT event_id, zone_id, binding_version, source, transport, boot_id, seq,
                    event_time, received_at, metrics_json, quality
             FROM telemetry_raw
             WHERE device_id = $1 AND source = $2
             ORDER BY event_time DESC LIMIT $3`,
            [cleanId, source, limit],
          );
      return res.rows.reverse();
    });

    return {
      tenantId,
      deviceId: cleanId,
      displayCode: device.displayCode,
      source,
      total: rows.length,
      data: rows.map(r => ({
        eventId: r.event_id,
        zoneId: r.zone_id,
        bindingVersion: Number(r.binding_version),
        source: r.source,
        transport: r.transport,
        bootId: r.boot_id,
        seq: Number(r.seq),
        eventTime: r.event_time,
        receivedAt: r.received_at,
        metrics: r.metrics_json,
        quality: r.quality,
      })),
    };
  }

  @Get('telemetry/windows')
  async getWindows(
    @Req() req: Request,
    @Query('source') sourceRaw = 'live',
    @Query('zoneId') zoneIdRaw?: string,
    @Query('deviceId') deviceIdRaw?: string,
    @Query('windowType') windowTypeRaw?: string,
    @Query('limit') limitRaw = '60',
  ) {
    const { tenantId } = this.requireTenant(req);
    const source = ['live', 'test', 'sim'].includes(sourceRaw) ? sourceRaw : 'live';
    const zoneId = zoneIdRaw ? assertUuid(zoneIdRaw, 'Mã khu') : null;
    const deviceId = deviceIdRaw ? assertUuid(deviceIdRaw, 'Mã thiết bị') : null;
    const limit = Math.min(Math.max(Number(limitRaw) || 60, 1), 200);

    const rows = await this.pg.withTenant(tenantId, async client => {
      const res = await client.query(
        `SELECT window_key, farm_id, zone_id, device_id, source, window_type,
                window_start, window_end, crop_profile_version, record_count,
                metrics_json, anomalies_json, created_at
         FROM telemetry_windows
         WHERE source = $1
           AND ($2::uuid IS NULL OR zone_id = $2::uuid)
           AND ($3::uuid IS NULL OR device_id = $3::uuid)
           AND ($4::text IS NULL OR window_type = $4::text)
         ORDER BY window_end DESC
         LIMIT $5`,
        [source, zoneId, deviceId, windowTypeRaw || null, limit],
      );
      return res.rows;
    });
    return { tenantId, total: rows.length, data: rows };
  }

  @Get('alerts')
  async getAlerts(
    @Req() req: Request,
    @Query('source') sourceRaw = 'live',
    @Query('status') statusRaw?: string,
    @Query('limit') limitRaw = '50',
  ) {
    const { tenantId } = this.requireTenant(req);
    const source = ['live', 'test', 'sim'].includes(sourceRaw) ? sourceRaw : 'live';
    const limit = Math.min(Math.max(Number(limitRaw) || 50, 1), 200);

    const rows = await this.pg.withTenant(tenantId, async client => {
      const res = await client.query(
        `SELECT alert_id, dedup_key, farm_id, zone_id, device_id, source, signal_type, severity,
                status, title, message_vi, evidence_json, sample_count, started_at, last_seen_at,
                resolved_at, ack_by, ack_at
         FROM alerts
         WHERE source = $1 AND ($2::text IS NULL OR status = $2::text)
         ORDER BY last_seen_at DESC
         LIMIT $3`,
        [source, statusRaw ? statusRaw.toUpperCase() : null, limit],
      );
      return res.rows;
    });
    return { tenantId, total: rows.length, data: rows };
  }

  @Patch('alerts/:id/ack')
  async ackAlert(@Req() req: Request, @Param('id') id: string) {
    const { tenantId, user } = this.requireTenant(req);
    const cleanId = assertUuid(id, 'Mã cảnh báo');
    // PR23 (R11): Separate user acknowledgement (ack_by/ack_at) from active condition status ('OPEN' vs 'CLOSED')!
    const updated = await this.pg.withTenant(tenantId, async client => {
      const res = await client.query(
        `UPDATE alerts SET ack_by = $2, ack_at = now()
         WHERE alert_id = $1 AND status IN ('OPEN', 'ACKED')
         RETURNING alert_id, dedup_key, source, device_id, zone_id, signal_type, status, ack_by, ack_at`,
        [cleanId, user.id],
      );
      if (!res.rows.length) throw new NotFoundException('Không tìm thấy cảnh báo đang mở.');
      return { ...res.rows[0], acknowledged: true };
    });
    const ackEvt = { action: 'ACK', ...updated };
    const scope = { source: updated.source || 'live', zoneId: updated.zone_id, deviceId: updated.device_id };
    this.eventsGateway.emitToTenant(tenantId, 'ALERT_V2', ackEvt, scope);
    await this.pg.notifyGatewayControl({ action: 'EMIT_TENANT', tenantId, type: 'ALERT_V2', data: ackEvt, scope });
    return updated;
  }

  @Get('plans')
  async getPlans(@Req() req: Request, @Query('limit') limitRaw = '50') {
    const { tenantId } = this.requireTenant(req);
    const limit = Math.min(Math.max(Number(limitRaw) || 50, 1), 200);
    const rows = await this.pg.withTenant(tenantId, async client =>
      (await client.query(`SELECT * FROM plans ORDER BY created_at DESC LIMIT $1`, [limit])).rows,
    );
    return { tenantId, total: rows.length, data: rows };
  }

  @Patch('plans/:id/approve')
  async approvePlan(@Req() req: Request, @Param('id') id: string) {
    return this.decidePlan(req, id, 'APPROVED');
  }

  @Patch('plans/:id/reject')
  async rejectPlan(@Req() req: Request, @Param('id') id: string) {
    return this.decidePlan(req, id, 'REJECTED');
  }

  private async decidePlan(req: Request, planId: string, status: 'APPROVED' | 'REJECTED') {
    const { tenantId, user } = this.requireTenant(req);
    return this.pg.withTenant(tenantId, async client => {
      const res = await client.query(
        `UPDATE plans SET status = $2, decided_by = $3, decided_at = now()
         WHERE plan_id = $1 AND status = 'PENDING_APPROVAL'
         RETURNING *`,
        [planId, status, user.id],
      );
      if (!res.rows.length) throw new NotFoundException('Không tìm thấy kế hoạch chờ duyệt.');
      this.eventsGateway.emitToTenant(tenantId, 'PLAN_STATUS_CHANGED', res.rows[0]);
      return res.rows[0];
    });
  }

  @Get('tasks')
  async getTasks(@Req() req: Request, @Query('limit') limitRaw = '50') {
    const { tenantId } = this.requireTenant(req);
    const limit = Math.min(Math.max(Number(limitRaw) || 50, 1), 200);
    const rows = await this.pg.withTenant(tenantId, async client =>
      (await client.query(`SELECT * FROM tasks ORDER BY created_at DESC LIMIT $1`, [limit])).rows,
    );
    return { tenantId, total: rows.length, data: rows };
  }

  @Post('tasks')
  async createTask(@Req() req: Request, @Body() body: { deviceId?: string; zoneId?: string; description?: string }) {
    const { tenantId, user } = this.requireTenant(req);
    const desc = typeof body?.description === 'string' ? body.description.trim() : '';
    if (!desc) throw new BadRequestException('Cần nhập mô tả công việc.');
    const taskId = `TASK-${randomUUID().slice(0, 12)}`;
    return this.pg.withTenant(tenantId, async client => {
      const res = await client.query(
        `INSERT INTO tasks (task_id, tenant_id, device_id, zone_id, description, assigned_to)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
        [taskId, tenantId, body?.deviceId ? assertUuid(body.deviceId) : null, body?.zoneId ? assertUuid(body.zoneId) : null, desc, user.name],
      );
      this.eventsGateway.emitToTenant(tenantId, 'INSPECTION_TASK', res.rows[0]);
      return res.rows[0];
    });
  }

  // =========================================================================
  // 6. TENANT-SCOPED AI & PRIVATE/PUBLIC RAG PROXY (PR08)
  // =========================================================================

  @Post('ai/ask')
  async askTenantAi(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Headers('x-correlation-id') headerCorrId: string | undefined,
    @Body() body: { question?: string; zoneId?: string; fastOnly?: boolean; correlationId?: string },
  ) {
    const reqStartedMs = Date.now();
    const { tenantId, user, permVersion } = this.requireTenant(req);
    const question = typeof body?.question === 'string' ? body.question.trim() : '';
    if (question.length < 2 || question.length > 1500) {
      throw new BadRequestException('Câu hỏi cần từ 2 đến 1500 ký tự.');
    }
    const fastOnly = Boolean(body?.fastOnly);
    const correlationId = (
      (typeof body?.correlationId === 'string' && body.correlationId.trim()) ||
      (typeof headerCorrId === 'string' && headerCorrId.trim()) ||
      `ai-${randomUUID().slice(0, 12)}`
    ).slice(0, 96);

    const requestedZoneId =
      typeof body?.zoneId === 'string' && body.zoneId.trim()
        ? assertUuid(body.zoneId.trim(), 'Mã khu trồng')
        : null;

    // Build strictly tenant-scoped & zone-scoped live snapshot from PostgreSQL RLS (NEVER shared FarmStateStore!)
    // PR38 (GS06): Validate zoneId belongs to tenant RLS, load full zone catalog (including empty zones),
    // resolve scope, and filter alerts BEFORE LIMIT 10 so >10 alerts in Zone A never hide 1 alert in Zone B!
    const { context, scope } = await this.pg.withTenant(tenantId, async client => {
      const zonesRes = await client.query(
        `SELECT z.zone_id, z.name AS zone_name, z.farm_id, f.name AS farm_name,
                cp.crop_name, cp.stage, cp.soil_min, cp.soil_max
         FROM zones z
         JOIN farms f ON f.farm_id = z.farm_id
         LEFT JOIN LATERAL (
           SELECT crop_name, stage, soil_min, soil_max FROM crop_profiles cp2
           WHERE cp2.zone_id = z.zone_id AND cp2.effective_to IS NULL
           ORDER BY cp2.version DESC LIMIT 1
         ) cp ON true
         ORDER BY f.created_at ASC, z.created_at ASC`,
      );
      const allZones: ZoneCatalogEntry[] = zonesRes.rows.map(r => ({
        zone_id: r.zone_id,
        zone_name: r.zone_name,
        farm_id: r.farm_id,
        farm_name: r.farm_name,
        crop_name: r.crop_name ?? null,
        stage: r.stage ?? null,
        soil_min: r.soil_min != null ? Number(r.soil_min) : null,
        soil_max: r.soil_max != null ? Number(r.soil_max) : null,
      }));

      if (requestedZoneId && !allZones.some(z => z.zone_id === requestedZoneId)) {
        throw new NotFoundException('Không tìm thấy khu trồng đã chọn trong phạm vi tài khoản của bạn.');
      }

      const resolvedScope = resolveZoneScope(question, allZones, requestedZoneId);
      const isClarifyNoData =
        resolvedScope.status === 'UNKNOWN_ZONE' ||
        resolvedScope.status === 'ZONE_CONFLICT' ||
        resolvedScope.status === 'AMBIGUOUS_DUPLICATE_ZONE_NAME';

      if (isClarifyNoData) {
        return {
          scope: resolvedScope,
          context: { zones: allZones, devices: [], openAlerts: [] },
        };
      }

      const filterByZones =
        (resolvedScope.status === 'SINGLE_ZONE' || resolvedScope.status === 'MULTI_ZONE_COMPARE') &&
        resolvedScope.targetZoneIds.length > 0;

      const latest = filterByZones
        ? await client.query(
            `SELECT d.device_id, d.farm_id, d.zone_id, d.display_code, d.name, d.device_type, d.sample_interval_sec,
                    f.name AS farm_name, f.timezone, z.name AS zone_name,
                    lt.event_id, lt.event_time, lt.received_at, lt.metrics_json,
                    cp.crop_name, cp.stage, cp.soil_min, cp.soil_max, cp.air_temp_min, cp.air_temp_max,
                    cp.air_hum_min, cp.air_hum_max, cp.version AS profile_version
             FROM devices d
             JOIN farms f ON f.farm_id = d.farm_id
             LEFT JOIN zones z ON z.zone_id = d.zone_id
             LEFT JOIN latest_telemetry lt ON lt.device_id = d.device_id AND lt.source = 'live'
             LEFT JOIN LATERAL (
               SELECT * FROM crop_profiles cp2
               WHERE cp2.zone_id = d.zone_id AND cp2.effective_to IS NULL
               ORDER BY cp2.version DESC LIMIT 1
             ) cp ON true
             WHERE d.status = 'ACTIVE' AND d.zone_id = ANY($1::uuid[])`,
            [resolvedScope.targetZoneIds],
          )
        : await client.query(
            `SELECT d.device_id, d.farm_id, d.zone_id, d.display_code, d.name, d.device_type, d.sample_interval_sec,
                    f.name AS farm_name, f.timezone, z.name AS zone_name,
                    lt.event_id, lt.event_time, lt.received_at, lt.metrics_json,
                    cp.crop_name, cp.stage, cp.soil_min, cp.soil_max, cp.air_temp_min, cp.air_temp_max,
                    cp.air_hum_min, cp.air_hum_max, cp.version AS profile_version
             FROM devices d
             JOIN farms f ON f.farm_id = d.farm_id
             LEFT JOIN zones z ON z.zone_id = d.zone_id
             LEFT JOIN latest_telemetry lt ON lt.device_id = d.device_id AND lt.source = 'live'
             LEFT JOIN LATERAL (
               SELECT * FROM crop_profiles cp2
               WHERE cp2.zone_id = d.zone_id AND cp2.effective_to IS NULL
               ORDER BY cp2.version DESC LIMIT 1
             ) cp ON true
             WHERE d.status = 'ACTIVE'`,
          );

      const scopedDeviceIds = latest.rows.map(r => r.device_id).filter(Boolean);
      let openAlertsRows: any[] = [];
      if (resolvedScope.status === 'SINGLE_ZONE' && resolvedScope.targetZoneIds.length > 0) {
        // Filter strictly by target zone/devices BEFORE LIMIT 10 (GS06)
        const openAlerts = await client.query(
          `SELECT a.alert_id, a.zone_id, a.device_id, z.name AS zone_name,
                  a.signal_type, a.severity, a.status, a.title, a.message_vi,
                  a.started_at, a.last_seen_at, a.ack_at
           FROM alerts a
           LEFT JOIN zones z ON z.zone_id = a.zone_id
           WHERE a.source = 'live'
             AND a.status IN ('OPEN', 'ACKED')
             AND (a.zone_id = ANY($1::uuid[]) OR (a.zone_id IS NULL AND a.device_id = ANY($2::uuid[])))
           ORDER BY a.last_seen_at DESC
           LIMIT 10`,
          [resolvedScope.targetZoneIds, scopedDeviceIds],
        );
        openAlertsRows = openAlerts.rows;
      } else if (resolvedScope.status === 'MULTI_ZONE_COMPARE' && resolvedScope.targetZoneIds.length > 0) {
        // Keep up to 10 most recent alerts PER compared zone so >10 alerts in Zone A never hide Zone B's alert
        const openAlerts = await client.query(
          `WITH ranked AS (
             SELECT a.alert_id, a.zone_id, a.device_id, z.name AS zone_name,
                    a.signal_type, a.severity, a.status, a.title, a.message_vi,
                    a.started_at, a.last_seen_at, a.ack_at,
                    ROW_NUMBER() OVER (PARTITION BY COALESCE(a.zone_id::text, a.device_id::text) ORDER BY a.last_seen_at DESC) AS rn
             FROM alerts a
             LEFT JOIN zones z ON z.zone_id = a.zone_id
             WHERE a.source = 'live'
               AND a.status IN ('OPEN', 'ACKED')
               AND (a.zone_id = ANY($1::uuid[]) OR (a.zone_id IS NULL AND a.device_id = ANY($2::uuid[])))
           )
           SELECT alert_id, zone_id, device_id, zone_name, signal_type, severity, status,
                  title, message_vi, started_at, last_seen_at, ack_at
           FROM ranked
           WHERE rn <= 10
           ORDER BY last_seen_at DESC
           LIMIT 30`,
          [resolvedScope.targetZoneIds, scopedDeviceIds],
        );
        openAlertsRows = openAlerts.rows;
      } else {
        const openAlerts = await client.query(
          `WITH ranked AS (
             SELECT a.alert_id, a.zone_id, a.device_id, z.name AS zone_name,
                    a.signal_type, a.severity, a.status, a.title, a.message_vi,
                    a.started_at, a.last_seen_at, a.ack_at,
                    ROW_NUMBER() OVER (PARTITION BY COALESCE(a.zone_id::text, a.device_id::text) ORDER BY a.last_seen_at DESC) AS rn
             FROM alerts a
             LEFT JOIN zones z ON z.zone_id = a.zone_id
             WHERE a.source = 'live' AND a.status IN ('OPEN', 'ACKED')
           )
           SELECT alert_id, zone_id, device_id, zone_name, signal_type, severity, status,
                  title, message_vi, started_at, last_seen_at, ack_at
           FROM ranked
           WHERE rn <= 5
           ORDER BY last_seen_at DESC
           LIMIT 20`,
        );
        openAlertsRows = openAlerts.rows;
      }

      const nowMs = Date.now();
      const enrichedDevices = latest.rows.map(r => {
        const interval = Number(r.sample_interval_sec || 1);
        const staleThresholdSec = Math.max(300, interval * 10);
        const evMs = r.event_time ? Date.parse(r.event_time) : NaN;
        const ageSec = Number.isFinite(evMs) ? Math.max(0, Math.round((nowMs - evMs) / 1000)) : null;
        return {
          ...r,
          sample_interval_sec: interval,
          age_sec: ageSec,
          stale_threshold_sec: staleThresholdSec,
          is_stale: ageSec !== null && ageSec > staleThresholdSec,
        };
      });
      return {
        scope: resolvedScope,
        context: { zones: allZones, devices: enrichedDevices, openAlerts: openAlertsRows },
      };
    });

    // PR30: Enforce strict monotonic timeout hierarchy ONLY on /api/v2/ai/ask:
    //   Agent Core LLM < NestJS route (+>=10s fallback margin) < Frontend client (+10s) < Proxy (+>=10s).
    // Default (offline/generic): 55s -> 65s -> 75s. Local Ollama override: 90s -> 105s -> 115s.
    const fastNestMs = Math.max(2000, Number(process.env.AI_FAST_TIMEOUT_MS || 6000));
    const agentLlmSec = Math.max(
      5,
      Number(process.env.AI_AGENT_LLM_TIMEOUT_SEC || process.env.RAG_LLM_TIMEOUT_SEC || 55),
    );
    const agentLlmMs = Math.round(agentLlmSec * 1000);
    const configuredAskMs = Number(
      process.env.AI_ASK_TIMEOUT_MS || process.env.AGENT_CORE_TIMEOUT_MS || 65000,
    );
    const nestRouteMs = Math.max(configuredAskMs, agentLlmMs + 10_000);
    const timeoutBudgetMs = {
      fast_nest_ms: fastNestMs,
      fast_client_ms: fastNestMs + 4_000,
      agent_llm_ms: agentLlmMs,
      nest_route_ms: nestRouteMs,
      client_explain_ms: nestRouteMs + 10_000,
      proxy_min_recommended_ms: nestRouteMs + 20_000,
      max_llm_attempts: 1,
    };

    const routeTimeoutMs = fastOnly ? fastNestMs : nestRouteMs;
    const clientAbort = new AbortController();
    let clientDisconnected = false;
    const onClientAbort = () => {
      if (!res.writableEnded) {
        clientDisconnected = true;
        clientAbort.abort();
      }
    };
    req.on('aborted', onClientAbort);
    res.on('close', onClientAbort);

    const upstreamStartedMs = Date.now();
    let fallbackReason: string | null = null;
    try {
      const upstream = await fetch(`${this.agentCoreUrl}/api/v2/rag/ask`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Service-Token': this.internalToken,
          'X-Correlation-Id': correlationId,
        },
        body: JSON.stringify({
          tenant_id: tenantId,
          user_id: String(user.id),
          perm_version: permVersion,
          question,
          zone_id: requestedZoneId,
          fast_only: fastOnly,
          correlation_id: correlationId,
          llm_timeout_sec: agentLlmSec,
          farm_snapshot: context,
        }),
        signal: AbortSignal.any([AbortSignal.timeout(routeTimeoutMs), clientAbort.signal]),
      });
      const nestUpstreamMs = Date.now() - upstreamStartedMs;
      // Re-verify BOTH active session cookie AND permission version before returning AI response
      // (T17 / PR25 / PR30: mid-flight account switch, logout, or revocation MUST block stale AI delivery!)
      const activeSession = this.sessions ? this.sessions.currentUser(req.headers.cookie) : user;
      const currentAuth = await this.repo.getTenantAuthState(user.id);
      if (
        !activeSession ||
        activeSession.id !== user.id ||
        !currentAuth ||
        currentAuth.status !== 'ACTIVE' ||
        currentAuth.permVersion !== permVersion
      ) {
        throw new ForbiddenException('Quyền truy cập hoặc phiên đăng nhập đã thay đổi trong lúc AI đang xử lý.');
      }
      const data = await upstream.json().catch(() => null);
      if (upstream.ok && data) {
        return {
          ...data,
          correlation_id: data.correlation_id || correlationId,
          timeout_budget_ms: timeoutBudgetMs,
          timings_ms: {
            nest_total_ms: Date.now() - reqStartedMs,
            nest_to_agent_ms: nestUpstreamMs,
            agent_total_ms: Number(data.latency_ms || 0),
            ollama_ms: data.llm?.duration_ms ?? null,
          },
        };
      }
      fallbackReason = `UPSTREAM_HTTP_${upstream.status}`;
    } catch (err: any) {
      if (err instanceof ForbiddenException) throw err;
      if (clientDisconnected || clientAbort.signal.aborted) {
        console.log(`[NestJS AI Cancel] correlation_id=${correlationId} tenant=${tenantId} aborted upstream fetch cleanly`);
        return {
          correlation_id: correlationId,
          tenant_id: tenantId,
          cancelled: true,
          mode: 'client_cancelled',
          llm_status: 'CANCELLED',
          timeout_budget_ms: timeoutBudgetMs,
        };
      }
      fallbackReason = err?.name === 'TimeoutError' ? 'NEST_ROUTE_TIMEOUT' : 'AGENT_CORE_UNREACHABLE';
    } finally {
      req.off('aborted', onClientAbort);
      res.off('close', onClientAbort);
    }

    // Re-verify session/permission even on fallback path before returning tenant sensor snapshot
    const activeSessionFb = this.sessions ? this.sessions.currentUser(req.headers.cookie) : user;
    const currentAuthFb = await this.repo.getTenantAuthState(user.id);
    if (
      !activeSessionFb ||
      activeSessionFb.id !== user.id ||
      !currentAuthFb ||
      currentAuthFb.status !== 'ACTIVE' ||
      currentAuthFb.permVersion !== permVersion
    ) {
      throw new ForbiddenException('Quyền truy cập hoặc phiên đăng nhập đã thay đổi trong lúc AI đang xử lý.');
    }

    // Deterministic grounded fallback when agent-core or LLM is offline/timed out (satisfies README + T17 + PR25 + PR30 + PR38!)
    return this.buildLocalGroundedAnswer(tenantId, question, context, scope, {
      correlationId,
      fallbackReason,
      totalMs: Date.now() - reqStartedMs,
      timeoutBudgetMs,
    });
  }

  @Get('rag/documents')
  async listPrivateAndPublicDocs(@Req() req: Request) {
    const { tenantId } = this.requireTenant(req);
    const res = await fetch(
      `${this.agentCoreUrl}/api/v2/rag/documents?tenant_id=${encodeURIComponent(tenantId)}`,
      { headers: { 'X-Internal-Service-Token': this.internalToken }, signal: AbortSignal.timeout(8000) },
    );
    if (!res.ok) throw new BadRequestException('Không tải được danh sách tài liệu.');
    return res.json();
  }

  @Post('rag/documents')
  async uploadPrivateDoc(@Req() req: Request, @Body() body: { title?: string; content?: string; cropTags?: string[] }) {
    const { tenantId, user } = this.requireTenant(req);
    if (!body?.title?.trim() || !body?.content?.trim()) {
      throw new BadRequestException('Cần tiêu đề và nội dung tài liệu riêng.');
    }
    const res = await fetch(`${this.agentCoreUrl}/api/v2/rag/documents`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Service-Token': this.internalToken,
      },
      body: JSON.stringify({
        tenant_id: tenantId,
        title: body.title.trim(),
        content: body.content.trim(),
        crop_tags: Array.isArray(body.cropTags) ? body.cropTags : [],
        uploaded_by: user.name,
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new BadRequestException('Không lưu được tài liệu riêng.');
    return res.json();
  }

  /** Export all tenant data (T20 data portability / privacy audit). */
  @Get('privacy/export')
  async exportTenantData(@Req() req: Request) {
    const { tenantId } = this.requireTenant(req);
    return this.pg.withTenant(tenantId, async client => {
      const [farms, zones, devices, profiles, alerts, rawCount] = await Promise.all([
        client.query(`SELECT farm_id, name, timezone, created_at FROM farms`),
        client.query(`SELECT zone_id, farm_id, name, created_at FROM zones`),
        client.query(`SELECT device_id, farm_id, zone_id, display_code, name, device_type, protocol, status FROM devices`),
        client.query(`SELECT profile_id, zone_id, crop_name, stage, soil_min, soil_max, version, effective_from FROM crop_profiles`),
        client.query(`SELECT alert_id, zone_id, device_id, signal_type, severity, status, message_vi, started_at FROM alerts ORDER BY last_seen_at DESC LIMIT 200`),
        client.query(`SELECT COUNT(*)::int AS total FROM telemetry_raw`),
      ]);
      return {
        tenantId,
        exportedAt: new Date().toISOString(),
        farms: farms.rows,
        zones: zones.rows,
        devices: devices.rows,
        cropProfiles: profiles.rows,
        alerts: alerts.rows,
        rawTelemetryRows: Number(rawCount.rows[0]?.total || 0),
      };
    });
  }

  /** Internal/admin-test hook to revoke tenant permissions (verifies T01/T10/T17). */
  @Post('internal/tenants/:tenantId/bump-perm')
  @HttpCode(200)
  async bumpTenantPerm(
    @Headers('x-internal-service-token') serviceToken: string | undefined,
    @Param('tenantId') tenantId: string,
    @Body() body?: { revoke?: boolean },
  ) {
    this.requireInternalService(serviceToken);
    const state = await this.repo.bumpPermissionVersion(tenantId, Boolean(body?.revoke));
    this.eventsGateway.disconnectTenant(tenantId, state.permVersion, Boolean(body?.revoke));
    await this.pg.notifyGatewayControl({
      action: 'REVOKE_TENANT',
      tenantId,
      permVersion: state.permVersion,
      revoked: Boolean(body?.revoke),
    });
    return state;
  }

  private buildLocalGroundedAnswer(
    tenantId: string,
    question: string,
    context: { zones?: ZoneCatalogEntry[]; devices: any[]; openAlerts: any[] },
    scope: ResolvedZoneScope,
    meta?: { correlationId?: string; fallbackReason?: string | null; totalMs?: number; timeoutBudgetMs?: Record<string, number> },
  ) {
    const lines: string[] = [];
    if (scope.needsClarification && scope.clarificationMessage) {
      lines.push(scope.clarificationMessage);
    }

    const isClarifyNoData =
      scope.status === 'UNKNOWN_ZONE' ||
      scope.status === 'ZONE_CONFLICT' ||
      scope.status === 'AMBIGUOUS_DUPLICATE_ZONE_NAME';

    if (!isClarifyNoData) {
      if (!context.devices.length) {
        if (scope.status === 'SINGLE_ZONE' && scope.targetZoneLabels.length) {
          lines.push(
            `Khu "${scope.targetZoneLabels[0]}" hiện chưa có thiết bị cảm biến nào được gắn hoặc chưa có dữ liệu trực tiếp (thiếu dữ liệu, không tự suy đoán từ khu khác).`,
          );
        } else if (!scope.needsClarification) {
          lines.push('Hiện không gian của bạn chưa có thiết bị cảm biến nào hoạt động để trích xuất số đo.');
        }
      } else {
        const header =
          scope.status === 'SINGLE_ZONE' && scope.targetZoneLabels.length
            ? `Dữ liệu cảm biến trực tiếp của ${scope.targetZoneLabels[0]} (chế độ dự phòng cục bộ):`
            : scope.status === 'MULTI_ZONE_COMPARE'
              ? `Dữ liệu cảm biến tách riêng từng khu (${scope.targetZoneLabels.join(', ')}) (chế độ dự phòng cục bộ):`
              : 'Số đo trực tiếp thuộc không gian của bạn (chế độ dự phòng cục bộ khi Agent Core tạm gián đoạn):';
        lines.push(header);
        lines.push('| Thiết bị | Khu · Nông trại | Thời điểm đo | Số đo | Đánh giá theo hồ sơ cây |');
        lines.push('| --- | --- | --- | --- | --- |');
        const dupCounts = new Map<string, number>();
        for (const d of context.devices) {
          const k = `${d.zone_id || d.zone_name || ''}::${String(d.display_code || '').trim().toLowerCase()}`;
          dupCounts.set(k, (dupCounts.get(k) || 0) + 1);
        }
        const dupSeen = new Map<string, number>();
        for (const d of context.devices) {
          const k = `${d.zone_id || d.zone_name || ''}::${String(d.display_code || '').trim().toLowerCase()}`;
          const isDup = (dupCounts.get(k) || 0) > 1;
          const rank = (dupSeen.get(k) || 0) + 1;
          dupSeen.set(k, rank);
          const dispLabel = isDup ? `${d.display_code} (cảm biến #${rank})` : d.display_code;
          const m = d.metrics_json || {};
          const pairs = Object.entries(m)
            .map(([mk, v]) => (mk === 'soil_moisture_pct' ? `Độ ẩm đất ${v}% (${mk}=${v})` : `${mk}=${v}`))
            .join(', ');
          const soilVal = typeof m.soil_moisture_pct === 'number' ? m.soil_moisture_pct : null;
          let verdictNote = 'Đã ghi nhận số đo trực tiếp';
          if (soilVal !== null && d.crop_name && d.soil_min != null && d.soil_max != null) {
            const lo = Number(d.soil_min);
            const hi = Number(d.soil_max);
            verdictNote =
              soilVal < lo
                ? `THẤP hơn ngưỡng ${d.crop_name} (${lo}–${hi}%)`
                : soilVal > hi
                  ? `CAO hơn ngưỡng ${d.crop_name} (${lo}–${hi}%)`
                  : `TRONG KHOẢNG ngưỡng ${d.crop_name} (${lo}–${hi}%)`;
          } else if (soilVal !== null && !d.crop_name) {
            verdictNote = 'Chưa có hồ sơ cây trồng (chưa đủ ngưỡng để đánh giá cao/thấp)';
          } else if (soilVal === null && Object.keys(m).length === 0) {
            verdictNote = 'Chưa có số đo trực tiếp';
          }
          const staleNote = d.is_stale
            ? ` [DỮ LIỆU CŨ · đo lúc ${d.event_time || 'chưa rõ'}, cách đây ${Math.max(1, Math.round((d.age_sec || 0) / 60))} phút — cần kiểm tra nguồn điện, cảm biến và kết nối mạng trước khi kết luận hiện trạng; không kích hoạt cảnh báo tức thời]`
            : '';
          lines.push(
            `| ${dispLabel} | ${d.zone_name || 'Chưa gán khu'} · ${d.farm_name} | ${d.event_time || 'chưa rõ'} | ${
              pairs || 'Chưa có mẫu đo'
            } | ${verdictNote}${staleNote} |`,
          );
        }
        if (scope.status === 'MULTI_ZONE_COMPARE' && Array.isArray(context.zones)) {
          const withDevs = new Set(context.devices.map(d => d.zone_id));
          for (const z of context.zones) {
            if (scope.targetZoneIds.includes(z.zone_id) && !withDevs.has(z.zone_id)) {
              lines.push(
                `• Khu "${z.zone_name}" (${z.farm_name}): Chưa có thiết bị cảm biến nào được gắn hoặc chưa có dữ liệu trực tiếp.`,
              );
            }
          }
        }
      }
      if (context.openAlerts.length) {
        lines.push(
          `Cảnh báo đang mở trong phạm vi hỏi (${context.openAlerts.length}): ` +
            context.openAlerts
              .map(
                a =>
                  `[${a.zone_name ? `${a.zone_name} · ` : ''}${a.severity}] ${a.title}: ${a.message_vi}${
                    a.ack_at ? ' (đã xác nhận đọc)' : ' (chưa xác nhận)'
                  }`,
              )
              .join(' ; '),
        );
      }
    }
    return {
      correlation_id: meta?.correlationId || `ai-fb-${randomUUID().slice(0, 8)}`,
      tenant_id: tenantId,
      question,
      mode: scope.needsClarification ? 'clarification_required' : 'rule_fallback_llm_offline',
      llm_enabled: false,
      llm_attempted: false,
      llm_replied: false,
      llm_validated_ok: false,
      used_deterministic_fallback: !scope.needsClarification,
      llm_status: scope.needsClarification
        ? 'SKIPPED_CLARIFICATION'
        : meta?.fallbackReason === 'NEST_ROUTE_TIMEOUT'
          ? 'TIMEOUT_FALLBACK'
          : 'DISABLED_OR_OFFLINE',
      fallback_reason: meta?.fallbackReason || 'DISABLED_OR_OFFLINE',
      timeout_budget_ms: meta?.timeoutBudgetMs || null,
      confidence: scope.needsClarification || !context.devices.length ? 'LOW' : 'HIGH',
      zone_scope_status: scope.status,
      resolved_zone_ids: scope.targetZoneIds,
      needs_zone_clarification: scope.needsClarification,
      ambiguous_zones: scope.ambiguousZones,
      auto_irrigation_triggered: false,
      answer_vi: lines.join('\n'),
      citations: [],
      timings_ms: {
        nest_total_ms: meta?.totalMs ?? 0,
        nest_to_agent_ms: null,
        agent_total_ms: null,
        ollama_ms: null,
      },
      evidence: {
        devices: context.devices.map(d => ({
          device_id: d.device_id,
          zone_id: d.zone_id,
          display_code: d.display_code,
          zone_name: d.zone_name,
          farm_name: d.farm_name,
          event_time: d.event_time,
          age_sec: d.age_sec ?? null,
          is_stale: Boolean(d.is_stale),
          metrics: d.metrics_json || {},
          crop_name: d.crop_name ?? null,
          soil_range: d.soil_min != null && d.soil_max != null ? [Number(d.soil_min), Number(d.soil_max)] : null,
        })),
        open_alerts_count: context.openAlerts.length,
        alerts: context.openAlerts.map(a => ({
          alert_id: a.alert_id,
          zone_id: a.zone_id,
          device_id: a.device_id,
          severity: a.severity,
          title: a.title,
        })),
      },
    };
  }
}
