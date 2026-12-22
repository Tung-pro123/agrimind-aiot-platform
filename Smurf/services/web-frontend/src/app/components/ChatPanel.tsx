"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Bot, Send, X } from "lucide-react";
import { apiUrl, notifyUnauthorized, readApi } from "../lib/api";
import type { AgentEvent, AgentSessionResponse, ChatMessage } from "../lib/types";

const quickActions = [
  "Tóm tắt trạng thái các cảm biến",
  "Có thiết bị nào cần kiểm tra?",
  "Đề xuất kế hoạch tưới nếu cần",
];
const terminalLabels: Record<string, string> = { COMPLETED: "Đã hoàn tất", FAILED: "Xử lý thất bại" };

export default function ChatPanel({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [phase, setPhase] = useState("");
  const [problem, setProblem] = useState("");
  const [sessionId, setSessionId] = useState("");
  const active = useRef<AbortController | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => { if (isOpen) inputRef.current?.focus(); }, [isOpen]);
  useEffect(() => { end.current?.scrollIntoView({ block: "nearest" }); }, [messages, phase, problem, isOpen]);
  useEffect(() => () => active.current?.abort(), []);

  function append(content: string, role: ChatMessage["role"], agent?: string) {
    setMessages(previous => [...previous, { id: `${Date.now()}-${previous.length}`, role, content, agent_name: agent, timestamp: Date.now() }]);
  }

  async function send(question: string) {
    const text = question.trim();
    if (!text || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const timeout = setTimeout(() => controller.abort(), 120000);
    setInput("");
    setProblem("");
    setSessionId("");
    setPhase("Đang tạo phiên agent…");
    append(text, "user");
    try {
      const created = await readApi<AgentSessionResponse>("/agent/sessions", {
        method: "POST", signal: controller.signal, headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ user_request: text }),
      });
      if (!created.session_id) throw new Error("Máy chủ chưa trả về mã phiên.");
      const path = `/agent/sessions/${encodeURIComponent(created.session_id)}`;
      setSessionId(created.session_id);
      setPhase("Đang theo dõi phiên…");
      const response = await fetch(apiUrl(`${path}/stream`), {
        signal: controller.signal,
        cache: "no-store",
        credentials: "include",
      });
      if (response.status === 401) {
        notifyUnauthorized();
        throw new Error("Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.");
      }
      if (!response.ok || !response.body) throw new Error("Không mở được luồng sự kiện.");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffered = "";
      let completed = false;
      try {
        while (!completed) {
          const { done, value } = await reader.read();
          if (done) break;
          buffered += decoder.decode(value, { stream: true });
          const frames = buffered.split(/\r?\n\r?\n/);
          buffered = frames.pop() || "";
          for (const frame of frames) {
            const lines = frame.split(/\r?\n/);
            const name = lines.find(line => line.startsWith("event:"))?.slice(6).trim();
            const data = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
            if (name === "error") throw new Error("Luồng sự kiện từ agent bị gián đoạn.");
            if (name === "session_complete") { completed = true; break; }
            if (name !== "agent_event" || !data) continue;
            let event: AgentEvent;
            try { event = JSON.parse(data); } catch { continue; }
            if (!event?.agent_name) continue;
            setPhase(`${event.agent_name} · ${event.phase}`);
            if (event.result_summary) append(event.result_summary, "assistant", event.agent_name);
          }
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      const session = await readApi<AgentSessionResponse>(path, { signal: controller.signal });
      if (session.narrative_text) append(session.narrative_text, "assistant", "Báo cáo tổng hợp");
      append(`${terminalLabels[session.state] ?? session.state}${session.verification_verdict ? ` · Xác minh ${session.verification_verdict}` : ""}`, "assistant", "Trạng thái phiên");
      if (!completed && !terminalLabels[session.state]) setProblem("Luồng đã dừng trước khi phiên hoàn tất.");
    } catch (error) {
      setProblem(controller.signal.aborted ? "Đã dừng theo dõi. Phiên đã gửi vẫn có thể tiếp tục ở máy chủ." : error instanceof Error ? error.message : "Không kết nối được trợ lý AI.");
    } finally {
      clearTimeout(timeout);
      active.current = null;
      setPhase("");
    }
  }

  if (!isOpen) return null;
  return <section aria-label="Trợ lý trại" className="fixed z-50 bottom-3 right-3 w-[min(calc(100vw-1.5rem),470px)] h-[min(670px,calc(100dvh-1.5rem))] flex flex-col bg-white border border-slate-200 rounded-xl shadow-2xl">
    <header className="flex items-center justify-between gap-3 px-4 py-3 border-b border-slate-200">
      <h2 className="font-bold flex items-center gap-2"><Bot size={20} className="text-emerald-700" /> Trợ lý AgriMind</h2>
      <button type="button" onClick={onClose} aria-label="Đóng trợ lý" className="text-slate-600 p-2"><X size={20} /></button>
    </header>
    <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-3" aria-live="polite">
      {!messages.length && <div className="space-y-2">
        <p className="text-sm text-slate-600">Hỏi về cảm biến, kế hoạch tưới hoặc kiểm tra thiết bị.</p>
        {quickActions.map(text => <button type="button" key={text} onClick={() => send(text)} className="block text-left rounded-md border border-slate-200 px-3 py-2 text-sm hover:bg-emerald-50">{text}</button>)}
      </div>}
      {messages.map(message => <article key={message.id} className={`rounded-lg p-3 text-sm whitespace-pre-wrap break-words ${message.role === "user" ? "ml-8 bg-emerald-50" : "mr-8 bg-slate-100"}`}>
        {message.agent_name && <h3 className="mb-1 text-xs font-semibold text-slate-600">{message.agent_name}</h3>}
        {message.content}
      </article>)}
      {phase && <div className="flex justify-between items-center gap-3 text-xs text-slate-600">
        <span>{phase}</span><button type="button" className="text-emerald-700 font-semibold" onClick={() => active.current?.abort()}>Dừng theo dõi</button>
      </div>}
      {problem && <p role="alert" className="bg-red-50 rounded-md text-red-800 p-3 text-sm">{problem}</p>}
      {sessionId && <Link href="/plans-tasks" className="block text-xs font-semibold text-emerald-700">Xem kế hoạch và tác vụ của hệ thống</Link>}
      <div ref={end} />
    </div>
    <form className="p-3 flex gap-2 border-t border-slate-200" onSubmit={event => { event.preventDefault(); send(input); }}>
      <input ref={inputRef} value={input} onChange={event => setInput(event.target.value)} className="min-w-0 flex-1 rounded-md border border-slate-300 p-2 text-sm" placeholder="Gửi câu hỏi…" aria-label="Câu hỏi" />
      <button type="submit" disabled={!!phase || !input.trim()} className="rounded-md bg-emerald-700 text-white px-3 disabled:opacity-50" aria-label="Gửi câu hỏi"><Send size={16} /></button>
    </form>
  </section>;
}
