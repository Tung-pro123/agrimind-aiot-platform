"use client";

import { useState } from "react";
import { Briefcase, CheckCircle2, LogOut, Mail, ShieldCheck } from "lucide-react";
import Header from "../components/Header";
import Sidebar from "../components/Sidebar";
import { useAuth } from "../components/AuthProvider";
import { useWebSocket } from "../hooks/useWebSocket";

export default function ProfilePage() {
  const { user, isAdmin, isExpert, logout } = useAuth();
  const [signingOut, setSigningOut] = useState(false);
  const connected = useWebSocket(() => {}, !isAdmin && !isExpert);

  const initials = (user?.name || user?.email || "A")
    .split(/\s+/)
    .map(part => part[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();

  async function handleLogout() {
    setSigningOut(true);
    await logout();
  }

  return (
    <div className="min-h-screen bg-[#F6F8F7] text-slate-900">
      <Sidebar activePage="Profile" />
      <div className="md:ml-64">
        <Header title="Tài khoản cá nhân" connected={connected} />
        <main className="p-5 md:p-7 max-w-3xl space-y-5">
          <section className="clean-card p-6 md:p-7 space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-100 pb-5">
              <div className="flex items-center gap-4">
                <div
                  className={`h-14 w-14 rounded-2xl text-white text-lg font-bold flex items-center justify-center shadow-sm ${
                    isAdmin
                      ? "bg-gradient-to-br from-slate-800 to-slate-900"
                      : "bg-gradient-to-br from-emerald-600 to-emerald-800"
                  }`}
                >
                  {initials}
                </div>
                <div>
                  <h2 className="text-xl font-bold text-slate-900">{user?.name || "Người dùng"}</h2>
                  <p className="text-sm text-slate-500 mt-0.5">{user?.roleLabel || "Người dùng"}</p>
                </div>
              </div>
              <span className="status-badge status-badge-healthy">
                <CheckCircle2 size={13} /> Đang hoạt động
              </span>
            </div>

            <dl className="grid sm:grid-cols-3 gap-4 text-sm">
              <div className="rounded-xl bg-[#F6F8F7] border border-slate-200/70 p-4">
                <dt className="flex items-center gap-1.5 text-xs font-semibold text-slate-500">
                  <Mail size={14} className="text-emerald-700" /> Email
                </dt>
                <dd className="mt-1.5 font-semibold text-slate-900 break-all">{user?.email || "—"}</dd>
              </div>
              <div className="rounded-xl bg-[#F6F8F7] border border-slate-200/70 p-4">
                <dt className="flex items-center gap-1.5 text-xs font-semibold text-slate-500">
                  <Briefcase size={14} className="text-emerald-700" /> Vai trò
                </dt>
                <dd className="mt-1.5 font-semibold text-slate-900">{user?.roleLabel || "Người dùng"}</dd>
              </div>
              <div className="rounded-xl bg-[#F6F8F7] border border-slate-200/70 p-4">
                <dt className="flex items-center gap-1.5 text-xs font-semibold text-slate-500">
                  <ShieldCheck size={14} className="text-emerald-700" /> Phạm vi truy cập
                </dt>
                <dd className="mt-1.5 font-semibold text-slate-900">
                  {isAdmin ? "Quản trị & Kiểm duyệt" : isExpert ? "Diễn đàn & Kho tri thức" : "Chức năng nông trại & Diễn đàn"}
                </dd>
              </div>
            </dl>

            <div className="pt-2 flex flex-wrap items-center justify-between gap-3 border-t border-slate-100">
              <p className="text-xs text-slate-500">
                {isAdmin
                  ? "Tài khoản quản trị viên chỉ dùng để cấp, phân quyền và quản lý tài khoản hệ thống."
                  : "Bạn có thể đăng xuất để chuyển sang tài khoản khác."}
              </p>
              <button
                type="button"
                disabled={signingOut}
                onClick={handleLogout}
                className="inline-flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-sm font-semibold text-rose-700 hover:bg-rose-100 disabled:opacity-50 transition-colors"
              >
                <LogOut size={16} />
                {signingOut ? "Đang đăng xuất…" : "Đăng xuất"}
              </button>
            </div>
          </section>
        </main>
      </div>
    </div>
  );
}
