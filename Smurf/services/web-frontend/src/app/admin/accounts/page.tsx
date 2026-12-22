"use client";

import { useState, type FormEvent } from "react";
import {
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  Search,
  ShieldCheck,
  Trash2,
  Unlock,
  UserPlus,
  Users,
} from "lucide-react";
import Header from "../../components/Header";
import Sidebar from "../../components/Sidebar";
import { useAuth } from "../../components/AuthProvider";
import { useApiResource } from "../../hooks/useApiResource";
import { readApi } from "../../lib/api";
import type { AdminUserRecord, AdminUsersResponse, RoleCode } from "../../lib/types";

const ROLE_OPTIONS: { code: RoleCode; label: string }[] = [
  { code: "EXPERT", label: "Chuyên gia nông nghiệp" },
  { code: "MANAGER", label: "Quản lý nông trại" },
  { code: "TECHNICIAN", label: "Kỹ thuật viên" },
  { code: "SUPERVISOR", label: "Giám sát khu trồng" },
  { code: "USER", label: "Người dùng" },
  { code: "ADMIN", label: "Quản trị viên" },
];

function roleBadgeStyle(role: RoleCode) {
  if (role === "ADMIN") return "bg-slate-900 text-white border-slate-800";
  if (role === "EXPERT") return "bg-emerald-700 text-white border-emerald-700";
  if (role === "MANAGER") return "bg-emerald-50 text-emerald-800 border-emerald-200";
  if (role === "TECHNICIAN") return "bg-sky-50 text-sky-800 border-sky-200";
  if (role === "SUPERVISOR") return "bg-violet-50 text-violet-800 border-violet-200";
  return "bg-slate-100 text-slate-700 border-slate-200";
}

function formatDate(ts: number) {
  if (!ts) return "—";
  return new Date(ts).toLocaleDateString("vi-VN", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });
}

export default function AdminAccountsPage() {
  const { user: currentAdmin } = useAuth();
  const usersRes = useApiResource<AdminUsersResponse>("/admin/users", 15000);

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<RoleCode>("EXPERT");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);

  const [search, setSearch] = useState("");
  const [roleFilter, setRoleFilter] = useState<string>("ALL");

  const [busyId, setBusyId] = useState<number | null>(null);
  const [creating, setCreating] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [resetTarget, setResetTarget] = useState<AdminUserRecord | null>(null);
  const [resetPassword, setResetPassword] = useState("");

  const [notice, setNotice] = useState("");
  const [actionError, setActionError] = useState("");

  const users = usersRes.data?.data ?? [];
  const filtered = users.filter(item => {
    const matchesRole = roleFilter === "ALL" || item.role === roleFilter;
    const q = search.trim().toLowerCase();
    const matchesQuery =
      !q || item.name.toLowerCase().includes(q) || item.email.toLowerCase().includes(q);
    return matchesRole && matchesQuery;
  });

  const activeCount = users.filter(u => u.active).length;
  const staffCount = users.filter(u => ["EXPERT", "MANAGER", "TECHNICIAN", "SUPERVISOR"].includes(u.role)).length;
  const publicUserCount = users.filter(u => u.role === "USER").length;

  async function handleCreate(event: FormEvent) {
    event.preventDefault();
    setNotice("");
    setActionError("");
    if (!name.trim()) {
      setActionError("Vui lòng nhập họ tên cho tài khoản mới.");
      return;
    }
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email.trim())) {
      setActionError("Vui lòng nhập địa chỉ email hợp lệ.");
      return;
    }
    if (password.length < 6 || password.length > 128) {
      setActionError("Mật khẩu cần dài từ 6 đến 128 ký tự.");
      return;
    }

    setCreating(true);
    try {
      const created = await readApi<AdminUserRecord>("/admin/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: name.trim(),
          email: email.trim().toLowerCase(),
          role,
          password,
        }),
      });
      setName("");
      setEmail("");
      setPassword("");
      setNotice(`Đã cấp tài khoản ${created.email} với vai trò ${created.roleLabel}.`);
      usersRes.refresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Không thể tạo tài khoản.");
    } finally {
      setCreating(false);
    }
  }

  async function handleUpdate(target: AdminUserRecord, patch: { role?: RoleCode; active?: boolean; password?: string }) {
    setNotice("");
    setActionError("");
    setBusyId(target.id);
    try {
      const updated = await readApi<AdminUserRecord>(`/admin/users/${target.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      if (patch.password) {
        setNotice(`Đã đặt lại mật khẩu cho ${updated.email}.`);
        setResetTarget(null);
        setResetPassword("");
      } else if (patch.role) {
        setNotice(`Đã đổi vai trò của ${updated.email} thành ${updated.roleLabel}.`);
      } else if (patch.active !== undefined) {
        setNotice(updated.active ? `Đã mở khóa tài khoản ${updated.email}.` : `Đã khóa tài khoản ${updated.email}.`);
      }
      usersRes.refresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Không thể cập nhật tài khoản.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleDelete(target: AdminUserRecord) {
    setNotice("");
    setActionError("");
    setBusyId(target.id);
    try {
      await readApi(`/admin/users/${target.id}`, { method: "DELETE" });
      setConfirmDeleteId(null);
      setNotice(`Đã xóa tài khoản ${target.email}.`);
      usersRes.refresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Không thể xóa tài khoản.");
    } finally {
      setBusyId(null);
    }
  }

  async function submitResetPassword(event: FormEvent) {
    event.preventDefault();
    if (!resetTarget) return;
    if (resetPassword.length < 6 || resetPassword.length > 128) {
      setActionError("Mật khẩu mới cần dài từ 6 đến 128 ký tự.");
      return;
    }
    await handleUpdate(resetTarget, { password: resetPassword });
  }

  return (
    <div className="min-h-screen bg-[#F6F8F7]">
      <Sidebar activePage="AdminAccounts" />
      <div className="md:ml-64">
        <Header title="Quản lý tài khoản" />
        <main className="max-w-7xl mx-auto p-5 md:p-7 space-y-6">
          {/* Admin Portal Hero */}
          <section className="auth-hero-panel rounded-2xl text-white p-6 md:p-7 flex flex-wrap items-center justify-between gap-5 shadow-md">
            <div className="space-y-1.5 max-w-2xl">
              <div className="inline-flex items-center gap-2 text-xs font-semibold text-emerald-200">
                <ShieldCheck size={16} /> Cổng Quản trị viên · Phân quyền & Cấp phát tài khoản
              </div>
              <h2 className="text-2xl md:text-[26px] font-bold text-white tracking-tight">
                Quản lý tài khoản AgriMind
              </h2>
              <p className="text-sm text-emerald-100/90 leading-relaxed">
                Khách tự đăng ký chỉ nhận quyền <strong>Người dùng</strong>. Mọi tài khoản vận hành nội bộ khác
                (Quản lý nông trại, Kỹ thuật viên, Giám sát khu trồng, Quản trị viên) do bạn cấp và quản lý tại đây.
              </p>
            </div>

            <div className="grid grid-cols-3 gap-3">
              <div className="rounded-xl bg-[#04231A]/75 border border-emerald-400/20 px-4 py-3 text-center">
                <p className="text-xs text-emerald-200/85">Tổng tài khoản</p>
                <p className="mt-1 text-2xl font-bold font-mono text-white">{users.length}</p>
              </div>
              <div className="rounded-xl bg-[#04231A]/75 border border-emerald-400/20 px-4 py-3 text-center">
                <p className="text-xs text-emerald-200/85">Đang hoạt động</p>
                <p className="mt-1 text-2xl font-bold font-mono text-emerald-300">{activeCount}</p>
              </div>
              <div className="rounded-xl bg-[#04231A]/75 border border-emerald-400/20 px-4 py-3 text-center">
                <p className="text-xs text-emerald-200/85">Nhân sự / User</p>
                <p className="mt-1 text-2xl font-bold font-mono text-white">
                  {staffCount}/{publicUserCount}
                </p>
              </div>
            </div>
          </section>

          {notice && (
            <p role="status" className="rounded-xl bg-emerald-50 border border-emerald-200 px-4 py-3 text-sm font-medium text-emerald-900 flex items-center gap-2">
              <CheckCircle2 size={17} className="text-emerald-700 shrink-0" />
              <span>{notice}</span>
            </p>
          )}
          {(actionError || usersRes.error) && (
            <p role="alert" className="rounded-xl bg-rose-50 border border-rose-200 px-4 py-3 text-sm font-medium text-rose-700">
              {actionError || usersRes.error}
            </p>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            {/* Create Account Form */}
            <section className="lg:col-span-4 clean-card p-5 md:p-6 space-y-4">
              <div className="flex items-center gap-2.5 border-b border-slate-100 pb-3.5">
                <span className="p-2 rounded-xl bg-emerald-50 text-emerald-700">
                  <UserPlus size={18} />
                </span>
                <div>
                  <h2 className="font-bold text-slate-900 text-base">Cấp tài khoản mới</h2>
                  <p className="text-xs text-slate-500">Tạo tài khoản và gán vai trò trực tiếp</p>
                </div>
              </div>

              <form onSubmit={handleCreate} className="space-y-3.5" noValidate>
                <div>
                  <label htmlFor="new-name" className="block text-xs font-semibold text-slate-700 mb-1">
                    Họ và tên
                  </label>
                  <input
                    id="new-name"
                    type="text"
                    required
                    maxLength={80}
                    value={name}
                    onChange={e => setName(e.target.value)}
                    placeholder="Trần Minh Quân"
                    className="input-field"
                  />
                </div>

                <div>
                  <label htmlFor="new-email" className="block text-xs font-semibold text-slate-700 mb-1">
                    Email đăng nhập
                  </label>
                  <input
                    id="new-email"
                    type="email"
                    required
                    value={email}
                    onChange={e => setEmail(e.target.value)}
                    placeholder="kythuat@agrimind.vn"
                    className="input-field"
                  />
                </div>

                <div>
                  <label htmlFor="new-role" className="block text-xs font-semibold text-slate-700 mb-1">
                    Vai trò được cấp
                  </label>
                  <select
                    id="new-role"
                    value={role}
                    onChange={e => setRole(e.target.value as RoleCode)}
                    className="input-field"
                  >
                    {ROLE_OPTIONS.map(opt => (
                      <option key={opt.code} value={opt.code}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label htmlFor="new-password" className="block text-xs font-semibold text-slate-700 mb-1">
                    Mật khẩu khởi tạo
                  </label>
                  <div className="relative">
                    <input
                      id="new-password"
                      type={showPassword ? "text" : "password"}
                      required
                      minLength={6}
                      maxLength={128}
                      value={password}
                      onChange={e => setPassword(e.target.value)}
                      placeholder="Tối thiểu 6 ký tự"
                      className="input-field pr-10"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword(v => !v)}
                      aria-label={showPassword ? "Ẩn mật khẩu" : "Hiện mật khẩu"}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700"
                    >
                      {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                    </button>
                  </div>
                </div>

                <button type="submit" disabled={creating} className="btn-primary w-full mt-1">
                  <UserPlus size={16} />
                  {creating ? "Đang tạo tài khoản…" : "Tạo tài khoản"}
                </button>
              </form>
            </section>

            {/* Accounts Directory */}
            <section className="lg:col-span-8 clean-card p-5 md:p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <Users size={18} className="text-emerald-700" />
                  <h2 className="font-bold text-slate-900 text-base">Danh sách tài khoản ({filtered.length})</h2>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative">
                    <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                    <input
                      type="search"
                      value={search}
                      onChange={e => setSearch(e.target.value)}
                      placeholder="Tìm tên hoặc email…"
                      className="input-field py-2 pl-9 w-52 text-xs"
                    />
                  </div>
                  <select
                    aria-label="Lọc theo vai trò"
                    value={roleFilter}
                    onChange={e => setRoleFilter(e.target.value)}
                    className="input-field py-2 w-auto text-xs"
                  >
                    <option value="ALL">Tất cả vai trò</option>
                    {ROLE_OPTIONS.map(opt => (
                      <option key={opt.code} value={opt.code}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {resetTarget && (
                <form
                  onSubmit={submitResetPassword}
                  className="rounded-xl bg-amber-50 border border-amber-200 p-4 flex flex-wrap items-center gap-3"
                >
                  <div className="text-xs text-amber-950 flex-1 min-w-[180px]">
                    Đặt mật khẩu mới cho <strong>{resetTarget.email}</strong>
                  </div>
                  <input
                    type="password"
                    minLength={6}
                    maxLength={128}
                    required
                    value={resetPassword}
                    onChange={e => setResetPassword(e.target.value)}
                    placeholder="Mật khẩu mới (≥ 6 ký tự)"
                    className="input-field py-1.5 w-48 text-xs"
                  />
                  <button
                    type="submit"
                    disabled={busyId === resetTarget.id}
                    className="btn-primary py-1.5 px-3 text-xs"
                  >
                    Lưu mật khẩu
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setResetTarget(null);
                      setResetPassword("");
                    }}
                    className="btn-secondary py-1.5 px-3 text-xs"
                  >
                    Hủy
                  </button>
                </form>
              )}

              <div className="overflow-x-auto">
                <table className="min-w-full text-left text-sm">
                  <thead className="bg-slate-50 text-slate-500 text-xs font-semibold border-y border-slate-100">
                    <tr>
                      <th className="py-2.5 px-2.5">Tài khoản</th>
                      <th className="py-2.5 px-2">Vai trò</th>
                      <th className="py-2.5 px-2">Trạng thái</th>
                      <th className="py-2.5 px-2 text-right">Thao tác</th>
                    </tr>
                  </thead>
                  <tbody>
                    {!usersRes.data && !usersRes.error && (
                      <tr>
                        <td colSpan={4} className="p-6 text-center text-slate-500 text-sm">
                          Đang tải danh sách tài khoản…
                        </td>
                      </tr>
                    )}
                    {usersRes.data && filtered.length === 0 && (
                      <tr>
                        <td colSpan={4} className="p-6 text-center text-slate-500 text-sm">
                          Không có tài khoản nào khớp bộ lọc.
                        </td>
                      </tr>
                    )}
                    {filtered.map(item => {
                      const isSelf = item.id === currentAdmin?.id;
                      const isBusy = busyId === item.id;
                      const initials = item.name
                        .split(/\s+/)
                        .map(p => p[0])
                        .join("")
                        .slice(0, 2)
                        .toUpperCase();
                      return (
                        <tr key={item.id} className="border-b border-slate-100 hover:bg-slate-50/70">
                          <td className="py-2.5 px-2.5">
                            <div className="flex items-center gap-2.5">
                              <span
                                className={`h-8 w-8 rounded-full text-xs font-bold flex items-center justify-center shrink-0 ${
                                  item.role === "ADMIN"
                                    ? "bg-slate-900 text-white"
                                    : "bg-emerald-100 text-emerald-800"
                                }`}
                              >
                                {initials}
                              </span>
                              <div className="min-w-0">
                                <p className="font-semibold text-[13px] text-slate-900 flex items-center gap-1.5">
                                  <span className="truncate max-w-[175px]">{item.name}</span>
                                  {isSelf && (
                                    <span className="rounded-full bg-emerald-100 text-emerald-800 px-1.5 py-0.5 text-[10px] font-semibold">
                                      Bạn
                                    </span>
                                  )}
                                </p>
                                <p className="text-[11px] text-slate-500 truncate max-w-[195px]">
                                  {item.email} · {formatDate(item.createdAt)}
                                </p>
                              </div>
                            </div>
                          </td>

                          <td className="py-2.5 px-2">
                            {isSelf ? (
                              <span className={`inline-flex rounded-full border px-2.5 py-0.5 text-xs font-semibold ${roleBadgeStyle(item.role)}`}>
                                {item.roleLabel}
                              </span>
                            ) : (
                              <select
                                aria-label={`Vai trò của ${item.email}`}
                                disabled={isBusy}
                                value={item.role}
                                onChange={e => handleUpdate(item, { role: e.target.value as RoleCode })}
                                className={`rounded-lg border px-2 py-1 text-xs font-semibold cursor-pointer ${roleBadgeStyle(item.role)}`}
                              >
                                {ROLE_OPTIONS.map(opt => (
                                  <option key={opt.code} value={opt.code} className="bg-white text-slate-900">
                                    {opt.label}
                                  </option>
                                ))}
                              </select>
                            )}
                          </td>

                          <td className="py-2.5 px-2">
                            <span
                              className={`status-badge ${
                                item.active ? "status-badge-healthy" : "status-badge-critical"
                              }`}
                            >
                              {item.active ? "Hoạt động" : "Đã khóa"}
                            </span>
                          </td>

                          <td className="py-2.5 px-2 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => {
                                  setResetTarget(item);
                                  setResetPassword("");
                                  setActionError("");
                                }}
                                title="Đặt lại mật khẩu"
                                className="p-2 rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-40"
                              >
                                <KeyRound size={14} />
                              </button>

                              {!isSelf && (
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => handleUpdate(item, { active: !item.active })}
                                  title={item.active ? "Khóa tài khoản" : "Mở khóa tài khoản"}
                                  className="p-2 rounded-lg border border-slate-200 text-slate-600 hover:bg-amber-50 hover:text-amber-700 hover:border-amber-200 disabled:opacity-40"
                                >
                                  {item.active ? <Lock size={14} /> : <Unlock size={14} />}
                                </button>
                              )}

                              {!isSelf &&
                                (confirmDeleteId === item.id ? (
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => handleDelete(item)}
                                    className="rounded-lg bg-rose-600 text-white px-2.5 py-1.5 text-xs font-semibold hover:bg-rose-700 disabled:opacity-40"
                                  >
                                    Xóa ngay?
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => setConfirmDeleteId(item.id)}
                                    title="Xóa tài khoản"
                                    className="p-2 rounded-lg border border-slate-200 text-slate-600 hover:bg-rose-50 hover:text-rose-700 hover:border-rose-200 disabled:opacity-40"
                                  >
                                    <Trash2 size={14} />
                                  </button>
                                ))}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
          </div>
        </main>
      </div>
    </div>
  );
}
