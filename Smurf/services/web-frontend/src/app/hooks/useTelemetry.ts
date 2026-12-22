"use client";

import { useState } from "react";
import { displayTime, timestampMs } from "../lib/api";
import { useApiResource } from "./useApiResource";
import { useWebSocket } from "./useWebSocket";
import type { WSMessage } from "../lib/types";

type Reading = Record<string, unknown>;
type ReadingMap = Record<string, Reading>;
type MetricTuple = readonly [string, string, string];

export const deviceSpecs = [
  { id: "SOIL_01", name: "Cảm biến đất khu A", metrics: [["soil_moisture", "Độ ẩm đất", "%"], ["temperature", "Nhiệt độ đất", "°C"]] as MetricTuple[] },
  { id: "WEATHER_01", name: "Trạm thời tiết", metrics: [["temperature", "Nhiệt độ", "°C"], ["humidity", "Độ ẩm", "%"], ["rainfall", "Cường độ mưa", " mm/h"], ["wind_speed", "Tốc độ gió", " m/s"]] as MetricTuple[] },
  { id: "PUMP_01", name: "Bơm tưới khu A", metrics: [["flow_rate", "Lưu lượng", " L/phút"], ["power", "Công suất", " W"]] as MetricTuple[] },
  { id: "PH_01", name: "Cảm biến pH bồn", metrics: [["ph", "pH", ""]] as MetricTuple[] },
  { id: "TANK_01", name: "Bồn nước chính", metrics: [["level", "Mực nước", "%"]] as MetricTuple[] },
  { id: "SUN_01", name: "Cảm biến nắng khu A", metrics: [["lux", "Độ rọi", " lux"]] as MetricTuple[] },
];

const BUILTIN_IDS = new Set(deviceSpecs.map(spec => spec.id));

const KNOWN_METRIC_META: Record<string, MetricTuple> = {
  soil_moisture: ["soil_moisture", "Độ ẩm đất", "%"],
  temperature: ["temperature", "Nhiệt độ", "°C"],
  humidity: ["humidity", "Độ ẩm không khí", "%"],
  rainfall: ["rainfall", "Cường độ mưa", " mm/h"],
  wind_speed: ["wind_speed", "Tốc độ gió", " m/s"],
  flow_rate: ["flow_rate", "Lưu lượng", " L/phút"],
  power: ["power", "Công suất", " W"],
  ph: ["ph", "pH", ""],
  level: ["level", "Mực nước", "%"],
  lux: ["lux", "Độ rọi", " lux"],
};

const TYPE_DEFAULT_KEYS: Record<string, string[]> = {
  SOIL: ["soil_moisture", "temperature"],
  WEATHER: ["temperature", "humidity", "rainfall", "wind_speed"],
  PUMP: ["flow_rate", "power"],
  PH: ["ph"],
  TANK: ["level"],
  SUN: ["lux"],
  CUSTOM: [],
};

const SKIP_NUMERIC_KEYS = new Set([
  "timestamp",
  "event_time",
  "created_at",
  "db_id",
  "db_created_at",
  "age_sec",
]);

function deriveCustomMetricSpecs(item: Reading, data: Reading): MetricTuple[] {
  const keys = new Set<string>();
  const mapping = item.field_mapping;
  if (mapping && typeof mapping === "object" && !Array.isArray(mapping)) {
    for (const target of Object.values(mapping as Record<string, unknown>)) {
      if (typeof target === "string" && target !== "status") keys.add(target);
    }
  }
  const typeCode = typeof item.device_type === "string" ? item.device_type.toUpperCase() : "CUSTOM";
  for (const k of TYPE_DEFAULT_KEYS[typeCode] ?? []) {
    keys.add(k);
  }
  for (const [k, v] of Object.entries(data)) {
    if (!SKIP_NUMERIC_KEYS.has(k) && typeof v === "number" && Number.isFinite(v)) {
      keys.add(k);
    }
  }
  const list = Array.from(keys).slice(0, 6);
  if (!list.length) return [KNOWN_METRIC_META.soil_moisture];
  return list.map(key => KNOWN_METRIC_META[key] ?? ([key, key, ""] as MetricTuple));
}

export function readingTime(data: Reading) {
  return timestampMs(data.event_time ?? data.window_end ?? data.last_updated ?? data.timestamp ?? data.generated_at ?? data.created_at ?? data.db_created_at);
}

export function extractMetric(data: unknown, key: string) {
  if (!data || typeof data !== "object") return null;
  const value = (data as Reading)[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readingId(data: Reading) {
  const id = data.device_id ?? data.device_code ?? data.station_id;
  return typeof id === "string" ? id : "";
}

function mergeReadings(snapshot: Reading[] = [], pushed: ReadingMap) {
  const map: ReadingMap = {};
  for (const item of snapshot) {
    const id = readingId(item);
    if (!id) continue;
    map[id] = item.raw && typeof item.raw === "object" ? { last_updated: item.last_updated, ...item.raw } : item;
  }
  for (const [id, item] of Object.entries(pushed)) {
    if (!map[id] || readingTime(item) >= readingTime(map[id])) map[id] = item;
  }
  return map;
}

export function useTelemetry(onMessage?: (event: WSMessage) => void) {
  const latest = useApiResource<Reading[]>("/telemetry/latest", 5000);
  const minute = useApiResource<Reading[]>("/telemetry/windows");
  const hourly = useApiResource<Reading[]>("/telemetry/hourly");
  const forecast = useApiResource<Reading[]>("/telemetry/forecasts");
  const [pushed, setPushed] = useState<Record<string, ReadingMap>>({});
  const connected = useWebSocket(event => {
    const id = readingId(event.data);
    if (id && ["TELEMETRY_RAW", "WINDOW_MINUTE", "WINDOW_HOURLY", "AI_FORECAST"].includes(event.type)) {
      const value = readingTime(event.data) ? event.data : { ...event.data, timestamp: event.timestamp };
      setPushed(previous => {
        const current = previous[event.type]?.[id];
        if (current && readingTime(current) > readingTime(value)) return previous;
        return { ...previous, [event.type]: { ...previous[event.type], [id]: value } };
      });
    }
    if (event.type === "IOT_DEVICE_INGESTED") {
      latest.refresh();
    }
    onMessage?.(event);
  });
  const telemetry = mergeReadings(latest.data, pushed.TELEMETRY_RAW ?? {});
  const minuteWindows = mergeReadings(minute.data, pushed.WINDOW_MINUTE ?? {});
  const hourlyWindows = mergeReadings(hourly.data, pushed.WINDOW_HOURLY ?? {});
  const forecasts = mergeReadings(forecast.data, pushed.AI_FORECAST ?? {});

  const builtInDevices = deviceSpecs.map(spec => {
    const data = telemetry[spec.id] ?? {};
    const time = readingTime(data);
    const status = !time ? "offline" : Date.now() - time > 120000 ? "stale" :
      spec.id === "PUMP_01" && data.status === "ON" ? "irrigating" : "healthy";
    return {
      ...spec,
      source: "SIMULATOR" as const,
      zone: "Khu A",
      status: status as "offline" | "stale" | "healthy" | "irrigating",
      lastUpdate: time ? displayTime(time) : "Chưa có dữ liệu",
      metrics: spec.metrics.map(([key, label, unit]) => ({ key, label, unit, value: extractMetric(data, key) })),
    };
  });

  const customDevices = (latest.data ?? [])
    .filter(item => {
      const id = readingId(item);
      return Boolean(id) && !BUILTIN_IDS.has(id);
    })
    .map(item => {
      const id = readingId(item);
      const data = telemetry[id] ?? {};
      const time = readingTime(data);
      const isPumpOn = (item.device_type === "PUMP" || data.device_type === "PUMP") && data.status === "ON";
      const status = !time ? "offline" : Date.now() - time > 120000 ? "stale" : isPumpOn ? "irrigating" : "healthy";
      const metricSpecs = deriveCustomMetricSpecs(item, data);
      return {
        id,
        name: typeof item.name === "string" && item.name.trim() ? item.name : id,
        source: "USER_IOT" as const,
        zone: typeof item.zone === "string" && item.zone.trim() ? item.zone : "Khu tùy chỉnh",
        status: status as "offline" | "stale" | "healthy" | "irrigating",
        lastUpdate: time ? displayTime(time) : "Chờ gói tin đầu tiên",
        metrics: metricSpecs.map(([key, label, unit]) => ({ key, label, unit, value: extractMetric(data, key) })),
      };
    });

  const devices = [...builtInDevices, ...customDevices];
  return { telemetry, minuteWindows, hourlyWindows, forecasts, devices, connected, error: latest.error };
}

export function useTelemetryHistory(deviceId: string, reading?: Reading) {
  const { data, error } = useApiResource<Reading[]>(`/telemetry/history/${encodeURIComponent(deviceId)}`, 5000);
  const rows = new Map<number, Reading>();
  for (const item of [...(data ?? []), ...(reading ? [reading] : [])]) {
    const time = readingTime(item);
    if (time) rows.set(time, item);
  }
  const points = Array.from(rows).sort(([a], [b]) => a - b).slice(-25).map(([time, item]) => ({ ...item, time: displayTime(time) }));
  return { points, error };
}
