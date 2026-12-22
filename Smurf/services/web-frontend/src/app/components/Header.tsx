"use client";

import Link from "next/link";
import { Award, Bell, LogOut, ShieldCheck, WifiOff } from "lucide-react";
import { useAuth } from "./AuthProvider";

interface HeaderProps {
  title: string;
  connected?: boolean;
}

export default function Header({ title, connected = false }: HeaderProps) {
  const { user, isAdmin, isExpert, logout } = useAuth();

  return (
    <header className="min-h-[72px] bg-white/90 backdrop-blur-md border-b border-slate-200/80 flex flex-wrap items-center justify-between gap-3 px-5 md:px-7 md:sticky top-0 z-30 py-2.5">
      <h1 className="text-xl font-bold tracking-tight text-slate-900">{title}</h1>

      <div className="flex items-center gap-2.5 flex-wrap">
        {isAdmin ? (
          <span className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-slate-100 px-3 py-1 text-xs font-semibold text-slate-700">
            <ShieldCheck size={14} className="text-emerald-700" />
            Quản trị viên
          </span>
        ) : isExpert ? (
          <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-800">
            <Award size={14} className="text-emerald-700" />
            Chuyên gia nông nghiệp
          </span>
        ) : (
          <>
            <span
              className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 text-xs font-semibold ${
                connected
                  ? "bg-emerald-50 border-emerald-200/80 text-emerald-700"
                  : "bg-slate-100 border-slate-200 text-slate-600"
              }`}
            >
              {connected ? (
                <span className="h-2 w-2 rounded-full bg-emerald-500 live-pulse" />
              ) : (
                <WifiOff size={13} />
              )}
              {connected ? "Trực tuyến" : "Mất kết nối"}
            </span>

            <Link
              href="/ai-insights"
              className="hidden sm:inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:border-emerald-300 hover:text-emerald-700 transition-colors"
            >
              <Bell size={14} />
              Cảnh báo
            </Link>
          </>
        )}

        {user && (
          <div className="flex items-center gap-2 pl-2 border-l border-slate-200/90">
            <Link
              href="/profile"
              className="hidden md:flex flex-col text-right leading-tight hover:opacity-80"
              title={user.email}
            >
              <span className="text-xs font-semibold text-slate-800 max-w-[150px] truncate">{user.name}</span>
              <span className="text-[11px] text-slate-500 max-w-[150px] truncate">{user.roleLabel}</span>
            </Link>
            <button
              type="button"
              onClick={logout}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:border-rose-200 hover:bg-rose-50 hover:text-rose-700 transition-colors"
            >
              <LogOut size={14} />
              Đăng xuất
            </button>
          </div>
        )}
      </div>
    </header>
  );
}
