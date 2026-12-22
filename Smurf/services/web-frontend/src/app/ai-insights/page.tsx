"use client";

import Header from "../components/Header";
import Sidebar from "../components/Sidebar";
import { useApiResource } from "../hooks/useApiResource";
import { useWebSocket } from "../hooks/useWebSocket";
import { displayTime } from "../lib/api";

interface Insight {
  id?: string;
  alert_id?: string;
  forecast_id?: string;
  device_id?: string;
  station_id?: string;
  station_name?: string;
  created_at?: number;
  synoptic?: string;
  condition?: string;
  decisions?: string[];
  anomalies?: { msg?: string; severity?: string }[];
  message?: string;
  message_vi?: string;
  prediction?: string;
  recommendation?: string;
  weather_condition?: string;
  synoptic_analysis?: string;
  smart_operational_decisions?: string[];
  risk_level?: string;
  generated_at?: number;
  source?: string;
  severity?: string;
  confidence?: number;
  metrics?: Record<string, number>;
  timestamp?: number;
  event_time?: number;
}

export default function AIInsightsPage() {
  const alerts = useApiResource<Insight[]>("/alerts", 5000);
  const forecasts = useApiResource<Insight[]>("/telemetry/forecasts", 5000);
  const connected = useWebSocket(event => {
    if (["ALERT_EVENT", "AGENT_NOTIFICATION"].includes(event.type)) alerts.refresh();
    if (event.type === "AI_FORECAST") forecasts.refresh();
  });
  const groups = [
    { name: "Cảnh báo", resource: alerts, empty: "Chưa có cảnh báo." },
    { name: "Dự báo", resource: forecasts, empty: "Chưa có dự báo." },
  ];
  return <div className="min-h-screen bg-[#F6F8F7]">
    <Sidebar activePage="AI Insights" />
    <div className="md:ml-64">
      <Header title="Phân tích AI" connected={connected} />
      <main className="p-5 md:p-7 space-y-5">
        {groups.map(group => <section key={group.name} className="clean-card p-5 space-y-3">
          <h2 className="font-bold">{group.name}</h2>
          {group.resource.error && <p role="alert" className="text-sm text-red-700">Không tải được dữ liệu. {group.resource.error}</p>}
          {!group.resource.data && !group.resource.error && <p className="text-sm text-slate-500">Đang tải…</p>}
          {group.resource.data?.length === 0 && <p className="text-sm text-slate-500">{group.empty}</p>}
          {group.resource.data?.map((item, index) => <article key={`${item.id || item.alert_id || item.forecast_id || item.device_id || item.station_id || ""}-${index}`} className="rounded-lg border border-slate-200 p-4 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-semibold">{item.device_id || item.station_name || (item.station_id === "device" ? "Toàn trang trại" : item.station_id) || group.name}</h3>
              <span className="text-slate-500">{displayTime(item.generated_at ?? item.event_time ?? item.timestamp ?? item.created_at)}</span>
            </div>
            {item.weather_condition && <p className="mt-2 font-medium">{item.weather_condition}</p>}
            <p className="mt-2 text-slate-700 whitespace-pre-wrap">{item.message_vi || item.message || item.synoptic_analysis || item.synoptic || item.condition || (typeof item.prediction === "string" ? item.prediction : "")}</p>
            {Array.isArray(item.anomalies) && item.anomalies.map((a, i) => <p key={i} className="mt-2 text-slate-700">
              {a.severity && <strong className="mr-2">{a.severity}</strong>}{a.msg}
            </p>)}
            {(item.severity || item.risk_level) && <p className="mt-1 text-slate-600">Mức độ {item.severity || item.risk_level}</p>}
            {typeof item.confidence === "number" && <p className="mt-1 text-slate-600">Độ tin cậy {item.confidence <= 1 ? (item.confidence * 100).toLocaleString("vi-VN") : item.confidence.toLocaleString("vi-VN")}%</p>}
            {item.recommendation && <p className="mt-1 text-slate-600">{item.recommendation}</p>}
            {(item.smart_operational_decisions ?? item.decisions ?? []).filter(decision => typeof decision === "string").map((decision, index) => <p className="mt-2 text-emerald-800" key={index}>{decision}</p>)}
            {item.source && <p className="mt-2 text-xs text-slate-500">{item.source}</p>}
            {item.metrics && <details className="mt-3">
              <summary className="cursor-pointer text-emerald-700 font-medium">Số liệu kèm theo</summary>
              <dl className="mt-2 grid grid-cols-2 gap-2">{Object.entries(item.metrics).map(([key, value]) => (
                <div key={key}><dt className="text-slate-500">{key}</dt><dd>{typeof value === "number" ? value.toLocaleString("vi-VN") : "—"}</dd></div>
              ))}</dl>
            </details>}
          </article>)}
        </section>)}
      </main>
    </div>
  </div>;
}
