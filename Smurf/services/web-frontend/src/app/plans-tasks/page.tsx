"use client";

import Sidebar from "../components/Sidebar";
import Header from "../components/Header";
import { Operations, useOperations } from "../components/Operations";
import { useWebSocket } from "../hooks/useWebSocket";

export default function PlansTasksPage() {
  const operations = useOperations();
  const connected = useWebSocket(event => {
    if (["IRRIGATION_PLAN", "PLAN_STATUS_CHANGED"].includes(event.type)) operations.plans.refresh();
    if (["INSPECTION_TASK", "TASK_STATUS_CHANGED"].includes(event.type)) operations.tasks.refresh();
  });
  return (
    <div className="min-h-screen bg-[#F6F8F7]">
      <Sidebar activePage="Plans & Tasks" />
      <div className="md:ml-64">
        <Header title="Kế hoạch & tác vụ" connected={connected} />
        <main className="p-5 md:p-7"><Operations operations={operations} /></main>
      </div>
    </div>
  );
}
