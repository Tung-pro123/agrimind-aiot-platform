import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import { PgService } from './pg.service';

export type DeviceTypeV2 = 'SOIL' | 'WEATHER' | 'PUMP' | 'PH' | 'TANK' | 'SUN' | 'CUSTOM';
export type TransportV2 = 'https' | 'mqtt';

export const CANONICAL_METRICS_V2 = [
  { key: 'soil_moisture_pct', label: 'Độ ẩm đất', unit: '%', min: 0, max: 100 },
  { key: 'soil_temperature_c', label: 'Nhiệt độ đất', unit: '°C', min: -40, max: 85 },
  { key: 'air_temperature_c', label: 'Nhiệt độ không khí', unit: '°C', min: -50, max: 80 },
  { key: 'air_humidity_pct', label: 'Độ ẩm không khí', unit: '%', min: 0, max: 100 },
  { key: 'rainfall_mm_h', label: 'Cường độ mưa', unit: ' mm/h', min: 0, max: 500 },
  { key: 'wind_speed_m_s', label: 'Tốc độ gió', unit: ' m/s', min: 0, max: 120 },
  { key: 'flow_rate_l_m', label: 'Lưu lượng nước', unit: ' L/phút', min: 0, max: 5000 },
  { key: 'power_w', label: 'Công suất bơm', unit: ' W', min: 0, max: 100000 },
  { key: 'ph', label: 'Độ pH', unit: '', min: 0, max: 14 },
  { key: 'tank_level_pct', label: 'Mực nước bồn', unit: '%', min: 0, max: 100 },
  { key: 'lux', label: 'Độ rọi ánh sáng', unit: ' lux', min: 0, max: 200000 },
  { key: 'pump_on', label: 'Trạng thái bơm (0/1)', unit: '', min: 0, max: 1 },
] as const;

export const PRESET_MAPPINGS_V2: Record<DeviceTypeV2, { mapping: Record<string, string>; sample: Record<string, number> }> = {
  SOIL: {
    mapping: { moisture: 'soil_moisture_pct', soilTemp: 'soil_temperature_c' },
    sample: { moisture: 30.0, soilTemp: 24.5 },
  },
  WEATHER: {
    mapping: { temp: 'air_temperature_c', humidity: 'air_humidity_pct', rain: 'rainfall_mm_h', wind: 'wind_speed_m_s' },
    sample: { temp: 28.5, humidity: 72.0, rain: 0.0, wind: 2.1 },
  },
  PUMP: {
    mapping: { flow: 'flow_rate_l_m', power: 'power_w', on: 'pump_on' },
    sample: { flow: 40.0, power: 750, on: 1 },
  },
  PH: {
    mapping: { ph: 'ph' },
    sample: { ph: 6.4 },
  },
  TANK: {
    mapping: { level: 'tank_level_pct' },
    sample: { level: 78.0 },
  },
  SUN: {
    mapping: { lux: 'lux' },
    sample: { lux: 48000 },
  },
  CUSTOM: {
    mapping: { moisture: 'soil_moisture_pct', temp: 'air_temperature_c' },
    sample: { moisture: 45.0, temp: 27.0 },
  },
};

const VALID_DEVICE_TYPES = new Set<string>(['SOIL', 'WEATHER', 'PUMP', 'PH', 'TANK', 'SUN', 'CUSTOM']);
const CANONICAL_SET = new Set<string>(CANONICAL_METRICS_V2.map(m => m.key));
const SAFE_KEY_RE = /^[a-zA-Z][a-zA-Z0-9_.-]{0,47}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

export function generateDeviceSecret(transport: TransportV2): string {
  return `${transport === 'mqtt' ? 'agm_mq_' : 'agm_v2_'}${randomBytes(24).toString('hex')}`;
}

export function assertUuid(value: unknown, label = 'ID'): string {
  if (typeof value !== 'string' || !UUID_RE.test(value.trim())) {
    throw new BadRequestException(`${label} không hợp lệ.`);
  }
  return value.trim().toLowerCase();
}

export interface TenantAuthState {
  tenantId: string;
  status: 'ACTIVE' | 'SUSPENDED' | 'REVOKED';
  permVersion: number;
}

@Injectable()
export class TenantRepository {
  constructor(private readonly pg: PgService) {}

  tenantIdForUser(userId: number): string {
    return `tenant-${userId}`;
  }

  /**
   * Idempotently provisions a dedicated tenant for a farm user account.
   * Uses worker pool because the tenant row itself must be created before RLS can match it.
   */
  async ensureTenantForUser(userId: number, displayName: string): Promise<TenantAuthState> {
    const tenantId = this.tenantIdForUser(userId);
    const cleanName = (displayName || `Không gian #${userId}`).trim().slice(0, 100);
    return this.pg.withWorker(async client => {
      await client.query(
        `INSERT INTO tenants (tenant_id, owner_user_id, name, status, perm_version)
         VALUES ($1, $2, $3, 'ACTIVE', 1)
         ON CONFLICT (owner_user_id) DO NOTHING`,
        [tenantId, userId, cleanName],
      );
      const res = await client.query(
        `SELECT tenant_id, status, perm_version FROM tenants WHERE owner_user_id = $1 LIMIT 1`,
        [userId],
      );
      const row = res.rows[0];
      await client.query(
        `INSERT INTO memberships (tenant_id, user_id, role, status, perm_version)
         VALUES ($1, $2, 'OWNER', 'ACTIVE', $3)
         ON CONFLICT (tenant_id, user_id) DO NOTHING`,
        [row.tenant_id, userId, row.perm_version],
      );
      return {
        tenantId: row.tenant_id,
        status: row.status,
        permVersion: Number(row.perm_version),
      };
    });
  }

  async getTenantAuthState(userId: number): Promise<TenantAuthState | null> {
    const rows = await this.pg.workerQuery(
      `SELECT t.tenant_id, t.status, GREATEST(t.perm_version, COALESCE(m.perm_version, 1)) AS perm_version,
              m.status AS member_status
       FROM tenants t
       LEFT JOIN memberships m ON m.tenant_id = t.tenant_id AND m.user_id = $1
       WHERE t.owner_user_id = $1
       LIMIT 1`,
      [userId],
    );
    if (!rows.length) return null;
    const row = rows[0];
    const effectiveStatus = row.status === 'ACTIVE' && row.member_status !== 'REVOKED' ? 'ACTIVE' : 'REVOKED';
    return {
      tenantId: row.tenant_id,
      status: effectiveStatus,
      permVersion: Number(row.perm_version),
    };
  }

  async bumpPermissionVersion(tenantId: string, revoke = false): Promise<TenantAuthState> {
    return this.pg.withWorker(async client => {
      const res = await client.query(
        `UPDATE tenants
         SET perm_version = perm_version + 1,
             status = CASE WHEN $2 THEN 'REVOKED' ELSE status END,
             revoked_at = CASE WHEN $2 THEN now() ELSE revoked_at END,
             updated_at = now()
         WHERE tenant_id = $1
         RETURNING tenant_id, status, perm_version`,
        [tenantId, revoke],
      );
      if (!res.rows.length) throw new NotFoundException('Không tìm thấy không gian dữ liệu.');
      await client.query(
        `UPDATE memberships SET perm_version = $2, status = CASE WHEN $3 THEN 'REVOKED' ELSE status END WHERE tenant_id = $1`,
        [tenantId, res.rows[0].perm_version, revoke],
      );
      return {
        tenantId: res.rows[0].tenant_id,
        status: res.rows[0].status,
        permVersion: Number(res.rows[0].perm_version),
      };
    });
  }

  // =========================================================================
  // FARMS, ZONES & VERSIONED CROP PROFILES / CYCLES (strictly via withTenant RLS)
  // =========================================================================

  async listFarms(tenantId: string) {
    return this.pg.withTenant(tenantId, async client => {
      const farms = await client.query(
        `SELECT farm_id, name, timezone, created_at FROM farms ORDER BY created_at ASC`,
      );
      const zones = await client.query(
        `SELECT z.zone_id, z.farm_id, z.name, z.created_at,
                cp.profile_id, cp.crop_name, cp.stage, cp.soil_min, cp.soil_max,
                cp.air_temp_min, cp.air_temp_max, cp.air_hum_min, cp.air_hum_max,
                cp.version AS profile_version, cp.effective_from, cp.verified
         FROM zones z
         LEFT JOIN LATERAL (
           SELECT * FROM crop_profiles cp2
           WHERE cp2.zone_id = z.zone_id AND cp2.effective_to IS NULL
           ORDER BY cp2.version DESC LIMIT 1
         ) cp ON true
         ORDER BY z.created_at ASC`,
      );
      const zonesByFarm = new Map<string, any[]>();
      for (const z of zones.rows) {
        const list = zonesByFarm.get(z.farm_id) || [];
        list.push({
          zoneId: z.zone_id,
          farmId: z.farm_id,
          name: z.name,
          createdAt: z.created_at,
          activeProfile: z.profile_id
            ? {
                profileId: z.profile_id,
                cropName: z.crop_name,
                stage: z.stage,
                soil: [Number(z.soil_min), Number(z.soil_max)],
                airTemperature: [Number(z.air_temp_min), Number(z.air_temp_max)],
                airHumidity: [Number(z.air_hum_min), Number(z.air_hum_max)],
                version: Number(z.profile_version),
                effectiveFrom: z.effective_from,
                verified: Boolean(z.verified),
              }
            : null,
        });
        zonesByFarm.set(z.farm_id, list);
      }
      return farms.rows.map(f => ({
        farmId: f.farm_id,
        name: f.name,
        timezone: f.timezone,
        createdAt: f.created_at,
        zones: zonesByFarm.get(f.farm_id) || [],
      }));
    });
  }

  async createFarm(tenantId: string, actorId: number, body: { name?: unknown; timezone?: unknown }) {
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    if (name.length < 2 || name.length > 80) {
      throw new BadRequestException('Tên trang trại cần từ 2 đến 80 ký tự.');
    }
    const timezone = typeof body?.timezone === 'string' && body.timezone.trim() ? body.timezone.trim().slice(0, 64) : 'Asia/Ho_Chi_Minh';
    return this.pg.withTenant(tenantId, async client => {
      try {
        const res = await client.query(
          `INSERT INTO farms (tenant_id, name, timezone) VALUES ($1, $2, $3)
           RETURNING farm_id, name, timezone, created_at`,
          [tenantId, name, timezone],
        );
        await this.insertAudit(client, tenantId, actorId, 'FARM_CREATED', 'farm', res.rows[0].farm_id);
        return {
          farmId: res.rows[0].farm_id,
          name: res.rows[0].name,
          timezone: res.rows[0].timezone,
          createdAt: res.rows[0].created_at,
          zones: [],
        };
      } catch (err: any) {
        if (err?.code === '23505') throw new ConflictException(`Trang trại "${name}" đã tồn tại.`);
        throw err;
      }
    });
  }

  async listZones(tenantId: string, farmId: string) {
    const cleanFarmId = assertUuid(farmId, 'Mã trang trại');
    return this.pg.withTenant(tenantId, async client => {
      const check = await client.query(`SELECT farm_id FROM farms WHERE farm_id = $1`, [cleanFarmId]);
      if (!check.rows.length) throw new NotFoundException('Không tìm thấy trang trại.');
      const res = await client.query(
        `SELECT zone_id, farm_id, name, created_at FROM zones WHERE farm_id = $1 ORDER BY created_at ASC`,
        [cleanFarmId],
      );
      return res.rows.map(r => ({ zoneId: r.zone_id, farmId: r.farm_id, name: r.name, createdAt: r.created_at }));
    });
  }

  async createZone(tenantId: string, actorId: number, farmId: string, body: { name?: unknown }) {
    const cleanFarmId = assertUuid(farmId, 'Mã trang trại');
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    if (name.length < 1 || name.length > 80) {
      throw new BadRequestException('Tên khu trồng cần từ 1 đến 80 ký tự.');
    }
    return this.pg.withTenant(tenantId, async client => {
      const check = await client.query(`SELECT farm_id FROM farms WHERE farm_id = $1`, [cleanFarmId]);
      if (!check.rows.length) throw new NotFoundException('Không tìm thấy trang trại.');
      try {
        const res = await client.query(
          `INSERT INTO zones (tenant_id, farm_id, name) VALUES ($1, $2, $3)
           RETURNING zone_id, farm_id, name, created_at`,
          [tenantId, cleanFarmId, name],
        );
        await this.insertAudit(client, tenantId, actorId, 'ZONE_CREATED', 'zone', res.rows[0].zone_id);
        return { zoneId: res.rows[0].zone_id, farmId: res.rows[0].farm_id, name: res.rows[0].name, createdAt: res.rows[0].created_at };
      } catch (err: any) {
        if (err?.code === '23505') throw new ConflictException(`Khu "${name}" đã tồn tại trong trang trại này.`);
        throw err;
      }
    });
  }

  async createOrUpdateZoneCropCycle(
    tenantId: string,
    actorId: number,
    zoneId: string,
    body: {
      cropName?: unknown;
      stage?: unknown;
      soil?: unknown;
      airTemperature?: unknown;
      airHumidity?: unknown;
      effectiveFrom?: unknown;
      verified?: unknown;
    },
  ) {
    const cleanZoneId = assertUuid(zoneId, 'Mã khu');
    const cropName = typeof body?.cropName === 'string' ? body.cropName.trim() : '';
    const stage = typeof body?.stage === 'string' ? body.stage.trim() : '';
    if (!cropName || cropName.length > 60 || !stage || stage.length > 60) {
      throw new BadRequestException('Tên cây và giai đoạn cần từ 1 đến 60 ký tự.');
    }
    const soil = parseRange(body?.soil, 0, 100, 'Độ ẩm đất (%)');
    const airTemp = parseRange(body?.airTemperature ?? [20, 32], -50, 70, 'Nhiệt độ không khí (°C)');
    const airHum = parseRange(body?.airHumidity ?? [55, 80], 0, 100, 'Độ ẩm không khí (%)');
    const effectiveFrom =
      typeof body?.effectiveFrom === 'string' && Number.isFinite(Date.parse(body.effectiveFrom))
        ? new Date(body.effectiveFrom).toISOString()
        : new Date().toISOString();

    return this.pg.withTenant(tenantId, async client => {
      const zoneRes = await client.query(`SELECT zone_id, farm_id FROM zones WHERE zone_id = $1`, [cleanZoneId]);
      if (!zoneRes.rows.length) throw new NotFoundException('Không tìm thấy khu trồng.');
      const farmId = zoneRes.rows[0].farm_id;

      // Close previous active profile & compute next version
      const prevRes = await client.query(
        `SELECT COALESCE(MAX(version), 0) AS max_ver FROM crop_profiles WHERE zone_id = $1`,
        [cleanZoneId],
      );
      const nextVersion = Number(prevRes.rows[0].max_ver) + 1;

      await client.query(
        `UPDATE crop_profiles SET effective_to = $2 WHERE zone_id = $1 AND effective_to IS NULL`,
        [cleanZoneId, effectiveFrom],
      );
      await client.query(
        `UPDATE crop_cycles SET status = 'COMPLETED', ended_at = $2 WHERE zone_id = $1 AND status = 'ACTIVE'`,
        [cleanZoneId, effectiveFrom],
      );

      const profileRes = await client.query(
        `INSERT INTO crop_profiles (
           tenant_id, farm_id, zone_id, crop_name, stage,
           soil_min, soil_max, air_temp_min, air_temp_max, air_hum_min, air_hum_max,
           version, effective_from, verified
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         RETURNING *`,
        [
          tenantId,
          farmId,
          cleanZoneId,
          cropName,
          stage,
          soil[0],
          soil[1],
          airTemp[0],
          airTemp[1],
          airHum[0],
          airHum[1],
          nextVersion,
          effectiveFrom,
          Boolean(body?.verified),
        ],
      );
      const p = profileRes.rows[0];
      const cycleRes = await client.query(
        `INSERT INTO crop_cycles (tenant_id, farm_id, zone_id, profile_id, crop_name, stage, started_at, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'ACTIVE')
         RETURNING cycle_id, started_at, status`,
        [tenantId, farmId, cleanZoneId, p.profile_id, cropName, stage, effectiveFrom],
      );

      await this.insertAudit(client, tenantId, actorId, 'CROP_CYCLE_UPDATED', 'zone', cleanZoneId, {
        version: nextVersion,
        cropName,
      });

      return {
        cycleId: cycleRes.rows[0].cycle_id,
        profileId: p.profile_id,
        farmId,
        zoneId: cleanZoneId,
        cropName,
        stage,
        soil,
        airTemperature: airTemp,
        airHumidity: airHum,
        version: nextVersion,
        effectiveFrom: p.effective_from,
        verified: Boolean(p.verified),
      };
    });
  }

  async listZoneCropCycles(tenantId: string, zoneId: string) {
    const cleanZoneId = assertUuid(zoneId, 'Mã khu');
    return this.pg.withTenant(tenantId, async client => {
      const zoneRes = await client.query(`SELECT zone_id FROM zones WHERE zone_id = $1`, [cleanZoneId]);
      if (!zoneRes.rows.length) throw new NotFoundException('Không tìm thấy khu trồng.');
      const res = await client.query(
        `SELECT profile_id, farm_id, zone_id, crop_name, stage,
                soil_min, soil_max, air_temp_min, air_temp_max, air_hum_min, air_hum_max,
                version, effective_from, effective_to, verified
         FROM crop_profiles
         WHERE zone_id = $1
         ORDER BY version DESC`,
        [cleanZoneId],
      );
      return res.rows.map(p => ({
        profileId: p.profile_id,
        farmId: p.farm_id,
        zoneId: p.zone_id,
        cropName: p.crop_name,
        stage: p.stage,
        soil: [Number(p.soil_min), Number(p.soil_max)],
        airTemperature: [Number(p.air_temp_min), Number(p.air_temp_max)],
        airHumidity: [Number(p.air_hum_min), Number(p.air_hum_max)],
        version: Number(p.version),
        effectiveFrom: p.effective_from,
        effectiveTo: p.effective_to,
        verified: Boolean(p.verified),
      }));
    });
  }

  // =========================================================================
  // DEVICES, BINDINGS, MAPPINGS & CREDENTIALS (strictly via withTenant RLS)
  // =========================================================================

  async listDevices(tenantId: string) {
    return this.pg.withTenant(tenantId, async client => {
      const res = await client.query(
        `SELECT d.*, f.name AS farm_name, z.name AS zone_name,
                mm.mapping_json, mm.units_json,
                lt.event_time AS live_event_time, lt.received_at AS live_received_at,
                lt.metrics_json AS live_metrics, lt.seq AS live_seq, lt.boot_id AS live_boot_id,
                (SELECT COUNT(*)::int FROM ingest_receipts r WHERE r.device_id = d.device_id AND r.source = 'live') AS live_count,
                (SELECT COUNT(*)::int FROM ingest_receipts r WHERE r.device_id = d.device_id AND r.source = 'test') AS test_count,
                (SELECT key_prefix FROM device_credentials c WHERE c.device_id = d.device_id AND c.status = 'ACTIVE' ORDER BY c.created_at DESC LIMIT 1) AS active_key_prefix,
                (SELECT mqtt_username FROM device_credentials c WHERE c.device_id = d.device_id AND c.transport = 'mqtt' AND c.status = 'ACTIVE' ORDER BY c.created_at DESC LIMIT 1) AS active_mqtt_username
         FROM devices d
         JOIN farms f ON f.farm_id = d.farm_id
         LEFT JOIN zones z ON z.zone_id = d.zone_id
         LEFT JOIN metric_mappings mm ON mm.device_id = d.device_id AND mm.version = d.mapping_version
         LEFT JOIN latest_telemetry lt ON lt.device_id = d.device_id AND lt.source = 'live'
         WHERE d.status != 'DECOMMISSIONED'
         ORDER BY d.created_at DESC`,
      );
      return res.rows.map(formatDeviceRow);
    });
  }

  async getDevice(tenantId: string, deviceId: string) {
    const cleanId = assertUuid(deviceId, 'Mã thiết bị');
    return this.pg.withTenant(tenantId, async client => {
      const res = await client.query(
        `SELECT d.*, f.name AS farm_name, z.name AS zone_name,
                mm.mapping_json, mm.units_json,
                lt.event_time AS live_event_time, lt.received_at AS live_received_at,
                lt.metrics_json AS live_metrics, lt.seq AS live_seq, lt.boot_id AS live_boot_id,
                (SELECT COUNT(*)::int FROM ingest_receipts r WHERE r.device_id = d.device_id AND r.source = 'live') AS live_count,
                (SELECT COUNT(*)::int FROM ingest_receipts r WHERE r.device_id = d.device_id AND r.source = 'test') AS test_count,
                (SELECT key_prefix FROM device_credentials c WHERE c.device_id = d.device_id AND c.status = 'ACTIVE' ORDER BY c.created_at DESC LIMIT 1) AS active_key_prefix,
                (SELECT mqtt_username FROM device_credentials c WHERE c.device_id = d.device_id AND c.transport = 'mqtt' AND c.status = 'ACTIVE' ORDER BY c.created_at DESC LIMIT 1) AS active_mqtt_username
         FROM devices d
         JOIN farms f ON f.farm_id = d.farm_id
         LEFT JOIN zones z ON z.zone_id = d.zone_id
         LEFT JOIN metric_mappings mm ON mm.device_id = d.device_id AND mm.version = d.mapping_version
         LEFT JOIN latest_telemetry lt ON lt.device_id = d.device_id AND lt.source = 'live'
         WHERE d.device_id = $1`,
        [cleanId],
      );
      if (!res.rows.length) throw new NotFoundException('Không tìm thấy thiết bị.');
      const zoneLinks = await client.query(
        `SELECT zone_id FROM device_zone_links WHERE device_id = $1`,
        [cleanId],
      );
      return {
        ...formatDeviceRow(res.rows[0]),
        linkedZoneIds: zoneLinks.rows.map(r => r.zone_id),
      };
    });
  }

  async createDevice(
    tenantId: string,
    actorId: number,
    body: {
      farmId?: unknown;
      zoneId?: unknown;
      linkedZoneIds?: unknown;
      displayCode?: unknown;
      name?: unknown;
      deviceType?: unknown;
      sampleIntervalSec?: unknown;
      protocol?: unknown;
      fieldMapping?: unknown;
    },
  ) {
    const farmId = assertUuid(body?.farmId, 'Mã trang trại');
    const zoneId = body?.zoneId ? assertUuid(body.zoneId, 'Mã khu') : null;
    const displayCode = String(body?.displayCode ?? body?.name ?? '').trim();
    if (displayCode.length < 2 || displayCode.length > 64) {
      throw new BadRequestException('Mã hiển thị thiết bị cần từ 2 đến 64 ký tự.');
    }
    const name = String(body?.name ?? displayCode).trim().slice(0, 100);
    const deviceType = String(body?.deviceType ?? 'SOIL').trim().toUpperCase() as DeviceTypeV2;
    if (!VALID_DEVICE_TYPES.has(deviceType)) {
      throw new BadRequestException('Loại cảm biến không hợp lệ.');
    }
    const sampleIntervalSec = Math.min(Math.max(Number(body?.sampleIntervalSec) || 1, 1), 3600);
    const protocol: TransportV2 = String(body?.protocol ?? 'https').trim().toLowerCase() === 'mqtt' ? 'mqtt' : 'https';
    const fieldMapping = sanitizeMappingV2(body?.fieldMapping ?? PRESET_MAPPINGS_V2[deviceType].mapping);

    return this.pg.withTenant(tenantId, async client => {
      // Verify farm & zone belong to this tenant (RLS also enforces, explicit checks return crisp 404/400)
      const farmCheck = await client.query(`SELECT farm_id FROM farms WHERE farm_id = $1`, [farmId]);
      if (!farmCheck.rows.length) throw new NotFoundException('Trang trại không tồn tại trong không gian của bạn.');
      if (zoneId) {
        const zoneCheck = await client.query(`SELECT zone_id FROM zones WHERE zone_id = $1 AND farm_id = $2`, [zoneId, farmId]);
        if (!zoneCheck.rows.length) throw new BadRequestException('Khu trồng không thuộc trang trại đã chọn.');
      }

      try {
        const devRes = await client.query(
          `INSERT INTO devices (
             tenant_id, farm_id, zone_id, display_code, name, device_type,
             sample_interval_sec, protocol, environment, status, binding_version, mapping_version
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'live','ACTIVE',1,1)
           RETURNING *`,
          [tenantId, farmId, zoneId, displayCode, name, deviceType, sampleIntervalSec, protocol],
        );
        const deviceId = devRes.rows[0].device_id as string;

        await client.query(
          `INSERT INTO device_bindings (tenant_id, device_id, farm_id, zone_id, version, effective_from)
           VALUES ($1,$2,$3,$4,1,now())`,
          [tenantId, deviceId, farmId, zoneId],
        );

        const linkZones = new Set<string>();
        if (zoneId) linkZones.add(zoneId);
        if (Array.isArray(body?.linkedZoneIds)) {
          for (const extra of body.linkedZoneIds) {
            const zId = assertUuid(extra, 'Mã khu liên kết');
            const zCheck = await client.query(`SELECT zone_id FROM zones WHERE zone_id = $1 AND farm_id = $2`, [zId, farmId]);
            if (!zCheck.rows.length) throw new BadRequestException('Khu liên kết không cùng trang trại.');
            linkZones.add(zId);
          }
        }
        for (const zId of linkZones) {
          await client.query(
            `INSERT INTO device_zone_links (tenant_id, device_id, zone_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
            [tenantId, deviceId, zId],
          );
        }

        await client.query(
          `INSERT INTO metric_mappings (tenant_id, device_id, version, mapping_json)
           VALUES ($1,$2,1,$3::jsonb)`,
          [tenantId, deviceId, JSON.stringify(fieldMapping)],
        );

        const secret = generateDeviceSecret(protocol);
        const mqttUsername = protocol === 'mqtt' ? `dev_${deviceId.replace(/-/g, '').slice(0, 16)}` : null;
        const credRes = await client.query(
          `INSERT INTO device_credentials (tenant_id, device_id, transport, key_prefix, key_hash, mqtt_username, status)
           VALUES ($1,$2,$3,$4,$5,$6,'ACTIVE')
           RETURNING credential_id, transport, key_prefix, mqtt_username, created_at`,
          [tenantId, deviceId, protocol, secret.slice(0, 14), hashSecret(secret), mqttUsername],
        );

        await this.insertAudit(client, tenantId, actorId, 'DEVICE_CREATED', 'device', deviceId, {
          displayCode,
          protocol,
          deviceType,
        });

        return {
          device: {
            ...formatDeviceRow({
              ...devRes.rows[0],
              mapping_json: fieldMapping,
              active_key_prefix: credRes.rows[0].key_prefix,
              active_mqtt_username: credRes.rows[0].mqtt_username,
            }),
            linkedZoneIds: Array.from(linkZones),
          },
          credential: {
            credentialId: credRes.rows[0].credential_id,
            transport: credRes.rows[0].transport,
            keyPrefix: credRes.rows[0].key_prefix,
            secret, // Shown ONCE
            mqttUsername: credRes.rows[0].mqtt_username,
            mqttTopicTelemetry: `agrimind/v2/devices/${deviceId}/telemetry`,
            mqttTopicAck: `agrimind/v2/devices/${deviceId}/ack`,
          },
        };
      } catch (err: any) {
        if (err?.code === '23505') {
          throw new ConflictException(`Mã hiển thị "${displayCode}" đã tồn tại trong trang trại này.`);
        }
        throw err;
      }
    });
  }

  async updateDevice(
    tenantId: string,
    actorId: number,
    deviceId: string,
    body: {
      name?: unknown;
      zoneId?: unknown;
      linkedZoneIds?: unknown;
      sampleIntervalSec?: unknown;
      status?: unknown;
      fieldMapping?: unknown;
      effectiveFrom?: unknown;
    },
  ) {
    const cleanId = assertUuid(deviceId, 'Mã thiết bị');
    return this.pg.withTenant(tenantId, async client => {
      const curRes = await client.query(`SELECT * FROM devices WHERE device_id = $1`, [cleanId]);
      if (!curRes.rows.length) throw new NotFoundException('Không tìm thấy thiết bị.');
      const cur = curRes.rows[0];
      if (cur.status === 'DECOMMISSIONED') {
        throw new ForbiddenException('Thiết bị đã ngừng đăng ký.');
      }

      const nextName =
        body?.name !== undefined ? String(body.name).trim().slice(0, 100) || cur.name : cur.name;
      const nextInterval =
        body?.sampleIntervalSec !== undefined
          ? Math.min(Math.max(Number(body.sampleIntervalSec) || 1, 1), 3600)
          : cur.sample_interval_sec;
      const nextStatus =
        body?.status !== undefined
          ? ['ACTIVE', 'PAUSED'].includes(String(body.status).toUpperCase())
            ? String(body.status).toUpperCase()
            : (() => {
                throw new BadRequestException('Trạng thái thiết bị chỉ nhận ACTIVE hoặc PAUSED.');
              })()
          : cur.status;

      let nextZoneId: string | null = cur.zone_id;
      let nextBindingVer = Number(cur.binding_version);
      if (body?.zoneId !== undefined) {
        nextZoneId = body.zoneId ? assertUuid(body.zoneId, 'Mã khu') : null;
        if (nextZoneId) {
          const zCheck = await client.query(`SELECT zone_id FROM zones WHERE zone_id = $1 AND farm_id = $2`, [
            nextZoneId,
            cur.farm_id,
          ]);
          if (!zCheck.rows.length) throw new BadRequestException('Khu mới không thuộc cùng trang trại.');
        }
        if (nextZoneId !== cur.zone_id) {
          const effectiveAt =
            typeof body?.effectiveFrom === 'string' && Number.isFinite(Date.parse(body.effectiveFrom))
              ? new Date(body.effectiveFrom).toISOString()
              : new Date().toISOString();
          nextBindingVer += 1;
          await client.query(
            `UPDATE device_bindings SET effective_to = $2 WHERE device_id = $1 AND effective_to IS NULL`,
            [cleanId, effectiveAt],
          );
          await client.query(
            `INSERT INTO device_bindings (tenant_id, device_id, farm_id, zone_id, version, effective_from)
             VALUES ($1,$2,$3,$4,$5,$6)`,
            [tenantId, cleanId, cur.farm_id, nextZoneId, nextBindingVer, effectiveAt],
          );
          if (nextZoneId) {
            await client.query(`DELETE FROM device_zone_links WHERE device_id = $1`, [cleanId]);
            await client.query(
              `INSERT INTO device_zone_links (tenant_id, device_id, zone_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
              [tenantId, cleanId, nextZoneId],
            );
          }
        }
      }

      if (Array.isArray(body?.linkedZoneIds)) {
        await client.query(`DELETE FROM device_zone_links WHERE device_id = $1`, [cleanId]);
        for (const extra of body.linkedZoneIds) {
          const zId = assertUuid(extra, 'Mã khu liên kết');
          const zCheck = await client.query(`SELECT zone_id FROM zones WHERE zone_id = $1 AND farm_id = $2`, [
            zId,
            cur.farm_id,
          ]);
          if (!zCheck.rows.length) throw new BadRequestException('Khu liên kết không thuộc cùng trang trại.');
          await client.query(
            `INSERT INTO device_zone_links (tenant_id, device_id, zone_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
            [tenantId, cleanId, zId],
          );
        }
      }

      let nextMappingVer = Number(cur.mapping_version);
      if (body?.fieldMapping !== undefined) {
        const cleanMapping = sanitizeMappingV2(body.fieldMapping);
        nextMappingVer += 1;
        await client.query(
          `INSERT INTO metric_mappings (tenant_id, device_id, version, mapping_json) VALUES ($1,$2,$3,$4::jsonb)`,
          [tenantId, cleanId, nextMappingVer, JSON.stringify(cleanMapping)],
        );
      }

      await client.query(
        `UPDATE devices
         SET name = $2, zone_id = $3, sample_interval_sec = $4, status = $5,
             binding_version = $6, mapping_version = $7, updated_at = now()
         WHERE device_id = $1`,
        [cleanId, nextName, nextZoneId, nextInterval, nextStatus, nextBindingVer, nextMappingVer],
      );

      await this.insertAudit(client, tenantId, actorId, 'DEVICE_UPDATED', 'device', cleanId, {
        status: nextStatus,
        bindingVersion: nextBindingVer,
        mappingVersion: nextMappingVer,
      });

      return this.getDevice(tenantId, cleanId);
    });
  }

  async issueCredential(
    tenantId: string,
    actorId: number,
    deviceId: string,
    transport: TransportV2,
    revokePrevious = false,
  ) {
    const cleanId = assertUuid(deviceId, 'Mã thiết bị');
    return this.pg.withTenant(tenantId, async client => {
      const check = await client.query(`SELECT device_id, status FROM devices WHERE device_id = $1`, [cleanId]);
      if (!check.rows.length) throw new NotFoundException('Không tìm thấy thiết bị.');
      if (check.rows[0].status === 'DECOMMISSIONED') {
        throw new ForbiddenException('Không thể cấp khóa cho thiết bị đã gỡ.');
      }

      if (revokePrevious) {
        await client.query(
          `UPDATE device_credentials SET status = 'REVOKED', revoked_at = now()
           WHERE device_id = $1 AND transport = $2 AND status = 'ACTIVE'`,
          [cleanId, transport],
        );
      }

      const secret = generateDeviceSecret(transport);
      const mqttUsername =
        transport === 'mqtt' ? `dev_${cleanId.replace(/-/g, '').slice(0, 12)}_${randomBytes(3).toString('hex')}` : null;

      const res = await client.query(
        `INSERT INTO device_credentials (tenant_id, device_id, transport, key_prefix, key_hash, mqtt_username, status)
         VALUES ($1,$2,$3,$4,$5,$6,'ACTIVE')
         RETURNING credential_id, transport, key_prefix, mqtt_username, created_at`,
        [tenantId, cleanId, transport, secret.slice(0, 14), hashSecret(secret), mqttUsername],
      );

      await this.insertAudit(
        client,
        tenantId,
        actorId,
        revokePrevious ? 'CREDENTIAL_ROTATED' : 'CREDENTIAL_ISSUED',
        'device',
        cleanId,
        { transport, credentialId: res.rows[0].credential_id },
      );

      return {
        credentialId: res.rows[0].credential_id,
        deviceId: cleanId,
        transport,
        keyPrefix: res.rows[0].key_prefix,
        secret,
        mqttUsername: res.rows[0].mqtt_username,
        mqttTopicTelemetry: `agrimind/v2/devices/${cleanId}/telemetry`,
        mqttTopicAck: `agrimind/v2/devices/${cleanId}/ack`,
      };
    });
  }

  async revokeCredentials(tenantId: string, actorId: number, deviceId: string, credentialId?: string) {
    const cleanId = assertUuid(deviceId, 'Mã thiết bị');
    return this.pg.withTenant(tenantId, async client => {
      const check = await client.query(`SELECT device_id FROM devices WHERE device_id = $1`, [cleanId]);
      if (!check.rows.length) throw new NotFoundException('Không tìm thấy thiết bị.');
      const res = credentialId
        ? await client.query(
            `UPDATE device_credentials SET status = 'REVOKED', revoked_at = now()
             WHERE device_id = $1 AND credential_id = $2 AND status = 'ACTIVE'`,
            [cleanId, assertUuid(credentialId, 'Mã khóa')],
          )
        : await client.query(
            `UPDATE device_credentials SET status = 'REVOKED', revoked_at = now()
             WHERE device_id = $1 AND status = 'ACTIVE'`,
            [cleanId],
          );
      await this.insertAudit(client, tenantId, actorId, 'CREDENTIAL_REVOKED', 'device', cleanId, {
        revokedCount: res.rowCount,
      });
      return { revoked: res.rowCount || 0, deviceId: cleanId };
    });
  }

  async decommissionDevice(tenantId: string, actorId: number, deviceId: string) {
    const cleanId = assertUuid(deviceId, 'Mã thiết bị');
    return this.pg.withTenant(tenantId, async client => {
      const check = await client.query(`SELECT device_id FROM devices WHERE device_id = $1`, [cleanId]);
      if (!check.rows.length) throw new NotFoundException('Không tìm thấy thiết bị.');
      // Retain telemetry history per spec (02-ket-noi.md), close binding, revoke keys, mark DECOMMISSIONED
      await client.query(
        `UPDATE devices SET status = 'DECOMMISSIONED', updated_at = now() WHERE device_id = $1`,
        [cleanId],
      );
      await client.query(
        `UPDATE device_bindings SET effective_to = now() WHERE device_id = $1 AND effective_to IS NULL`,
        [cleanId],
      );
      await client.query(
        `UPDATE device_credentials SET status = 'REVOKED', revoked_at = now() WHERE device_id = $1 AND status = 'ACTIVE'`,
        [cleanId],
      );
      await this.insertAudit(client, tenantId, actorId, 'DEVICE_DECOMMISSIONED', 'device', cleanId);
      return { decommissioned: true, deviceId: cleanId };
    });
  }

  async insertAudit(
    client: PoolClient,
    tenantId: string,
    actorId: number | null,
    action: string,
    resourceType: string,
    resourceId: string | null,
    meta: Record<string, any> = {},
  ) {
    await client.query(
      `INSERT INTO audit_events (tenant_id, actor_user_id, action, resource_type, resource_id, meta_json)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb)`,
      [tenantId, actorId, action, resourceType, resourceId, JSON.stringify(meta)],
    );
  }
}

export function sanitizeMappingV2(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [src, dst] of Object.entries(raw as Record<string, unknown>)) {
    const s = String(src).trim();
    const t = String(dst ?? '').trim();
    if (!s || !t) continue;
    if (!SAFE_KEY_RE.test(s) || !CANONICAL_SET.has(t)) {
      throw new BadRequestException(
        `Ánh xạ "${s}" -> "${t}" không hợp lệ. Chỉ chấp nhận chỉ số thuộc danh mục chuẩn v2.`,
      );
    }
    out[s] = t;
    if (Object.keys(out).length >= 20) break;
  }
  return out;
}

function parseRange(raw: unknown, min: number, max: number, label: string): [number, number] {
  if (
    !Array.isArray(raw) ||
    raw.length !== 2 ||
    !raw.every(v => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max) ||
    raw[0] >= raw[1]
  ) {
    throw new BadRequestException(`${label}: ngưỡng thấp phải nhỏ hơn ngưỡng cao và nằm trong [${min}, ${max}].`);
  }
  return [Number(raw[0]), Number(raw[1])];
}

function formatDeviceRow(r: any) {
  const sampleInterval = Number(r.sample_interval_sec || 1);
  const liveEventMs = r.live_event_time ? Date.parse(r.live_event_time) : 0;
  const ageSec = liveEventMs ? Math.max(0, (Date.now() - liveEventMs) / 1000) : null;
  let connectivity: 'WAITING_FIRST_SAMPLE' | 'ONLINE' | 'LAGGING' | 'OFFLINE' | 'PAUSED' = 'WAITING_FIRST_SAMPLE';
  if (r.status === 'PAUSED') {
    connectivity = 'PAUSED';
  } else if (ageSec !== null) {
    if (ageSec <= Math.max(sampleInterval * 3, 5)) connectivity = 'ONLINE';
    else if (ageSec <= Math.max(sampleInterval * 10, 15)) connectivity = 'LAGGING';
    else connectivity = 'OFFLINE';
  }
  return {
    deviceId: r.device_id,
    farmId: r.farm_id,
    farmName: r.farm_name || null,
    zoneId: r.zone_id || null,
    zoneName: r.zone_name || null,
    displayCode: r.display_code,
    name: r.name,
    deviceType: r.device_type,
    sampleIntervalSec: sampleInterval,
    protocol: r.protocol,
    environment: r.environment,
    status: r.status,
    connectivity,
    bindingVersion: Number(r.binding_version || 1),
    mappingVersion: Number(r.mapping_version || 1),
    fieldMapping: r.mapping_json || {},
    activeKeyPrefix: r.active_key_prefix || null,
    activeMqttUsername: r.active_mqtt_username || null,
    liveCount: Number(r.live_count || 0),
    testCount: Number(r.test_count || 0),
    liveLatest: liveEventMs
      ? {
          eventTime: r.live_event_time,
          receivedAt: r.live_received_at,
          ageSec: Number((ageSec ?? 0).toFixed(2)),
          metrics: r.live_metrics || {},
          seq: Number(r.live_seq ?? 0),
          bootId: r.live_boot_id || null,
        }
      : null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}
