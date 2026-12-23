"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";
import { AlertTriangle, Loader2, RefreshCw, Sprout } from "lucide-react";
import { isMultiTenantBuild, onUnauthorized, readApi } from "../lib/api";
import type { AuthSession, RoleCode } from "../lib/types";
import LoginView from "./LoginView";

type AuthStatus = "loading" | "unauthenticated" | "authenticated" | "error";

export interface AuthUser {
  id: number;
  email: string;
  name: string;
  role: RoleCode;
  roleLabel: string;
  tenantId?: string | null;
  permVersion?: number | null;
}

interface RegisterPayload {
  name: string;
  email: string;
  password: string;
}

interface AuthContextValue {
  status: AuthStatus;
  user: AuthUser | null;
  email: string | null;
  isAdmin: boolean;
  isExpert: boolean;
  multiTenantMode: boolean;
  sessionKey: string;
  error: string;
  refreshSession: () => Promise<void>;
  login: (email: string, password: string) => Promise<void>;
  register: (payload: RegisterPayload) => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside AuthProvider");
  return ctx;
}

function isCommunityOrKnowledge(path: string) {
  return path === "/community" || path.startsWith("/community/") || path === "/knowledge" || path === "/profile";
}

function isAllowedRoute(role: RoleCode, path: string) {
  if (role === "ADMIN") {
    return path === "/admin/accounts" || isCommunityOrKnowledge(path);
  }
  if (role === "EXPERT") {
    return isCommunityOrKnowledge(path);
  }
  return path !== "/login" && !path.startsWith("/admin");
}

function defaultHomeFor(role: RoleCode) {
  if (role === "ADMIN") return "/admin/accounts";
  if (role === "EXPERT") return "/community";
  return "/";
}

export default function AuthProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const returnTo = useRef<string>("/");

  const [status, setStatus] = useState<AuthStatus>("loading");
  const [user, setUser] = useState<AuthUser | null>(null);
  const [multiTenantMode, setMultiTenantMode] = useState<boolean>(isMultiTenantBuild());
  const [sessionEpoch, setSessionEpoch] = useState<number>(1);
  const [error, setError] = useState("");

  const isAdmin = user?.role === "ADMIN";
  const isExpert = user?.role === "EXPERT";
  const sessionKey = `${user?.id ?? "anon"}:${user?.tenantId ?? ""}:${sessionEpoch}`;

  const refreshSession = useCallback(async () => {
    setError("");
    try {
      const session = await readApi<AuthSession>("/auth/session");
      if (typeof session.multiTenantMode === "boolean") {
        setMultiTenantMode(session.multiTenantMode);
      }
      if (session.email && session.role) {
        setUser({
          id: Number(session.id ?? 0),
          email: session.email,
          name: session.name || session.email.split("@")[0] || "Người dùng",
          role: session.role,
          roleLabel: session.roleLabel || "Người dùng",
          tenantId: session.tenantId ?? null,
          permVersion: session.permVersion ?? null,
        });
        setStatus("authenticated");
      } else {
        setUser(null);
        setStatus("unauthenticated");
      }
    } catch (err) {
      setUser(null);
      setStatus("error");
      setError(err instanceof Error ? err.message : "Không kết nối được máy chủ xác thực.");
    }
  }, []);

  useEffect(() => {
    refreshSession();
  }, [refreshSession]);

  useEffect(() => {
    return onUnauthorized(() => {
      setUser(null);
      setStatus("unauthenticated");
    });
  }, []);

  useEffect(() => {
    if (status === "unauthenticated" && pathname !== "/login") {
      if (pathname && !pathname.startsWith("/admin")) {
        returnTo.current = pathname;
      }
      router.replace("/login");
      return;
    }
    if (status === "authenticated" && user) {
      if (pathname === "/login") {
        const candidate = returnTo.current;
        const target = candidate && isAllowedRoute(user.role, candidate) ? candidate : defaultHomeFor(user.role);
        router.replace(target);
      } else if (!isAllowedRoute(user.role, pathname)) {
        router.replace(defaultHomeFor(user.role));
      }
    }
  }, [status, user, pathname, router]);

  const applyAuthenticatedUser = useCallback(
    (result: AuthUser & { multiTenantMode?: boolean }) => {
      if (typeof result.multiTenantMode === "boolean") {
        setMultiTenantMode(result.multiTenantMode);
      }
      setSessionEpoch(n => n + 1);
      setUser(result);
      setStatus("authenticated");
      const candidate = returnTo.current;
      const target = candidate && isAllowedRoute(result.role, candidate) ? candidate : defaultHomeFor(result.role);
      router.replace(target);
    },
    [router],
  );

  const login = useCallback(
    async (rawEmail: string, password: string) => {
      const result = await readApi<AuthUser>("/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: rawEmail.trim(), password }),
      });
      applyAuthenticatedUser(result);
    },
    [applyAuthenticatedUser],
  );

  const register = useCallback(
    async (payload: RegisterPayload) => {
      const result = await readApi<AuthUser>("/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: payload.name.trim(),
          email: payload.email.trim(),
          password: payload.password,
        }),
      });
      applyAuthenticatedUser(result);
    },
    [applyAuthenticatedUser],
  );

  const logout = useCallback(async () => {
    try {
      await readApi("/auth/logout", { method: "POST" });
    } catch {
      // Clear local auth view even if backend connection was already interrupted.
    } finally {
      returnTo.current = "/";
      setSessionEpoch(n => n + 1);
      setUser(null);
      setStatus("unauthenticated");
      router.replace("/login");
    }
  }, [router]);

  const value: AuthContextValue = {
    status,
    user,
    email: user?.email ?? null,
    isAdmin,
    isExpert,
    multiTenantMode,
    sessionKey,
    error,
    refreshSession,
    login,
    register,
    logout,
  };

  let content: ReactNode = <div key={sessionKey}>{children}</div>;

  const redirectingRoute =
    status === "authenticated" && user && (pathname === "/login" || !isAllowedRoute(user.role, pathname));

  if (status === "loading" || redirectingRoute) {
    content = (
      <div className="min-h-screen bg-[#F6F8F7] flex items-center justify-center p-6">
        <div className="clean-card px-6 py-5 flex items-center gap-3.5 text-sm font-medium text-slate-700">
          <span className="p-2 rounded-xl bg-emerald-50 text-emerald-700">
            <Sprout size={18} />
          </span>
          <Loader2 size={18} className="animate-spin text-emerald-600" />
          <span>{status === "loading" ? "Đang kết nối AgriMind…" : "Đang chuyển trang…"}</span>
        </div>
      </div>
    );
  } else if (status === "error") {
    content = (
      <div className="min-h-screen bg-[#F6F8F7] flex items-center justify-center p-6">
        <div className="clean-card max-w-md w-full p-7 space-y-4">
          <div className="flex items-center gap-3 text-amber-700">
            <span className="p-2.5 rounded-xl bg-amber-50">
              <AlertTriangle size={22} />
            </span>
            <h1 className="text-lg font-bold text-slate-900">Chưa kết nối được máy chủ</h1>
          </div>
          <p className="text-sm text-slate-600 leading-relaxed">
            Không thể kiểm tra phiên đăng nhập từ hệ thống API. Vui lòng kiểm tra máy chủ backend rồi thử kết nối lại.
          </p>
          {error && (
            <p role="alert" className="rounded-xl bg-rose-50 border border-rose-200 px-3.5 py-2.5 text-xs text-rose-700">
              {error}
            </p>
          )}
          <button type="button" onClick={refreshSession} className="btn-primary w-full">
            <RefreshCw size={16} />
            Thử kết nối lại
          </button>
        </div>
      </div>
    );
  } else if (status === "unauthenticated") {
    content = <LoginView />;
  }

  return <AuthContext.Provider value={value}>{content}</AuthContext.Provider>;
}
