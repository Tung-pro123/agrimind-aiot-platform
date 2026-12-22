import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

async function hasValidSession(request: Request) {
  const backend = (process.env.INTERNAL_API_URL || "http://localhost:8000").replace(/\/+$/, "");
  try {
    const response = await fetch(`${backend}/api/v1/auth/session`, {
      headers: { cookie: request.headers.get("cookie") ?? "" },
      cache: "no-store",
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) return false;
    const body = await response.json();
    return Boolean(body?.email && body?.role !== "ADMIN" && body?.role !== "EXPERT");
  } catch {
    return false;
  }
}

async function control(request: Request) {
  if (process.env.DEMO_CONTROLS !== "1")
    return NextResponse.json({ message: "Hãy khởi động bằng compose.local.yaml." }, { status: 503 });
  const write = request.method === "POST";
  const host = request.headers.get("host");
  if (write && (!host || !["http://" + host, "https://" + host].includes(request.headers.get("origin") ?? "")))
    return NextResponse.json({ message: "Yêu cầu khác nguồn." }, { status: 403 });
  if (!(await hasValidSession(request)))
    return NextResponse.json({ message: "Vui lòng đăng nhập." }, { status: 401 });
  const mode = new URL(request.url).searchParams.get("mode");
  if (write && !["normal", "storm", "rain", "drought", "pump_fault", "paused"].includes(mode ?? ""))
    return NextResponse.json({ message: "Kịch bản không hợp lệ." }, { status: 400 });
  try {
    const path = write ? "/mode/" + mode : "/state";
    const response = await fetch("http://simulator:8081" + path, {
      method: request.method, cache: "no-store", signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) throw new Error();
    return NextResponse.json(await response.json());
  } catch {
    return NextResponse.json({ message: "Chưa kết nối được bộ mô phỏng. Kiểm tra container simulator." }, { status: 503 });
  }
}

export const GET = control;
export const POST = control;
