"use client";

import { useState } from "react";
import { displayTime, timestampMs } from "../lib/api";
import { useApiResource } from "./useApiResource";
import { useWebSocket } from "./useWebSocket";
import type { WSMessage } from "../lib/types";

type Reading = Record<string, unknown>;
type ReadingMap = Record<string, Reading>;

export const deviceSpecs = [
  { id: "SOIL_01", name: "Cảm biến đất khu A", metrics: [["soil_moisture", "Độ ẩm đất", "%"], ["temperature", "Nhiệt độ đất", "°C"]] },
  { id: "WEATHER_01", name: "Trạm thời tiết", metrics: [["temperature", "Nhiệt độ", "°C"], ["humidity", "Độ ẩm", "%"], ["rainfall", "Cường độ mưa", " mm/h"], ["wind_speed", "Tốc độ gió", " m/s"]] },
  { id: "PUMP_01", name: "Bơm tưới khu A", metrics: [["flow_rate", "Lưu lượng", " L/phút"], ["power", "Công suất", " W"]] },
  { id: "PH_01", name: "Cảm biến pH bồn", metrics: [["ph", "pH", ""]] },
  { id: "TANK_01", name: "Bồn nước chính", metrics: [["level", "Mực nước", "%"]] },
  { id: "SUN_01", name: "Cảm biến nắng khu A", metrics: [["lux", "Độ rọi", " lux"]] },
];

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
    onMessage?.(event);
  });
  const telemetry = mergeReadings(latest.data, pushed.TELEMETRY_RAW ?? {});
  const minuteWindows = mergeReadings(minute.data, pushed.WINDOW_MINUTE ?? {});
  const hourlyWindows = mergeReadings(hourly.data, pushed.WINDOW_HOURLY ?? {});
  const forecasts = mergeReadings(forecast.data, pushed.AI_FORECAST ?? {});
  const devices = deviceSpecs.map(spec => {
    const data = telemetry[spec.id] ?? {};
    const time = readingTime(data);
    const status = !time ? "offline" : Date.now() - time > 120000 ? "stale" :
      spec.id === "PUMP_01" && data.status === "ON" ? "irrigating" : "healthy";
    return {
      ...spec,
      status: status as "offline" | "stale" | "healthy" | "irrigating",
      lastUpdate: time ? displayTime(time) : "Chưa có dữ liệu",
      metrics: spec.metrics.map(([key, label, unit]) => ({ key, label, unit, value: extractMetric(data, key) })),
    };
  });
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

