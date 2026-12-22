"use client";

import { useEffect, useState } from "react";
import Sidebar from "../components/Sidebar";
import Header from "../components/Header";
import { useApiResource } from "../hooks/useApiResource";
import { useWebSocket } from "../hooks/useWebSocket";
import { apiOrigin, displayTime, webSocketUrl } from "../lib/api";

export default function SettingsPage() {
  const health = useApiResource<{ status: string; timestamp: number }>("/health");
  const connected = useWebSocket(() => {});
  const [urls, setUrls] = useState({ api: "", ws: "" });
  useEffect(() => setUrls({ api: apiOrigin(), ws: webSocketUrl() }), []);
  return <div className="min-h-screen bg-[#F6F8F7]">
    <Sidebar activePage="Settings" />
    <div className="md:ml-64">
      <Header title="Kết nối hệ thống" connected={connected} />
      <main className="p-5 md:p-7">
        <section className="clean-card p-5 space-y-4">
          <h2 className="font-bold">Kiểm tra kết nối</h2>
          <dl className="text-sm space-y-2">
            <div><dt className="font-semibold">REST API</dt><dd className="text-slate-600 break-all">{urls.api}</dd></div>
            <div><dt className="font-semibold">WebSocket</dt><dd className="text-slate-600 break-all">{urls.ws}</dd></div>
            <div><dt className="font-semibold">Trạng thái REST API</dt><dd role="status" className="text-slate-600">{health.error ? `Lỗi kết nối: ${health.error}` : health.data ? `${health.data.status} · ${displayTime(health.data.timestamp)}` : "Đang kiểm tra…"}</dd></div>
          </dl>
          <button type="button" onClick={health.refresh} className="rounded-md border border-emerald-700 text-emerald-700 px-3 py-2 text-sm font-semibold">Kiểm tra lại</button>
        </section>
      </main>
    </div>
  </div>;
}
