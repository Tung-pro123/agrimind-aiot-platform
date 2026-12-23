"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowUpRight, Cpu, Leaf } from "lucide-react";
import Sidebar from "../components/Sidebar";
import Header from "../components/Header";
import DevicePanel from "../components/DevicePanel";
import SensorTrendPanel from "../components/SensorTrendPanel";
import { useAuth } from "../components/AuthProvider";
import MultiTenantDashboard from "../components/MultiTenantDashboard";
import { useCropProfile } from "../hooks/useCropProfile";
import { extractMetric, useTelemetry, useTelemetryHistory } from "../hooks/useTelemetry";
import { evaluateCropProfile, extractLiveCropInputs, verdictBadgeClass } from "../lib/crops";

export default function LiveSensorsPage() {
  const { multiTenantMode } = useAuth();
  if (multiTenantMode) {
    return <MultiTenantDashboard activePage="Live Sensors" title="Dữ liệu cảm biến thời gian thực" />;
  }
  return <LegacyLiveSensorsPage />;
}

function LegacyLiveSensorsPage() {
  const [deviceId, setDeviceId] = useState("SOIL_01");
  const [requestedId, setRequestedId] = useState<string | null>(null);
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("device");
    if (id) setRequestedId(id);
  }, []);
  const crop = useCropProfile();
  const { telemetry, minuteWindows, hourlyWindows, forecasts, devices, connected, error } = useTelemetry(event => {
    if (event.type === "CROP_PROFILE_UPDATED") crop.refresh();
  });
  useEffect(() => {
    if (requestedId && devices.some(d => d.id === requestedId)) {
      setDeviceId(requestedId);
      setRequestedId(null);
    }
  }, [requestedId, devices]);
  const { points, error: historyError } = useTelemetryHistory(deviceId, telemetry[deviceId]);
  const device = devices.find(item => item.id === deviceId) ?? devices[0];
  const metric = device.metrics[0] ?? { key: "soil_moisture", label: "Chỉ số", unit: "", value: null };
  const cropEval = crop.active ? evaluateCropProfile(crop.active, extractLiveCropInputs(telemetry)) : null;
  const deviceCropChecks = cropEval?.items.filter(item => item.spec.deviceId === deviceId) ?? [];
  const cards = [
    ["Số đo mới nhất", metric.value],
    ["Trung bình theo phút", extractMetric(minuteWindows[deviceId]?.metrics, `${metric.key}_avg`)],
    ["Trung bình theo giờ", extractMetric(hourlyWindows[deviceId]?.metrics, `${metric.key}_avg`)],
    ["Dự báo", extractMetric(forecasts[deviceId]?.metrics, `${metric.key}_forecast`)],
  ] as const;

  return (
    <div className="min-h-screen bg-[#F6F8F7]">
      <Sidebar activePage="Live Sensors" />
      <div className="md:ml-64">
        <Header title="Dữ liệu cảm biến" connected={connected} />
        <main className="p-5 md:p-7 space-y-5">
          {error && <p role="status" className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900">Không cập nhật được dữ liệu qua API. {error}</p>}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
            <div className="space-y-3">
              <DevicePanel devices={devices} selectedDeviceId={deviceId} onDeviceClick={setDeviceId} />
              <Link
                href="/settings"
                className="clean-card p-3.5 flex items-center justify-between gap-2 text-xs font-semibold text-emerald-700 hover:border-emerald-300 transition-colors"
              >
                <span className="inline-flex items-center gap-2">
                  <Cpu size={15} />
                  Kết nối thêm cảm biến IoT thực tế
                </span>
                <ArrowUpRight size={14} />
              </Link>
            </div>
            <div className="lg:col-span-2 space-y-5">
              <section className="grid grid-cols-2 xl:grid-cols-4 gap-3" aria-label={`${device.name} · ${metric.label}`}>
                {cards.map(([label, value]) => <article key={label} className="clean-card p-4">
                  <h2 className="text-sm font-medium text-slate-600">{label}</h2>
                  <p className="mt-2 text-xl font-bold text-slate-800">{value == null ? "—" : `${value.toLocaleString("vi-VN", { maximumFractionDigits: 2 })}${metric.unit}`}</p>
                </article>)}
              </section>
              {crop.active && deviceCropChecks.length > 0 && (
                <section className="clean-card p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-sm font-semibold text-slate-900 flex items-center gap-1.5">
                      <Leaf size={15} className="text-emerald-700" />
                      Đánh giá theo hồ sơ {crop.active.name} ({crop.active.stage})
                    </p>
                    <Link href="/crops" className="text-xs font-semibold text-emerald-700 inline-flex items-center gap-1 hover:underline">
                      Chỉnh hồ sơ cây trồng <ArrowUpRight size={14} />
                    </Link>
                  </div>
                  <div className="grid sm:grid-cols-2 gap-3">
                    {deviceCropChecks.map(item => (
                      <div key={item.spec.field} className="rounded-lg bg-slate-50 p-3 text-xs space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-slate-800">
                            {item.spec.label} (ngưỡng {item.range[0]}–{item.range[1]}{item.spec.unit})
                          </span>
                          <span className={`rounded-full border px-2 py-0.5 font-semibold ${verdictBadgeClass(item.verdict)}`}>
                            {item.statusLabel}
                          </span>
                        </div>
                        <p className="text-slate-600">{item.advice}</p>
                      </div>
                    ))}
                  </div>
                  {deviceId === "SOIL_01" && (
                    <p className="text-xs text-slate-500">
                      Nhiệt độ đất từ SOIL_01 được theo dõi riêng, không dùng để đối chiếu ngưỡng nhiệt độ không khí.
                    </p>
                  )}
                </section>
              )}
              {historyError && <p className="text-sm text-amber-700">Không tải được lịch sử cảm biến.</p>}
              <SensorTrendPanel title={device.name} data={points} lines={device.metrics.map((item, index) => ({
                key: item.key, name: `${item.label} ${item.unit}`, color: index ? "#3b82f6" : "#059669",
              }))} />
            </div>
          </div>
        </main>
      </div>
    </div>
  );
}
