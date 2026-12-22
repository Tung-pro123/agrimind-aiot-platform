"use client";

import { useState, type FormEvent } from "react";
import {
  Activity,
  ArrowRight,
  BrainCircuit,
  Droplets,
  Eye,
  EyeOff,
  Leaf,
  Lock,
  Mail,
  Sparkles,
  Sprout,
  Thermometer,
  UserRound,
} from "lucide-react";
import { useAuth } from "./AuthProvider";

export default function LoginView() {
  const { login, register } = useAuth();
  const [mode, setMode] = useState<"login" | "register">("login");

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  const isRegister = mode === "register";

  function switchMode(next: "login" | "register") {
    setMode(next);
    setError("");
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setError("");

    const trimmedEmail = email.trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(trimmedEmail)) {
      setError("Vui lòng nhập địa chỉ email hợp lệ.");
      return;
    }
    if (isRegister) {
      if (!name.trim()) {
        setError("Vui lòng nhập họ và tên của bạn.");
        return;
      }
      if (password.length < 6 || password.length > 128) {
        setError("Mật khẩu cần dài từ 6 đến 128 ký tự.");
        return;
      }
      if (password !== confirmPassword) {
        setError("Mật khẩu xác nhận chưa khớp.");
        return;
      }
    } else if (!password) {
      setError("Vui lòng nhập mật khẩu.");
      return;
    }

    setSubmitting(true);
    try {
      if (isRegister) {
        await register({ name: name.trim(), email: trimmedEmail, password });
      } else {
        await login(trimmedEmail, password);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Không thể xác thực tài khoản.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="min-h-screen w-full grid grid-cols-1 lg:grid-cols-12 bg-white">
      {/* Left Visual Brand Showcase */}
      <section className="hidden lg:flex lg:col-span-7 relative overflow-hidden auth-hero-panel text-white p-12 xl:p-16 flex-col justify-between">
        {/* Top brand lockup */}
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3.5">
            <span className="h-11 w-11 rounded-2xl bg-white/15 border border-white/25 backdrop-blur-md flex items-center justify-center text-emerald-200 shadow-lg">
              <Sprout size={24} />
            </span>
            <div>
              <p className="text-xl font-bold tracking-tight text-white leading-none">AgriMind</p>
              <p className="text-xs font-medium text-emerald-200 mt-1">Smart Agriculture Platform · Đội SMURF</p>
            </div>
          </div>
          <span className="inline-flex items-center gap-2 rounded-full bg-white/12 border border-white/20 px-3.5 py-1.5 text-xs font-semibold text-emerald-100 backdrop-blur-md">
            <span className="h-2 w-2 rounded-full bg-emerald-400 live-pulse" />
            IoT + Multi-Agent AI
          </span>
        </div>

        {/* Center value proposition & live-style visual preview */}
        <div className="my-auto py-10 space-y-8 max-w-2xl">
          <div className="space-y-4">
            <h1 className="text-3xl xl:text-[42px] font-bold tracking-tight text-white leading-[1.18]">
              Quản lý nông trại thông minh,
              <span className="block text-emerald-300 mt-1">chẩn đoán riêng cho từng cây trồng</span>
            </h1>
            <p className="text-[15px] xl:text-base text-emerald-100/90 leading-relaxed max-w-xl">
              Theo dõi 6 nhóm cảm biến theo thời gian thực, đối chiếu ngưỡng độ ẩm đất và khí hậu theo từng giống cây,
              và duyệt kế hoạch tưới từ hệ thống trợ lý đa tác tử AI.
            </p>
          </div>

          {/* Visual preview card showing AgriMind's crop-specific diagnosis */}
          <div className="rounded-2xl bg-[#04231A]/75 border border-emerald-400/20 backdrop-blur-md p-5 xl:p-6 shadow-2xl space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-3.5">
              <div className="flex items-center gap-2 text-xs font-semibold text-emerald-200">
                <Sparkles size={15} />
                Minh họa chẩn đoán cùng một mẫu đo tại Khu A
              </div>
              <div className="flex items-center gap-2.5 text-xs font-mono text-white">
                <span className="inline-flex items-center gap-1.5 bg-white/10 border border-white/10 rounded-lg px-2.5 py-1">
                  <Droplets size={13} className="text-sky-300" /> Đất 42%
                </span>
                <span className="inline-flex items-center gap-1.5 bg-white/10 border border-white/10 rounded-lg px-2.5 py-1">
                  <Thermometer size={13} className="text-amber-300" /> Không khí 30,5°C
                </span>
              </div>
            </div>

            <div className="grid grid-cols-3 gap-3">
              <div className="rounded-xl bg-white/[0.08] border border-white/12 p-3.5 space-y-2">
                <p className="text-xs font-semibold text-white">Cà chua · Ra hoa</p>
                <p className="text-[11px] font-mono text-emerald-200/90">Ngưỡng đất 45–65%</p>
                <span className="inline-flex rounded-full bg-amber-400/20 border border-amber-300/40 px-2.5 py-0.5 text-[11px] font-semibold text-amber-200">
                  Thiếu ẩm đất
                </span>
              </div>
              <div className="rounded-xl bg-white/[0.08] border border-white/12 p-3.5 space-y-2">
                <p className="text-xs font-semibold text-white">Xà lách · Phát triển lá</p>
                <p className="text-[11px] font-mono text-emerald-200/90">Ngưỡng KK 16–26°C</p>
                <span className="inline-flex rounded-full bg-rose-400/20 border border-rose-300/40 px-2.5 py-0.5 text-[11px] font-semibold text-rose-200">
                  Nóng & thiếu ẩm
                </span>
              </div>
              <div className="rounded-xl bg-white/[0.08] border border-white/12 p-3.5 space-y-2">
                <p className="text-xs font-semibold text-white">Nha đam · Sinh trưởng</p>
                <p className="text-[11px] font-mono text-emerald-200/90">Ngưỡng đất 20–40%</p>
                <span className="inline-flex rounded-full bg-rose-400/20 border border-rose-300/40 px-2.5 py-0.5 text-[11px] font-semibold text-rose-200">
                  Thừa ẩm đất
                </span>
              </div>
            </div>
          </div>

          {/* 3 compact capability highlights */}
          <div className="grid grid-cols-3 gap-4 pt-1">
            <div className="flex items-start gap-2.5">
              <span className="p-2 rounded-xl bg-white/12 border border-white/10 text-emerald-300 shrink-0">
                <Activity size={16} />
              </span>
              <div>
                <p className="text-xs font-semibold text-white">6 cảm biến IoT</p>
                <p className="text-[11px] text-emerald-100/80 mt-0.5">Cập nhật trực tiếp 2 giây/lượt</p>
              </div>
            </div>
            <div className="flex items-start gap-2.5">
              <span className="p-2 rounded-xl bg-white/12 border border-white/10 text-emerald-300 shrink-0">
                <Leaf size={16} />
              </span>
              <div>
                <p className="text-xs font-semibold text-white">Ngưỡng theo cây</p>
                <p className="text-[11px] text-emerald-100/80 mt-0.5">Tùy chỉnh linh hoạt từng giai đoạn</p>
              </div>
            </div>
            <div className="flex items-start gap-2.5">
              <span className="p-2 rounded-xl bg-white/12 border border-white/10 text-emerald-300 shrink-0">
                <BrainCircuit size={16} />
              </span>
              <div>
                <p className="text-xs font-semibold text-white">Multi-Agent AI</p>
                <p className="text-[11px] text-emerald-100/80 mt-0.5">Đề xuất có bằng chứng & xác minh</p>
              </div>
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between text-xs text-emerald-200/80 border-t border-white/15 pt-5">
          <span>© 2026 AgriMind · Đội SMURF</span>
          <span>Nền tảng giám sát nông nghiệp thông minh</span>
        </div>
      </section>

      {/* Right Authentication Form Panel */}
      <section className="lg:col-span-5 flex flex-col justify-center bg-white px-6 py-10 sm:px-12 lg:px-14 xl:px-16">
        <div className="w-full max-w-[420px] mx-auto space-y-7 fade-in-up">
          {/* Mobile brand header */}
          <div className="flex lg:hidden items-center gap-3 pb-2">
            <span className="h-10 w-10 rounded-xl bg-emerald-600 text-white flex items-center justify-center shadow-sm">
              <Sprout size={22} />
            </span>
            <div>
              <p className="text-lg font-bold text-slate-900 leading-tight">AgriMind</p>
              <p className="text-xs font-medium text-emerald-700">Giám sát nông trại thông minh</p>
            </div>
          </div>

          {/* Segmented Tab Switcher */}
          <div className="grid grid-cols-2 gap-1 rounded-xl bg-slate-100 p-1" role="tablist" aria-label="Chế độ tài khoản">
            <button
              type="button"
              role="tab"
              aria-selected={!isRegister}
              onClick={() => switchMode("login")}
              className={`rounded-lg py-2.5 text-sm font-semibold transition-all ${
                !isRegister
                  ? "bg-white text-slate-900 shadow-sm"
                  : "text-slate-500 hover:text-slate-800"
              }`}
            >
              Đăng nhập
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={isRegister}
              onClick={() => switchMode("register")}
              className={`rounded-lg py-2.5 text-sm font-semibold transition-all ${
                isRegister
                  ? "bg-white text-slate-900 shadow-sm"
                  : "text-slate-500 hover:text-slate-800"
              }`}
            >
              Đăng ký người dùng
            </button>
          </div>

          {/* Heading */}
          <div>
            <h2 className="text-2xl sm:text-[26px] font-bold tracking-tight text-slate-900">
              {isRegister ? "Đăng ký tài khoản người dùng" : "Đăng nhập AgriMind"}
            </h2>
            <p className="mt-1.5 text-sm text-slate-500 leading-relaxed">
              {isRegister
                ? "Tài khoản tự đăng ký được cấp quyền Người dùng để sử dụng các chức năng nông trại. Các vai trò khác do quản trị viên cấp."
                : "Đăng nhập bằng tài khoản người dùng để vận hành nông trại, hoặc tài khoản quản trị viên để quản lý tài khoản."}
            </p>
          </div>

          {error && (
            <p role="alert" className="rounded-xl bg-rose-50 border border-rose-200 px-4 py-3 text-sm font-medium text-rose-700">
              {error}
            </p>
          )}

          <form onSubmit={handleSubmit} className="space-y-4" noValidate>
            {isRegister && (
              <div>
                <label htmlFor="auth-name" className="block text-[13px] font-semibold text-slate-700 mb-1.5">
                  Họ và tên
                </label>
                <div className="relative">
                  <UserRound size={17} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" />
                  <input
                    id="auth-name"
                    type="text"
                    autoComplete="name"
                    required
                    maxLength={80}
                    value={name}
                    onChange={e => setName(e.target.value)}
                    placeholder="Nguyễn Văn An"
                    className="input-field h-11 pl-10"
                  />
                </div>
              </div>
            )}

            <div>
              <label htmlFor="auth-email" className="block text-[13px] font-semibold text-slate-700 mb-1.5">
                Email
              </label>
              <div className="relative">
                <Mail size={17} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" />
                <input
                  id="auth-email"
                  type="email"
                  autoComplete="email"
                  required
                  value={email}
                  onChange={e => setEmail(e.target.value)}
                  placeholder="tenban@agrimind.vn"
                  className="input-field h-11 pl-10"
                />
              </div>
            </div>

            <div>
              <label htmlFor="auth-password" className="block text-[13px] font-semibold text-slate-700 mb-1.5">
                Mật khẩu
              </label>
              <div className="relative">
                <Lock size={17} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" />
                <input
                  id="auth-password"
                  type={showPassword ? "text" : "password"}
                  autoComplete={isRegister ? "new-password" : "current-password"}
                  required
                  minLength={6}
                  maxLength={128}
                  value={password}
                  onChange={e => setPassword(e.target.value)}
                  placeholder={isRegister ? "Tối thiểu 6 ký tự" : "Nhập mật khẩu của bạn"}
                  className="input-field h-11 pl-10 pr-11"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(v => !v)}
                  aria-label={showPassword ? "Ẩn mật khẩu" : "Hiện mật khẩu"}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors"
                >
                  {showPassword ? <EyeOff size={17} /> : <Eye size={17} />}
                </button>
              </div>
            </div>

            {isRegister && (
              <div>
                <label htmlFor="auth-confirm" className="block text-[13px] font-semibold text-slate-700 mb-1.5">
                  Xác nhận mật khẩu
                </label>
                <div className="relative">
                  <Lock size={17} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" />
                  <input
                    id="auth-confirm"
                    type={showPassword ? "text" : "password"}
                    autoComplete="new-password"
                    required
                    minLength={6}
                    maxLength={128}
                    value={confirmPassword}
                    onChange={e => setConfirmPassword(e.target.value)}
                    placeholder="Nhập lại mật khẩu"
                    className="input-field h-11 pl-10"
                  />
                </div>
              </div>
            )}

            <button type="submit" disabled={submitting} className="btn-primary w-full h-11 mt-2 text-[14px]">
              <span>
                {submitting
                  ? isRegister
                    ? "Đang tạo tài khoản…"
                    : "Đang đăng nhập…"
                  : isRegister
                    ? "Đăng ký tài khoản người dùng"
                    : "Đăng nhập"}
              </span>
              {!submitting && <ArrowRight size={17} />}
            </button>
          </form>

          <p className="text-center text-sm text-slate-500 pt-2">
            {isRegister ? (
              <>
                Đã có tài khoản?{" "}
                <button
                  type="button"
                  onClick={() => switchMode("login")}
                  className="font-semibold text-emerald-700 hover:text-emerald-800 hover:underline"
                >
                  Đăng nhập
                </button>
              </>
            ) : (
              <>
                Chưa có tài khoản người dùng?{" "}
                <button
                  type="button"
                  onClick={() => switchMode("register")}
                  className="font-semibold text-emerald-700 hover:text-emerald-800 hover:underline"
                >
                  Đăng ký ngay
                </button>
              </>
            )}
          </p>
        </div>
      </section>
    </div>
  );
}
