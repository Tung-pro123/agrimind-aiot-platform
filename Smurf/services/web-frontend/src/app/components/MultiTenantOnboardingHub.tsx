"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  Check,
  Code2,
  Copy,
  Cpu,
  Gauge,
  KeyRound,
  Leaf,
  PauseCircle,
  PlayCircle,
  Plus,
  Radio,
  RefreshCw,
  Send,
  ShieldCheck,
  Sliders,
  Trash2,
} from "lucide-react";
import Sidebar from "./Sidebar";
import Header from "./Header";
import { useAuth } from "./AuthProvider";
import { useWebSocket } from "../hooks/useWebSocket";
import { apiOrigin, displayTime, readApiV2 } from "../lib/api";
import { generateV2OneHzSnippet, type SnippetLang } from "../lib/iotSnippets";

interface FarmZone {
  zoneId: string;
  farmId: string;
  name: string;
  activeProfile: {
    cropName: string;
    stage: string;
    soil: [number, number];
    airTemperature: [number, number];
    airHumidity: [number, number];
    version: number;
  } | null;
}

interface FarmItem {
  farmId: string;
  name: string;
  timezone: string;
  zones: FarmZone[];
}

interface DeviceV2 {
  deviceId: string;
  farmId: string;
  farmName: string | null;
  zoneId: string | null;
  zoneName: string | null;
  displayCode: string;
  name: string;
  deviceType: string;
  sampleIntervalSec: number;
  protocol: "https" | "mqtt";
  status: string;
  connectivity: "WAITING_FIRST_SAMPLE" | "ONLINE" | "LAGGING" | "OFFLINE" | "PAUSED";
  fieldMapping: Record<string, string>;
  activeKeyPrefix: string | null;
  activeMqttUsername: string | null;
  liveCount: number;
  testCount: number;
  liveLatest: {
    eventTime: string;
    receivedAt: string;
    ageSec: number;
    metrics: Record<string, number>;
    seq: number;
    bootId: string | null;
  } | null;
}

interface DevicesV2Response {
  tenantId: string;
  farms: FarmItem[];
  devices: DeviceV2[];
  canonicalMetrics: { key: string; label: string; unit: string }[];
  presets: Record<string, { mapping: Record<string, string>; sample: Record<string, number> }>;
  transports: {
    https: { enabled: boolean; path: string; publicBaseUrl: string | null; localOnly: boolean };
    mqtt: { enabled: boolean; brokerHost: string; brokerPort: number; tls: boolean; topicPattern: string; ackPattern: string };
  };
}

interface DeviceStatusResp {
  device: DeviceV2;
  probe: {
    uniqueSamples: number;
    savedSamples?: number;
    missingSeqCount: number;
    medianIntervalMs: number | null;
    effectiveHz: number;
    medianReceivedIntervalMs?: number | null;
    receivedEffectiveHz?: number;
    medianDeviceIntervalMs?: number | null;
    deviceEffectiveHz?: number;
    p95IngestLatencyMs: number | null;
    firstSampleAt: string | null;
    lastSampleAt: string | null;
  };
  pipeline: { connectivity?: string; savedSamples?: number; outboxPending: number; outboxPublished: number; processingState: string };
}

const CROP_PRESETS = [
  { cropName: "Cà chua", stage: "Ra hoa", soil: [45, 65], airTemperature: [20, 32], airHumidity: [55, 80] },
  { cropName: "Nha đam", stage: "Sinh trưởng", soil: [20, 40], airTemperature: [20, 35], airHumidity: [35, 65] },
  { cropName: "Xà lách", stage: "Phát triển lá", soil: [55, 75], airTemperature: [16, 26], airHumidity: [60, 85] },
];

const CONNECTIVITY_BADGE: Record<DeviceV2["connectivity"], { label: string; cls: string }> = {
  WAITING_FIRST_SAMPLE: { label: "Chờ mẫu đầu", cls: "bg-amber-50 border-amber-200 text-amber-800" },
  ONLINE: { label: "Trực tuyến", cls: "bg-emerald-50 border-emerald-200 text-emerald-800" },
  LAGGING: { label: "Chậm", cls: "bg-orange-50 border-orange-200 text-orange-800" },
  OFFLINE: { label: "Mất kết nối", cls: "bg-rose-50 border-rose-200 text-rose-800" },
  PAUSED: { label: "Tạm dừng", cls: "bg-slate-100 border-slate-200 text-slate-600" },
};

function sendV2<T>(path: string, method: "POST" | "PATCH" | "DELETE", body?: unknown): Promise<T> {
  return readApiV2<T>(path, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

export default function MultiTenantOnboardingHub() {
  const { user } = useAuth();
  const [data, setData] = useState<DevicesV2Response | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Step 1: Farm, Zone & Crop
  const [farmName, setFarmName] = useState("Vườn nhà");
  const [zoneName, setZoneName] = useState("Khu A");
  const [selectedFarmId, setSelectedFarmId] = useState("");
  const [selectedZoneId, setSelectedZoneId] = useState("");
  const [cropPresetIdx, setCropPresetIdx] = useState(0);

  // Step 2-4: Device + Transport + Mapping
  const [displayCode, setDisplayCode] = useState("Độ ẩm 01");
  const [deviceType, setDeviceType] = useState("SOIL");
  const [sampleIntervalSec, setSampleIntervalSec] = useState(1);
  const [protocol, setProtocol] = useState<"https" | "mqtt">("https");
  const [mappingRows, setMappingRows] = useState<{ source: string; target: string }[]>([
    { source: "moisture", target: "soil_moisture_pct" },
    { source: "soilTemp", target: "soil_temperature_c" },
  ]);

  // Step 5: One-time credential reveal (memory only, NEVER localStorage/URL!)
  const [revealed, setRevealed] = useState<{
    deviceId: string;
    displayCode: string;
    transport: "https" | "mqtt";
    secret: string;
    mqttUsername?: string | null;
    mqttTopicTelemetry?: string;
    mqttTopicAck?: string;
  } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Selected device workbench (Steps 4, 6, 7, 8)
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null);
  const [snippetLang, setSnippetLang] = useState<SnippetLang>("esp32");
  const [sampleJson, setSampleJson] = useState('{\n  "moisture": 30.0,\n  "soilTemp": 24.5\n}');
  const [previewResult, setPreviewResult] = useState<any>(null);
  const [testResult, setTestResult] = useState<any>(null);
  const [statusProbe, setStatusProbe] = useState<DeviceStatusResp | null>(null);
  const [receiptLogs, setReceiptLogs] = useState<any[]>([]);

  const loadAll = useCallback(async () => {
    try {
      const resp = await readApiV2<DevicesV2Response>("/iot/devices");
      setData(resp);
      setError(null);
      if (resp.farms.length && !selectedFarmId) {
        setSelectedFarmId(resp.farms[0].farmId);
        if (resp.farms[0].zones.length && !selectedZoneId) {
          setSelectedZoneId(resp.farms[0].zones[0].zoneId);
        }
      }
      if (resp.devices.length && (!selectedDeviceId || !resp.devices.some(d => d.deviceId === selectedDeviceId))) {
        setSelectedDeviceId(resp.devices[0].deviceId);
      }
    } catch (err: any) {
      setError(err?.message || "Không tải được dữ liệu không gian IoT.");
    }
  }, [selectedFarmId, selectedZoneId, selectedDeviceId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const connected = useWebSocket(
    ev => {
      if (ev.type === "TELEMETRY_V2" || ev.type === "CROP_PROFILE_V2_UPDATED") {
        void loadAll();
      }
    },
    true,
    { sources: ["live", "test"] },
  );

  const selectedDevice = useMemo(
    () => data?.devices.find(d => d.deviceId === selectedDeviceId) ?? null,
    [data, selectedDeviceId],
  );

  const activeFarm = useMemo(
    () => data?.farms.find(f => f.farmId === selectedFarmId) ?? data?.farms[0] ?? null,
    [data, selectedFarmId],
  );

  const copy = (val: string, tag: string) => {
    navigator.clipboard?.writeText(val).catch(() => {});
    setCopiedKey(tag);
    setTimeout(() => setCopiedKey(p => (p === tag ? null : p)), 1800);
  };

  async function handleCreateFarm(e: React.FormEvent) {
    e.preventDefault();
    setNotice(null);
    try {
      const f = await sendV2<FarmItem>("/farms", "POST", { name: farmName });
      setSelectedFarmId(f.farmId);
      setNotice(`Đã tạo trang trại "${f.name}". Tiếp tục thêm khu trồng.`);
      await loadAll();
    } catch (err: any) {
      setError(err?.message || "Tạo trang trại thất bại.");
    }
  }

  async function handleCreateZone(e: React.FormEvent) {
    e.preventDefault();
    if (!activeFarm) return;
    setNotice(null);
    try {
      const z = await sendV2<{ zoneId: string; name: string }>(`/farms/${activeFarm.farmId}/zones`, "POST", {
        name: zoneName,
      });
      setSelectedZoneId(z.zoneId);
      setNotice(`Đã thêm khu "${z.name}" vào "${activeFarm.name}".`);
      await loadAll();
    } catch (err: any) {
      setError(err?.message || "Thêm khu thất bại.");
    }
  }

  async function handleAssignCrop() {
    if (!selectedZoneId) return;
    const preset = CROP_PRESETS[cropPresetIdx];
    try {
      await sendV2(`/zones/${selectedZoneId}/crop-cycles`, "POST", preset);
      setNotice(`Đã gán hồ sơ mẫu ${preset.cropName} (${preset.stage}, đất ${preset.soil[0]}–${preset.soil[1]}%).`);
      await loadAll();
    } catch (err: any) {
      setError(err?.message || "Không gán được hồ sơ cây.");
    }
  }

  async function handleCreateDevice(e: React.FormEvent) {
    e.preventDefault();
    if (!activeFarm) {
      setError("Vui lòng tạo ít nhất 1 trang trại ở Bước 1 trước.");
      return;
    }
    setError(null);
    setNotice(null);
    const mappingObj: Record<string, string> = {};
    for (const row of mappingRows) {
      if (row.source.trim() && row.target.trim()) mappingObj[row.source.trim()] = row.target.trim();
    }
    try {
      const res = await sendV2<{
        device: DeviceV2;
        credential: {
          transport: "https" | "mqtt";
          secret: string;
          mqttUsername?: string | null;
          mqttTopicTelemetry: string;
          mqttTopicAck: string;
        };
      }>("/iot/devices", "POST", {
        farmId: activeFarm.farmId,
        zoneId: selectedZoneId || null,
        displayCode,
        name: displayCode,
        deviceType,
        sampleIntervalSec,
        protocol,
        fieldMapping: mappingObj,
      });
      setRevealed({
        deviceId: res.device.deviceId,
        displayCode: res.device.displayCode,
        transport: res.credential.transport,
        secret: res.credential.secret,
        mqttUsername: res.credential.mqttUsername,
        mqttTopicTelemetry: res.credential.mqttTopicTelemetry,
        mqttTopicAck: res.credential.mqttTopicAck,
      });
      setSelectedDeviceId(res.device.deviceId);
      setNotice(`Đã tạo thiết bị "${res.device.displayCode}" (UUID: ${res.device.deviceId}).`);
      await loadAll();
    } catch (err: any) {
      setError(err?.message || "Đăng ký thiết bị thất bại.");
    }
  }

  async function handlePreviewMapping() {
    if (!selectedDevice) return;
    setPreviewResult(null);
    try {
      const parsed = JSON.parse(sampleJson);
      const res = await sendV2(`/iot/devices/${selectedDevice.deviceId}/preview`, "POST", { payload: parsed });
      setPreviewResult({ ok: true, data: res });
    } catch (err: any) {
      setPreviewResult({ ok: false, error: err?.message || "Lỗi xem trước." });
    }
  }

  async function handleSendWebTest() {
    if (!selectedDevice) return;
    setTestResult(null);
    try {
      const parsed = JSON.parse(sampleJson);
      const res = await sendV2(`/iot/devices/${selectedDevice.deviceId}/test`, "POST", { payload: parsed });
      setTestResult({ ok: true, data: res });
      await loadAll();
    } catch (err: any) {
      setTestResult({ ok: false, error: err?.message || "Gửi thử thất bại." });
    }
  }

  async function handleMeasure60s() {
    if (!selectedDevice) return;
    try {
      const [st, logs] = await Promise.all([
        readApiV2<DeviceStatusResp>(`/iot/devices/${selectedDevice.deviceId}/status?windowSec=60&source=live`),
        readApiV2<{ data: any[] }>(`/iot/devices/${selectedDevice.deviceId}/logs?limit=20`),
      ]);
      setStatusProbe(st);
      setReceiptLogs(logs.data || []);
    } catch (err: any) {
      setError(err?.message || "Không đo được tần suất 60 giây.");
    }
  }

  async function handleRotateKey(dev: DeviceV2) {
    if (!window.confirm(`Thay khóa cho "${dev.displayCode}"? Khóa cũ sẽ bị thu hồi ngay.`)) return;
    try {
      const cred = await sendV2<any>(`/iot/devices/${dev.deviceId}/rotate-key`, "POST", { transport: dev.protocol });
      setRevealed({
        deviceId: dev.deviceId,
        displayCode: dev.displayCode,
        transport: cred.transport,
        secret: cred.secret,
        mqttUsername: cred.mqttUsername,
        mqttTopicTelemetry: cred.mqttTopicTelemetry,
        mqttTopicAck: cred.mqttTopicAck,
      });
      await loadAll();
    } catch (err: any) {
      setError(err?.message || "Thay khóa thất bại.");
    }
  }

  async function handleTogglePause(dev: DeviceV2) {
    try {
      await sendV2(`/iot/devices/${dev.deviceId}`, "PATCH", {
        status: dev.status === "ACTIVE" ? "PAUSED" : "ACTIVE",
      });
      await loadAll();
    } catch (err: any) {
      setError(err?.message || "Không đổi được trạng thái thiết bị.");
    }
  }

  async function handleDecommission(dev: DeviceV2) {
    if (!window.confirm(`Gỡ thiết bị "${dev.displayCode}" và thu hồi toàn bộ khóa? (Lịch sử cũ vẫn được giữ theo chính sách)`)) return;
    try {
      await sendV2(`/iot/devices/${dev.deviceId}`, "DELETE");
      if (revealed?.deviceId === dev.deviceId) setRevealed(null);
      await loadAll();
    } catch (err: any) {
      setError(err?.message || "Không gỡ được thiết bị.");
    }
  }

  const snippetText = useMemo(() => {
    if (!selectedDevice || !data) return "";
    let sampleObj: Record<string, number> = { moisture: 30.0, soilTemp: 24.5 };
    try {
      sampleObj = JSON.parse(sampleJson);
    } catch {
      // keep default
    }
    return generateV2OneHzSnippet(snippetLang, {
      deviceId: selectedDevice.deviceId,
      displayCode: selectedDevice.displayCode,
      sampleIntervalSec: selectedDevice.sampleIntervalSec,
      apiBaseUrl: data.transports.https.publicBaseUrl || apiOrigin(),
      mqttBrokerHost: data.transports.mqtt.brokerHost,
      mqttBrokerPort: data.transports.mqtt.brokerPort,
      mqttUsername: selectedDevice.activeMqttUsername,
      sampleMetrics: sampleObj,
    });
  }, [selectedDevice, data, snippetLang, sampleJson]);

  const localOnly = data?.transports.https.localOnly ?? true;

  return (
    <div className="min-h-screen bg-[#F6F8F7]">
      <Sidebar activePage="Settings" />
      <div className="md:ml-64">
        <Header title="Kết nối thiết bị IoT (Đa người dùng · 1 Hz)" connected={connected} />
        <main className="p-5 md:p-7 space-y-6">
          {/* Hero */}
          <section className="auth-hero-panel rounded-2xl p-6 text-white shadow-sm flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
            <div className="space-y-1.5 max-w-2xl">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/20 border border-emerald-400/30 px-3 py-1 text-xs font-semibold text-emerald-200">
                <ShieldCheck size={13} /> Không gian riêng: {user?.tenantId || data?.tenantId || "—"} · PostgreSQL RLS
              </span>
              <h1 className="text-2xl font-bold text-white">Thiết bị → Kết nối thiết bị mới (1 Hz)</h1>
              <p className="text-sm text-emerald-100/90">
                Dữ liệu, thiết bị, biểu đồ, cảnh báo và AI của tài khoản <strong>{user?.email}</strong> được cách ly hoàn toàn.
                Bản thử trên web gắn nhãn <span className="font-mono text-amber-200">source=test</span> và không làm thiết bị thật chuyển sang Trực tuyến.
              </p>
            </div>
            <div className="flex items-center gap-3 shrink-0">
              <Link
                href="/"
                className="rounded-xl bg-white/15 hover:bg-white/25 border border-white/20 px-4 py-2.5 text-xs font-semibold text-white inline-flex items-center gap-1.5"
              >
                Mở bảng theo dõi <ArrowUpRight size={14} />
              </Link>
            </div>
          </section>

          {localOnly && (
            <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-950 flex items-start gap-2.5">
              <AlertTriangle size={16} className="text-amber-700 shrink-0 mt-0.5" />
              <div>
                <strong>Chỉ dùng được trên máy chạy AgriMind</strong> — Điểm nhận hiện tại là địa chỉ cục bộ (
                <code className="font-mono">{data?.transports.https.publicBaseUrl || apiOrigin()}</code>). Thiết bị ESP32 ngoài Wi-Fi
                cần địa chỉ HTTPS công khai hoặc LAN đã cấu hình chứng chỉ TLS trước khi nạp phần cứng.
              </div>
            </div>
          )}

          {error && (
            <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-800">
              {error}
            </div>
          )}
          {notice && (
            <div role="status" className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-xs text-emerald-900">
              {notice}
            </div>
          )}

          {/* Step 5: One-time Secret Banner */}
          {revealed && (
            <section role="alert" className="rounded-2xl border-2 border-amber-300 bg-amber-50 p-5 space-y-3">
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2.5">
                  <KeyRound size={20} className="text-amber-800" />
                  <div>
                    <h2 className="text-sm font-bold text-amber-950">
                      Thông tin kết nối 1 lần — {revealed.displayCode} ({revealed.transport.toUpperCase()})
                    </h2>
                    <p className="text-xs text-amber-900">
                      Bí mật chỉ hiển thị một lần duy nhất và không lưu vào localStorage hay URL.
                    </p>
                  </div>
                </div>
                <button type="button" onClick={() => setRevealed(null)} className="text-xs font-semibold text-amber-800 hover:underline">
                  Ẩn bí mật
                </button>
              </div>
              <div className="grid sm:grid-cols-2 gap-2 text-xs">
                <div className="rounded-lg bg-white border border-amber-200 p-2.5 flex items-center justify-between gap-2">
                  <span className="truncate font-mono"><strong>UUID:</strong> {revealed.deviceId}</span>
                  <button type="button" onClick={() => copy(revealed.deviceId, "uuid")} className="text-emerald-700 shrink-0">
                    {copiedKey === "uuid" ? <Check size={14} /> : <Copy size={14} />}
                  </button>
                </div>
                <div className="rounded-lg bg-white border border-amber-200 p-2.5 flex items-center justify-between gap-2">
                  <span className="truncate font-mono"><strong>Secret:</strong> {revealed.secret}</span>
                  <button type="button" onClick={() => copy(revealed.secret, "sec")} className="text-emerald-700 shrink-0">
                    {copiedKey === "sec" ? <Check size={14} /> : <Copy size={14} />}
                  </button>
                </div>
                {revealed.mqttUsername && (
                  <div className="rounded-lg bg-white border border-amber-200 p-2.5 sm:col-span-2 font-mono text-[11px] space-y-1">
                    <div><strong>MQTT User:</strong> {revealed.mqttUsername}</div>
                    <div><strong>Publish Topic:</strong> {revealed.mqttTopicTelemetry}</div>
                    <div><strong>ACK Topic:</strong> {revealed.mqttTopicAck}</div>
                  </div>
                )}
              </div>
            </section>
          )}

          {/* Steps 1–4 Grid */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            {/* Left: Steps 1 & 2-4 */}
            <div className="lg:col-span-5 space-y-5">
              {/* Step 1: Farm, Zone & Crop */}
              <section className="clean-card p-5 space-y-4">
                <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                  <Leaf size={16} className="text-emerald-700" />
                  Bước 1 · Trang trại, Khu trồng &amp; Hồ sơ cây
                </h2>

                <form onSubmit={handleCreateFarm} className="flex gap-2">
                  <input
                    type="text"
                    value={farmName}
                    onChange={e => setFarmName(e.target.value)}
                    placeholder="Tên trang trại (VD: Vườn nhà)"
                    className="flex-1 rounded-xl border border-slate-200 px-3 py-2 text-xs"
                  />
                  <button type="submit" className="rounded-xl bg-emerald-700 text-white px-3 py-2 text-xs font-semibold">
                    Tạo trang trại
                  </button>
                </form>

                {data && data.farms.length > 0 && (
                  <div className="space-y-3 pt-2 border-t border-slate-100">
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className="block text-[11px] font-semibold text-slate-600 mb-1">Chọn trang trại</label>
                        <select
                          value={activeFarm?.farmId || ""}
                          onChange={e => {
                            setSelectedFarmId(e.target.value);
                            const f = data.farms.find(x => x.farmId === e.target.value);
                            setSelectedZoneId(f?.zones[0]?.zoneId || "");
                          }}
                          className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs"
                        >
                          {data.farms.map(f => (
                            <option key={f.farmId} value={f.farmId}>{f.name}</option>
                          ))}
                        </select>
                      </div>
                      <div>
                        <label className="block text-[11px] font-semibold text-slate-600 mb-1">Chọn khu</label>
                        <select
                          value={selectedZoneId}
                          onChange={e => setSelectedZoneId(e.target.value)}
                          className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs"
                        >
                          <option value="">(Chưa gán khu)</option>
                          {(activeFarm?.zones || []).map(z => (
                            <option key={z.zoneId} value={z.zoneId}>
                              {z.name} {z.activeProfile ? `· ${z.activeProfile.cropName}` : ""}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>

                    <form onSubmit={handleCreateZone} className="flex gap-2">
                      <input
                        type="text"
                        value={zoneName}
                        onChange={e => setZoneName(e.target.value)}
                        placeholder="Tên khu mới (VD: Khu A)"
                        className="flex-1 rounded-xl border border-slate-200 px-3 py-1.5 text-xs"
                      />
                      <button type="submit" className="rounded-xl border border-emerald-700 text-emerald-800 px-3 py-1.5 text-xs font-semibold">
                        + Thêm khu
                      </button>
                    </form>

                    {selectedZoneId && (
                      <div className="rounded-xl bg-slate-50 border border-slate-200 p-3 space-y-2">
                        <p className="text-[11px] font-semibold text-slate-700">Gán hồ sơ cây mẫu cho khu đang chọn (tùy chọn):</p>
                        {!activeFarm?.zones.find(z => z.zoneId === selectedZoneId)?.activeProfile && (
                          <p className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5">
                            Khu này chưa có hồ sơ cây: bạn vẫn kết nối được thiết bị ngay, nhưng đánh giá ngưỡng cây trồng sẽ chờ bạn chọn hồ sơ.
                          </p>
                        )}
                        <div className="flex gap-2">
                          <select
                            value={cropPresetIdx}
                            onChange={e => setCropPresetIdx(Number(e.target.value))}
                            className="flex-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs"
                          >
                            {CROP_PRESETS.map((p, i) => (
                              <option key={p.cropName} value={i}>
                                {p.cropName} · {p.stage} (đất {p.soil[0]}–{p.soil[1]}%)
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            onClick={handleAssignCrop}
                            className="rounded-lg bg-emerald-700 text-white px-3 py-1.5 text-xs font-semibold"
                          >
                            Áp dụng
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </section>

              {/* Steps 2–4: Register Device */}
              <section className="clean-card p-5 space-y-4">
                <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                  <Plus size={16} className="text-emerald-700" />
                  Bước 2–4 · Thêm thiết bị, Giao thức &amp; Ánh xạ
                </h2>
                <form onSubmit={handleCreateDevice} className="space-y-3">
                  <div className="grid grid-cols-2 gap-2.5">
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-700 mb-1">Tên / Mã hiển thị *</label>
                      <input
                        type="text"
                        required
                        value={displayCode}
                        onChange={e => setDisplayCode(e.target.value)}
                        placeholder="Độ ẩm 01"
                        className="w-full rounded-xl border border-slate-200 px-3 py-2 text-xs"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-700 mb-1">Chu kỳ gửi (giây)</label>
                      <input
                        type="number"
                        min={1}
                        max={3600}
                        value={sampleIntervalSec}
                        onChange={e => setSampleIntervalSec(Number(e.target.value) || 1)}
                        className="w-full rounded-xl border border-slate-200 px-3 py-2 text-xs font-mono"
                      />
                      <p className="mt-1 text-[10px] text-slate-500">
                        Kiểm tra cảm biến có hỗ trợ 1 giây/mẫu không; nếu đo mỗi 10 giây, nhập 10 để tránh báo Chậm/Mất kết nối nhầm.
                      </p>
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-2.5">
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-700 mb-1">Loại cảm biến</label>
                      <select
                        value={deviceType}
                        onChange={e => {
                          const t = e.target.value;
                          setDeviceType(t);
                          const preset = data?.presets?.[t]?.mapping;
                          if (preset) {
                            setMappingRows(Object.entries(preset).map(([source, target]) => ({ source, target })));
                          }
                        }}
                        className="w-full rounded-xl border border-slate-200 px-2.5 py-2 text-xs"
                      >
                        <option value="SOIL">Cảm biến đất</option>
                        <option value="WEATHER">Trạm thời tiết</option>
                        <option value="PUMP">Máy bơm tưới</option>
                        <option value="PH">Cảm biến pH</option>
                        <option value="TANK">Bồn chứa nước</option>
                        <option value="SUN">Cảm biến nắng</option>
                        <option value="CUSTOM">Tùy chỉnh</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-700 mb-1">Giao thức kết nối</label>
                      <select
                        value={protocol}
                        onChange={e => setProtocol(e.target.value as "https" | "mqtt")}
                        className="w-full rounded-xl border border-slate-200 px-2.5 py-2 text-xs"
                      >
                        <option value="https">HTTPS Webhook</option>
                        <option value="mqtt" disabled={!data?.transports.mqtt.enabled}>
                          MQTT qua TLS {!data?.transports.mqtt.enabled ? "(Chưa bật)" : ""}
                        </option>
                      </select>
                    </div>
                  </div>
                  {data && (
                    <div className="rounded-xl bg-emerald-50/60 border border-emerald-200/80 px-3 py-2 text-[11px] text-slate-700 space-y-0.5 font-mono">
                      {protocol === "https" ? (
                        <>
                          <div><strong>POST:</strong> {(data.transports.https.publicBaseUrl || apiOrigin()).replace(/\/$/, "")}{data.transports.https.path}</div>
                          <div className="font-sans text-[10px] text-slate-600">Xác thực bằng header <code>X-Device-Key</code> · Phản hồi <code>202</code> khi đã ghi bền vững.</div>
                        </>
                      ) : (
                        <>
                          <div><strong>Broker TLS:</strong> {data.transports.mqtt.brokerHost}:{data.transports.mqtt.brokerPort} (TLS={String(data.transports.mqtt.tls)})</div>
                          <div><strong>Topic:</strong> {data.transports.mqtt.topicPattern} (QoS 1) · <strong>ACK:</strong> {data.transports.mqtt.ackPattern}</div>
                        </>
                      )}
                    </div>
                  )}

                  <div className="rounded-xl bg-slate-50 border border-slate-200 p-3 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-bold text-slate-700 flex items-center gap-1">
                        <Sliders size={13} /> Ánh xạ trường JSON chuẩn v2
                      </span>
                      <button
                        type="button"
                        onClick={() => setMappingRows(r => [...r, { source: "", target: "soil_moisture_pct" }])}
                        className="text-[11px] font-semibold text-emerald-700 hover:underline"
                      >
                        + Thêm dòng
                      </button>
                    </div>
                    {mappingRows.map((row, idx) => (
                      <div key={idx} className="flex items-center gap-1.5">
                        <input
                          type="text"
                          value={row.source}
                          onChange={e => setMappingRows(rs => rs.map((x, i) => (i === idx ? { ...x, source: e.target.value } : x)))}
                          placeholder="moisture"
                          className="w-5/12 rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs font-mono"
                        />
                        <span className="text-slate-400 text-xs">→</span>
                        <select
                          value={row.target}
                          onChange={e => setMappingRows(rs => rs.map((x, i) => (i === idx ? { ...x, target: e.target.value } : x)))}
                          className="flex-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs"
                        >
                          {(data?.canonicalMetrics || []).map(m => (
                            <option key={m.key} value={m.key}>
                              {m.key} — {m.label}{m.unit ? ` (${m.unit.trim()})` : ""}
                            </option>
                          ))}
                        </select>
                      </div>
                    ))}
                  </div>

                  <button
                    type="submit"
                    className="w-full rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white py-2.5 text-xs font-semibold flex items-center justify-center gap-2"
                  >
                    <Cpu size={15} /> Cấp UUID &amp; Thông tin kết nối
                  </button>
                </form>
              </section>
            </div>

            {/* Right: Registered Devices + Steps 6–8 Workbench */}
            <div className="lg:col-span-7 space-y-5">
              <section className="clean-card p-5 space-y-3.5">
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                    <Radio size={16} className="text-emerald-700" />
                    Thiết bị trong không gian của bạn ({data?.devices.length || 0})
                  </h2>
                  <button type="button" onClick={loadAll} className="text-xs font-semibold text-emerald-700 inline-flex items-center gap-1">
                    <RefreshCw size={12} /> Làm mới
                  </button>
                </div>

                {!data?.devices.length ? (
                  <p className="text-xs text-slate-500 py-5 text-center">
                    Chưa có thiết bị nào. Tạo Trang trại → Khu → Thêm thiết bị ở khung bên trái (không tự gắn thiết bị demo).
                  </p>
                ) : (
                  <div className="grid sm:grid-cols-2 gap-3">
                    {data.devices.map(dev => {
                      const badge = CONNECTIVITY_BADGE[dev.connectivity];
                      const active = dev.deviceId === selectedDeviceId;
                      return (
                        <article
                          key={dev.deviceId}
                          onClick={() => setSelectedDeviceId(dev.deviceId)}
                          className={`rounded-xl border p-3.5 cursor-pointer space-y-2 ${
                            active ? "border-emerald-600 bg-emerald-50/30 ring-2 ring-emerald-500/20" : "border-slate-200 bg-white"
                          }`}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <h3 className="text-sm font-bold text-slate-900 truncate">{dev.displayCode}</h3>
                              <p className="text-[10px] font-mono text-slate-400 truncate">{dev.deviceId}</p>
                              <p className="text-[11px] text-slate-600">
                                {dev.farmName} · {dev.zoneName || "Chưa gán khu"} · {dev.protocol.toUpperCase()} ({dev.sampleIntervalSec}s)
                              </p>
                            </div>
                            <span className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${badge.cls}`}>
                              {badge.label}
                            </span>
                          </div>
                          <div className="flex items-center justify-between text-[11px] text-slate-500 pt-1 border-t border-slate-100" onClick={e => e.stopPropagation()}>
                            <span className="font-mono">Thật: {dev.liveCount} · Thử: {dev.testCount}</span>
                            <div className="flex items-center gap-1">
                              <Link href={`/live-sensors?device=${dev.deviceId}`} className="p-1 text-emerald-700 hover:bg-emerald-50 rounded" title="Xem biểu đồ">
                                <ArrowUpRight size={14} />
                              </Link>
                              <button type="button" onClick={() => handleTogglePause(dev)} className="p-1 text-slate-600 hover:bg-slate-100 rounded" title="Tạm dừng / Bật">
                                {dev.status === "ACTIVE" ? <PauseCircle size={14} /> : <PlayCircle size={14} />}
                              </button>
                              <button type="button" onClick={() => handleRotateKey(dev)} className="p-1 text-amber-700 hover:bg-amber-50 rounded" title="Thay khóa">
                                <KeyRound size={14} />
                              </button>
                              <button type="button" onClick={() => handleDecommission(dev)} className="p-1 text-rose-600 hover:bg-rose-50 rounded" title="Gỡ thiết bị">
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

              {/* Steps 6, 7, 8 Workbench */}
              {selectedDevice && (
                <section className="clean-card p-5 space-y-5">
                  <div>
                    <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                      <Code2 size={16} className="text-emerald-700" />
                      Bước 6–8 · Cài đặt, Gửi thử tách biệt &amp; Đo tần suất 60 giây — {selectedDevice.displayCode}
                    </h2>
                  </div>

                  {selectedDevice.connectivity === "WAITING_FIRST_SAMPLE" && (
                    <div
                      data-testid="waiting-first-sample-guide"
                      className="rounded-xl border border-amber-200 bg-amber-50/70 p-3.5 text-xs text-amber-950 space-y-1.5"
                    >
                      <p className="font-bold">Đang chờ mẫu thật đầu tiên — kiểm tra nhanh nếu sau 10 giây chưa thấy dữ liệu:</p>
                      <ul className="list-disc pl-4 space-y-0.5 text-[11px] text-amber-900">
                        <li>Nguồn điện, mạng Wi-Fi/LAN và chứng chỉ TLS (<code>ca.crt</code> trên môi trường thử cục bộ).</li>
                        <li>Đồng hồ thiết bị đồng bộ NTP UTC (tránh lệch tương lai quá 5 phút gây lỗi <code>422</code>).</li>
                        <li>Đúng địa chỉ máy chủ / cổng, đúng khóa <code>X-Device-Key</code> (HTTPS) hoặc tài khoản MQTT, đúng tên khóa JSON đã ánh xạ.</li>
                      </ul>
                    </div>
                  )}

                  {/* Step 6: Snippets */}
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex gap-1.5 flex-wrap">
                        {([["esp32", "ESP32 1 Hz"], ["python", "Python HTTPS"], ["mqtt", "MQTT TLS"], ["curl", "cURL"]] as [SnippetLang, string][]).map(([k, lbl]) => (
                          <button
                            key={k}
                            type="button"
                            onClick={() => setSnippetLang(k)}
                            className={`rounded-lg px-2.5 py-1 text-xs font-semibold border ${
                              snippetLang === k ? "bg-emerald-700 text-white border-emerald-700" : "bg-white text-slate-600 border-slate-200"
                            }`}
                          >
                            {lbl}
                          </button>
                        ))}
                      </div>
                      <button
                        type="button"
                        onClick={() => copy(snippetText, "snip")}
                        disabled={localOnly && snippetLang === "esp32"}
                        className="rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-semibold text-slate-700 disabled:opacity-40 inline-flex items-center gap-1"
                        title={localOnly && snippetLang === "esp32" ? "Chỉ dùng được trên máy chạy AgriMind" : "Sao chép mã mẫu"}
                      >
                        {copiedKey === "snip" ? <Check size={13} /> : <Copy size={13} />} Sao chép
                      </button>
                    </div>
                    {snippetLang === "esp32" && (
                      <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-950">
                        <strong>Giới hạn bộ đệm ESP32 mẫu:</strong> Tác vụ đo và tác vụ gửi HTTPS được tách bằng FreeRTOS (<code>senderTask</code>). Hàng đợi gửi bù mặc định nằm trong <strong>RAM (tối đa 30 mẫu ≈ 30 giây ở 1 Hz)</strong> và sẽ mất nếu mất điện/reset phần cứng. Khi đầy, mẫu cũ nhất bị loại và tăng <code>droppedGapCount</code>. Cần kiểm thử trực tiếp trên bo mạch thật cùng chứng chỉ <code>ROOT_CA_PEM</code>.
                      </div>
                    )}
                    <div
                      data-testid="revoked-key-recovery-guide"
                      className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-[11px] text-slate-700"
                    >
                      <strong>Khi khóa bị thu hồi (<code>HTTP 401/403</code> hoặc MQTT <code>REJECTED 401/403</code>):</strong> Bộ gửi tự dừng lặp (<code>auth_revoked=True</code>) để tránh gửi vô ích. Để nối lại, bấm biểu tượng <strong>Thay khóa</strong> trên thẻ thiết bị ở trên, sao chép bí mật 1 lần mới, cập nhật biến môi trường <code>AGRIMIND_DEVICE_KEY</code> / <code>AGRIMIND_MQTT_SECRET</code> (hoặc <code>secrets.h</code>) rồi khởi động lại bộ gửi.
                    </div>
                    <pre className="rounded-xl bg-slate-900 text-emerald-100 p-3.5 text-[11px] font-mono overflow-x-auto max-h-60">
                      <code>{snippetText}</code>
                    </pre>
                  </div>

                  {/* Step 4 Preview & Step 7 Separate Web Test */}
                  <div className="rounded-xl bg-slate-50 border border-slate-200 p-4 space-y-2.5">
                    <p className="text-xs font-bold text-slate-800">Xem trước ánh xạ &amp; Gửi thử trên web (source=test — không làm thiết bị thật Online)</p>
                    <textarea
                      rows={3}
                      value={sampleJson}
                      onChange={e => setSampleJson(e.target.value)}
                      className="w-full rounded-lg border border-slate-200 bg-slate-900 text-emerald-100 p-2.5 text-xs font-mono"
                    />
                    <div className="flex flex-wrap gap-2">
                      <button type="button" onClick={handlePreviewMapping} className="rounded-lg border border-emerald-700 text-emerald-800 px-3 py-1.5 text-xs font-semibold">
                        Xem trước ánh xạ (không lưu)
                      </button>
                      <button type="button" onClick={handleSendWebTest} className="rounded-lg bg-emerald-700 text-white px-3 py-1.5 text-xs font-semibold inline-flex items-center gap-1">
                        <Send size={13} /> Gửi thử trên web (source=test)
                      </button>
                      <button type="button" onClick={handleMeasure60s} className="rounded-lg bg-indigo-700 text-white px-3 py-1.5 text-xs font-semibold inline-flex items-center gap-1">
                        <Gauge size={13} /> Đo tần suất 60 giây
                      </button>
                    </div>

                    {previewResult && (
                      <div className="rounded-lg bg-white border border-slate-200 p-2.5 text-[11px] font-mono">
                        {previewResult.ok ? JSON.stringify(previewResult.data, null, 2) : `Lỗi: ${previewResult.error}`}
                      </div>
                    )}
                    {testResult && (
                      <div className="rounded-lg bg-amber-50 border border-amber-200 p-2.5 text-[11px] text-amber-950">
                        {testResult.ok
                          ? `Đã gửi mẫu THỬ (source=test · receipt=${testResult.data.receipt_id}). Trạng thái thiết bị thật vẫn giữ nguyên "${CONNECTIVITY_BADGE[selectedDevice.connectivity].label}".`
                          : `Lỗi: ${testResult.error}`}
                      </div>
                    )}
                  </div>

                  {/* Step 8: 60s Frequency Probe Result */}
                  {statusProbe && (
                    <div className="rounded-xl border border-indigo-200 bg-indigo-50/50 p-4 space-y-2.5">
                      <h3 className="text-xs font-bold text-indigo-950 flex items-center gap-1.5">
                        <Activity size={14} /> Kết quả đo tần suất 60 giây gần nhất (dữ liệu thật `source=live`)
                      </h3>
                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs">
                        <div className="rounded-lg bg-white p-2.5 border border-indigo-100">
                          <span className="text-[10px] text-slate-500 block">Kết nối mạng</span>
                          <strong className="text-xs text-slate-900">
                            {CONNECTIVITY_BADGE[statusProbe.device.connectivity]?.label ?? statusProbe.device.connectivity}
                          </strong>
                        </div>
                        <div className="rounded-lg bg-white p-2.5 border border-indigo-100">
                          <span className="text-[10px] text-slate-500 block">Đã lưu DB / Chờ xử lý</span>
                          <strong className="font-mono text-sm">
                            {statusProbe.probe.savedSamples ?? statusProbe.probe.uniqueSamples} lưu · {statusProbe.pipeline.outboxPending} chờ
                          </strong>
                        </div>
                        <div className="rounded-lg bg-white p-2.5 border border-indigo-100">
                          <span className="text-[10px] text-slate-500 block">Thiếu seq / Trễ p95</span>
                          <strong className="font-mono text-sm">
                            {statusProbe.probe.missingSeqCount} thiếu · {statusProbe.probe.p95IngestLatencyMs ?? "—"} ms
                          </strong>
                        </div>
                        <div className="rounded-lg bg-white p-2.5 border border-indigo-100">
                          <span className="text-[10px] text-slate-500 block">Tần suất thật (giờ nhận máy chủ)</span>
                          <strong className="font-mono text-base text-emerald-800">
                            {statusProbe.probe.receivedEffectiveHz ?? statusProbe.probe.effectiveHz} Hz
                          </strong>
                          <span className="block text-[10px] text-slate-400 font-mono">
                            trung vị {statusProbe.probe.medianReceivedIntervalMs ?? "—"} ms
                          </span>
                        </div>
                        <div className="rounded-lg bg-white p-2.5 border border-indigo-100">
                          <span className="text-[10px] text-slate-500 block">Chu kỳ đo (giờ thiết bị)</span>
                          <strong className="font-mono text-base text-indigo-800">
                            {statusProbe.probe.deviceEffectiveHz ?? statusProbe.probe.effectiveHz} Hz
                          </strong>
                          <span className="block text-[10px] text-slate-400 font-mono">
                            trung vị {statusProbe.probe.medianDeviceIntervalMs ?? statusProbe.probe.medianIntervalMs ?? "—"} ms
                          </span>
                        </div>
                        <div className="rounded-lg bg-white p-2.5 border border-indigo-100">
                          <span className="text-[10px] text-slate-500 block">Biên nhận 60s</span>
                          <strong className="font-mono text-base">{statusProbe.probe.uniqueSamples}</strong>
                        </div>
                      </div>
                      {receiptLogs.length > 0 && (
                        <div className="overflow-x-auto max-h-44">
                          <table className="w-full text-[11px] font-mono text-left">
                            <thead>
                              <tr className="text-slate-500 border-b border-indigo-100">
                                <th className="py-1 pr-2">Giờ nhận</th>
                                <th className="py-1 pr-2">Nguồn</th>
                                <th className="py-1 pr-2">boot/seq</th>
                                <th className="py-1 pr-2">Metrics</th>
                                <th className="py-1">Outbox</th>
                              </tr>
                            </thead>
                            <tbody>
                              {receiptLogs.slice(0, 10).map(r => (
                                <tr key={r.receipt_id} className="border-b border-indigo-50">
                                  <td className="py-1 pr-2">{displayTime(r.received_at)}</td>
                                  <td className="py-1 pr-2">{r.source}/{r.transport}</td>
                                  <td className="py-1 pr-2">{r.boot_id}#{r.seq}</td>
                                  <td className="py-1 pr-2 truncate max-w-[180px]">{JSON.stringify(r.metrics_json)}</td>
                                  <td className="py-1">{r.outbox_status || "—"}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  )}
                </section>
              )}
            </div>
          </div>
        </main>
      </div>
    </div>
  );
}
