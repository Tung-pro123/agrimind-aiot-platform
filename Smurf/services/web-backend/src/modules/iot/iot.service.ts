import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { SessionUser } from '../../session';
import { KafkaService } from '../kafka/kafka.service';
import { EventsGateway } from '../websocket/events.gateway';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { DatabaseSync } = require('node:sqlite');

export type IotDeviceType = 'SOIL' | 'WEATHER' | 'PUMP' | 'PH' | 'TANK' | 'SUN' | 'CUSTOM';
export type IotProtocol = 'HTTP_WEBHOOK' | 'MQTT';

export interface IotDeviceRecord {
  id: number;
  ownerId: number;
  ownerName: string;
  deviceCode: string;
  name: string;
  deviceType: IotDeviceType;
  zone: string;
  protocol: IotProtocol;
  keyPrefix: string;
  fieldMapping: Record<string, string>;
  active: boolean;
  lastSeenAt: number | null;
  messageCount: number;
  lastPayload: Record<string, any> | null;
  createdAt: number;
  updatedAt: number;
}

export interface IotIngestLogRecord {
  id: number;
  deviceId: number;
  deviceCode: string;
  source: 'HTTP_WEBHOOK' | 'WEB_TESTER';
  rawPayload: Record<string, any>;
  mappedPayload: Record<string, any>;
  kafkaPublished: boolean;
  createdAt: number;
}

interface RawDeviceRow {
  id: number;
  owner_id: number;
  owner_name: string;
  device_code: string;
  name: string;
  device_type: string;
  zone: string;
  protocol: string;
  key_hash: string;
  key_prefix: string;
  field_mapping_json: string;
  active: number;
  last_seen_at: number | null;
  message_count: number;
  last_payload_json: string | null;
  created_at: number;
  updated_at: number;
}

interface RawLogRow {
  id: number;
  device_id: number;
  device_code: string;
  source: string;
  raw_json: string;
  mapped_json: string;
  kafka_published: number;
  created_at: number;
}

export const RESERVED_DEVICE_CODES = new Set([
  'SOIL_01',
  'WEATHER_01',
  'PUMP_01',
  'PH_01',
  'TANK_01',
  'SUN_01',
]);

export const DEVICE_TYPES: { code: IotDeviceType; label: string; description: string }[] = [
  { code: 'SOIL', label: 'Cảm biến đất', description: 'Đo độ ẩm đất (%), nhiệt độ đất (°C)' },
  { code: 'WEATHER', label: 'Trạm thời tiết', description: 'Đo nhiệt độ (°C), ẩm không khí (%), mưa, gió' },
  { code: 'PUMP', label: 'Máy bơm / Van tưới', description: 'Giám sát lưu lượng (L/phút), công suất (W), trạng thái' },
  { code: 'PH', label: 'Cảm biến pH / EC', description: 'Đo độ pH dung dịch tưới hoặc đất' },
  { code: 'TANK', label: 'Bồn chứa nước', description: 'Đo mực nước dự trữ (%)' },
  { code: 'SUN', label: 'Cảm biến ánh sáng', description: 'Đo cường độ ánh sáng (lux)' },
  { code: 'CUSTOM', label: 'Cảm biến tùy chỉnh', description: 'Tự do ánh xạ nhiều chỉ số từ gateway/PLC' },
];

export const CANONICAL_METRICS: { key: string; label: string; unit: string }[] = [
  { key: 'soil_moisture', label: 'Độ ẩm đất', unit: '%' },
  { key: 'temperature', label: 'Nhiệt độ', unit: '°C' },
  { key: 'humidity', label: 'Độ ẩm không khí', unit: '%' },
  { key: 'rainfall', label: 'Cường độ mưa', unit: ' mm/h' },
  { key: 'wind_speed', label: 'Tốc độ gió', unit: ' m/s' },
  { key: 'flow_rate', label: 'Lưu lượng nước', unit: ' L/phút' },
  { key: 'power', label: 'Công suất bơm', unit: ' W' },
  { key: 'ph', label: 'Độ pH', unit: '' },
  { key: 'level', label: 'Mực nước bồn', unit: '%' },
  { key: 'lux', label: 'Độ rọi ánh sáng', unit: ' lux' },
  { key: 'status', label: 'Trạng thái (ON/OFF)', unit: '' },
];

export const MAPPING_PRESETS: Record<IotDeviceType, {
  mapping: Record<string, string>;
  sampleRaw: Record<string, number | string>;
}> = {
  SOIL: {
    mapping: { moist: 'soil_moisture', temp: 'temperature' },
    sampleRaw: { moist: 39.4, temp: 27.6 },
  },
  WEATHER: {
    mapping: { temp: 'temperature', rh: 'humidity', rain: 'rainfall', wind: 'wind_speed' },
    sampleRaw: { temp: 31.2, rh: 68.5, rain: 0, wind: 2.4 },
  },
  PUMP: {
    mapping: { flow: 'flow_rate', watt: 'power', state: 'status' },
    sampleRaw: { flow: 42.5, watt: 780, state: 'ON' },
  },
  PH: {
    mapping: { ph_val: 'ph' },
    sampleRaw: { ph_val: 6.4 },
  },
  TANK: {
    mapping: { water_pct: 'level' },
    sampleRaw: { water_pct: 74.0 },
  },
  SUN: {
    mapping: { light: 'lux' },
    sampleRaw: { light: 54200 },
  },
  CUSTOM: {
    mapping: { moist: 'soil_moisture', temp: 'temperature', rh: 'humidity' },
    sampleRaw: { moist: 44.2, temp: 29.1, rh: 72.0 },
  },
};

const CANONICAL_KEY_SET = new Set(CANONICAL_METRICS.map(m => m.key));
const IGNORED_META_KEYS = new Set([
  'device_id',
  'device_code',
  'deviceCode',
  'station_id',
  'timestamp',
  'event_time',
  'created_at',
  'updated_at',
  'api_key',
  'apiKey',
  'key',
  'token',
  'secret',
  'metrics',
  'name',
  'zone',
  'source',
  'protocol',
  'device_type',
]);

const SAFE_FIELD_REGEX = /^[a-zA-Z][a-zA-Z0-9_.-]{0,47}$/;
const DEVICE_CODE_REGEX = /^[A-Z0-9][A-Z0-9_-]{2,31}$/;
const MAX_INGEST_PER_MIN = 120;

@Injectable()
export class IotService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(IotService.name);
  private db: any;
  private readonly rateBuckets = new Map<number, number[]>();

  constructor(
    private readonly kafkaService: KafkaService,
    private readonly eventsGateway: EventsGateway,
  ) {}

  onModuleInit() {
    this.initDb();
  }

  onModuleDestroy() {
    this.db?.close();
  }

  private initDb() {
    const dir = process.env.IOT_DIR || path.join(os.homedir(), '.agrimind', 'iot');
    fs.mkdirSync(dir, { recursive: true });
    const dbPath = path.join(dir, 'iot_devices.sqlite');
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS iot_devices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_id INTEGER NOT NULL,
        owner_name TEXT NOT NULL,
        device_code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        device_type TEXT NOT NULL DEFAULT 'SOIL',
        zone TEXT NOT NULL DEFAULT 'Khu B',
        protocol TEXT NOT NULL DEFAULT 'HTTP_WEBHOOK',
        key_hash TEXT NOT NULL UNIQUE,
        key_prefix TEXT NOT NULL,
        field_mapping_json TEXT NOT NULL DEFAULT '{}',
        active INTEGER NOT NULL DEFAULT 1,
        last_seen_at INTEGER,
        message_count INTEGER NOT NULL DEFAULT 0,
        last_payload_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS iot_ingest_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        device_id INTEGER NOT NULL,
        device_code TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'HTTP_WEBHOOK',
        raw_json TEXT NOT NULL,
        mapped_json TEXT NOT NULL,
        kafka_published INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (device_id) REFERENCES iot_devices(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_iot_logs_created ON iot_ingest_logs(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_iot_logs_code ON iot_ingest_logs(device_code, created_at DESC);
    `);
    this.logger.log(`✓ BYO-IoT SQLite ready at ${dbPath}`);
  }

  getMqttInfo() {
    return {
      brokerHost: process.env.MQTT_PUBLIC_BROKER || 'localhost',
      brokerPort: Number(process.env.MQTT_PUBLIC_PORT || 1883),
      topic: process.env.MQTT_PUBLIC_TOPIC || 'hackathon/smurf/test/telemetry',
      webhookPath: '/api/v1/iot/ingest',
    };
  }

  getAllActiveDevices(): IotDeviceRecord[] {
    if (!this.db) return [];
    const rows = this.db
      .prepare('SELECT * FROM iot_devices WHERE active = 1 ORDER BY id ASC')
      .all() as unknown as RawDeviceRow[];
    return rows.map(row => this.mapDevice(row));
  }

  listDevices(): IotDeviceRecord[] {
    if (!this.db) return [];
    const rows = this.db
      .prepare('SELECT * FROM iot_devices ORDER BY created_at DESC, id DESC')
      .all() as unknown as RawDeviceRow[];
    return rows.map(row => this.mapDevice(row));
  }

  getOverview() {
    return {
      devices: this.listDevices(),
      mqttInfo: this.getMqttInfo(),
      deviceTypes: DEVICE_TYPES,
      canonicalMetrics: CANONICAL_METRICS,
      presets: MAPPING_PRESETS,
      logs: this.getIngestLogs(undefined, 30),
    };
  }

  getIngestLogs(deviceCode?: string, limit = 30): IotIngestLogRecord[] {
    if (!this.db) return [];
    const safeLimit = Math.min(Math.max(Number(limit) || 30, 1), 100);
    const rows = deviceCode
      ? (this.db
          .prepare('SELECT * FROM iot_ingest_logs WHERE device_code = ? ORDER BY id DESC LIMIT ?')
          .all(deviceCode.trim().toUpperCase(), safeLimit) as unknown as RawLogRow[])
      : (this.db
          .prepare('SELECT * FROM iot_ingest_logs ORDER BY id DESC LIMIT ?')
          .all(safeLimit) as unknown as RawLogRow[]);
    return rows.map(row => this.mapLog(row));
  }

  createDevice(user: SessionUser, body: any): { device: IotDeviceRecord; apiKey: string } {
    const deviceCode = this.normalizeDeviceCode(body?.deviceCode ?? body?.device_code);
    if (RESERVED_DEVICE_CODES.has(deviceCode)) {
      throw new ConflictException(
        `Mã ${deviceCode} thuộc 6 thiết bị mô phỏng mặc định. Vui lòng chọn mã riêng như ESP32_VUON_B.`,
      );
    }

    const name = String(body?.name ?? '').trim();
    if (name.length < 2 || name.length > 80) {
      throw new BadRequestException('Tên thiết bị phải dài từ 2 đến 80 ký tự.');
    }

    const deviceType = this.normalizeDeviceType(body?.deviceType ?? body?.device_type);
    const zone = String(body?.zone ?? 'Khu B').trim().slice(0, 60) || 'Khu B';
    const protocol = this.normalizeProtocol(body?.protocol);
    const fieldMapping = this.sanitizeFieldMapping(
      body?.fieldMapping ?? body?.field_mapping ?? MAPPING_PRESETS[deviceType].mapping,
    );

    const existing = this.db
      .prepare('SELECT id FROM iot_devices WHERE device_code = ?')
      .get(deviceCode) as unknown as { id: number } | undefined;
    if (existing) {
      throw new ConflictException(`Mã thiết bị ${deviceCode} đã tồn tại trong hệ thống.`);
    }

    const apiKey = this.generateApiKey();
    const keyHash = this.hashApiKey(apiKey);
    const keyPrefix = apiKey.slice(0, 12);
    const now = Date.now();

    const res = this.db
      .prepare(
        `INSERT INTO iot_devices (
          owner_id, owner_name, device_code, name, device_type, zone, protocol,
          key_hash, key_prefix, field_mapping_json, active, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(
        user.id,
        user.name || user.email,
        deviceCode,
        name,
        deviceType,
        zone,
        protocol,
        keyHash,
        keyPrefix,
        JSON.stringify(fieldMapping),
        now,
        now,
      );

    const created = this.getDeviceByIdOrThrow(Number(res.lastInsertRowid));
    this.logger.log(`🔌 Registered BYO-IoT device ${deviceCode} (${deviceType}) by ${user.email}`);
    return { device: created, apiKey };
  }

  updateDevice(id: number, body: any): { device: IotDeviceRecord } {
    const current = this.getDeviceByIdOrThrow(id);
    const name = body?.name !== undefined ? String(body.name).trim() : current.name;
    if (name.length < 2 || name.length > 80) {
      throw new BadRequestException('Tên thiết bị phải dài từ 2 đến 80 ký tự.');
    }
    const zone = body?.zone !== undefined ? String(body.zone).trim().slice(0, 60) || current.zone : current.zone;
    const deviceType =
      body?.deviceType !== undefined || body?.device_type !== undefined
        ? this.normalizeDeviceType(body.deviceType ?? body.device_type)
        : current.deviceType;
    const protocol =
      body?.protocol !== undefined ? this.normalizeProtocol(body.protocol) : current.protocol;
    const fieldMapping =
      body?.fieldMapping !== undefined || body?.field_mapping !== undefined
        ? this.sanitizeFieldMapping(body.fieldMapping ?? body.field_mapping)
        : current.fieldMapping;
    const active = body?.active !== undefined ? (body.active ? 1 : 0) : current.active ? 1 : 0;

    this.db
      .prepare(
        `UPDATE iot_devices
         SET name = ?, zone = ?, device_type = ?, protocol = ?, field_mapping_json = ?, active = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(name, zone, deviceType, protocol, JSON.stringify(fieldMapping), active, Date.now(), id);

    return { device: this.getDeviceByIdOrThrow(id) };
  }

  rotateKey(id: number): { device: IotDeviceRecord; apiKey: string } {
    const existing = this.getDeviceByIdOrThrow(id);
    const apiKey = this.generateApiKey();
    const keyHash = this.hashApiKey(apiKey);
    const keyPrefix = apiKey.slice(0, 12);

    this.db
      .prepare('UPDATE iot_devices SET key_hash = ?, key_prefix = ?, updated_at = ? WHERE id = ?')
      .run(keyHash, keyPrefix, Date.now(), id);

    this.logger.log(`🔑 Rotated API key for BYO-IoT device ${existing.deviceCode}`);
    return { device: this.getDeviceByIdOrThrow(id), apiKey };
  }

  deleteDevice(id: number): { deleted: true; id: number; deviceCode: string } {
    const existing = this.getDeviceByIdOrThrow(id);
    this.db.prepare('DELETE FROM iot_devices WHERE id = ?').run(id);
    this.rateBuckets.delete(id);
    this.logger.log(`🗑️ Deleted BYO-IoT device ${existing.deviceCode}`);
    return { deleted: true, id, deviceCode: existing.deviceCode };
  }

  async ingestByDeviceKey(apiKey: string | undefined, rawPayload: any) {
    const cleanKey = (apiKey || '').trim();
    if (!cleanKey) {
      throw new HttpException('Thiếu khóa xác thực X-Device-Key.', HttpStatus.UNAUTHORIZED);
    }

    const keyHash = this.hashApiKey(cleanKey);
    const row = this.db
      .prepare('SELECT * FROM iot_devices WHERE key_hash = ? LIMIT 1')
      .get(keyHash) as unknown as RawDeviceRow | undefined;

    if (!row) {
      throw new HttpException('API Key thiết bị không hợp lệ hoặc đã bị thu hồi.', HttpStatus.UNAUTHORIZED);
    }

    const device = this.mapDevice(row);
    if (!device.active) {
      throw new ForbiddenException(`Thiết bị ${device.deviceCode} đang ở trạng thái tạm ngưng.`);
    }

    this.enforceRateLimit(device.id, device.deviceCode);
    return this.processIngest(device, rawPayload, 'HTTP_WEBHOOK');
  }

  async testIngest(id: number, rawPayload: any) {
    const device = this.getDeviceByIdOrThrow(id);
    if (!device.active) {
      throw new ForbiddenException('Hãy kích hoạt lại thiết bị trước khi gửi thử dữ liệu.');
    }
    const payload =
      rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload) && Object.keys(rawPayload).length > 0
        ? rawPayload
        : MAPPING_PRESETS[device.deviceType].sampleRaw;
    return this.processIngest(device, payload, 'WEB_TESTER');
  }

  private async processIngest(
    device: IotDeviceRecord,
    rawPayload: any,
    source: 'HTTP_WEBHOOK' | 'WEB_TESTER',
  ) {
    const mapped = this.applyFieldMapping(device, rawPayload);
    const topicRaw = process.env.TOPIC_RAW || 'topic_raw';
    const kafkaPublished = await this.kafkaService.publishAction(topicRaw, device.deviceCode, mapped);

    if (!kafkaPublished) {
      // Fallback into live memory + WebSocket if Kafka is temporarily unavailable
      this.kafkaService.recordLiveTelemetry(device.deviceCode, mapped);
    }

    const now = Date.now();
    this.db
      .prepare(
        `UPDATE iot_devices
         SET last_seen_at = ?, message_count = message_count + 1, last_payload_json = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(now, JSON.stringify(mapped), now, device.id);

    const logRes = this.db
      .prepare(
        `INSERT INTO iot_ingest_logs (device_id, device_code, source, raw_json, mapped_json, kafka_published, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        device.id,
        device.deviceCode,
        source,
        JSON.stringify(rawPayload),
        JSON.stringify(mapped),
        kafkaPublished ? 1 : 0,
        now,
      );

    // Keep logs bounded to latest 200 records
    this.db.exec(
      'DELETE FROM iot_ingest_logs WHERE id NOT IN (SELECT id FROM iot_ingest_logs ORDER BY id DESC LIMIT 200)',
    );

    const logRow = this.db
      .prepare('SELECT * FROM iot_ingest_logs WHERE id = ?')
      .get(Number(logRes.lastInsertRowid)) as unknown as RawLogRow;
    const log = this.mapLog(logRow);
    const updatedDevice = this.getDeviceByIdOrThrow(device.id);

    this.eventsGateway.broadcast('IOT_DEVICE_INGESTED', {
      device: updatedDevice,
      log,
    });

    return {
      accepted: true,
      device_code: device.deviceCode,
      source,
      kafka_published: kafkaPublished,
      mapped,
      device: updatedDevice,
      log,
    };
  }

  applyFieldMapping(device: IotDeviceRecord, rawPayload: any): Record<string, any> {
    if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
      throw new BadRequestException('Payload gửi lên phải là đối tượng JSON hợp lệ (ví dụ: {"moist": 42.5}).');
    }

    const flattened: Record<string, any> = {};
    for (const [k, v] of Object.entries(rawPayload)) {
      if (k === 'metrics' && v && typeof v === 'object' && !Array.isArray(v)) {
        for (const [mk, mv] of Object.entries(v)) {
          flattened[mk] = mv;
        }
      } else {
        flattened[k] = v;
      }
    }

    const mappedMetrics: Record<string, number | string> = {};
    const consumedSourceKeys = new Set<string>();

    // 1. Explicit user-defined field mapping (supports dot-notation for nested objects)
    for (const [sourceKey, targetKey] of Object.entries(device.fieldMapping)) {
      const value = this.readPathValue(rawPayload, flattened, sourceKey);
      if (value === undefined || value === null || value === '') continue;
      const coerced = this.coerceMetricValue(targetKey, value);
      if (coerced !== null) {
        mappedMetrics[targetKey] = coerced;
        consumedSourceKeys.add(sourceKey);
      }
    }

    // 2. Direct canonical keys sent in payload (if not already populated by mapping)
    for (const [key, value] of Object.entries(flattened)) {
      if (IGNORED_META_KEYS.has(key) || consumedSourceKeys.has(key)) continue;
      if (CANONICAL_KEY_SET.has(key) && mappedMetrics[key] === undefined) {
        const coerced = this.coerceMetricValue(key, value);
        if (coerced !== null) {
          mappedMetrics[key] = coerced;
        }
      }
    }

    // 3. Preserve safe extra numeric metrics (useful for CUSTOM sensors or extra channels)
    for (const [key, value] of Object.entries(flattened)) {
      if (IGNORED_META_KEYS.has(key) || consumedSourceKeys.has(key)) continue;
      if (mappedMetrics[key] !== undefined) continue;
      if (!SAFE_FIELD_REGEX.test(key)) continue;
      const num = this.toFiniteNumber(value);
      if (num !== null) {
        mappedMetrics[key] = num;
      }
    }

    if (Object.keys(mappedMetrics).length === 0) {
      throw new BadRequestException(
        'Không tìm thấy chỉ số cảm biến số hợp lệ nào trong gói tin. Kiểm tra lại tên trường hoặc bảng Ánh xạ JSON.',
      );
    }

    const eventTimeSec = this.extractTimestampSeconds(rawPayload) ?? Math.floor(Date.now() / 1000);
    return {
      device_id: device.deviceCode,
      device_code: device.deviceCode,
      station_id: device.deviceCode,
      name: device.name,
      zone: device.zone,
      device_type: device.deviceType,
      source: 'USER_IOT',
      protocol: device.protocol,
      timestamp: eventTimeSec,
      event_time: eventTimeSec,
      ...mappedMetrics,
    };
  }

  private readPathValue(raw: Record<string, any>, flattened: Record<string, any>, key: string): any {
    if (Object.prototype.hasOwnProperty.call(flattened, key)) {
      return flattened[key];
    }
    if (key.includes('.')) {
      let cur: any = raw;
      for (const part of key.split('.')) {
        if (!cur || typeof cur !== 'object' || !(part in cur)) return undefined;
        cur = cur[part];
      }
      return cur;
    }
    return undefined;
  }

  private coerceMetricValue(targetKey: string, value: any): number | string | null {
    if (targetKey === 'status') {
      if (typeof value === 'boolean') return value ? 'ON' : 'OFF';
      const str = String(value).trim().toUpperCase();
      if (['ON', '1', 'TRUE', 'RUNNING', 'ACTIVE'].includes(str)) return 'ON';
      if (['OFF', '0', 'FALSE', 'STOPPED', 'IDLE'].includes(str)) return 'OFF';
      return str.slice(0, 20) || null;
    }
    return this.toFiniteNumber(value);
  }

  private toFiniteNumber(value: any): number | null {
    if (typeof value === 'number') return Number.isFinite(value) ? Number(value.toFixed(4)) : null;
    if (typeof value === 'string' && value.trim() !== '') {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? Number(parsed.toFixed(4)) : null;
    }
    return null;
  }

  private extractTimestampSeconds(raw: Record<string, any>): number | null {
    for (const candidate of [raw.event_time, raw.timestamp]) {
      if (typeof candidate === 'number' && Number.isFinite(candidate)) {
        return candidate > 1e11 ? Math.floor(candidate / 1000) : Math.floor(candidate);
      }
      if (typeof candidate === 'string' && candidate.trim()) {
        const asNum = Number(candidate);
        if (Number.isFinite(asNum)) {
          return asNum > 1e11 ? Math.floor(asNum / 1000) : Math.floor(asNum);
        }
        const parsed = Date.parse(candidate);
        if (Number.isFinite(parsed)) {
          return Math.floor(parsed / 1000);
        }
      }
    }
    return null;
  }

  private enforceRateLimit(deviceId: number, deviceCode: string) {
    const now = Date.now();
    const cutoff = now - 60_000;
    const list = (this.rateBuckets.get(deviceId) || []).filter(ts => ts > cutoff);
    if (list.length >= MAX_INGEST_PER_MIN) {
      throw new HttpException(
        `Thiết bị ${deviceCode} vượt quá giới hạn ${MAX_INGEST_PER_MIN} gói tin/phút.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    list.push(now);
    this.rateBuckets.set(deviceId, list);
  }

  private getDeviceByIdOrThrow(id: number): IotDeviceRecord {
    const row = this.db
      .prepare('SELECT * FROM iot_devices WHERE id = ? LIMIT 1')
      .get(id) as unknown as RawDeviceRow | undefined;
    if (!row) throw new NotFoundException('Không tìm thấy thiết bị IoT.');
    return this.mapDevice(row);
  }

  private normalizeDeviceCode(raw: any): string {
    const normalized = String(raw ?? '')
      .trim()
      .toUpperCase()
      .replace(/\s+/g, '_');
    if (!DEVICE_CODE_REGEX.test(normalized)) {
      throw new BadRequestException(
        'Mã thiết bị chỉ gồm chữ in hoa, số, "_" hoặc "-" (3–32 ký tự, ví dụ: ESP32_VUON_B).',
      );
    }
    return normalized;
  }

  private normalizeDeviceType(raw: any): IotDeviceType {
    const candidate = String(raw ?? 'SOIL').trim().toUpperCase() as IotDeviceType;
    const valid = DEVICE_TYPES.some(t => t.code === candidate);
    if (!valid) throw new BadRequestException('Loại thiết bị không hợp lệ.');
    return candidate;
  }

  private normalizeProtocol(raw: any): IotProtocol {
    const candidate = String(raw ?? 'HTTP_WEBHOOK').trim().toUpperCase();
    return candidate === 'MQTT' ? 'MQTT' : 'HTTP_WEBHOOK';
  }

  private sanitizeFieldMapping(raw: any): Record<string, string> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const clean: Record<string, string> = {};
    for (const [src, dst] of Object.entries(raw)) {
      const sourceKey = String(src).trim();
      const targetKey = String(dst ?? '').trim();
      if (!sourceKey || !targetKey) continue;
      if (!SAFE_FIELD_REGEX.test(sourceKey) || !SAFE_FIELD_REGEX.test(targetKey)) {
        throw new BadRequestException(`Khóa ánh xạ không hợp lệ: "${sourceKey}" -> "${targetKey}".`);
      }
      clean[sourceKey] = targetKey;
      if (Object.keys(clean).length >= 20) break;
    }
    return clean;
  }

  private generateApiKey(): string {
    return `agm_${randomBytes(24).toString('hex')}`;
  }

  private hashApiKey(key: string): string {
    return createHash('sha256').update(key).digest('hex');
  }

  private mapDevice(row: RawDeviceRow): IotDeviceRecord {
    return {
      id: row.id,
      ownerId: row.owner_id,
      ownerName: row.owner_name,
      deviceCode: row.device_code,
      name: row.name,
      deviceType: (row.device_type || 'CUSTOM') as IotDeviceType,
      zone: row.zone || 'Khu B',
      protocol: (row.protocol === 'MQTT' ? 'MQTT' : 'HTTP_WEBHOOK') as IotProtocol,
      keyPrefix: row.key_prefix,
      fieldMapping: safeJson(row.field_mapping_json, {}),
      active: Boolean(row.active),
      lastSeenAt: row.last_seen_at ?? null,
      messageCount: Number(row.message_count || 0),
      lastPayload: row.last_payload_json ? safeJson(row.last_payload_json, null) : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private mapLog(row: RawLogRow): IotIngestLogRecord {
    return {
      id: row.id,
      deviceId: row.device_id,
      deviceCode: row.device_code,
      source: row.source === 'WEB_TESTER' ? 'WEB_TESTER' : 'HTTP_WEBHOOK',
      rawPayload: safeJson(row.raw_json, {}),
      mappedPayload: safeJson(row.mapped_json, {}),
      kafkaPublished: Boolean(row.kafka_published),
      createdAt: row.created_at,
    };
  }
}

function safeJson<T>(value: string | null | undefined, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}
