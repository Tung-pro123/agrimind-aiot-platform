"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  Activity,
  ArrowUpRight,
  Check,
  Code2,
  Copy,
  Cpu,
  KeyRound,
  PauseCircle,
  PlayCircle,
  Plus,
  Radio,
  RefreshCw,
  Send,
  Settings2,
  ShieldCheck,
  Sliders,
  Trash2,
  Wifi,
} from "lucide-react";
import Sidebar from "../components/Sidebar";
import Header from "../components/Header";
import { useAuth } from "../components/AuthProvider";
import MultiTenantOnboardingHub from "../components/MultiTenantOnboardingHub";
import { useApiResource } from "../hooks/useApiResource";
import { useWebSocket } from "../hooks/useWebSocket";
import { apiOrigin, displayTime, readApi, webSocketUrl } from "../lib/api";
import {
  buildSampleRawPayload,
  generateIntegrationSnippet,
  type SnippetLang,
} from "../lib/iotSnippets";
import type {
  IotDeviceRecord,
  IotDeviceType,
  IotOverviewResponse,
  IotProtocol,
} from "../lib/types";

interface MappingRow {
  source: string;
  target: string;
}

function mappingToRows(mapping: Record<string, string> | undefined): MappingRow[] {
  const entries = Object.entries(mapping || {});
  if (!entries.length) return [{ source: "moist", target: "soil_moisture" }];
  return entries.map(([source, target]) => ({ source, target }));
}

function rowsToMapping(rows: MappingRow[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const row of rows) {
    const s = row.source.trim();
    const t = row.target.trim();
    if (s && t) out[s] = t;
  }
  return out;
}

function sendJson<T>(path: string, method: "POST" | "PATCH" | "DELETE", body?: unknown): Promise<T> {
  return readApi<T>(path, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

export default function SettingsPage() {
  const { multiTenantMode } = useAuth();
  if (multiTenantMode) {
    return <MultiTenantOnboardingHub />;
  }
  return <LegacySingleTenantSettingsPage />;
}

function LegacySingleTenantSettingsPage() {
  const health = useApiResource<{ status: string; timestamp: number; kafka?: { consumer: boolean; producer: boolean } }>("/health");
  const overview = useApiResource<IotOverviewResponse>("/iot/devices");
  const connected = useWebSocket(event => {
    if (event.type === "IOT_DEVICE_INGESTED") {
      overview.refresh();
    }
  });

  const [urls, setUrls] = useState({ api: "http://localhost:8000", ws: "ws://localhost:8000/ws" });
  useEffect(() => setUrls({ api: apiOrigin(), ws: webSocketUrl() }), []);

  // Create form state
  const [deviceCode, setDeviceCode] = useState("");
  const [name, setName] = useState("");
  const [zone, setZone] = useState("Khu B - Nhà màng");
  const [deviceType, setDeviceType] = useState<IotDeviceType>("SOIL");
  const [protocol, setProtocol] = useState<IotProtocol>("HTTP_WEBHOOK");
  const [mappingRows, setMappingRows] = useState<MappingRow[]>([
    { source: "moist", target: "soil_moisture" },
    { source: "temp", target: "temperature" },
  ]);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // One-time revealed API key banner
  const [revealedKey, setRevealedKey] = useState<{
    deviceId: number;
    deviceCode: string;
    apiKey: string;
    reason: "created" | "rotated";
  } | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Selected device workbench
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [activeTab, setActiveTab] = useState<"snippets" | "tester" | "edit">("snippets");
  const [snippetLang, setSnippetLang] = useState<SnippetLang>("esp32");
  const [testJson, setTestJson] = useState("");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    message: string;
    mapped?: Record<string, any>;
    kafkaPublished?: boolean;
  } | null>(null);

  // Inline edit state for selected device
  const [editName, setEditName] = useState("");
  const [editZone, setEditZone] = useState("");
  const [editType, setEditType] = useState<IotDeviceType>("SOIL");
  const [editRows, setEditRows] = useState<MappingRow[]>([]);
  const [savingEdit, setSavingEdit] = useState(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  const devices = overview.data?.devices ?? [];
  const logs = overview.data?.logs ?? [];
  const canonicalMetrics = overview.data?.canonicalMetrics ?? [
    { key: "soil_moisture", label: "Độ ẩm đất", unit: "%" },
    { key: "temperature", label: "Nhiệt độ", unit: "°C" },
    { key: "humidity", label: "Độ ẩm không khí", unit: "%" },
    { key: "rainfall", label: "Cường độ mưa", unit: " mm/h" },
    { key: "wind_speed", label: "Tốc độ gió", unit: " m/s" },
    { key: "flow_rate", label: "Lưu lượng nước", unit: " L/phút" },
    { key: "power", label: "Công suất bơm", unit: " W" },
    { key: "ph", label: "Độ pH", unit: "" },
    { key: "level", label: "Mực nước bồn", unit: "%" },
    { key: "lux", label: "Độ rọi ánh sáng", unit: " lux" },
    { key: "status", label: "Trạng thái (ON/OFF)", unit: "" },
  ];

  // Auto-select first device when list loads
  useEffect(() => {
    if (!devices.length) {
      setSelectedId(null);
      return;
    }
    if (selectedId == null || !devices.some(d => d.id === selectedId)) {
      setSelectedId(devices[0].id);
    }
  }, [devices, selectedId]);

  const selectedDevice: IotDeviceRecord | null = useMemo(
    () => devices.find(d => d.id === selectedId) ?? null,
    [devices, selectedId],
  );

  // Sync tester JSON & inline edit fields when selected device changes
  useEffect(() => {
    if (!selectedDevice) return;
    const sample = buildSampleRawPayload(selectedDevice, overview.data?.presets);
    setTestJson(JSON.stringify(sample, null, 2));
    setTestResult(null);
    setEditName(selectedDevice.name);
    setEditZone(selectedDevice.zone);
    setEditType(selectedDevice.deviceType);
    setEditRows(mappingToRows(selectedDevice.fieldMapping));
  }, [selectedDevice?.id, selectedDevice?.updatedAt, overview.data?.presets]);

  const totalMessages = useMemo(
    () => devices.reduce((sum, item) => sum + (item.messageCount || 0), 0),
    [devices],
  );

  const activeDevicesCount = useMemo(
    () => devices.filter(d => d.active).length,
    [devices],
  );

  function copyText(text: string, tag: string) {
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      navigator.clipboard.writeText(text).catch(() => {});
    }
    setCopiedId(tag);
    setTimeout(() => setCopiedId(prev => (prev === tag ? null : prev)), 2000);
  }

  function applyPresetForType(nextType: IotDeviceType) {
    setDeviceType(nextType);
    const preset = overview.data?.presets?.[nextType];
    if (preset) {
      setMappingRows(mappingToRows(preset.mapping));
    }
  }

  function fillQuickDemo(kind: "soil" | "weather" | "pump") {
    if (kind === "soil") {
      setDeviceCode("ESP32_VUON_B");
      setName("Cảm biến đất nhà màng B");
      setZone("Khu B - Nhà màng 1");
      applyPresetForType("SOIL");
    } else if (kind === "weather") {
      setDeviceCode("WTH_VUON_C");
      setName("Trạm khí hậu khu C");
      setZone("Khu C - Vườn mở");
      applyPresetForType("WEATHER");
    } else {
      setDeviceCode("PUMP_VUON_B");
      setName("Máy bơm tưới nhỏ giọt B");
      setZone("Khu B - Trạm bơm");
      applyPresetForType("PUMP");
    }
  }

  async function handleCreateDevice(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);
    setActionNotice(null);
    setSubmitting(true);
    try {
      const res = await sendJson<{ device: IotDeviceRecord; apiKey: string }>("/iot/devices", "POST", {
        deviceCode,
        name,
        zone,
        deviceType,
        protocol,
        fieldMapping: rowsToMapping(mappingRows),
      });
      setRevealedKey({
        deviceId: res.device.id,
        deviceCode: res.device.deviceCode,
        apiKey: res.apiKey,
        reason: "created",
      });
      setSelectedId(res.device.id);
      setActiveTab("snippets");
      setDeviceCode("");
      setName("");
      overview.refresh();
    } catch (err: any) {
      setFormError(err?.message || "Không thể đăng ký thiết bị.");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleToggleActive(dev: IotDeviceRecord) {
    setActionNotice(null);
    try {
      await sendJson(`/iot/devices/${dev.id}`, "PATCH", { active: !dev.active });
      setActionNotice(
        !dev.active
          ? `Đã kích hoạt lại thiết bị ${dev.deviceCode}.`
          : `Đã tạm ngưng nhận dữ liệu cho ${dev.deviceCode}.`,
      );
      overview.refresh();
    } catch (err: any) {
      setActionNotice(err?.message || "Không cập nhật được trạng thái.");
    }
  }

  async function handleRotateKey(dev: IotDeviceRecord) {
    if (!window.confirm(`Xoay API Key cho ${dev.deviceCode}? Khóa cũ sẽ ngừng hoạt động ngay lập tức.`)) {
      return;
    }
    setActionNotice(null);
    try {
      const res = await sendJson<{ device: IotDeviceRecord; apiKey: string }>(
        `/iot/devices/${dev.id}/rotate-key`,
        "POST",
      );
      setRevealedKey({
        deviceId: res.device.id,
        deviceCode: res.device.deviceCode,
        apiKey: res.apiKey,
        reason: "rotated",
      });
      overview.refresh();
    } catch (err: any) {
      setActionNotice(err?.message || "Không thể xoay API Key.");
    }
  }

  async function handleDeleteDevice(dev: IotDeviceRecord) {
    if (!window.confirm(`Xóa thiết bị ${dev.deviceCode} (${dev.name}) khỏi cổng tích hợp?`)) {
      return;
    }
    setActionNotice(null);
    try {
      await sendJson(`/iot/devices/${dev.id}`, "DELETE");
      if (revealedKey?.deviceId === dev.id) setRevealedKey(null);
      setActionNotice(`Đã xóa thiết bị ${dev.deviceCode}.`);
      overview.refresh();
    } catch (err: any) {
      setActionNotice(err?.message || "Không thể xóa thiết bị.");
    }
  }

  async function handleSendTestPayload() {
    if (!selectedDevice) return;
    setTestResult(null);
    let parsed: Record<string, any>;
    try {
      parsed = JSON.parse(testJson);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Payload phải là JSON object.");
      }
    } catch (err: any) {
      setTestResult({ ok: false, message: `JSON không hợp lệ: ${err?.message || "kiểm tra dấu ngoặc"}` });
      return;
    }

    setTesting(true);
    try {
      const res = await sendJson<{
        accepted: boolean;
        kafka_published: boolean;
        mapped: Record<string, any>;
      }>(`/iot/devices/${selectedDevice.id}/test`, "POST", { payload: parsed });
      setTestResult({
        ok: true,
        message: res.kafka_published
          ? "Đã nhận gói tin, ánh xạ chuẩn và phát vào Kafka topic_raw thành công!"
          : "Đã nhận gói tin và cập nhật trực tiếp qua WebSocket (Kafka tạm gián đoạn).",
        mapped: res.mapped,
        kafkaPublished: res.kafka_published,
      });
      overview.refresh();
    } catch (err: any) {
      setTestResult({ ok: false, message: err?.message || "Gửi thử thất bại." });
    } finally {
      setTesting(false);
    }
  }

  async function handleSaveEdit(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedDevice) return;
    setSavingEdit(true);
    setActionNotice(null);
    try {
      await sendJson(`/iot/devices/${selectedDevice.id}`, "PATCH", {
        name: editName,
        zone: editZone,
        deviceType: editType,
        fieldMapping: rowsToMapping(editRows),
      });
      setActionNotice(`Đã cập nhật cấu hình & ánh xạ trường cho ${selectedDevice.deviceCode}.`);
      overview.refresh();
    } catch (err: any) {
      setActionNotice(err?.message || "Lưu cấu hình thất bại.");
    } finally {
      setSavingEdit(false);
    }
  }

  const currentSnippet = useMemo(() => {
    if (!selectedDevice) return "";
    const sample = buildSampleRawPayload(selectedDevice, overview.data?.presets);
    return generateIntegrationSnippet(snippetLang, selectedDevice, {
      apiBaseUrl: urls.api,
      mqttInfo: overview.data?.mqttInfo,
      revealedApiKey:
        revealedKey && revealedKey.deviceId === selectedDevice.id ? revealedKey.apiKey : null,
      samplePayload: sample,
    });
  }, [selectedDevice, snippetLang, urls.api, overview.data, revealedKey]);

  return (
    <div className="min-h-screen bg-[#F6F8F7]">
      <Sidebar activePage="Settings" />
      <div className="md:ml-64">
        <Header title="Kết nối IoT & Tích hợp phần cứng" connected={connected} />
        <main className="p-5 md:p-7 space-y-6">
          {/* Hero Banner */}
          <section className="auth-hero-panel rounded-2xl p-6 md:p-7 text-white shadow-sm">
            <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-5">
              <div className="space-y-2 max-w-2xl">
                <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/20 border border-emerald-400/30 px-3 py-1 text-xs font-semibold text-emerald-200">
                  <Cpu size={13} /> BYO-IoT Integration Hub · Tự phục vụ
                </span>
                <h1 className="text-2xl md:text-[26px] font-bold tracking-tight text-white">
                  Cổng kết nối thiết bị IoT thực tế của nông trại
                </h1>
                <p className="text-sm text-emerald-100/90 leading-relaxed">
                  Đăng ký cảm biến ESP32, Raspberry Pi, Gateway LoRaWAN hoặc PLC hiện có, cấp{" "}
                  <strong className="text-white">Device API Key</strong>, ánh xạ trường JSON tùy ý và đẩy thẳng vào{" "}
                  <span className="font-mono text-emerald-200">Redpanda Kafka</span> để hiển thị tức thì trên Dashboard,
                  Biểu đồ lịch sử, Stream Engine &amp; Multi-Agent AI.
                </p>
              </div>
              <div className="grid grid-cols-3 gap-2.5 shrink-0">
                <div className="rounded-xl bg-white/10 border border-white/15 px-3.5 py-3 text-center">
                  <p className="text-[11px] text-emerald-200">Thiết bị tự nối</p>
                  <p className="mt-1 text-xl font-bold font-mono text-white">{devices.length}</p>
                  <p className="text-[10px] text-emerald-200/80">{activeDevicesCount} đang bật</p>
                </div>
                <div className="rounded-xl bg-white/10 border border-white/15 px-3.5 py-3 text-center">
                  <p className="text-[11px] text-emerald-200">Bản tin nhận</p>
                  <p className="mt-1 text-xl font-bold font-mono text-white">
                    {totalMessages.toLocaleString("vi-VN")}
                  </p>
                  <p className="text-[10px] text-emerald-200/80">qua Webhook</p>
                </div>
                <div className="rounded-xl bg-white/10 border border-white/15 px-3.5 py-3 text-center">
                  <p className="text-[11px] text-emerald-200">Hạ tầng</p>
                  <p className="mt-1 text-sm font-bold font-mono text-emerald-300">
                    {health.data?.status === "OK" ? "READY" : health.data?.status ?? "..."}
                  </p>
                  <p className="text-[10px] text-emerald-200/80">{connected ? "WS Live" : "WS Off"}</p>
                </div>
              </div>
            </div>
          </section>

          {/* One-time API Key Reveal Banner */}
          {revealedKey && (
            <section
              role="alert"
              className="rounded-2xl border-2 border-amber-300 bg-amber-50 p-5 shadow-sm space-y-3"
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex items-start gap-3">
                  <span className="h-10 w-10 rounded-xl bg-amber-100 text-amber-800 flex items-center justify-center shrink-0">
                    <KeyRound size={20} />
                  </span>
                  <div>
                    <h2 className="text-sm font-bold text-amber-950">
                      {revealedKey.reason === "created"
                        ? `Đã cấp API Key cho thiết bị ${revealedKey.deviceCode}`
                        : `Đã xoay API Key mới cho thiết bị ${revealedKey.deviceCode}`}
                    </h2>
                    <p className="text-xs text-amber-900 mt-0.5">
                      Khóa bí mật chỉ hiển thị <strong>duy nhất 1 lần</strong> (hệ thống chỉ lưu mã băm SHA-256). Hãy sao
                      chép ngay vào firmware ESP32 hoặc script gateway của bạn.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setRevealedKey(null)}
                  className="text-xs font-semibold text-amber-800 hover:underline"
                >
                  Đã lưu, ẩn đi
                </button>
              </div>
              <div className="flex flex-wrap items-center gap-2 rounded-xl bg-white border border-amber-200 px-3.5 py-2.5">
                <code className="text-xs md:text-sm font-mono font-semibold text-slate-900 break-all flex-1">
                  {revealedKey.apiKey}
                </code>
                <button
                  type="button"
                  onClick={() => copyText(revealedKey.apiKey, "revealed-key")}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white px-3 py-1.5 text-xs font-semibold"
                >
                  {copiedId === "revealed-key" ? <Check size={14} /> : <Copy size={14} />}
                  {copiedId === "revealed-key" ? "Đã sao chép" : "Sao chép Key"}
                </button>
              </div>
            </section>
          )}

          {actionNotice && (
            <div
              role="status"
              className="rounded-xl bg-emerald-50 border border-emerald-200 px-4 py-3 text-sm text-emerald-900 flex items-center justify-between"
            >
              <span>{actionNotice}</span>
              <button
                type="button"
                onClick={() => setActionNotice(null)}
                className="text-xs font-semibold text-emerald-700 hover:underline"
              >
                Đóng
              </button>
            </div>
          )}

          {/* Main 2-column Workspace */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            {/* LEFT: Register Device + System Connection Info */}
            <div className="lg:col-span-5 space-y-5">
              <section className="clean-card p-5 space-y-4">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
                      <Plus size={18} className="text-emerald-700" />
                      Đăng ký thiết bị IoT mới
                    </h2>
                    <p className="text-xs text-slate-500 mt-0.5">
                      Tạo mã định danh, cấp khóa bảo mật và thiết lập ánh xạ trường JSON.
                    </p>
                  </div>
                </div>

                {/* Quick sample templates */}
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] font-semibold text-slate-500">Điền nhanh mẫu:</span>
                  <button
                    type="button"
                    onClick={() => fillQuickDemo("soil")}
                    className="rounded-full border border-slate-200 bg-slate-50 hover:border-emerald-300 hover:bg-emerald-50 px-2.5 py-1 text-[11px] font-semibold text-slate-700"
                  >
                    ESP32 Đất
                  </button>
                  <button
                    type="button"
                    onClick={() => fillQuickDemo("weather")}
                    className="rounded-full border border-slate-200 bg-slate-50 hover:border-emerald-300 hover:bg-emerald-50 px-2.5 py-1 text-[11px] font-semibold text-slate-700"
                  >
                    Trạm thời tiết
                  </button>
                  <button
                    type="button"
                    onClick={() => fillQuickDemo("pump")}
                    className="rounded-full border border-slate-200 bg-slate-50 hover:border-emerald-300 hover:bg-emerald-50 px-2.5 py-1 text-[11px] font-semibold text-slate-700"
                  >
                    Bơm tưới
                  </button>
                </div>

                <form onSubmit={handleCreateDevice} className="space-y-3.5">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Mã thiết bị (Device Code) *
                      </label>
                      <input
                        type="text"
                        required
                        value={deviceCode}
                        onChange={e => setDeviceCode(e.target.value.toUpperCase().replace(/\s+/g, "_"))}
                        placeholder="VD: ESP32_VUON_B"
                        className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm font-mono text-slate-900 focus:border-emerald-600 focus:outline-none"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">Khu vực canh tác</label>
                      <input
                        type="text"
                        value={zone}
                        onChange={e => setZone(e.target.value)}
                        placeholder="VD: Khu B - Nhà màng 1"
                        className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-emerald-600 focus:outline-none"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">Tên hiển thị *</label>
                    <input
                      type="text"
                      required
                      value={name}
                      onChange={e => setName(e.target.value)}
                      placeholder="VD: Cảm biến độ ẩm đất nhà màng B"
                      className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-emerald-600 focus:outline-none"
                    />
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">Loại cảm biến</label>
                      <select
                        value={deviceType}
                        onChange={e => applyPresetForType(e.target.value as IotDeviceType)}
                        className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-emerald-600 focus:outline-none"
                      >
                        {(overview.data?.deviceTypes ?? [
                          { code: "SOIL", label: "Cảm biến đất" },
                          { code: "WEATHER", label: "Trạm thời tiết" },
                          { code: "PUMP", label: "Máy bơm / Van tưới" },
                          { code: "PH", label: "Cảm biến pH / EC" },
                          { code: "TANK", label: "Bồn chứa nước" },
                          { code: "SUN", label: "Cảm biến ánh sáng" },
                          { code: "CUSTOM", label: "Cảm biến tùy chỉnh" },
                        ]).map(t => (
                          <option key={t.code} value={t.code}>
                            {t.label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">Giao thức tích hợp</label>
                      <select
                        value={protocol}
                        onChange={e => setProtocol(e.target.value as IotProtocol)}
                        className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-emerald-600 focus:outline-none"
                      >
                        <option value="HTTP_WEBHOOK">HTTP Webhook</option>
                        <option value="MQTT">MQTT Broker</option>
                      </select>
                    </div>
                  </div>

                  {/* Field Mapping Editor */}
                  <div className="rounded-xl bg-slate-50 border border-slate-200/80 p-3.5 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
                        <Sliders size={14} className="text-emerald-700" />
                        Ánh xạ trường JSON (Field Mapper)
                      </span>
                      <button
                        type="button"
                        onClick={() => setMappingRows(rows => [...rows, { source: "", target: "soil_moisture" }])}
                        className="text-[11px] font-semibold text-emerald-700 hover:underline inline-flex items-center gap-1"
                      >
                        <Plus size={12} /> Thêm trường
                      </button>
                    </div>
                    <p className="text-[11px] text-slate-500">
                      Chuyển tên khóa phần cứng (vd <code className="font-mono text-slate-700">moist</code>) sang chuẩn
                      AgriMind (<code className="font-mono text-slate-700">soil_moisture</code>). Hỗ trợ cả khóa lồng dấu
                      chấm (vd <code className="font-mono text-slate-700">sensor.t</code>).
                    </p>
                    <div className="space-y-2">
                      {mappingRows.map((row, idx) => (
                        <div key={idx} className="flex items-center gap-2">
                          <input
                            type="text"
                            value={row.source}
                            onChange={e =>
                              setMappingRows(rows =>
                                rows.map((r, i) => (i === idx ? { ...r, source: e.target.value } : r)),
                              )
                            }
                            placeholder="Khóa gốc (vd: moist)"
                            className="w-5/12 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-mono text-slate-900"
                          />
                          <span className="text-slate-400 text-xs font-bold">→</span>
                          <select
                            value={row.target}
                            onChange={e =>
                              setMappingRows(rows =>
                                rows.map((r, i) => (i === idx ? { ...r, target: e.target.value } : r)),
                              )
                            }
                            className="flex-1 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs text-slate-900"
                          >
                            {canonicalMetrics.map(m => (
                              <option key={m.key} value={m.key}>
                                {m.key} ({m.label})
                              </option>
                            ))}
                          </select>
                          {mappingRows.length > 1 && (
                            <button
                              type="button"
                              onClick={() => setMappingRows(rows => rows.filter((_, i) => i !== idx))}
                              className="p-1.5 text-slate-400 hover:text-red-600"
                              aria-label="Xóa dòng ánh xạ"
                            >
                              <Trash2 size={14} />
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>

                  {formError && (
                    <p role="alert" className="rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">
                      {formError}
                    </p>
                  )}

                  <button
                    type="submit"
                    disabled={submitting}
                    className="w-full rounded-xl bg-emerald-700 hover:bg-emerald-800 disabled:opacity-60 text-white py-2.5 px-4 text-sm font-semibold shadow-sm transition-colors flex items-center justify-center gap-2"
                  >
                    <ShieldCheck size={16} />
                    {submitting ? "Đang khởi tạo thiết bị..." : "Đăng ký thiết bị & cấp API Key"}
                  </button>
                </form>
              </section>

              {/* System Endpoint & Health Card */}
              <section className="clean-card p-5 space-y-3.5">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                    <Wifi size={16} className="text-emerald-700" />
                    Thông số kết nối hạ tầng
                  </h2>
                  <button
                    type="button"
                    onClick={() => {
                      health.refresh();
                      overview.refresh();
                    }}
                    className="inline-flex items-center gap-1 rounded-lg border border-emerald-700/30 bg-emerald-50 px-2.5 py-1 text-xs font-semibold text-emerald-800 hover:bg-emerald-100"
                  >
                    <RefreshCw size={12} /> Kiểm tra lại
                  </button>
                </div>

                <dl className="text-xs space-y-2.5">
                  <div className="rounded-lg bg-slate-50 p-2.5 border border-slate-100">
                    <dt className="font-semibold text-slate-700">HTTP Webhook Ingest (POST)</dt>
                    <dd className="mt-0.5 flex items-center justify-between gap-2">
                      <code className="font-mono text-emerald-800 break-all">
                        {urls.api}/api/v1/iot/ingest
                      </code>
                      <button
                        type="button"
                        onClick={() => copyText(`${urls.api}/api/v1/iot/ingest`, "webhook-url")}
                        className="shrink-0 text-slate-500 hover:text-emerald-700"
                        title="Sao chép Endpoint"
                      >
                        {copiedId === "webhook-url" ? <Check size={14} /> : <Copy size={14} />}
                      </button>
                    </dd>
                  </div>
                  <div className="rounded-lg bg-slate-50 p-2.5 border border-slate-100">
                    <dt className="font-semibold text-slate-700">MQTT Broker &amp; Topic</dt>
                    <dd className="mt-0.5 font-mono text-slate-600 break-all">
                      {overview.data?.mqttInfo
                        ? `${overview.data.mqttInfo.brokerHost}:${overview.data.mqttInfo.brokerPort} · ${overview.data.mqttInfo.topic}`
                        : "localhost:1883 · hackathon/smurf/test/telemetry"}
                    </dd>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div className="rounded-lg bg-slate-50 p-2.5 border border-slate-100">
                      <dt className="font-semibold text-slate-700">REST API</dt>
                      <dd role="status" className="mt-0.5 text-slate-600">
                        {health.error
                          ? `Lỗi: ${health.error}`
                          : health.data
                          ? `${health.data.status} · ${displayTime(health.data.timestamp)}`
                          : "Đang kiểm tra…"}
                      </dd>
                    </div>
                    <div className="rounded-lg bg-slate-50 p-2.5 border border-slate-100">
                      <dt className="font-semibold text-slate-700">WebSocket</dt>
                      <dd className="mt-0.5 font-mono text-slate-600 truncate" title={urls.ws}>
                        {connected ? "Đang kết nối" : "Mất kết nối"}
                      </dd>
                    </div>
                  </div>
                </dl>
              </section>
            </div>

            {/* RIGHT: Registered Devices & Interactive Workbench */}
            <div className="lg:col-span-7 space-y-5">
              {/* Device List */}
              <section className="clean-card p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
                      <Radio size={18} className="text-emerald-700" />
                      Thiết bị IoT đã đăng ký
                      <span className="rounded-full bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-xs font-mono font-semibold text-emerald-800">
                        {devices.length}
                      </span>
                    </h2>
                    <p className="text-xs text-slate-500 mt-0.5">
                      Chọn 1 thiết bị để lấy mã nguồn ESP32/Python/cURL hoặc gửi thử gói tin thực tế.
                    </p>
                  </div>
                  <Link
                    href="/live-sensors"
                    className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700 hover:underline"
                  >
                    Mở trang Cảm biến <ArrowUpRight size={14} />
                  </Link>
                </div>

                {overview.error && (
                  <p className="rounded-lg bg-amber-50 border border-amber-200 p-3 text-xs text-amber-900">
                    Không tải được danh sách thiết bị: {overview.error}
                  </p>
                )}

                {!devices.length ? (
                  <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50/70 p-6 text-center space-y-2.5">
                    <Cpu size={28} className="mx-auto text-slate-400" />
                    <h3 className="text-sm font-bold text-slate-800">
                      Chưa có thiết bị IoT tùy chỉnh nào được kết nối
                    </h3>
                    <p className="text-xs text-slate-500 max-w-md mx-auto">
                      Hiện hệ thống đang chạy 6 thiết bị mô phỏng mặc định (Khu A). Hãy đăng ký thiết bị đầu tiên ở khung
                      bên trái (hoặc bấm nút <strong>Điền nhanh mẫu</strong>) để nhận API Key và đẩy dữ liệu thật ngay!
                    </p>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {devices.map(dev => {
                      const isSelected = dev.id === selectedId;
                      const isFresh = dev.lastSeenAt != null && Date.now() - dev.lastSeenAt < 120_000;
                      return (
                        <article
                          key={dev.id}
                          onClick={() => setSelectedId(dev.id)}
                          className={`rounded-xl border p-3.5 cursor-pointer transition-all space-y-2.5 ${
                            isSelected
                              ? "border-emerald-600 bg-emerald-50/35 ring-2 ring-emerald-500/20"
                              : "border-slate-200 bg-white hover:border-emerald-300"
                          }`}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <h3 className="text-sm font-bold text-slate-900 truncate">{dev.name}</h3>
                              <p className="text-[11px] font-mono text-slate-500 truncate">
                                {dev.deviceCode} · {dev.zone}
                              </p>
                            </div>
                            <span
                              className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
                                !dev.active
                                  ? "bg-slate-100 border-slate-200 text-slate-600"
                                  : isFresh
                                  ? "bg-emerald-50 border-emerald-200 text-emerald-800"
                                  : "bg-amber-50 border-amber-200 text-amber-800"
                              }`}
                            >
                              {!dev.active ? "Tạm ngưng" : isFresh ? "Online" : "Chờ tín hiệu"}
                            </span>
                          </div>

                          <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-600">
                            <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-slate-700">
                              {dev.keyPrefix}••••
                            </span>
                            <span className="rounded bg-indigo-50 px-1.5 py-0.5 font-semibold text-indigo-700">
                              {dev.deviceType}
                            </span>
                            <span className="font-mono text-slate-500">
                              {dev.messageCount} gói
                            </span>
                          </div>

                          <div
                            className="pt-2 border-t border-slate-100 flex items-center justify-between gap-2"
                            onClick={e => e.stopPropagation()}
                          >
                            <span className="text-[10px] font-mono text-slate-400">
                              {dev.lastSeenAt ? displayTime(dev.lastSeenAt) : "Chưa gửi dữ liệu"}
                            </span>
                            <div className="flex items-center gap-1">
                              <Link
                                href={`/live-sensors?device=${encodeURIComponent(dev.deviceCode)}`}
                                className="p-1.5 rounded-lg text-emerald-700 hover:bg-emerald-50"
                                title="Xem cảm biến trực tiếp"
                              >
                                <ArrowUpRight size={14} />
                              </Link>
                              <button
                                type="button"
                                onClick={() => handleToggleActive(dev)}
                                className="p-1.5 rounded-lg text-slate-600 hover:bg-slate-100"
                                title={dev.active ? "Tạm ngưng" : "Kích hoạt lại"}
                              >
                                {dev.active ? <PauseCircle size={14} /> : <PlayCircle size={14} />}
                              </button>
                              <button
                                type="button"
                                onClick={() => handleRotateKey(dev)}
                                className="p-1.5 rounded-lg text-amber-700 hover:bg-amber-50"
                                title="Xoay API Key mới"
                              >
                                <KeyRound size={14} />
                              </button>
                              <button
                                type="button"
                                onClick={() => handleDeleteDevice(dev)}
                                className="p-1.5 rounded-lg text-red-600 hover:bg-red-50"
                                title="Xóa thiết bị"
                              >
                                <Trash2 size={14} />
                              </button>
                            </div>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                )}
              </section>

              {/* Selected Device Workbench: Code Snippets / Live Tester / Edit Mapping */}
              {selectedDevice && (
                <section className="clean-card p-5 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-3.5">
                    <div>
                      <p className="text-[11px] font-semibold uppercase tracking-wider text-emerald-700">
                        Bảng cấu hình &amp; kiểm thử nhanh
                      </p>
                      <h2 className="text-base font-bold text-slate-900">
                        {selectedDevice.name}{" "}
                        <span className="font-mono text-sm font-normal text-slate-500">
                          ({selectedDevice.deviceCode})
                        </span>
                      </h2>
                    </div>

                    <div className="flex items-center gap-1 rounded-xl bg-slate-100 p-1">
                      <button
                        type="button"
                        onClick={() => setActiveTab("snippets")}
                        className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-all ${
                          activeTab === "snippets"
                            ? "bg-white text-emerald-800 shadow-sm"
                            : "text-slate-600 hover:text-slate-900"
                        }`}
                      >
                        <Code2 size={14} /> Mã tích hợp
                      </button>
                      <button
                        type="button"
                        onClick={() => setActiveTab("tester")}
                        className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-all ${
                          activeTab === "tester"
                            ? "bg-white text-emerald-800 shadow-sm"
                            : "text-slate-600 hover:text-slate-900"
                        }`}
                      >
                        <Send size={14} /> Bắn thử gói tin
                      </button>
                      <button
                        type="button"
                        onClick={() => setActiveTab("edit")}
                        className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-all ${
                          activeTab === "edit"
                            ? "bg-white text-emerald-800 shadow-sm"
                            : "text-slate-600 hover:text-slate-900"
                        }`}
                      >
                        <Settings2 size={14} /> Chỉnh ánh xạ
                      </button>
                    </div>
                  </div>

                  {/* TAB 1: CODE SNIPPETS */}
                  {activeTab === "snippets" && (
                    <div className="space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {(
                            [
                              ["esp32", "ESP32 (Arduino C++)"],
                              ["python", "Python / Raspberry Pi"],
                              ["curl", "cURL (Terminal)"],
                              ["mqtt", "MQTT Broker"],
                            ] as [SnippetLang, string][]
                          ).map(([key, label]) => (
                            <button
                              key={key}
                              type="button"
                              onClick={() => setSnippetLang(key)}
                              className={`rounded-lg px-2.5 py-1.5 text-xs font-semibold border transition-colors ${
                                snippetLang === key
                                  ? "bg-emerald-700 text-white border-emerald-700"
                                  : "bg-white text-slate-600 border-slate-200 hover:border-emerald-300"
                              }`}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                        <button
                          type="button"
                          onClick={() => copyText(currentSnippet, "snippet")}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 hover:bg-emerald-50 hover:border-emerald-300 px-3 py-1.5 text-xs font-semibold text-slate-700"
                        >
                          {copiedId === "snippet" ? <Check size={14} className="text-emerald-700" /> : <Copy size={14} />}
                          {copiedId === "snippet" ? "Đã sao chép" : "Sao chép mã"}
                        </button>
                      </div>

                      <pre className="rounded-xl bg-slate-900 text-emerald-100 p-4 text-xs font-mono overflow-x-auto leading-relaxed">
                        <code>{currentSnippet}</code>
                      </pre>

                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
                        <span>
                          Ánh xạ hiện tại:{" "}
                          <code className="font-mono text-slate-700">
                            {Object.entries(selectedDevice.fieldMapping || {})
                              .map(([k, v]) => `${k} → ${v}`)
                              .join(", ") || "Giữ nguyên trường chuẩn"}
                          </code>
                        </span>
                        <button
                          type="button"
                          onClick={() => setActiveTab("tester")}
                          className="font-semibold text-emerald-700 hover:underline"
                        >
                          Chuyển sang Bắn thử gói tin →
                        </button>
                      </div>
                    </div>
                  )}

                  {/* TAB 2: LIVE INGEST TESTER */}
                  {activeTab === "tester" && (
                    <div className="space-y-3.5">
                      <p className="text-xs text-slate-600">
                        Gửi trực tiếp 1 gói tin JSON thô (giống hệt ESP32 thật gửi lên) để kiểm tra quá trình{" "}
                        <strong>Ánh xạ trường → Kafka topic_raw → Database Saver → Biểu đồ Live</strong> mà không cần
                        gõ lại API Key.
                      </p>
                      <div>
                        <label className="block text-xs font-semibold text-slate-700 mb-1">
                          Payload JSON thô từ cảm biến ({selectedDevice.deviceCode})
                        </label>
                        <textarea
                          rows={5}
                          value={testJson}
                          onChange={e => setTestJson(e.target.value)}
                          className="w-full rounded-xl border border-slate-200 bg-slate-900 text-emerald-100 p-3.5 text-xs font-mono focus:border-emerald-500 focus:outline-none"
                        />
                      </div>
                      <div className="flex flex-wrap items-center gap-3">
                        <button
                          type="button"
                          disabled={testing}
                          onClick={handleSendTestPayload}
                          className="inline-flex items-center gap-2 rounded-xl bg-emerald-700 hover:bg-emerald-800 disabled:opacity-60 text-white px-4 py-2 text-xs font-semibold shadow-sm"
                        >
                          <Send size={14} />
                          {testing ? "Đang đẩy vào Kafka..." : "Gửi gói tin thật vào hệ thống"}
                        </button>
                        <Link
                          href={`/live-sensors?device=${encodeURIComponent(selectedDevice.deviceCode)}`}
                          className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700 hover:underline"
                        >
                          Xem trực tiếp trên trang Cảm biến <ArrowUpRight size={14} />
                        </Link>
                      </div>

                      {testResult && (
                        <div
                          className={`rounded-xl border p-3.5 text-xs space-y-2 ${
                            testResult.ok
                              ? "bg-emerald-50 border-emerald-200 text-emerald-900"
                              : "bg-red-50 border-red-200 text-red-800"
                          }`}
                        >
                          <p className="font-semibold">{testResult.message}</p>
                          {testResult.mapped && (
                            <div>
                              <p className="text-[11px] font-semibold text-emerald-800 mb-1">
                                Dữ liệu sau khi AgriMind chuẩn hóa &amp; đẩy lên Kafka:
                              </p>
                              <pre className="rounded-lg bg-white border border-emerald-200 p-2.5 text-[11px] font-mono text-slate-800 overflow-x-auto">
                                {JSON.stringify(testResult.mapped, null, 2)}
                              </pre>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {/* TAB 3: EDIT CONFIG & MAPPING */}
                  {activeTab === "edit" && (
                    <form onSubmit={handleSaveEdit} className="space-y-3.5">
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                        <div>
                          <label className="block text-xs font-semibold text-slate-700 mb-1">Tên hiển thị</label>
                          <input
                            type="text"
                            required
                            value={editName}
                            onChange={e => setEditName(e.target.value)}
                            className="w-full rounded-xl border border-slate-200 px-3 py-2 text-xs text-slate-900"
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-semibold text-slate-700 mb-1">Khu vực</label>
                          <input
                            type="text"
                            value={editZone}
                            onChange={e => setEditZone(e.target.value)}
                            className="w-full rounded-xl border border-slate-200 px-3 py-2 text-xs text-slate-900"
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-semibold text-slate-700 mb-1">Loại cảm biến</label>
                          <select
                            value={editType}
                            onChange={e => setEditType(e.target.value as IotDeviceType)}
                            className="w-full rounded-xl border border-slate-200 px-3 py-2 text-xs text-slate-900"
                          >
                            {(overview.data?.deviceTypes ?? []).map(t => (
                              <option key={t.code} value={t.code}>
                                {t.label}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>

                      <div className="rounded-xl bg-slate-50 border border-slate-200/80 p-3.5 space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-bold text-slate-800">Bảng ánh xạ trường JSON</span>
                          <button
                            type="button"
                            onClick={() => setEditRows(rows => [...rows, { source: "", target: "soil_moisture" }])}
                            className="text-[11px] font-semibold text-emerald-700 hover:underline inline-flex items-center gap-1"
                          >
                            <Plus size={12} /> Thêm dòng
                          </button>
                        </div>
                        {editRows.map((row, idx) => (
                          <div key={idx} className="flex items-center gap-2">
                            <input
                              type="text"
                              value={row.source}
                              onChange={e =>
                                setEditRows(rows =>
                                  rows.map((r, i) => (i === idx ? { ...r, source: e.target.value } : r)),
                                )
                              }
                              placeholder="Khóa gốc"
                              className="w-5/12 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-mono"
                            />
                            <span className="text-slate-400 text-xs">→</span>
                            <select
                              value={row.target}
                              onChange={e =>
                                setEditRows(rows =>
                                  rows.map((r, i) => (i === idx ? { ...r, target: e.target.value } : r)),
                                )
                              }
                              className="flex-1 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs"
                            >
                              {canonicalMetrics.map(m => (
                                <option key={m.key} value={m.key}>
                                  {m.key} ({m.label})
                                </option>
                              ))}
                            </select>
                            <button
                              type="button"
                              onClick={() => setEditRows(rows => rows.filter((_, i) => i !== idx))}
                              className="p-1 text-slate-400 hover:text-red-600"
                            >
                              <Trash2 size={14} />
                            </button>
                          </div>
                        ))}
                      </div>

                      <button
                        type="submit"
                        disabled={savingEdit}
                        className="rounded-xl bg-emerald-700 hover:bg-emerald-800 disabled:opacity-60 text-white px-4 py-2 text-xs font-semibold"
                      >
                        {savingEdit ? "Đang lưu..." : "Lưu thay đổi thiết bị"}
                      </button>
                    </form>
                  )}
                </section>
              )}
            </div>
          </div>

          {/* Live Ingest Logs Table */}
          <section className="clean-card p-5 space-y-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
                  <Activity size={18} className="text-emerald-700" />
                  Nhật ký gói tin IoT nhận gần đây (Raw → Chuẩn hóa)
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Tự động cập nhật theo thời gian thực khi phần cứng hoặc trình bắn thử gửi dữ liệu vào Webhook.
                </p>
              </div>
              <button
                type="button"
                onClick={overview.refresh}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:border-emerald-300"
              >
                <RefreshCw size={13} /> Làm mới
              </button>
            </div>

            {!logs.length ? (
              <p className="text-xs text-slate-500 py-4 text-center">
                Chưa có gói tin nào từ thiết bị tùy chỉnh. Hãy đăng ký thiết bị và bấm <strong>Bắn thử gói tin</strong>{" "}
                hoặc gửi qua <code className="font-mono">cURL / ESP32</code>.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-500">
                      <th className="py-2 pr-3 font-semibold">Thời gian</th>
                      <th className="py-2 pr-3 font-semibold">Thiết bị</th>
                      <th className="py-2 pr-3 font-semibold">Nguồn</th>
                      <th className="py-2 pr-3 font-semibold">Payload gốc (Raw)</th>
                      <th className="py-2 pr-3 font-semibold">Sau ánh xạ (AgriMind)</th>
                      <th className="py-2 font-semibold">Kafka</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {logs.slice(0, 15).map(log => {
                      const cleanMapped: Record<string, unknown> = {};
                      for (const [k, v] of Object.entries(log.mappedPayload || {})) {
                        if (
                          ![
                            "device_id",
                            "device_code",
                            "station_id",
                            "name",
                            "zone",
                            "device_type",
                            "source",
                            "protocol",
                            "timestamp",
                            "event_time",
                          ].includes(k)
                        ) {
                          cleanMapped[k] = v;
                        }
                      }
                      return (
                        <tr key={log.id} className="hover:bg-slate-50/70">
                          <td className="py-2.5 pr-3 font-mono text-slate-500 whitespace-nowrap">
                            {displayTime(log.createdAt)}
                          </td>
                          <td className="py-2.5 pr-3 font-mono font-semibold text-slate-900 whitespace-nowrap">
                            {log.deviceCode}
                          </td>
                          <td className="py-2.5 pr-3 whitespace-nowrap">
                            <span
                              className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                                log.source === "HTTP_WEBHOOK"
                                  ? "bg-indigo-50 text-indigo-700"
                                  : "bg-slate-100 text-slate-700"
                              }`}
                            >
                              {log.source === "HTTP_WEBHOOK" ? "Webhook" : "Web Tester"}
                            </span>
                          </td>
                          <td className="py-2.5 pr-3 font-mono text-[11px] text-slate-600 max-w-xs truncate">
                            {JSON.stringify(log.rawPayload)}
                          </td>
                          <td className="py-2.5 pr-3 font-mono text-[11px] text-emerald-800 max-w-xs truncate">
                            {JSON.stringify(cleanMapped)}
                          </td>
                          <td className="py-2.5 whitespace-nowrap">
                            <span
                              className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                                log.kafkaPublished
                                  ? "bg-emerald-50 text-emerald-800"
                                  : "bg-amber-50 text-amber-800"
                              }`}
                            >
                              {log.kafkaPublished ? "topic_raw ✓" : "WS Fallback"}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </main>
      </div>
    </div>
  );
}
