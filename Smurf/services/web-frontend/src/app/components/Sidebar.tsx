"use client";

import Link from "next/link";
import {
  Activity,
  Award,
  BookOpen,
  BrainCircuit,
  ClipboardList,
  LayoutDashboard,
  Leaf,
  MessagesSquare,
  Radio,
  Settings,
  ShieldCheck,
  Sprout,
  UserRound,
  Users,
} from "lucide-react";
import { useAuth } from "./AuthProvider";

const userNavItems = [
  { name: "Overview", label: "Tổng quan", icon: LayoutDashboard, href: "/" },
  { name: "Live Sensors", label: "Cảm biến", icon: Activity, href: "/live-sensors" },
  { name: "Crops", label: "Cây trồng", icon: Leaf, href: "/crops" },
  { name: "Community", label: "Diễn đàn", icon: MessagesSquare, href: "/community" },
  { name: "Knowledge", label: "Hỏi đáp RAG", icon: BookOpen, href: "/knowledge" },
  { name: "Simulation", label: "Mô phỏng IoT", icon: Radio, href: "/simulation" },
  { name: "AI Insights", label: "Phân tích AI", icon: BrainCircuit, href: "/ai-insights" },
  { name: "Plans & Tasks", label: "Kế hoạch & việc", icon: ClipboardList, href: "/plans-tasks" },
  { name: "Settings", label: "Kết nối IoT", icon: Settings, href: "/settings" },
  { name: "Profile", label: "Tài khoản", icon: UserRound, href: "/profile" },
];

const expertNavItems = [
  { name: "Community", label: "Diễn đàn hỏi đáp", icon: MessagesSquare, href: "/community" },
  { name: "Knowledge", label: "Kho tri thức RAG", icon: BookOpen, href: "/knowledge" },
  { name: "Profile", label: "Tài khoản cá nhân", icon: UserRound, href: "/profile" },
];

const adminNavItems = [
  { name: "AdminAccounts", label: "Quản lý tài khoản", icon: Users, href: "/admin/accounts" },
  { name: "Community", label: "Kiểm duyệt Diễn đàn", icon: MessagesSquare, href: "/community" },
  { name: "Knowledge", label: "Kho tri thức RAG", icon: BookOpen, href: "/knowledge" },
  { name: "Profile", label: "Tài khoản cá nhân", icon: UserRound, href: "/profile" },
];

export default function Sidebar({ activePage = "Overview" }: { activePage?: string }) {
  const { user, isAdmin, isExpert } = useAuth();
  const navItems = isAdmin ? adminNavItems : isExpert ? expertNavItems : userNavItems;
  const homeHref = isAdmin ? "/admin/accounts" : isExpert ? "/community" : "/";
  const initials = (user?.name || user?.email || "A")
    .split(/\s+/)
    .map(part => part[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();

  return (
    <aside className="bg-white border-b border-slate-200/80 md:fixed md:inset-y-0 md:left-0 md:w-64 md:border-r md:border-b-0 z-40 flex flex-col">
      <Link
        href={homeHref}
        className="flex items-center gap-3 border-b border-slate-100 h-[60px] md:h-[72px] px-5 shrink-0"
      >
        <span
          className={`h-9 w-9 rounded-xl text-white flex items-center justify-center shadow-sm ${
            isAdmin
              ? "bg-gradient-to-br from-slate-800 to-slate-900"
              : "bg-gradient-to-br from-emerald-600 to-emerald-700"
          }`}
        >
          {isAdmin ? <ShieldCheck size={20} /> : isExpert ? <Award size={20} /> : <Sprout size={20} />}
        </span>
        <span className="flex flex-col">
          <span className="text-[17px] font-bold tracking-tight text-slate-900 leading-tight">AgriMind</span>
          <span className={`text-[11px] font-semibold ${isAdmin ? "text-slate-600" : "text-emerald-700"}`}>
            {isAdmin ? "Cổng Quản trị hệ thống" : isExpert ? "Cổng Chuyên gia nông nghiệp" : "Đội SMURF · Smart Farm"}
          </span>
        </span>
      </Link>

      <nav
        aria-label="Điều hướng chính"
        className="flex md:flex-col flex-1 overflow-x-auto md:overflow-y-auto py-2.5 md:py-4 px-3 gap-1"
      >
        {navItems.map(item => {
          const active = activePage === item.name;
          return (
            <Link
              key={item.name}
              href={item.href}
              aria-current={active ? "page" : undefined}
              className={`shrink-0 flex items-center gap-2.5 px-3.5 py-2.5 rounded-xl text-[13.5px] transition-all ${
                active
                  ? "bg-emerald-50 text-emerald-800 font-semibold border border-emerald-200/70 shadow-sm"
                  : "text-slate-600 font-medium border border-transparent hover:bg-slate-50 hover:text-slate-900"
              }`}
            >
              <item.icon size={18} className={active ? "text-emerald-700" : "text-slate-400"} />
              <span>{item.label}</span>
            </Link>
          );
        })}
      </nav>

      {user && (
        <Link
          href="/profile"
          className="hidden md:flex items-center gap-3 m-3 p-3 rounded-xl bg-[#F6F8F7] border border-slate-200/70 hover:border-emerald-300 transition-colors"
        >
          <span
            className={`h-9 w-9 rounded-full text-white text-xs font-bold flex items-center justify-center shrink-0 ${
              isAdmin ? "bg-slate-800" : "bg-emerald-700"
            }`}
          >
            {initials}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-[13px] font-semibold text-slate-900 truncate">{user.name}</span>
            <span className="block text-[11px] text-slate-500 truncate">{user.roleLabel}</span>
          </span>
        </Link>
      )}
    </aside>
  );
}
