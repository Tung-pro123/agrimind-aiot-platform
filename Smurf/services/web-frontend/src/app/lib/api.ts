const configuredOrigin = process.env.NEXT_PUBLIC_API_URL;
const unauthorizedListeners = new Set<() => void>();

export class ApiError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
    this.name = "ApiError";
  }
}

export function onUnauthorized(listener: () => void) {
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
}

export function notifyUnauthorized() {
  unauthorizedListeners.forEach(listener => listener());
}

export function apiOrigin() {
  if (configuredOrigin) return configuredOrigin.replace(/\/+$/, "");
  if (typeof window === "undefined") return "http://localhost:8000";
  return `${window.location.protocol}//${window.location.hostname}:8000`;
}

export function apiUrl(path: string) {
  return `${apiOrigin()}/api/v1${path}`;
}

export function apiV2Url(path: string) {
  return `${apiOrigin()}/api/v2${path}`;
}

export function isMultiTenantBuild(): boolean {
  return process.env.NEXT_PUBLIC_MULTI_TENANT_MODE === "true";
}

export function webSocketUrl() {
  const url = new URL(apiOrigin());
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = "/ws";
  return process.env.NEXT_PUBLIC_WS_URL || url.toString();
}

export async function readApi<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(apiUrl(path), {
    cache: "no-store",
    credentials: "include",
    ...options,
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    const detail = Array.isArray(body?.message) ? body.message.join("; ") : body?.message;
    if (response.status === 401 && !path.startsWith("/auth/")) {
      notifyUnauthorized();
    }
    throw new ApiError(
      typeof detail === "string" ? detail : `Yêu cầu thất bại (HTTP ${response.status}).`,
      response.status,
    );
  }
  return response.json() as Promise<T>;
}

export async function readApiV2<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(apiV2Url(path), {
    cache: "no-store",
    credentials: "include",
    ...options,
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    const detail = Array.isArray(body?.message) ? body.message.join("; ") : body?.message;
    if (response.status === 401) {
      notifyUnauthorized();
    }
    throw new ApiError(
      typeof detail === "string" ? detail : `Yêu cầu thất bại (HTTP ${response.status}).`,
      response.status,
    );
  }
  return response.json() as Promise<T>;
}

export function timestampMs(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) return value < 1e11 ? value * 1000 : value;
  if (typeof value !== "string" || !value.trim()) return 0;
  const numeric = Number(value);
  const result = Number.isFinite(numeric) ? timestampMs(numeric) : Date.parse(value);
  return Number.isFinite(result) ? result : 0;
}

export function displayTime(value: unknown) {
  const time = timestampMs(value);
  return time ? new Date(time).toLocaleTimeString("vi-VN") : "—";
}

