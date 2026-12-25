"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  ArrowUpRight,
  Bot,
  CheckCircle2,
  Cpu,
  FileText,
  Leaf,
  Send,
  ShieldCheck,
} from "lucide-react";
import Sidebar from "./Sidebar";
import Header from "./Header";
import SensorTrendPanel from "./SensorTrendPanel";
import { useAuth } from "./AuthProvider";
import { useWebSocket } from "../hooks/useWebSocket";
import { displayTime, readApiV2 } from "../lib/api";

interface LatestDeviceV2 {
  deviceId: string;
  displayCode: string;
  name: string;
  deviceType: string;
  farmId: string;
  farmName: string;
  zoneId: string | null;
  zoneName: string | null;
  protocol: string;
  sampleIntervalSec: number;
  staleThresholdSec?: number;
  isStale?: boolean;
  connectivity: "WAITING_FIRST_SAMPLE" | "ONLINE" | "LAGGING" | "OFFLINE" | "PAUSED";
  eventId?: string | null;
  bootId?: string | null;
  eventTime: string | null;
  receivedAt?: string | null;
  renderedAtMs?: number | null;
  recentCoalesced?: string;
  ageSec: number | null;
  seq: number | null;
  metrics: Record<string, number>;
  cropProfile: {
    cropName: string;
    stage: string;
    soil: [number, number];
    airTemperature: [number, number];
    airHumidity: [number, number];
    version: number;
  } | null;
}

interface AlertV2 {
  alert_id: string;
  dedup_key?: string;
  device_id?: string | null;
  zone_id?: string | null;
  signal_type: string;
  severity: string;
  status: string;
  title: string;
  message_vi: string;
  started_at?: string;
  last_seen_at: string;
  resolved_at?: string | null;
  ack_by?: number | null;
  ack_at?: string | null;
  evidence_json?: Record<string, any> | null;
}

interface ZoneOptionV2 {
  zoneId: string;
  zoneName: string;
  farmId: string;
  farmName: string;
  cropName?: string | null;
  soilRange?: [number, number] | null;
}

const CLOSE_REASON_LABELS: Record<string, string> = {
  RECOVERED: "Đã hồi phục",
  LEVEL_CHANGED: "Chuyển mức cảnh báo",
  BINDING_CHANGED: "Đổi khu / liên kết",
};

const METRIC_LABELS: Record<string, [string, string]> = {
  soil_moisture_pct: ["Độ ẩm đất", "%"],
  soil_temperature_c: ["Nhiệt độ đất", "°C"],
  air_temperature_c: ["Nhiệt độ KK", "°C"],
  air_humidity_pct: ["Độ ẩm KK", "%"],
  rainfall_mm_h: ["Mưa", " mm/h"],
  wind_speed_m_s: ["Gió", " m/s"],
  flow_rate_l_m: ["Lưu lượng", " L/phút"],
  power_w: ["Công suất", " W"],
  ph: ["pH", ""],
  tank_level_pct: ["Mực nước", "%"],
  lux: ["Ánh sáng", " lux"],
};

export default function MultiTenantDashboard({
  activePage = "Overview",
  title = "Tổng quan nông trại riêng",
}: {
  activePage?: "Overview" | "Live Sensors";
  title?: string;
}) {
  const { user } = useAuth();
  const [devices, setDevices] = useState<LatestDeviceV2[]>([]);
  const [zonesCatalog, setZonesCatalog] = useState<ZoneOptionV2[]>([]);
  const [alerts, setAlerts] = useState<AlertV2[]>([]);
  const [selectedId, setSelectedId] = useState<string>("");
  const [history, setHistory] = useState<any[]>([]);
  const [error, setError] = useState<string | null>(null);

  // Scoped AI Q&A state (PR25/PR38/PR39: explicit zone scoping, two-stage immediate sensor snapshot -> optional LLM explain, cancel, stale guard)
  const [selectedAiZoneId, setSelectedAiZoneId] = useState<string>("");
  const [aiQuestion, setAiQuestion] = useState("Độ ẩm đất hiện tại của tôi là bao nhiêu, đo khi nào, ở khu nào?");
  const [aiAnswer, setAiAnswer] = useState<any>(null);
  const [aiSampleDriftNote, setAiSampleDriftNote] = useState<string | null>(null);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiStage, setAiStage] = useState<"idle" | "fetching_snapshot" | "waiting_llm" | "cancelled" | "timeout_fallback" | "done" | "error">("idle");
  const [aiCorrelationId, setAiCorrelationId] = useState<string>("");
  const aiAbortRef = useRef<AbortController | null>(null);
  const aiReqTokenRef = useRef<number>(0);
  const activeTenantRef = useRef<string | null>(null);
  const activeAiZoneRef = useRef<string>("");

  // Cancel any in-flight AI request & purge ALL previous tenant state immediately on account switch/logout (PR25/PR30/PR38)!
  useEffect(() => {
    const nextTenant = user?.tenantId || null;
    if (activeTenantRef.current !== null && activeTenantRef.current !== nextTenant) {
      aiReqTokenRef.current += 1;
      aiAbortRef.current?.abort();
      aiAbortRef.current = null;
      setAiAnswer(null);
      setAiSampleDriftNote(null);
      setAiLoading(false);
      setAiStage("idle");
      setAiCorrelationId("");
      setSelectedAiZoneId("");
      activeAiZoneRef.current = "";
      setZonesCatalog([]);
      setDevices([]);
      setAlerts([]);
      setHistory([]);
      setSelectedId("");
      selectedIdRef.current = "";
      pendingUpdatesRef.current.clear();
      pendingCoalescedRef.current.clear();
      pendingHistoryRef.current = [];
    }
    activeTenantRef.current = nextTenant;
  }, [user?.tenantId, user?.id]);

  useEffect(() => {
    return () => {
      aiAbortRef.current?.abort();
    };
  }, []);

  // 1-second batch buffer for WebSocket TELEMETRY_V2 (PR15/PR29: strictly bound to deviceId + selectionToken,
  // with exact coalescing provenance so DOM observers distinguish proven coalesced frames from missing samples)
  const selectedIdRef = useRef<string>("");
  const selectionTokenRef = useRef<number>(0);
  const pendingUpdatesRef = useRef<Map<string, any>>(new Map());
  const pendingCoalescedRef = useRef<Map<string, string[]>>(new Map());
  const pendingHistoryRef = useRef<{ deviceId: string; selectionToken: number; point: any }[]>([]);
  const prevConnectedRef = useRef<boolean>(false);
  const alertRefreshTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  const [ackingId, setAckingId] = useState<string | null>(null);

  const refreshAlerts = useCallback(() => {
    void readApiV2<{ data: AlertV2[] }>("/alerts?source=live&limit=30")
      .then(r => setAlerts(r.data || []))
      .catch(() => {});
  }, []);

  useEffect(() => {
    return () => {
      for (const t of alertRefreshTimersRef.current) clearTimeout(t);
      alertRefreshTimersRef.current = [];
    };
  }, []);

  const selectDevice = useCallback((nextId: string) => {
    if (nextId === selectedIdRef.current) return;
    selectionTokenRef.current += 1;
    selectedIdRef.current = nextId;
    // Drop any queued chart frames from previous device immediately so zero points bleed across devices!
    pendingHistoryRef.current = [];
    setSelectedId(nextId);
  }, []);

  const loadHistoryFor = useCallback(async (devId: string, token: number) => {
    if (!devId) {
      setHistory([]);
      return;
    }
    try {
      const res = await readApiV2<{ data: any[] }>(
        `/telemetry/history/${encodeURIComponent(devId)}?source=live&limit=90`,
      );
      if (selectedIdRef.current !== devId || selectionTokenRef.current !== token) return;
      setHistory(
        (res.data || []).map(row => ({
          deviceId: devId,
          time: displayTime(row.eventTime),
          eventTime: row.eventTime,
          ...row.metrics,
        })),
      );
    } catch {
      // Keep existing state on transient history fetch failure
    }
  }, []);

  const loadSnapshot = useCallback(async () => {
    try {
      const [latestResp, alertResp, farmsResp] = await Promise.all([
        readApiV2<{ data: LatestDeviceV2[] }>("/telemetry/latest?source=live"),
        readApiV2<{ data: AlertV2[] }>("/alerts?source=live&limit=30"),
        readApiV2<{ data: any[] }>("/farms").catch(() => ({ data: [] })),
      ]);
      const parsedZones: ZoneOptionV2[] = [];
      for (const farm of farmsResp.data || []) {
        for (const z of farm.zones || []) {
          parsedZones.push({
            zoneId: z.zoneId,
            zoneName: z.name,
            farmId: farm.farmId,
            farmName: farm.name,
            cropName: z.activeProfile?.cropName ?? null,
            soilRange: Array.isArray(z.activeProfile?.soil) ? z.activeProfile.soil : null,
          });
        }
      }
      setZonesCatalog(parsedZones);
      setSelectedAiZoneId(prev => {
        if (prev && !parsedZones.some(z => z.zoneId === prev)) {
          activeAiZoneRef.current = "";
          return "";
        }
        return prev;
      });
      const nowMs = Date.now();
      setDevices(prev => {
        const prevById = new Map(prev.map(d => [d.deviceId, d]));
        return (latestResp.data || []).map(item => {
          const old = prevById.get(item.deviceId);
          if (old && old.eventTime && item.eventTime) {
            const oldEvMs = Date.parse(old.eventTime);
            const newEvMs = Date.parse(item.eventTime);
            const oldStrictlyNewer =
              oldEvMs > newEvMs ||
              (oldEvMs === newEvMs &&
                old.bootId &&
                item.bootId &&
                old.bootId === item.bootId &&
                old.seq != null &&
                item.seq != null &&
                old.seq > item.seq);
            if (oldStrictlyNewer && old.eventId !== item.eventId) {
              return {
                ...item,
                eventId: old.eventId,
                bootId: old.bootId,
                seq: old.seq,
                eventTime: old.eventTime,
                receivedAt: old.receivedAt,
                metrics: old.metrics,
                connectivity: old.connectivity,
                ageSec: old.ageSec,
                isStale: old.isStale,
                renderedAtMs: old.renderedAtMs ?? nowMs,
                recentCoalesced: old.recentCoalesced || "",
              };
            }
          }
          const sameEvent = Boolean(old && old.eventId && item.eventId && old.eventId === item.eventId);
          const existingPairs = old?.recentCoalesced ? old.recentCoalesced.split(",").filter(Boolean) : [];
          let nextCoalesced = old?.recentCoalesced || "";
          if (old?.eventId && item.eventId && !sameEvent) {
            // Snapshot advanced from old.eventId to strictly newer item.eventId -> preserve exact provenance edge!
            nextCoalesced = [...existingPairs, `${old.eventId}->${item.eventId}`].slice(-30).join(",");
          }
          const traceDevId = typeof window !== "undefined" ? (window as any).__agrimindTraceDeviceId : null;
          if (traceDevId && item.deviceId === traceDevId) {
            const tr = (window as any).__agrimindTrace;
            if (tr?.snapshotEvents && tr.snapshotEvents.length < 100) {
              tr.snapshotEvents.push({
                atMs: nowMs,
                incomingEventId: item.eventId || null,
                incomingSeq: item.seq ?? null,
                prevEventId: old?.eventId || null,
                prevSeq: old?.seq ?? null,
                sameEvent,
                overwroteDifferentEvent: Boolean(item.eventId && !sameEvent),
              });
            }
            if (item.eventId && tr?.perEvent) {
              const entry = tr.perEvent[item.eventId] || { eventId: item.eventId };
              entry.appliedViaSnapshotAtMs = entry.appliedViaSnapshotAtMs ?? nowMs;
              entry.snapshotOverwrotePrevEventId = old?.eventId || null;
              entry.snapshotOverwrotePrevSeq = old?.seq ?? null;
              tr.perEvent[item.eventId] = entry;
            }
          }
          return {
            ...item,
            renderedAtMs: sameEvent ? (old?.renderedAtMs ?? nowMs) : item.eventId ? nowMs : null,
            recentCoalesced: nextCoalesced,
          };
        });
      });
      setAlerts(alertResp.data || []);
      setError(null);
      if (latestResp.data.length) {
        const urlDev = typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("device") : null;
        const cur = selectedIdRef.current;
        const nextId =
          urlDev && latestResp.data.some(d => d.deviceId === urlDev)
            ? urlDev
            : cur && latestResp.data.some(d => d.deviceId === cur)
              ? cur
              : latestResp.data[0].deviceId;
        if (nextId !== cur) {
          selectDevice(nextId);
        }
      }
    } catch (err: any) {
      setError(err?.message || "Không tải được dữ liệu không gian của bạn.");
    }
  }, [selectDevice]);

  useEffect(() => {
    void loadSnapshot();
  }, [loadSnapshot]);

  useEffect(() => {
    if (!selectedId) {
      setHistory([]);
      return;
    }
    selectedIdRef.current = selectedId;
    const token = selectionTokenRef.current;
    void loadHistoryFor(selectedId, token);
  }, [selectedId, loadHistoryFor]);

  const connected = useWebSocket(
    ev => {
      if (ev.type === "RESYNC_REQUIRED" || ev.type === "CROP_PROFILE_V2_UPDATED") {
        void loadSnapshot();
        if (selectedIdRef.current) {
          void loadHistoryFor(selectedIdRef.current, selectionTokenRef.current);
        }
        return;
      }
      if (ev.type === "ALERT_V2") {
        refreshAlerts();
        for (const t of alertRefreshTimersRef.current) clearTimeout(t);
        // Follow-up syncs after saver_v2 finishes PG transaction (prevents WS-ahead-of-PG race while keeping DOM crisp)
        alertRefreshTimersRef.current = [
          setTimeout(() => refreshAlerts(), 120),
          setTimeout(() => refreshAlerts(), 450),
        ];
        return;
      }
      if (ev.type === "TELEMETRY_V2" && ev.data?.device_id) {
        const devId = String(ev.data.device_id);
        const prevPending = pendingUpdatesRef.current.get(devId);
        const incomingMs = ev.data.event_time ? Date.parse(ev.data.event_time) : NaN;
        const prevMs = prevPending?.event_time ? Date.parse(prevPending.event_time) : NaN;
        const shouldReplacePending =
          !prevPending ||
          !Number.isFinite(prevMs) ||
          !Number.isFinite(incomingMs) ||
          incomingMs > prevMs ||
          (incomingMs === prevMs &&
            (ev.data.boot_id !== prevPending.boot_id ||
              prevPending.seq == null ||
              ev.data.seq == null ||
              Number(ev.data.seq) >= Number(prevPending.seq)));

        if (shouldReplacePending) {
          if (
            prevPending &&
            prevPending.event_id &&
            ev.data.event_id &&
            prevPending.event_id !== ev.data.event_id
          ) {
            const arr = pendingCoalescedRef.current.get(devId) || [];
            arr.push(`${prevPending.event_id}->${ev.data.event_id}`);
            if (arr.length > 40) arr.shift();
            pendingCoalescedRef.current.set(devId, arr);
            const traceDevId = typeof window !== "undefined" ? (window as any).__agrimindTraceDeviceId : null;
            if (traceDevId && devId === traceDevId) {
              const tr = (window as any).__agrimindTrace;
              if (tr?.perEvent) {
                const pe = tr.perEvent[String(prevPending.event_id)] || { eventId: String(prevPending.event_id) };
                pe.pendingReplacedBy = {
                  byEventId: String(ev.data.event_id),
                  bySeq: ev.data.seq ?? null,
                  atMs: Date.now(),
                };
                tr.perEvent[String(prevPending.event_id)] = pe;
              }
            }
          }
          pendingUpdatesRef.current.set(devId, ev.data);
        } else {
          // PR49: Out-of-order older frame arrived after a strictly newer pending frame ->
          // do NOT roll back pendingUpdatesRef, and record exact superseder provenance `older->newer`!
          if (
            prevPending &&
            prevPending.event_id &&
            ev.data.event_id &&
            prevPending.event_id !== ev.data.event_id
          ) {
            const arr = pendingCoalescedRef.current.get(devId) || [];
            arr.push(`${ev.data.event_id}->${prevPending.event_id}`);
            if (arr.length > 40) arr.shift();
            pendingCoalescedRef.current.set(devId, arr);
          }
          const traceDevId = typeof window !== "undefined" ? (window as any).__agrimindTraceDeviceId : null;
          if (traceDevId && devId === traceDevId && ev.data.event_id) {
            const tr = (window as any).__agrimindTrace;
            if (tr?.perEvent) {
              const pe = tr.perEvent[String(ev.data.event_id)] || { eventId: String(ev.data.event_id) };
              pe.rejectedAtPendingBy = {
                keptEventId: prevPending?.event_id || null,
                keptSeq: prevPending?.seq ?? null,
                atMs: Date.now(),
              };
              tr.perEvent[String(ev.data.event_id)] = pe;
            }
          }
        }
        if (devId === selectedIdRef.current) {
          pendingHistoryRef.current.push({
            deviceId: devId,
            selectionToken: selectionTokenRef.current,
            point: {
              deviceId: devId,
              time: displayTime(ev.data.event_time),
              eventTime: ev.data.event_time,
              ...(ev.data.metrics || {}),
            },
          });
        }
      }
    },
    true,
    { sources: ["live"] },
  );

  // PR15: Catch up latest snapshot + selected device history immediately upon WebSocket reconnect!
  useEffect(() => {
    if (connected && !prevConnectedRef.current) {
      void loadSnapshot();
      if (selectedIdRef.current) {
        void loadHistoryFor(selectedIdRef.current, selectionTokenRef.current);
      }
    }
    prevConnectedRef.current = connected;
  }, [connected, loadSnapshot, loadHistoryFor]);

  // Flush batched WS frames once every 1000 ms AND live-decay device connectivity (ONLINE -> LAGGING -> OFFLINE)
  useEffect(() => {
    let lastTickMs = Date.now();
    const id = setInterval(() => {
      const nowMs = Date.now();
      const tickGapMs = nowMs - lastTickMs;
      lastTickMs = nowMs;
      const batch = pendingUpdatesRef.current.size > 0 ? new Map(pendingUpdatesRef.current) : null;
      if (batch) pendingUpdatesRef.current.clear();
      const coalescedBatch =
        pendingCoalescedRef.current.size > 0 ? new Map(pendingCoalescedRef.current) : null;
      if (coalescedBatch) pendingCoalescedRef.current.clear();

      const traceDevId = typeof window !== "undefined" ? (window as any).__agrimindTraceDeviceId : null;
      const tr = traceDevId ? (window as any).__agrimindTrace : null;
      if (tr?.intervalStats) {
        tr.intervalStats.count += 1;
        if (tickGapMs > tr.intervalStats.maxGapMs) tr.intervalStats.maxGapMs = tickGapMs;
        if (tickGapMs > 1250 && tr.intervalStats.slowTicks.length < 100) {
          tr.intervalStats.slowTicks.push({
            atMs: nowMs,
            gapMs: tickGapMs,
            batchSize: batch ? batch.size : 0,
            hasProbeUpdate: Boolean(batch?.has(traceDevId)),
          });
        }
      }

      setDevices(prev =>
        prev.map(dev => {
          const incoming = batch?.get(dev.deviceId);
          const newlyCoalesced = coalescedBatch?.get(dev.deviceId) || [];
          if (incoming) {
            const incMs = incoming.event_time ? Date.parse(incoming.event_time) : NaN;
            const curMs = dev.eventTime ? Date.parse(dev.eventTime) : NaN;
            const acceptIncoming =
              !dev.eventTime ||
              !Number.isFinite(curMs) ||
              !Number.isFinite(incMs) ||
              incMs > curMs ||
              (incMs === curMs &&
                (incoming.boot_id !== dev.bootId ||
                  dev.seq == null ||
                  incoming.seq == null ||
                  Number(incoming.seq) >= Number(dev.seq)));
            if (tr && dev.deviceId === traceDevId && incoming.event_id) {
              const pe = tr.perEvent[String(incoming.event_id)] || { eventId: String(incoming.event_id) };
              pe.reactFlushAtMs = pe.reactFlushAtMs ?? nowMs;
              pe.reactFlushAccepted = acceptIncoming;
              pe.reactFlushTickGapMs = tickGapMs;
              pe.reactFlushBatchSize = batch ? batch.size : 0;
              pe.reactFlushPrevDevEventId = dev.eventId || null;
              pe.reactFlushPrevDevSeq = dev.seq ?? null;
              pe.reactFlushNewlyCoalesced = newlyCoalesced;
              tr.perEvent[String(incoming.event_id)] = pe;
            }
            if (acceptIncoming) {
              const evMs = Number.isFinite(incMs) ? incMs : nowMs;
              const ageSec = Math.max(0, Math.floor((nowMs - evMs) / 1000));
              const intervalSec = Math.max(1, Number(dev.sampleIntervalSec || 1));
              const staleThreshold = Math.max(300, intervalSec * 10);
              const existingPairs = dev.recentCoalesced ? dev.recentCoalesced.split(",").filter(Boolean) : [];
              const mergedPairs = newlyCoalesced.length
                ? [...existingPairs, ...newlyCoalesced].slice(-30)
                : existingPairs;
              const sameEvt = Boolean(dev.eventId && incoming.event_id && dev.eventId === incoming.event_id);
              return {
                ...dev,
                connectivity: ageSec <= Math.max(5, intervalSec * 3) ? "ONLINE" : ageSec <= Math.max(15, intervalSec * 10) ? "LAGGING" : "OFFLINE",
                eventId: incoming.event_id || dev.eventId || null,
                bootId: incoming.boot_id || dev.bootId || null,
                eventTime: incoming.event_time,
                receivedAt: incoming.received_at || dev.receivedAt || null,
                renderedAtMs: sameEvt ? (dev.renderedAtMs ?? nowMs) : nowMs,
                recentCoalesced: mergedPairs.join(","),
                ageSec,
                staleThresholdSec: staleThreshold,
                isStale: ageSec > staleThreshold,
                seq: incoming.seq ?? dev.seq,
                metrics: incoming.metrics || dev.metrics,
              };
            } else if (dev.eventId && incoming.event_id && dev.eventId !== incoming.event_id) {
              // PR49: Older incoming frame arrived after dev already rendered strictly newer dev.eventId ->
              // preserve monotonic DOM state AND record exact superseder provenance `incoming->dev.eventId`!
              const existingPairs = dev.recentCoalesced ? dev.recentCoalesced.split(",").filter(Boolean) : [];
              const mergedPairs = [...existingPairs, ...newlyCoalesced, `${incoming.event_id}->${dev.eventId}`].slice(-30);
              return {
                ...dev,
                recentCoalesced: mergedPairs.join(","),
              };
            }
          }
          if (
            dev.eventTime &&
            dev.connectivity !== "PAUSED" &&
            dev.connectivity !== "WAITING_FIRST_SAMPLE"
          ) {
            const evMs = Date.parse(dev.eventTime);
            if (Number.isFinite(evMs)) {
              const ageSec = Math.max(0, Math.floor((nowMs - evMs) / 1000));
              const intervalSec = Math.max(1, Number(dev.sampleIntervalSec || 1));
              const laggingAfter = Math.max(5, intervalSec * 3);
              const offlineAfter = Math.max(15, intervalSec * 10);
              const staleThreshold = Math.max(300, intervalSec * 10);
              const isStale = ageSec > staleThreshold;
              const nextConn: LatestDeviceV2["connectivity"] =
                ageSec <= laggingAfter ? "ONLINE" : ageSec <= offlineAfter ? "LAGGING" : "OFFLINE";
              if (nextConn !== dev.connectivity || ageSec !== dev.ageSec || isStale !== dev.isStale) {
                return { ...dev, connectivity: nextConn, ageSec, staleThresholdSec: staleThreshold, isStale };
              }
            }
          }
          return dev;
        }),
      );

      if (pendingHistoryRef.current.length > 0) {
        const activeDev = selectedIdRef.current;
        const activeTok = selectionTokenRef.current;
        const allQueued = pendingHistoryRef.current.splice(0, pendingHistoryRef.current.length);
        const matched = allQueued
          .filter(item => item.deviceId === activeDev && item.selectionToken === activeTok)
          .map(item => item.point);
        if (matched.length > 0) {
          setHistory(prev => {
            // Defense-in-depth: never allow points from another deviceId in the chart array
            const cleanPrev = prev.filter(p => !p.deviceId || p.deviceId === activeDev);
            const seenTimes = new Set(cleanPrev.map(p => p.eventTime));
            const fresh = matched.filter(p => !p.eventTime || !seenTimes.has(p.eventTime));
            return [...cleanPrev, ...fresh].slice(-90);
          });
        }
      }
    }, 1000);
    return () => clearInterval(id);
  }, []);

  const selectedDevice = useMemo(
    () => devices.find(d => d.deviceId === selectedId) ?? devices[0] ?? null,
    [devices, selectedId],
  );

  const chartLines = useMemo(() => {
    const keys = Object.keys(selectedDevice?.metrics || {});
    const palette = ["#059669", "#2563eb", "#d97706", "#7c3aed"];
    return (keys.length ? keys : ["soil_moisture_pct"]).map((k, idx) => {
      const [lbl, unit] = METRIC_LABELS[k] || [k, ""];
      return { key: k, name: `${lbl}${unit}`, color: palette[idx % palette.length] };
    });
  }, [selectedDevice]);

  const selectedAiZone = useMemo(
    () => zonesCatalog.find(z => z.zoneId === selectedAiZoneId) ?? null,
    [zonesCatalog, selectedAiZoneId],
  );

  function handleSelectAiZone(nextZoneId: string) {
    if (nextZoneId === activeAiZoneRef.current) return;
    activeAiZoneRef.current = nextZoneId;
    setSelectedAiZoneId(nextZoneId);
    setAiSampleDriftNote(null);
    // PR38 (GS06): Switching zone while an AI response is in flight MUST abort/discard the stale request!
    if (aiAbortRef.current || aiLoading) {
      aiReqTokenRef.current += 1;
      aiAbortRef.current?.abort();
      aiAbortRef.current = null;
      setAiLoading(false);
      setAiStage("cancelled");
    }
  }

  function handleCancelAi() {
    aiReqTokenRef.current += 1;
    aiAbortRef.current?.abort();
    aiAbortRef.current = null;
    setAiLoading(false);
    setAiStage("cancelled");
  }

  async function handleAskAi(e: React.FormEvent, opts?: { directOnly?: boolean }) {
    e.preventDefault();
    const trimmed = aiQuestion.trim();
    if (!trimmed) return;

    // Abort previous in-flight question and bump token so an older response can NEVER overwrite this one!
    aiAbortRef.current?.abort();
    const myToken = ++aiReqTokenRef.current;
    const myTenant = user?.tenantId || null;
    const myZoneId = selectedAiZoneId.trim() || null;
    const corrId = `ui-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    setAiCorrelationId(corrId);
    setAiSampleDriftNote(null);
    setAiLoading(true);
    setAiStage("fetching_snapshot");

    const fastCtrl = new AbortController();
    aiAbortRef.current = fastCtrl;
    // PR30: Stage 1 client timeout (10s) strictly > NestJS AI_FAST_TIMEOUT_MS (6s)
    const fastTimer = setTimeout(() => fastCtrl.abort(), 10_000);

    let snapshotRes: any = null;
    try {
      // Stage 1: Immediate verified sensor + alerts + citations snapshot (~100 ms) — SAME zoneId as Stage 2!
      snapshotRes = await readApiV2<any>("/ai/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Correlation-Id": corrId },
        body: JSON.stringify({
          question: trimmed,
          zoneId: myZoneId,
          fastOnly: true,
          correlationId: corrId,
        }),
        signal: fastCtrl.signal,
      });
      clearTimeout(fastTimer);
      if (
        myToken !== aiReqTokenRef.current ||
        activeTenantRef.current !== myTenant ||
        (activeAiZoneRef.current.trim() || null) !== myZoneId
      ) {
        return;
      }
      setAiAnswer(snapshotRes);
    } catch (err: any) {
      clearTimeout(fastTimer);
      if (myToken !== aiReqTokenRef.current || activeTenantRef.current !== myTenant) return;
      if (err?.name === "AbortError") {
        setAiStage("cancelled");
        setAiLoading(false);
        return;
      }
      if (err?.status === 401 || err?.status === 403) {
        setAiAnswer(null);
      } else {
        setAiAnswer({
          correlation_id: corrId,
          answer_vi: `Lỗi AI: ${err?.message || "không kết nối được"}`,
          mode: "error",
          llm_status: "ERROR",
        });
      }
      setAiStage("error");
      setAiLoading(false);
      return;
    }

    // If caller asked for direct data only, LLM is disabled, OR clarification is required -> stop here cleanly!
    if (opts?.directOnly || snapshotRes?.llm_enabled === false || snapshotRes?.needs_zone_clarification === true) {
      setAiStage("done");
      setAiLoading(false);
      return;
    }

    // Stage 2: Request full grounded LLM explanation while immediate live sensor data is ALREADY visible!
    // PR30/PR38: Pass the EXACT SAME zoneId as Stage 1!
    setAiStage("waiting_llm");
    const llmCtrl = new AbortController();
    aiAbortRef.current = llmCtrl;
    const advertisedClientMs = Number(snapshotRes?.timeout_budget_ms?.client_explain_ms || 0);
    const llmTimeoutMs = advertisedClientMs >= 15_000 ? advertisedClientMs : 75_000;
    let timedOutLocally = false;
    const llmTimer = setTimeout(() => {
      timedOutLocally = true;
      llmCtrl.abort();
    }, llmTimeoutMs);

    try {
      const llmRes = await readApiV2<any>("/ai/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Correlation-Id": corrId },
        body: JSON.stringify({
          question: trimmed,
          zoneId: myZoneId,
          fastOnly: false,
          correlationId: corrId,
        }),
        signal: llmCtrl.signal,
      });
      clearTimeout(llmTimer);
      if (
        myToken !== aiReqTokenRef.current ||
        activeTenantRef.current !== myTenant ||
        (activeAiZoneRef.current.trim() || null) !== myZoneId
      ) {
        return;
      }
      // PR39: Detect if sensor sample timestamp/value drifted between Stage 1 and Stage 2 and surface clearly!
      const s1Times = (snapshotRes?.evidence?.devices || []).map((d: any) => `${d.device_id}:${d.event_time}:${JSON.stringify(d.metrics)}`).join("|");
      const s2Times = (llmRes?.evidence?.devices || []).map((d: any) => `${d.device_id}:${d.event_time}:${JSON.stringify(d.metrics)}`).join("|");
      if (s1Times && s2Times && s1Times !== s2Times) {
        setAiSampleDriftNote("Lưu ý: Số liệu cảm biến đã cập nhật mẫu mới hơn trong lúc AI đang giải thích; thẻ bằng chứng bên dưới phản ánh mẫu mới nhất.");
      }
      setAiAnswer(llmRes);
      setAiStage(
        llmRes?.mode === "llm_fallback_deterministic" || llmRes?.mode === "rule_fallback_llm_offline"
          ? "timeout_fallback"
          : "done",
      );
    } catch (err: any) {
      clearTimeout(llmTimer);
      if (
        myToken !== aiReqTokenRef.current ||
        activeTenantRef.current !== myTenant ||
        (activeAiZoneRef.current.trim() || null) !== myZoneId
      ) {
        return;
      }
      if (err?.name === "AbortError") {
        if (timedOutLocally) {
          // Keep immediate sensor snapshot on screen and report timeout fallback clearly
          setAiAnswer((prev: any) =>
            prev
              ? { ...prev, mode: "client_timeout_direct_data", llm_status: "TIMEOUT_FALLBACK" }
              : { correlation_id: corrId, answer_vi: "Hết thời gian chờ mô hình AI.", mode: "client_timeout_direct_data", llm_status: "TIMEOUT_FALLBACK" },
          );
          setAiStage("timeout_fallback");
        } else {
          setAiStage("cancelled");
        }
      } else if (err?.status === 401 || err?.status === 403) {
        // Mid-flight revocation / session invalidation: purge previous private answer immediately!
        setAiAnswer({
          correlation_id: corrId,
          mode: "access_revoked",
          llm_status: "FORBIDDEN",
          answer_vi: "Phiên đăng nhập hoặc quyền truy cập đã thay đổi. Dữ liệu phiên cũ đã được xóa.",
        });
        setAiStage("error");
      } else {
        setAiAnswer((prev: any) => ({
          ...(prev || {}),
          correlation_id: corrId,
          mode: prev ? "llm_error_kept_direct_data" : "error",
          llm_status: "ERROR_FALLBACK",
          answer_vi: prev?.answer_vi
            ? `${prev.answer_vi}\n\n(Không gọi được phần giải thích LLM: ${err?.message || "lỗi kết nối"}; giữ nguyên số đo trực tiếp.)`
            : `Lỗi AI: ${err?.message || "không kết nối được"}`,
        }));
        setAiStage("timeout_fallback");
      }
    } finally {
      if (myToken === aiReqTokenRef.current) {
        setAiLoading(false);
        aiAbortRef.current = null;
      }
    }
  }

  async function handleAckAlert(alertId: string) {
    setAckingId(alertId);
    try {
      await readApiV2(`/alerts/${encodeURIComponent(alertId)}/ack`, { method: "PATCH" });
      refreshAlerts();
    } catch {
      // Ignore transient ack errors
    } finally {
      setAckingId(null);
    }
  }

  const onlineCount = devices.filter(d => d.connectivity === "ONLINE").length;
  const openAlerts = useMemo(() => alerts.filter(a => a.status === "OPEN" || a.status === "ACKED"), [alerts]);
  const closedAlerts = useMemo(() => alerts.filter(a => a.status === "CLOSED"), [alerts]);

  return (
    <div className="min-h-screen bg-[#F6F8F7]">
      <Sidebar activePage={activePage} />
      <div className="md:ml-64">
        <Header title={title} connected={connected} />
        <main className="p-5 md:p-7 space-y-6">
          {/* Tenant scope bar */}
          <section className="clean-card p-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 text-xs">
              <span className="rounded-full bg-emerald-50 border border-emerald-200 px-2.5 py-1 font-semibold text-emerald-800 inline-flex items-center gap-1.5">
                <ShieldCheck size={14} /> Không gian riêng: {user?.name || "Tài khoản của bạn"}
              </span>
              <span className="text-slate-600">
                Thiết bị thật: <strong className="font-mono">{devices.length}</strong> · Trực tuyến:{" "}
                <strong className="font-mono text-emerald-700">{onlineCount}</strong> · Cảnh báo mở:{" "}
                <strong data-testid="open-alert-count" className="font-mono text-amber-700">{openAlerts.length}</strong>
              </span>
            </div>
            <Link
              href="/settings"
              className="rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white px-3.5 py-2 text-xs font-semibold inline-flex items-center gap-1.5"
            >
              <Cpu size={14} /> Thiết bị → Kết nối thiết bị mới
            </Link>
          </section>

          {error && <p role="alert" className="rounded-xl bg-amber-50 border border-amber-200 p-3 text-xs text-amber-900">{error}</p>}

          {!devices.length ? (
            <section className="clean-card p-10 text-center space-y-3">
              <Cpu size={34} className="mx-auto text-emerald-700" />
              <h2 className="text-lg font-bold text-slate-900">Không gian của bạn chưa có thiết bị IoT nào</h2>
              <p className="text-sm text-slate-600 max-w-lg mx-auto">
                Hệ thống ở chế độ đa người dùng không tự chèn dữ liệu demo của người khác. Bấm nút bên dưới để tạo trang trại,
                khu trồng và kết nối thiết bị đầu tiên ở tần suất 1 Hz.
              </p>
              <Link
                href="/settings"
                className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-700 text-white px-4 py-2.5 text-sm font-semibold"
              >
                Kết nối thiết bị mới <ArrowUpRight size={15} />
              </Link>
            </section>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
              {/* Device cards */}
              <div className="space-y-3">
                {devices.map(dev => {
                  const selected = dev.deviceId === selectedDevice?.deviceId;
                  const soilVal = dev.metrics?.soil_moisture_pct;
                  let verdictText: string | null = null;
                  if (soilVal !== undefined && dev.cropProfile) {
                    const [lo, hi] = dev.cropProfile.soil;
                    verdictText = soilVal < lo ? "Thấp hơn ngưỡng" : soilVal > hi ? "Cao hơn ngưỡng" : "Trong ngưỡng";
                  }
                  return (
                    <article
                      key={dev.deviceId}
                      data-testid={`device-card-${dev.deviceId}`}
                      data-connectivity={dev.connectivity}
                      data-event-id={dev.eventId || ""}
                      data-boot-id={dev.bootId || ""}
                      data-seq={dev.seq != null ? String(dev.seq) : ""}
                      data-received-at={dev.receivedAt || ""}
                      data-event-time={dev.eventTime || ""}
                      data-rendered-at-ms={dev.renderedAtMs != null ? String(dev.renderedAtMs) : ""}
                      data-coalesced-ids={dev.recentCoalesced || ""}
                      onClick={() => selectDevice(dev.deviceId)}
                      className={`clean-card p-4 cursor-pointer space-y-2.5 ${
                        selected ? "border-emerald-600 ring-2 ring-emerald-500/20 bg-emerald-50/20" : "hover:border-emerald-300"
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <h3 className="text-sm font-bold text-slate-900">{dev.displayCode}</h3>
                          <p className="text-[11px] text-slate-500">
                            {dev.farmName} · {dev.zoneName || "Chưa gán khu"}
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-1 justify-end">
                          {dev.isStale && (
                            <span
                              data-testid={`device-stale-${dev.deviceId}`}
                              className="rounded-full border border-slate-300 bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-700"
                            >
                              Dữ liệu cũ
                            </span>
                          )}
                          <span
                            data-testid={`device-badge-${dev.deviceId}`}
                            className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
                              dev.connectivity === "ONLINE"
                                ? "bg-emerald-50 border-emerald-200 text-emerald-800"
                                : dev.connectivity === "LAGGING"
                                  ? "bg-orange-50 border-orange-200 text-orange-800"
                                  : dev.connectivity === "OFFLINE"
                                    ? "bg-rose-50 border-rose-200 text-rose-800"
                                    : dev.connectivity === "PAUSED"
                                      ? "bg-slate-100 border-slate-200 text-slate-600"
                                      : "bg-amber-50 border-amber-200 text-amber-800"
                            }`}
                          >
                            {dev.connectivity === "ONLINE"
                              ? "Trực tuyến"
                              : dev.connectivity === "LAGGING"
                                ? "Chậm"
                                : dev.connectivity === "OFFLINE"
                                  ? "Mất kết nối"
                                  : dev.connectivity === "PAUSED"
                                    ? "Tạm dừng"
                                    : "Chờ mẫu đầu"}
                          </span>
                        </div>
                      </div>

                      {dev.eventTime && (
                        <p data-testid={`device-time-${dev.deviceId}`} className="text-[10px] text-slate-500 font-mono">
                          Đo lúc: {displayTime(dev.eventTime)}
                          {dev.isStale && dev.ageSec != null ? ` · cách đây ${Math.max(1, Math.round(dev.ageSec / 60))} phút` : ""}
                        </p>
                      )}

                      <div className="flex flex-wrap gap-3">
                        {Object.entries(dev.metrics || {}).map(([k, v]) => {
                          const [lbl, unit] = METRIC_LABELS[k] || [k, ""];
                          return (
                            <div key={k} className="rounded-lg bg-slate-50 border border-slate-100 px-2.5 py-1.5">
                              <span className="block text-[10px] text-slate-500">{lbl}</span>
                              <span className="font-mono font-bold text-sm text-slate-900">
                                {Number(v).toLocaleString("vi-VN")}{unit}
                              </span>
                            </div>
                          );
                        })}
                        {Object.keys(dev.metrics || {}).length === 0 && (
                          <span className="text-xs text-slate-400">Chưa nhận mẫu đo thực</span>
                        )}
                      </div>

                      {dev.cropProfile && (
                        <div className="flex items-center justify-between text-[11px] pt-1 border-t border-slate-100">
                          <span className="text-slate-600 inline-flex items-center gap-1">
                            <Leaf size={12} className="text-emerald-700" />
                            {dev.cropProfile.cropName} ({dev.cropProfile.soil[0]}–{dev.cropProfile.soil[1]}%)
                          </span>
                          {verdictText && <strong className="text-emerald-800">{verdictText}</strong>}
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>

              {/* Charts + Alerts + Scoped AI */}
              <div className="lg:col-span-2 space-y-5">
                {selectedDevice && (
                  <div
                    data-testid="selected-chart-wrapper"
                    data-selected-device={selectedDevice.deviceId}
                    data-history-devices={Array.from(new Set(history.map(p => p.deviceId).filter(Boolean))).join(",")}
                    data-history-count={history.length}
                  >
                    <SensorTrendPanel
                      title={`${selectedDevice.displayCode} · ${selectedDevice.zoneName || selectedDevice.farmName}`}
                      data={history}
                      lines={chartLines}
                    />
                  </div>
                )}

                {/* Alerts: active OPEN vs CLOSED history + independent read ACK */}
                <section className="clean-card p-5 space-y-3" data-testid="alerts-panel">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                      <AlertTriangle size={16} className="text-amber-600" />
                      Cảnh báo trong không gian của bạn
                    </h2>
                    <div className="flex items-center gap-2 text-[11px]">
                      <span className="rounded-full bg-amber-50 border border-amber-200 px-2 py-0.5 font-semibold text-amber-800">
                        Đang diễn ra: {openAlerts.length}
                      </span>
                      <span className="rounded-full bg-slate-100 border border-slate-200 px-2 py-0.5 font-semibold text-slate-600">
                        Lịch sử đã kết thúc: {closedAlerts.length}
                      </span>
                    </div>
                  </div>
                  {!openAlerts.length ? (
                    <p className="text-xs text-slate-500 flex items-center gap-1.5" data-testid="no-open-alerts">
                      <CheckCircle2 size={14} className="text-emerald-600" /> Hiện có 0 cảnh báo đang diễn ra.
                    </p>
                  ) : (
                    <div className="space-y-2" data-testid="open-alerts-list">
                      {openAlerts.slice(0, 6).map(a => (
                        <div
                          key={a.alert_id}
                          data-testid={`alert-open-${a.signal_type}`}
                          data-alert-id={a.alert_id}
                          data-alert-signal={a.signal_type}
                          data-alert-status={a.status}
                          data-alert-device={a.device_id || ""}
                          data-alert-ack-at={a.ack_at || ""}
                          data-alert-close-reason={String(a.evidence_json?.close_reason || "")}
                          data-alert-last-seen={a.last_seen_at || ""}
                          data-alert-resolved-at={a.resolved_at || ""}
                          className="rounded-xl border border-amber-200 bg-amber-50/70 p-3 text-xs space-y-1.5"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5">
                              <strong className="text-amber-950">{a.title}</strong>
                              <span className="rounded-full bg-amber-200/80 px-2 py-0.5 text-[10px] font-bold text-amber-950">
                                Đang diễn ra
                              </span>
                              {a.ack_at && (
                                <span
                                  data-testid={`alert-acked-${a.alert_id}`}
                                  className="rounded-full bg-emerald-100 border border-emerald-300 px-2 py-0.5 text-[10px] font-semibold text-emerald-800"
                                >
                                  Đã xác nhận đọc · {displayTime(a.ack_at)}
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-2">
                              <span className="font-mono text-[10px] text-amber-800">
                                {a.signal_type} · {displayTime(a.last_seen_at)}
                              </span>
                              {!a.ack_at && (
                                <button
                                  type="button"
                                  disabled={ackingId === a.alert_id}
                                  onClick={() => void handleAckAlert(a.alert_id)}
                                  className="rounded-lg border border-amber-400 bg-white px-2 py-0.5 text-[10px] font-semibold text-amber-900 hover:bg-amber-100"
                                >
                                  {ackingId === a.alert_id ? "Đang lưu..." : "Xác nhận đã đọc"}
                                </button>
                              )}
                            </div>
                          </div>
                          <p className="text-amber-900">{a.message_vi}</p>
                        </div>
                      ))}
                    </div>
                  )}

                  {closedAlerts.length > 0 && (
                    <div className="pt-2 border-t border-slate-100 space-y-1.5" data-testid="closed-alerts-list">
                      <p className="text-[11px] font-semibold text-slate-600">Lịch sử cảnh báo đã kết thúc gần đây</p>
                      {closedAlerts.slice(0, 6).map(a => {
                        const reasonCode = String(a.evidence_json?.close_reason || "");
                        const reasonText = CLOSE_REASON_LABELS[reasonCode] || "Đã kết thúc";
                        return (
                          <div
                            key={a.alert_id}
                            data-testid={`alert-closed-${a.signal_type}`}
                            data-alert-id={a.alert_id}
                            data-alert-signal={a.signal_type}
                            data-alert-status={a.status}
                            data-alert-device={a.device_id || ""}
                            data-alert-ack-at={a.ack_at || ""}
                            data-alert-close-reason={reasonCode}
                            data-alert-last-seen={a.last_seen_at || ""}
                            data-alert-resolved-at={a.resolved_at || ""}
                            className="rounded-xl border border-slate-200 bg-slate-50/80 p-2.5 text-xs text-slate-700"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex items-center gap-1.5">
                                <span className="font-semibold text-slate-800">{a.title}</span>
                                <span className="rounded-full bg-slate-200 px-2 py-0.5 text-[10px] font-semibold text-slate-700">
                                  {reasonText}
                                </span>
                                {a.ack_at && (
                                  <span className="rounded-full bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 text-[10px] text-emerald-700">
                                    Đã đọc
                                  </span>
                                )}
                              </div>
                              <span className="font-mono text-[10px] text-slate-500">
                                {a.signal_type} · Kết thúc {displayTime(a.resolved_at || a.last_seen_at)}
                              </span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>

                {/* Scoped Tenant AI & RAG Panel */}
                <section className="clean-card p-5 space-y-3" data-testid="ai-panel">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                      <Bot size={16} className="text-emerald-700" />
                      Trợ lý AI &amp; RAG theo dữ liệu riêng của bạn
                    </h2>
                    {aiStage !== "idle" && (
                      <span
                        data-testid="ai-stage-badge"
                        className={`rounded-full px-2.5 py-0.5 text-[10px] font-semibold border ${
                          aiStage === "waiting_llm" || aiStage === "fetching_snapshot"
                            ? "bg-blue-50 border-blue-200 text-blue-800"
                            : aiStage === "cancelled"
                              ? "bg-slate-100 border-slate-300 text-slate-700"
                              : aiStage === "timeout_fallback"
                                ? "bg-amber-50 border-amber-200 text-amber-800"
                                : aiStage === "error"
                                  ? "bg-rose-50 border-rose-200 text-rose-800"
                                  : "bg-emerald-50 border-emerald-200 text-emerald-800"
                        }`}
                      >
                        {aiStage === "fetching_snapshot"
                          ? "Đang lấy số đo trực tiếp..."
                          : aiStage === "waiting_llm"
                            ? "Đã hiện số đo · Đang chờ AI giải thích..."
                            : aiStage === "cancelled"
                              ? "Đã hủy lượt hỏi AI"
                              : aiStage === "timeout_fallback"
                                ? "Quá hạn/tạm ngắt LLM · Hiển thị dữ liệu trực tiếp"
                                : aiStage === "error"
                                  ? "Lỗi truy vấn AI"
                                  : "Hoàn tất"}
                      </span>
                    )}
                  </div>
                  {/* PR38 (GS06): Explicit Farm & Zone Scope selector + badge */}
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-slate-50 border border-slate-200 px-3 py-2 text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      <label htmlFor="ai-zone-select" className="font-semibold text-slate-700">
                        Phạm vi khu hỏi:
                      </label>
                      <select
                        id="ai-zone-select"
                        data-testid="ai-zone-select"
                        value={selectedAiZoneId}
                        onChange={e => handleSelectAiZone(e.target.value)}
                        className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs text-slate-800"
                      >
                        <option value="">Tự nhận theo tên khu trong câu hỏi</option>
                        {zonesCatalog.map(z => (
                          <option key={z.zoneId} value={z.zoneId}>
                            {z.farmName} · {z.zoneName}
                            {z.cropName ? ` (${z.cropName})` : ""}
                          </option>
                        ))}
                      </select>
                    </div>
                    <span
                      data-testid="ai-scope-badge"
                      data-zone-id={selectedAiZone?.zoneId || ""}
                      data-zone-name={selectedAiZone?.zoneName || ""}
                      data-farm-name={selectedAiZone?.farmName || ""}
                      className="rounded-full bg-emerald-50 border border-emerald-200 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-800"
                    >
                      {selectedAiZone
                        ? `Đang hỏi: ${selectedAiZone.farmName} · ${selectedAiZone.zoneName}`
                        : "Đang hỏi: Tự nhận theo câu hỏi"}
                    </span>
                  </div>

                  <form onSubmit={e => void handleAskAi(e)} className="flex flex-wrap gap-2">
                    <input
                      data-testid="ai-question-input"
                      type="text"
                      value={aiQuestion}
                      onChange={e => setAiQuestion(e.target.value)}
                      className="flex-1 min-w-[220px] rounded-xl border border-slate-200 px-3 py-2 text-xs"
                    />
                    <button
                      data-testid="ai-submit-btn"
                      type="submit"
                      disabled={aiLoading}
                      className="rounded-xl bg-emerald-700 hover:bg-emerald-800 disabled:opacity-60 text-white px-4 py-2 text-xs font-semibold inline-flex items-center gap-1.5"
                    >
                      <Send size={13} /> {aiLoading ? "Đang xử lý..." : "Hỏi AI"}
                    </button>
                    <button
                      data-testid="ai-direct-btn"
                      type="button"
                      disabled={aiLoading}
                      onClick={e => void handleAskAi(e, { directOnly: true })}
                      className="rounded-xl border border-slate-300 bg-white hover:bg-slate-50 disabled:opacity-60 text-slate-700 px-3 py-2 text-xs font-semibold"
                    >
                      Chỉ xem số đo
                    </button>
                    {aiLoading && (
                      <button
                        data-testid="ai-cancel-btn"
                        type="button"
                        onClick={handleCancelAi}
                        className="rounded-xl border border-rose-300 bg-rose-50 hover:bg-rose-100 text-rose-800 px-3 py-2 text-xs font-semibold"
                      >
                        Hủy
                      </button>
                    )}
                  </form>
                  {aiAnswer && (
                    <div
                      data-testid="ai-answer-box"
                      data-mode={aiAnswer.mode || ""}
                      data-llm-status={aiAnswer.llm_status || ""}
                      data-zone-scope-status={aiAnswer.zone_scope_status || ""}
                      data-resolved-zones={Array.isArray(aiAnswer.resolved_zone_ids) ? aiAnswer.resolved_zone_ids.join(",") : ""}
                      data-correlation-id={aiAnswer.correlation_id || aiCorrelationId}
                      className="rounded-xl bg-slate-50 border border-slate-200 p-3.5 text-xs space-y-2.5 whitespace-pre-wrap"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
                        <span>
                          Chế độ: <strong data-testid="ai-mode" className="font-mono">{aiAnswer.mode}</strong> · LLM:{" "}
                          <strong data-testid="ai-llm-status" className="font-mono">{aiAnswer.llm_status}</strong>
                          {aiAnswer.llm?.model ? ` (${aiAnswer.llm.model})` : ""}
                        </span>
                        <span className="font-mono text-[10px]">
                          Mã: {aiAnswer.correlation_id || aiCorrelationId}
                          {aiAnswer.timings_ms?.nest_total_ms != null ? ` · ${aiAnswer.timings_ms.nest_total_ms} ms` : ""}
                        </span>
                      </div>
                      {aiSampleDriftNote && (
                        <p data-testid="ai-sample-drift-note" className="rounded-lg bg-amber-50 border border-amber-200 px-2.5 py-1.5 text-[11px] text-amber-900">
                          {aiSampleDriftNote}
                        </p>
                      )}
                      {Array.isArray(aiAnswer.evidence?.devices) && aiAnswer.evidence.devices.length > 0 && (
                        <div
                          data-testid="ai-verified-evidence"
                          className="rounded-lg bg-white border border-emerald-200 p-2.5 space-y-1.5"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <p className="text-[11px] font-semibold text-emerald-900">
                              Bằng chứng số liệu đã xác thực ({aiAnswer.evidence.devices.length} thiết bị · {Number(aiAnswer.evidence.open_alerts_count || 0)} cảnh báo mở trong phạm vi)
                            </p>
                            <span
                              data-testid="ai-explanation-sample-time"
                              className="font-mono text-[10px] text-emerald-800 bg-emerald-50 border border-emerald-200 rounded px-1.5 py-0.5"
                            >
                              Mẫu lời giải thích:{" "}
                              {aiAnswer.evidence.devices
                                .map((ed: any) =>
                                  ed.event_time
                                    ? `${ed.display_label || ed.display_code} @ ${displayTime(ed.event_time)}`
                                    : `${ed.display_label || ed.display_code} @ chưa có mẫu`,
                                )
                                .join(" · ")}
                            </span>
                          </div>
                          <div className="overflow-x-auto">
                            <table
                              data-testid="ai-verified-evidence-table"
                              className="w-full text-left border-collapse text-[11px]"
                            >
                              <thead>
                                <tr className="border-b border-slate-200 text-slate-500">
                                  <th className="py-1 pr-2 font-semibold">Thiết bị</th>
                                  <th className="py-1 pr-2 font-semibold">Khu</th>
                                  <th className="py-1 pr-2 font-semibold">Số đo</th>
                                  <th className="py-1 pr-2 font-semibold">Đánh giá hồ sơ</th>
                                  <th className="py-1 font-semibold text-right">Thời điểm mẫu</th>
                                </tr>
                              </thead>
                              <tbody>
                                {aiAnswer.evidence.devices.map((ed: any, idx: number) => {
                                  const soil = ed.metrics?.soil_moisture_pct;
                                  const airH = ed.metrics?.air_humidity_pct;
                                  const airT = ed.metrics?.air_temperature_c;
                                  const soilT = ed.metrics?.soil_temperature_c;
                                  const rng = Array.isArray(ed.soil_range) && ed.soil_range.length === 2 ? ed.soil_range : null;
                                  const liveDev = devices.find(d => d.deviceId === ed.device_id);
                                  const liveAdvanced = Boolean(
                                    liveDev?.eventTime &&
                                      ed.event_time &&
                                      Date.parse(liveDev.eventTime) > Date.parse(ed.event_time),
                                  );
                                  const metricParts: string[] = [];
                                  if (typeof soil === "number") metricParts.push(`Ẩm đất ${soil}%`);
                                  if (typeof soilT === "number") metricParts.push(`Nhiệt đất ${soilT}°C`);
                                  if (typeof airH === "number") metricParts.push(`Ẩm KK ${airH}%`);
                                  if (typeof airT === "number") metricParts.push(`Nhiệt KK ${airT}°C`);
                                  let vLabel = ed.verdict_vi || (ed.crop_name ? ed.crop_name : "Chưa có hồ sơ cây");
                                  if (!ed.verdict_vi && typeof soil === "number" && rng) {
                                    vLabel =
                                      soil < rng[0]
                                        ? `Thấp hơn ngưỡng ${ed.crop_name || ""} (${rng[0]}–${rng[1]}%)`
                                        : soil > rng[1]
                                          ? `Cao hơn ngưỡng ${ed.crop_name || ""} (${rng[0]}–${rng[1]}%)`
                                          : `Trong khoảng ${ed.crop_name || ""} (${rng[0]}–${rng[1]}%)`;
                                  }
                                  return (
                                    <tr
                                      key={`${ed.device_id || idx}`}
                                      data-testid={`ai-evidence-dev-${ed.device_id || idx}`}
                                      data-zone-id={ed.zone_id || ""}
                                      data-event-time={ed.event_time || ""}
                                      data-live-advanced={liveAdvanced ? "true" : "false"}
                                      className="border-t border-slate-100 align-top"
                                    >
                                      <td className="py-1 pr-2 font-semibold text-slate-900">
                                        {ed.display_label || ed.display_code}
                                      </td>
                                      <td className="py-1 pr-2 text-slate-600">
                                        {ed.zone_name || "Chưa gán khu"}
                                        {ed.farm_name ? ` · ${ed.farm_name}` : ""}
                                      </td>
                                      <td className="py-1 pr-2 font-mono text-slate-800">
                                        {metricParts.length ? metricParts.join(", ") : "Chưa có mẫu"}
                                      </td>
                                      <td className="py-1 pr-2 text-slate-700">
                                        {vLabel}
                                        {ed.profile_version ? ` (v${ed.profile_version})` : ""}
                                      </td>
                                      <td className="py-1 font-mono text-[10px] text-slate-500 text-right">
                                        {ed.event_time ? displayTime(ed.event_time) : "chưa có mẫu"}
                                        {ed.is_stale ? " · DỮ LIỆU CŨ" : ""}
                                        {liveAdvanced && liveDev?.eventTime
                                          ? ` · Mới nhất: ${displayTime(liveDev.eventTime)}`
                                          : ""}
                                      </td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>
                        </div>
                      )}
                      <p data-testid="ai-answer-text" className="text-slate-800 leading-relaxed">{aiAnswer.answer_vi}</p>
                      {Array.isArray(aiAnswer.citations) && aiAnswer.citations.length > 0 && (
                        <div data-testid="ai-citations" className="pt-2 border-t border-slate-200 space-y-1">
                          <p className="font-semibold text-slate-700 flex items-center gap-1">
                            <FileText size={12} /> Trích dẫn tài liệu thuộc phạm vi của bạn:
                          </p>
                          {aiAnswer.citations.map((c: any) => (
                            <p key={c.src_id} className="text-[11px] text-slate-600">
                              [{c.src_id}] {c.title}
                            </p>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </section>
              </div>
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
