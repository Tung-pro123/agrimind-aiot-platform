"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Activity, ArrowUpRight, CheckCircle2, CloudLightning, CloudRain, Droplets, Gauge, Pause, Radio, RotateCcw, Sun, ThermometerSun, Wind } from "lucide-react";
import Header from "../components/Header";
import Sidebar from "../components/Sidebar";
import { useApiResource } from "../hooks/useApiResource";
import { useWebSocket } from "../hooks/useWebSocket";
import { displayTime, notifyUnauthorized } from "../lib/api";

const scenarios = [
  { mode: "storm", title: "Phát tín hiệu mưa bão", hint: "Mưa lớn và gió mạnh", icon: CloudLightning, expected: "STORM" },
  { mode: "rain", title: "Mưa lớn", hint: "Gió nhẹ để thử đối chứng", icon: CloudRain, expected: "RAIN" },
  { mode: "drought", title: "Hạn hán", hint: "Độ ẩm đất giảm mạnh", icon: ThermometerSun, expected: "DRY_SOIL" },
  { mode: "pump_fault", title: "Lỗi máy bơm", hint: "Có điện nhưng mất dòng nước", icon: Gauge, expected: "PUMP_FAULT" },
  { mode: "normal", title: "Bình thường", hint: "Trở về dữ liệu nền", icon: Sun, expected: "" },
];
const metrics = [
  ["WEATHER_01", "rainfall", "Cường độ mưa", "mm/h", CloudRain],
  ["WEATHER_01", "wind_speed", "Tốc độ gió", "m/s", Wind],
  ["WEATHER_01", "humidity", "Độ ẩm không khí", "%", Droplets],
  ["SOIL_01", "soil_moisture", "Độ ẩm đất", "%", Sun],
  ["PUMP_01", "power", "Công suất bơm", "W", Activity],
  ["PUMP_01", "flow_rate", "Lưu lượng nước", "L/phút", Gauge],
] as const;

interface Source { mode: string; run_id: string; started_at: number; cycles: number; connected: boolean }
interface Reading { device_id: string; age_sec: number; raw?: Record<string, number | string> }
interface Detection { simulation_id: string; signal: string; message_vi: string; created_at: number }

async function control(mode?: string): Promise<Source> {
  const response = await fetch(mode ? "/api/simulation?mode=" + mode : "/api/simulation", {
    method: mode ? "POST" : "GET", cache: "no-store",
  });
  const body = await response.json();
  if (response.status === 401) {
    notifyUnauthorized();
  }
  if (!response.ok) throw new Error(body.message);
  return body;
}

export default function SimulationPage() {
  const [source, setSource] = useState<Source>();
  const [error, setError] = useState("");
  const [actionError, setActionError] = useState("");
  const [busy, setBusy] = useState(false);
  const [detected, setDetected] = useState<Detection>();
  const latest = useApiResource<Reading[]>("/telemetry/latest", 1500);
  const alerts = useApiResource<Detection[]>("/alerts", 3000);
  const connected = useWebSocket(event => {
    if (event.type === "ALERT_EVENT" && event.data.simulation_id === source?.run_id && event.data.signal)
      setDetected(event.data);
  });
  useEffect(() => {
    if (busy) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const next = await control();
        if (!disposed) { setSource(next); setError(""); }
      } catch (e) {
        if (!disposed) setError(e instanceof Error ? e.message : "Mất kết nối nguồn phát.");
      }
      if (!disposed) timer = setTimeout(poll, 1500);
    }
    poll();
    return () => { disposed = true; clearTimeout(timer); };
  }, [busy]);

  async function switchMode(mode: string) {
    setBusy(true);
    setActionError("");
    try {
      setSource(await control(mode));
      setDetected(undefined);
      setError("");
      latest.refresh();
      alerts.refresh();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Không đổi được kịch bản.");
    } finally { setBusy(false); }
  }

  const paused = source?.mode === "paused";
  const scenario = scenarios.find(s => s.mode === source?.mode);
  const readings = (latest.data ?? []).filter(r => source && r.raw?.simulation_id === source.run_id && r.age_sec < 10);
  const saved = alerts.data?.find(a => source && a.simulation_id === source.run_id && a.signal);
  const hit = detected && detected.simulation_id === source?.run_id ? detected : saved;
  const healthy = source?.connected && !error && !latest.error && !alerts.error;
  const waiting = !source || readings.length < 6;
  const title = paused ? "Đã tạm dừng phát" : hit ? (scenario?.expected === hit.signal ? "Phát hiện đúng kịch bản" : "Có cảnh báo khác dự kiến")
    : !healthy ? "Đang kiểm tra kết nối" : waiting ? "Chờ dữ liệu mới" : !scenario?.expected ? "Đang theo dõi dữ liệu nền"
    : source.cycles >= 6 ? "Chưa nhận được cảnh báo" : "Đang chờ xác nhận từ bộ phân tích";

  return <div className="min-h-screen bg-[#F6F8F7]">
    <Sidebar activePage="Simulation" />
    <div className="md:ml-64">
      <Header title="Mô phỏng IoT" connected={connected} />
      <main className="max-w-7xl mx-auto p-5 md:p-7 space-y-5">
        <section className="auth-hero-panel rounded-2xl text-white p-6 md:p-7 flex flex-wrap justify-between items-center gap-5 shadow-md">
          <div>
            <div className="text-emerald-200 flex items-center gap-2 text-xs font-semibold"><Radio size={16}/> Nguồn mô phỏng nội bộ · 6 thiết bị · 2 giây/lượt</div>
            <h2 className="text-2xl md:text-[26px] font-bold text-white mt-2">{paused ? "Tạm dừng" : source?.mode === "storm" ? "Mưa bão" : scenario?.title || "Đang kết nối"}</h2>
            <p className="mt-2 text-sm text-emerald-100">{error ? "Mất kết nối nguồn" : source?.connected ? "MQTT đã kết nối" : "Đang chờ MQTT"} · {source?.cycles ?? 0} lượt phát · Dùng chung cho mọi tab</p>
          </div>
          <div className="flex flex-wrap gap-3">
            <button disabled={busy || !source || !!error} onClick={() => switchMode("normal")} className="flex gap-2 items-center bg-emerald-200 text-emerald-950 font-semibold text-sm px-4 py-3 rounded-lg disabled:opacity-50"><RotateCcw size={16}/>{paused ? "Phát lại bình thường" : "Khôi phục bình thường"}</button>
            {!paused && <button disabled={busy || !source || !!error} onClick={() => switchMode("paused")} className="flex gap-2 items-center border border-emerald-600 px-4 py-3 text-sm rounded-lg disabled:opacity-50"><Pause size={16}/>Tạm dừng</button>}
          </div>
        </section>
        {(actionError || error || latest.error || alerts.error) && <p role="alert" className="p-3 rounded-lg bg-red-50 text-red-800">{actionError || error || latest.error || alerts.error}</p>}
        <div className="grid lg:grid-cols-[320px_minmax(0,1fr)] gap-5 items-start">
          <section className="clean-card p-5 space-y-3">
            <h2 className="font-bold text-lg">Chọn tín hiệu</h2>
            <p className="text-sm text-slate-600">Bấm để phát liên tục. Chọn lại cùng nút để bắt đầu lượt thử mới.</p>
            {scenarios.filter(s => s.mode !== "normal").map(s => <button key={s.mode} disabled={busy || !source || !!error} aria-pressed={source?.mode === s.mode}
              onClick={() => switchMode(s.mode)}
              className="w-full rounded-xl border border-slate-200 flex gap-3 items-center text-left p-3 hover:border-emerald-500 aria-pressed:bg-emerald-50 aria-pressed:border-emerald-600 disabled:opacity-50">
              <s.icon size={23} className="shrink-0 text-emerald-700"/>
              <span><span className="block font-semibold text-sm">{s.title}</span><span className="text-xs text-slate-600">{s.hint}</span></span>
            </button>)}
          </section>
          <div className="space-y-5">
            <section className="clean-card p-5">
              <div className="flex justify-between items-center gap-2 mb-4"><h2 className="font-bold text-lg">Số đo nhận từ hệ thống</h2><span className="text-sm text-slate-600">{readings.length}/6 thiết bị</span></div>
              <div className="grid grid-cols-2 xl:grid-cols-3 gap-3">
                {metrics.map(([id,key,name,unit,Icon]) => {
                  const value = readings.find(r => r.device_id === id)?.raw?.[key];
                  return <div key={key} className="p-3 bg-slate-50 rounded-lg">
                    <p className="flex gap-2 items-center text-sm text-slate-600"><Icon size={16} className="text-emerald-700"/>{name}</p>
                    <p className="text-2xl font-bold mt-2 tabular-nums">{typeof value === "number" ? value.toLocaleString("vi-VN") : "—"} <span className="font-normal text-sm text-slate-500">{unit}</span></p>
                  </div>;
                })}
              </div>
            </section>
            <section className="clean-card p-5 space-y-3">
              <div className="flex flex-wrap gap-2 justify-between items-center"><h2 className="font-bold text-lg">Kết quả lượt thử</h2>
                <Link className="text-sm text-emerald-700 flex gap-1 items-center" href="/ai-insights">Xem cảnh báo <ArrowUpRight size={15}/></Link>
              </div>
              <div role="status" className={`p-4 rounded-xl ${hit ? "bg-amber-50 text-amber-950" : "bg-slate-50 text-slate-700"}`}>
                <p className="font-semibold flex items-center gap-2">{hit && scenario?.expected === hit.signal && <CheckCircle2 size={18}/>}{title}</p>
                {hit && <p className="text-sm mt-2">{displayTime(hit.created_at)} · {hit.message_vi}</p>}
              </div>
              <p className="text-sm leading-6 text-slate-600">Bộ phân tích cần 3 mẫu liên tiếp. Mưa từ 30 mm/h kèm gió từ 17 m/s được đánh dấu mưa bão. Gió dưới ngưỡng này cho kết quả mưa lớn.</p>
              <p className="text-xs text-slate-500">Ngưỡng dùng cho thử nghiệm phần mềm. Dữ liệu mô phỏng, không phải cảnh báo khí tượng thực tế.</p>
            </section>
          </div>
        </div>
      </main>
    </div>
  </div>;
}
