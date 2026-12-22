"use client";

import { useState } from "react";
import { readApi } from "../lib/api";
import { useApiResource } from "../hooks/useApiResource";

interface Plan {
  plan_id: string;
  area_id?: string;
  zone?: string;
  title?: string;
  action_type?: string;
  status: string;
  reason_vi?: string;
  reasoning_summary?: string;
  water_amount_liters?: number;
  target_volume_liters?: number;
}

interface Task {
  task_id: string;
  title?: string;
  description?: string;
  device_id?: string;
  assigned_to?: string;
  priority?: string;
  status: string;
  verification_status?: string;
}

interface List<T> { data: T[] }

const labels: Record<string, string> = {
  PENDING_APPROVAL: "Chờ duyệt", APPROVED: "Đã duyệt", REJECTED: "Đã từ chối", VERIFIED: "Đã xác minh",
  OPEN: "Đang mở", IN_PROGRESS: "Đang xử lý", CLOSED: "Đã đóng", COMPLETED: "Hoàn tất", FAILED: "Thất bại",
};

export function useOperations() {
  const plans = useApiResource<List<Plan>>("/plans", 5000);
  const tasks = useApiResource<List<Task>>("/tasks", 5000);
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [confirmed, setConfirmed] = useState<Record<string, { status: string; at: number }>>({});

  async function mutate(resource: "plans" | "tasks", id: string, action: string) {
    if (pending) return;
    const key = `${resource}/${id}`;
    setPending(key);
    setError("");
    setNotice("");
    try {
      const result = await readApi<{ success?: boolean; status?: string; kafka_published?: boolean }>(
        `/${resource}/${encodeURIComponent(id)}/${action}`, { method: "PATCH" },
      );
      if (result.success === false || !result.status) throw new Error("Máy chủ chưa xác nhận cập nhật trạng thái.");
      const status = result.status;
      setConfirmed(previous => ({ ...previous, [key]: { status, at: Date.now() } }));
      if (result.kafka_published === false) setNotice("Đã lưu trạng thái. Hệ thống chưa phát được sự kiện đồng bộ.");
    } catch (error) {
      setError(error instanceof Error ? error.message : "Không cập nhật được trạng thái.");
    } finally {
      (resource === "plans" ? plans : tasks).refresh();
      setPending("");
    }
  }

  function currentStatus(resource: "plans" | "tasks", id: string, status: string) {
    const local = confirmed[`${resource}/${id}`];
    const snapshot = resource === "plans" ? plans.startedAt : tasks.startedAt;
    return (local && local.at >= (snapshot ?? 0) ? local.status : status ?? "").toUpperCase();
  }

  return { plans, tasks, pending, error, notice, mutate, currentStatus };
}

export function Operations({ operations }: { operations: ReturnType<typeof useOperations> }) {
  const { plans, tasks, pending, error, notice, mutate, currentStatus } = operations;
  return (
    <div className="space-y-5">
      {error && <p role="alert" className="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-800">{error}</p>}
      {notice && <p role="status" className="rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-900">{notice}</p>}
      <section className="clean-card p-5 space-y-4" aria-labelledby="plans-title">
        <h2 id="plans-title" className="font-bold text-slate-800">Kế hoạch tưới</h2>
        {plans.error && <p role="alert" className="text-sm text-red-700">Không tải được kế hoạch. {plans.error}</p>}
        {plans.data && !plans.data.data.length && <p className="text-sm text-slate-500">Chưa có kế hoạch.</p>}
        {!plans.data && !plans.error && <p className="text-sm text-slate-500">Đang tải kế hoạch…</p>}
        {plans.data?.data.map(plan => {
          const status = currentStatus("plans", plan.plan_id, plan.status);
          const volume = plan.water_amount_liters ?? plan.target_volume_liters;
          return (
            <article key={plan.plan_id} className="border border-slate-200 rounded-lg p-4">
              <div className="flex flex-wrap justify-between items-start gap-3">
                <div>
                  <h3 className="font-semibold">{plan.title || `Kế hoạch ${plan.plan_id}`}</h3>
                  <p className="text-sm mt-1 text-slate-500">{[plan.area_id ?? plan.zone, volume == null ? "" : `${volume} L`].filter(Boolean).join(" · ")}</p>
                </div>
                <span className="text-xs font-semibold text-slate-700 bg-slate-100 rounded-full px-2 py-1">{labels[status] ?? (status || "Chưa rõ")}</span>
              </div>
              {(plan.reasoning_summary || plan.reason_vi) && <p className="mt-2 text-sm text-slate-600">{plan.reasoning_summary || plan.reason_vi}</p>}
              {status === "PENDING_APPROVAL" && !plans.error && <div className="flex flex-wrap gap-2 mt-3">
                <button type="button" disabled={!!pending} onClick={() => mutate("plans", plan.plan_id, "approve")} className="rounded-md bg-emerald-700 disabled:opacity-50 px-3 py-2 text-sm font-semibold text-white">Duyệt kế hoạch</button>
                <button type="button" disabled={!!pending} onClick={() => mutate("plans", plan.plan_id, "reject")} className="rounded-md border border-slate-300 disabled:opacity-50 px-3 py-2 text-sm font-semibold text-slate-700">Từ chối kế hoạch</button>
              </div>}
            </article>
          );
        })}
      </section>
      <section className="clean-card p-5 space-y-4" aria-labelledby="tasks-title">
        <h2 id="tasks-title" className="font-bold text-slate-800">Tác vụ kiểm tra</h2>
        {tasks.error && <p role="alert" className="text-sm text-red-700">Không tải được tác vụ. {tasks.error}</p>}
        {!tasks.data && !tasks.error && <p className="text-sm text-slate-500">Đang tải tác vụ…</p>}
        {tasks.data && !tasks.data.data.length && <p className="text-sm text-slate-500">Chưa có tác vụ.</p>}
        {!!tasks.data?.data.length && <div className="overflow-x-auto">
          <table className="min-w-full text-left text-sm"><thead className="bg-slate-50 text-slate-600"><tr>
            <th className="p-3">Tác vụ</th><th className="p-3">Thiết bị</th><th className="p-3">Phụ trách</th><th className="p-3">Trạng thái</th><th className="p-3">Thao tác</th>
          </tr></thead><tbody>
            {tasks.data.data.map(task => {
              const status = currentStatus("tasks", task.task_id, task.status);
              return <tr key={task.task_id} className="border-t border-slate-100">
                <td className="p-3 font-medium">{task.title || task.description || task.task_id}</td><td className="p-3">{task.device_id || "—"}</td>
                <td className="p-3">{task.assigned_to || "—"}</td><td className="p-3">{labels[status] ?? (status || "Chưa rõ")}</td>
                <td className="p-3">{["OPEN", "IN_PROGRESS"].includes(status) && !tasks.error &&
                  <button type="button" disabled={!!pending} onClick={() => mutate("tasks", task.task_id, "verify")} className="text-emerald-700 font-semibold disabled:opacity-50">Xác minh & đóng</button>}
                </td>
              </tr>;
            })}
          </tbody></table>
        </div>}
      </section>
    </div>
  );
}

