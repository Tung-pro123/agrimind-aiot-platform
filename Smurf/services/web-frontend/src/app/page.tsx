"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowUpRight, Leaf, MessageSquare } from "lucide-react";
import Header from "./components/Header";
import Sidebar from "./components/Sidebar";
import DevicePanel from "./components/DevicePanel";
import SensorTrendPanel from "./components/SensorTrendPanel";
import ChatPanel from "./components/ChatPanel";
import { useAuth } from "./components/AuthProvider";
import MultiTenantDashboard from "./components/MultiTenantDashboard";
import { Operations, useOperations } from "./components/Operations";
import { useApiResource } from "./hooks/useApiResource";
import { useCropProfile } from "./hooks/useCropProfile";
import { useTelemetry, useTelemetryHistory } from "./hooks/useTelemetry";
import { evaluateCropProfile, extractLiveCropInputs, verdictBadgeClass } from "./lib/crops";

interface AgentLog { id?: string | number; agent_name: string; action_type?: string; output_response?: unknown }
interface Verification { action_plan_id?: string; verdict?: string; message_vi?: string }

export default function DashboardPage() {
  const { multiTenantMode } = useAuth();
  if (multiTenantMode) {
    return <MultiTenantDashboard activePage="Overview" title="Tổng quan nông trại" />;
  }
  return <LegacyDashboardPage />;
}

function LegacyDashboardPage() {
  const router = useRouter();
  const [deviceId, setDeviceId] = useState("SOIL_01");
  const [chatOpen, setChatOpen] = useState(false);
  const [verifications, setVerifications] = useState<Verification[]>([]);
  const operations = useOperations();
  const crop = useCropProfile();
  const logs = useApiResource<{ data: AgentLog[] }>("/agent-logs?limit=5");
  const alerts = useApiResource<unknown[]>("/alerts");
  const { telemetry, devices, connected, error } = useTelemetry(event => {
    if (["IRRIGATION_PLAN", "PLAN_STATUS_CHANGED"].includes(event.type)) operations.plans.refresh();
    if (["INSPECTION_TASK", "TASK_STATUS_CHANGED"].includes(event.type)) operations.tasks.refresh();
    if (["AGENT_EVENT", "AGENT_LOG"].includes(event.type)) logs.refresh();
    if (["ALERT_EVENT", "AGENT_NOTIFICATION"].includes(event.type)) alerts.refresh();
    if (event.type === "CROP_PROFILE_UPDATED") crop.refresh();
    if (event.type === "AGENT_VERIFICATION") {
      setVerifications(items => [event.data, ...items].slice(0, 5));
    }
  });
  const { points, error: historyError } = useTelemetryHistory(deviceId, telemetry[deviceId]);
  const device = devices.find(item => item.id === deviceId) ?? devices[0];
  const activeCount = devices.filter(item => item.status === "healthy" || item.status === "irrigating").length;
  const plans = operations.plans.data?.data;
  const cropEval = crop.active ? evaluateCropProfile(crop.active, extractLiveCropInputs(telemetry)) : null;
  const metrics = [
    ["Thiết bị theo dõi", devices.length],
    ["Thiết bị đang cập nhật", activeCount],
    ["Cảnh báo", alerts.data?.length ?? "—"],
    ["Kế hoạch chờ duyệt", plans?.filter(plan => operations.currentStatus("plans", plan.plan_id, plan.status) === "PENDING_APPROVAL").length ?? "—"],
  ];

  return (
    <div className="min-h-screen bg-[#F6F8F7]">
      <Sidebar />
      <div className="md:ml-64">
        <Header title="Tổng quan" connected={connected} />
        <main className="p-5 md:p-7 space-y-6">
          {error && <p role="status" className="rounded-xl bg-amber-50 border border-amber-200 p-3.5 text-sm text-amber-900">Không cập nhật được dữ liệu cảm biến qua API. {error}</p>}
          <section className="grid grid-cols-2 lg:grid-cols-4 gap-4" aria-label="Chỉ số hệ thống">
            {metrics.map(([label, value]) => <div key={label} className="clean-card p-5">
              <p className="text-xs font-semibold text-slate-500">{label}</p>
              <p className="mt-2.5 text-2xl md:text-3xl font-bold font-mono tabular-nums text-slate-900">{value}</p>
            </div>)}
          </section>
          {crop.active && cropEval && (
            <section className="clean-card p-4 md:p-5 flex flex-wrap items-center justify-between gap-4" aria-label="Hồ sơ cây trồng khu A">
              <div className="space-y-1">
                <p className="text-xs font-semibold text-emerald-700 flex items-center gap-1.5">
                  <Leaf size={14} /> Hồ sơ khu A (ngưỡng demo)
                </p>
                <h2 className="text-base font-bold text-slate-900">
                  {crop.active.name} <span className="font-normal text-slate-500">· {crop.active.stage}</span>
                </h2>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {cropEval.items.map(item => (
                  <span
                    key={item.spec.field}
                    className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold ${verdictBadgeClass(item.verdict)}`}
                  >
                    <span>{item.spec.label}:</span>
                    <span className="tabular-nums">
                      {item.value == null ? "—" : `${item.value}${item.spec.unit}`}
                    </span>
                    <span>({item.statusLabel})</span>
                  </span>
                ))}
              </div>
              <Link href="/crops" className="inline-flex items-center gap-1 text-sm font-semibold text-emerald-700 hover:underline">
                Đổi cây & ngưỡng <ArrowUpRight size={15} />
              </Link>
            </section>
          )}
          <section className="grid grid-cols-1 lg:grid-cols-3 gap-5">
            <DevicePanel devices={devices} selectedDeviceId={deviceId} onDeviceClick={setDeviceId}
              onViewDetails={id => router.push(`/live-sensors?device=${encodeURIComponent(id)}`)} />
            <div className="lg:col-span-2">
              {historyError && <p className="mb-2 text-sm text-amber-700">Không tải được lịch sử cảm biến.</p>}
              <SensorTrendPanel title={device.name} data={points} lines={device.metrics.map((metric, index) => ({ key: metric.key, name: `${metric.label} ${metric.unit}`, color: index ? "#3b82f6" : "#059669" }))}/>
            </div>
          </section>
          <Operations operations={operations} />
          <section className="clean-card p-5">
            <h2 className="font-bold text-slate-800">Xác minh thực thi</h2>
            {!verifications.length && <p className="mt-2 text-sm text-slate-500">Chưa nhận được kết quả xác minh trong phiên này.</p>}
            {verifications.map((result, index) => <article key={index} className="mt-3 text-sm">
              <strong>{result.verdict || "Đã nhận kết quả"}</strong>{result.action_plan_id && <span> · {result.action_plan_id}</span>}
              {result.message_vi && <p className="text-slate-600">{result.message_vi}</p>}
            </article>)}
          </section>
          <section className="clean-card p-5">
            <h2 className="font-bold text-slate-800">Hoạt động agent</h2>
            {logs.error && <p className="mt-2 text-sm text-red-700">Không tải được nhật ký agent.</p>}
            {logs.data && !logs.data.data.length && <p className="mt-2 text-sm text-slate-500">Chưa có hoạt động được ghi nhận.</p>}
            {logs.data?.data.map((log, index) => <article key={log.id ?? index} className="border-t border-slate-100 mt-3 pt-3 text-sm">
              <strong>{log.agent_name}</strong>{log.action_type && <span> · {log.action_type}</span>}
              {typeof log.output_response === "string" && <p className="text-slate-600 break-words">{log.output_response}</p>}
            </article>)}
          </section>
        </main>
      </div>
      {!chatOpen && <button type="button" onClick={() => setChatOpen(true)} className="fixed bottom-6 right-6 p-4 bg-emerald-700 rounded-full shadow-xl z-40 text-white" aria-label="Mở trợ lý AI"><MessageSquare size={23} /></button>}
      <ChatPanel isOpen={chatOpen} onClose={() => setChatOpen(false)} />
    </div>
  );
}
