import React from "react";
import {
  Activity,
  AlertCircle,
  CheckCircle2,
  Database,
  Droplet,
  FlaskConical,
  Sun,
  Thermometer,
  Zap,
} from "lucide-react";

interface DevicePanelProps {
  devices: {
    id: string;
    name: string;
    source?: "SIMULATOR" | "USER_IOT";
    zone?: string;
    status: "healthy" | "warning" | "critical" | "irrigating" | "offline" | "stale";
    lastUpdate: string;
    metrics: {
      key: string;
      label: string;
      value: number | string | null;
      unit: string;
    }[];
  }[];
  selectedDeviceId?: string;
  onDeviceClick: (deviceId: string) => void;
  onViewDetails?: (deviceId: string) => void;
}

const getMetricIcon = (key: string) => {
  switch (key) {
    case "soil_moisture":
      return <Droplet size={15} className="text-sky-600" />;
    case "temperature":
      return <Thermometer size={15} className="text-amber-600" />;
    case "humidity":
      return <Droplet size={15} className="text-cyan-600" />;
    case "flow_rate":
      return <Activity size={15} className="text-teal-600" />;
    case "power":
      return <Zap size={15} className="text-amber-500" />;
    case "ph":
      return <FlaskConical size={15} className="text-violet-600" />;
    case "level":
      return <Database size={15} className="text-indigo-600" />;
    case "lux":
      return <Sun size={15} className="text-amber-500" />;
    default:
      return <Activity size={15} className="text-slate-500" />;
  }
};

export default function DevicePanel({
  devices,
  selectedDeviceId,
  onDeviceClick,
  onViewDetails,
}: DevicePanelProps) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between px-0.5">
        <h3 className="font-bold text-slate-900 flex items-center gap-2 text-[15px]">
          Thiết bị giám sát
          <span className="bg-emerald-50 border border-emerald-200/70 text-emerald-800 text-xs px-2 py-0.5 rounded-full font-semibold font-mono">
            {devices.length}
          </span>
        </h3>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-1 gap-2.5">
        {devices.map(device => {
          const isSelected = selectedDeviceId === device.id;
          return (
            <article
              key={device.id}
              onClick={() => onDeviceClick(device.id)}
              className={`clean-card p-3.5 cursor-pointer transition-all ${
                isSelected
                  ? "border-emerald-600 ring-2 ring-emerald-500/20 bg-emerald-50/20"
                  : "hover:border-emerald-300"
              }`}
            >
              <div className="flex justify-between items-start gap-2 mb-2">
                <button
                  type="button"
                  onClick={e => {
                    e.stopPropagation();
                    onDeviceClick(device.id);
                  }}
                  aria-pressed={isSelected}
                  className="font-semibold text-[13.5px] text-left text-slate-900 hover:text-emerald-700"
                >
                  <span className="inline-flex items-center gap-1.5 flex-wrap">
                    <span>{device.name}</span>
                    {device.source === "USER_IOT" && (
                      <span className="rounded-full bg-indigo-50 border border-indigo-200 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-700">
                        IoT người dùng
                      </span>
                    )}
                  </span>
                  <span className="block text-[11px] font-mono font-normal text-slate-400 mt-0.5">
                    {device.id}{device.zone ? ` · ${device.zone}` : ""}
                  </span>
                </button>
                {device.status === "healthy" && (
                  <span className="status-badge status-badge-healthy">
                    <CheckCircle2 size={12} /> Có dữ liệu
                  </span>
                )}
                {device.status === "warning" && (
                  <span className="status-badge status-badge-warning">
                    <AlertCircle size={12} /> Cảnh báo
                  </span>
                )}
                {device.status === "critical" && (
                  <span className="status-badge status-badge-critical">
                    <AlertCircle size={12} /> Nghiêm trọng
                  </span>
                )}
                {device.status === "irrigating" && (
                  <span className="status-badge status-badge-ai">
                    <Droplet size={12} /> Đang tưới
                  </span>
                )}
                {device.status === "offline" && (
                  <span className="status-badge status-badge-neutral">Chưa có tín hiệu</span>
                )}
                {device.status === "stale" && (
                  <span className="status-badge status-badge-warning">
                    <AlertCircle size={12} /> Dữ liệu cũ
                  </span>
                )}
              </div>

              <div className="flex items-center gap-5 mt-2 flex-wrap">
                {device.metrics.map((m, i) => (
                  <div key={i} className="flex items-center gap-2">
                    <span className="p-1.5 rounded-lg bg-slate-50 border border-slate-100">{getMetricIcon(m.key)}</span>
                    <div className="flex flex-col">
                      <span className="text-[11px] text-slate-500 font-medium">{m.label}</span>
                      <span className="font-semibold font-mono tabular-nums text-[14px] text-slate-900">
                        {m.value == null ? "—" : `${m.value.toLocaleString("vi-VN")}${m.unit}`}
                      </span>
                    </div>
                  </div>
                ))}
              </div>

              <div className="mt-3 pt-2.5 border-t border-slate-100 flex items-center justify-between">
                <span className="text-[11px] font-mono text-slate-400">{device.lastUpdate}</span>
                {onViewDetails ? (
                  <button
                    type="button"
                    onClick={e => {
                      e.stopPropagation();
                      onViewDetails(device.id);
                    }}
                    className="text-xs font-semibold text-emerald-700 hover:text-emerald-800 hover:underline"
                  >
                    Chi tiết →
                  </button>
                ) : (
                  <div />
                )}
              </div>
            </article>
          );
        })}
      </div>
    </div>
  );
}
