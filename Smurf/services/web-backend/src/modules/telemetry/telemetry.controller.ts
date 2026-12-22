import { Controller, Get, Post, Patch, Param, Body } from '@nestjs/common';
import { KafkaService } from '../kafka/kafka.service';
import { EventsGateway } from '../websocket/events.gateway';
import { DbService } from '../db/db.service';
import { IotService, type IotDeviceRecord } from '../iot/iot.service';

@Controller('api/v1')
export class TelemetryController {
  constructor(
    private readonly kafkaService: KafkaService,
    private readonly eventsGateway: EventsGateway,
    private readonly dbService: DbService,
    private readonly iotService: IotService,
  ) {}

  // ---------------------------------------------------------------------------
  // 1. SYSTEM HEALTH
  // ---------------------------------------------------------------------------
  @Get('health')
  getHealth() {
    return {
      status: this.dbService.isReady() && this.kafkaService.getConnectionStatus().consumer ? 'OK' : 'DEGRADED',
      database: this.dbService.isReady() ? 'READY' : 'UNAVAILABLE',
      kafka: this.kafkaService.getConnectionStatus(),
      service: 'Smurf Smart Agriculture Backend',
      timestamp: Date.now(),
      webSocketsClients: this.eventsGateway.getClientCount(),
      track: 'Track B: Smart Agriculture',
    };
  }

  // ---------------------------------------------------------------------------
  // 2. TELEMETRY & WINDOWING APIs
  // ---------------------------------------------------------------------------
  @Get('telemetry/latest')
  getLatestTelemetry() {
    const memoryMap = this.kafkaService.getLatestTelemetryMap();
    const customDevices = this.iotService.getAllActiveDevices();
    const customMap = new Map<string, IotDeviceRecord>(customDevices.map(d => [d.deviceCode, d]));
    const dbStates = this.dbService.getLatestDeviceStates(customDevices.map(d => d.deviceCode));

    const expectedDevices = [
      'SOIL_01',
      'WEATHER_01',
      'PUMP_01',
      'PH_01',
      'TANK_01',
      'SUN_01',
      ...customDevices.map(d => d.deviceCode),
    ];
    const nowMs = Date.now();

    return expectedDevices.map((code) => {
      const custom = customMap.get(code);
      const memory = memoryMap.get(code);
      const stored = dbStates[code];
      const fallbackCustom = custom?.lastPayload ?? null;
      const candidates = [memory, stored, fallbackCustom].filter(Boolean);
      const live = candidates.reduce((best, cur) => {
        if (!best) return cur;
        return (this.eventTime(cur) || 0) >= (this.eventTime(best) || 0) ? cur : best;
      }, null as any);

      const baseMeta = custom
        ? {
            source: 'USER_IOT',
            device_type: custom.deviceType,
            zone: custom.zone,
            protocol: custom.protocol,
            field_mapping: custom.fieldMapping,
          }
        : {
            source: 'SIMULATOR',
          };

      if (!live) {
        return {
          device_code: code,
          device_id: code,
          name: custom?.name || code,
          ...baseMeta,
          status: 'OFFLINE',
          is_stale: true,
          age_sec: 999999,
          payload: {},
          metrics: {},
          raw: {},
        };
      }

      // Calculate freshness
      const eventTimeMs = this.eventTime(live) ?? nowMs;
      const ageSec = Math.max(0, Math.floor((nowMs - eventTimeMs) / 1000));
      const isStale = ageSec > 120; // Stale if > 2 minutes without updates

      const metrics: Record<string, any> = {
        soil_moisture: live.soil_moisture,
        temperature: live.temperature,
        humidity: live.humidity,
        rainfall: live.rainfall,
        wind_speed: live.wind_speed,
        flow_rate: live.flow_rate,
        power: live.power,
        ph: live.ph,
        level: live.level,
        lux: live.lux,
        pump_status: live.status,
      };
      // Include any extra custom numeric channels
      for (const [k, v] of Object.entries(live)) {
        if (
          typeof v === 'number' &&
          Number.isFinite(v) &&
          !(k in metrics) &&
          !['timestamp', 'event_time', 'created_at', 'db_id', 'db_created_at'].includes(k)
        ) {
          metrics[k] = v;
        }
      }

      return {
        device_code: code,
        device_id: code,
        name: custom?.name || live.name || code,
        ...baseMeta,
        age_sec: ageSec,
        is_stale: isStale,
        status: isStale ? 'STALE' : 'ONLINE',
        last_updated: new Date(eventTimeMs).toISOString(),
        metrics,
        raw: live,
      };
    });
  }

  @Get('devices')
  getDevices() {
    return this.getLatestTelemetry();
  }

  @Get('telemetry/history/:deviceId')
  getDeviceHistory(@Param('deviceId') deviceId: string) {
    const history = this.dbService.getDeviceHistory(deviceId, 25);
    
    const slidingWindows = this.getSlidingWindows();
    const hourlyWindows = this.getHourlyWindows();
    const forecasts = this.getForecasts();
    
    const minData = slidingWindows.find(w => w.device_id === deviceId) || {};
    const hourData = hourlyWindows.find(w => w.device_id === deviceId) || {};
    const forecastData = forecasts.find(f => (f.device_id || f.station_id) === deviceId) || {};
    
    return history.map(point => ({
      ...point,
      min_metrics: minData.metrics || null,
      hour_metrics: hourData.metrics || null,
      forecast_metrics: forecastData.metrics || null
    }));
  }

  @Get('telemetry/windows')
  getSlidingWindows() {
    return this.mergeSnapshots(
      this.dbService.getLatestWindows(process.env.TOPIC_P || 'topic_p'), this.kafkaService.getSlidingWindows(),
    );
  }

  @Get('telemetry/hourly')
  getHourlyWindows() {
    return this.mergeSnapshots(
      this.dbService.getLatestWindows(process.env.TOPIC_H || 'topic_h'), this.kafkaService.getHourlyWindows(),
    );
  }

  @Get('telemetry/forecasts')
  getForecasts() {
    return this.mergeSnapshots(this.dbService.getLatestForecasts(), this.kafkaService.getLatestForecasts());
  }

  private eventTime(payload: any): number | null {
    for (const value of [payload.event_time, payload.timestamp, payload.created_at, payload.db_created_at]) {
      const number = typeof value === 'number' || (typeof value === 'string' && value.trim()) ? Number(value) : NaN;
      const timestamp = Number.isFinite(number) ? (number > 1e11 ? number : number * 1000)
        : typeof value === 'string' ? Date.parse(value) : NaN;
      if (Number.isFinite(timestamp) && Math.abs(timestamp) <= 8.64e15) return timestamp;
    }
    return null;
  }

  private mergeSnapshots(stored: any[], live: any[]) {
    const snapshots = new Map<string, any>();
    for (const point of [...stored, ...live]) {
      const key = JSON.stringify([point.device_id || point.station_id, point.window_type]);
      const previous = snapshots.get(key);
      if (!previous || (this.eventTime(point) || 0) >= (this.eventTime(previous) || 0)) {
        snapshots.set(key, point);
      }
    }
    return Array.from(snapshots.values());
  }

  // ---------------------------------------------------------------------------
  // 4. ALERTS & ANOMALIES APIs
  // ---------------------------------------------------------------------------
  @Get('alerts')
  getAlerts() {
    return this.kafkaService.getAlerts();
  }

  @Patch('alerts/:alertId/ack')
  ackAlert(@Param('alertId') alertId: string) {
    return this.kafkaService.ackAlert(alertId);
  }

  // ---------------------------------------------------------------------------
  // 6. MULTI-AGENT REASONING TRACES & AI COPILOT QUERY APIs
  // ---------------------------------------------------------------------------
  @Get('agents/logs')
  getAgentLogs() {
    return this.kafkaService.getAgentLogs();
  }

  @Post('ai/query')
  handleAIQuery(@Body() body: { prompt: string }) {
    return this.kafkaService.handleAIQuery(body?.prompt || 'Thời tiết và độ ẩm đất hiện tại ra sao?');
  }
}
