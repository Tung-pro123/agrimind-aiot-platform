"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ArrowUpRight, BookOpen, Bot, Send, Sparkles, X } from "lucide-react";
import { apiUrl, notifyUnauthorized, readApi } from "../lib/api";
import type { AgentEvent, AgentSessionResponse, ChatMessage, RagAnswerResponse, RagCitation } from "../lib/types";

const ragQuickActions = [
  "Độ ẩm đất 42% với cà chua ra hoa có cần tưới thêm không?",
  "Máy bơm PUMP_01 chạy 850W mà lưu lượng 0 cần kiểm tra gì?",
  "Trồng nha đam độ ẩm đất bao nhiêu là phù hợp?",
];

const agentQuickActions = [
  "Đề xuất kế hoạch tưới cho khu A",
  "Kiểm tra sự cố máy bơm PUMP_01",
];

const terminalLabels: Record<string, string> = { COMPLETED: "Đã hoàn tất", FAILED: "Xử lý thất bại" };

interface RichChatMessage extends ChatMessage {
  citations?: RagCitation[];
  escalateHref?: string;
}

export default function ChatPanel({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) {
  const [chatMode, setChatMode] = useState<"rag" | "agent">("rag");
  const [messages, setMessages] = useState<RichChatMessage[]>([]);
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

  function append(
    content: string,
    role: ChatMessage["role"],
    agent?: string,
    extra?: { citations?: RagCitation[]; escalateHref?: string },
  ) {
    setMessages(previous => [
      ...previous,
      {
        id: `${Date.now()}-${previous.length}`,
        role,
        content,
        agent_name: agent,
        timestamp: Date.now(),
        ...extra,
      },
    ]);
  }

  async function sendRag(text: string) {
    const controller = new AbortController();
    active.current = controller;
    setPhase("Đang tra cứu kho tri thức RAG…");
    try {
      const res = await readApi<RagAnswerResponse>("/rag/ask", {
        method: "POST",
        signal: controller.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question: text, include_farm_context: true, top_k: 4 }),
      });
      const escalateHref = res.recommend_ask_expert
        ? `/community?compose=1&title=${encodeURIComponent(text.slice(0, 140))}&content=${encodeURIComponent(text)}`
        : undefined;
      append(res.answer_vi, "assistant", `AgriMind RAG · ${res.latency_ms}ms`, {
        citations: res.citations,
        escalateHref,
      });
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "Không tra cứu được RAG.");
    } finally {
      active.current = null;
      setPhase("");
    }
  }

  async function sendAgent(text: string) {
    const controller = new AbortController();
    active.current = controller;
    const timeout = setTimeout(() => controller.abort(), 120000);
    setSessionId("");
    setPhase("Đang tạo phiên agent…");
    try {
      const created = await readApi<AgentSessionResponse>("/agent/sessions", {
        method: "POST",
        signal: controller.signal,
        headers: { "Content-Type": "application/json" },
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

  async function send(question: string) {
    const text = question.trim();
    if (!text || active.current) return;
    setInput("");
    setProblem("");
    append(text, "user");
    if (chatMode === "rag") {
      await sendRag(text);
    } else {
      await sendAgent(text);
    }
  }

  if (!isOpen) return null;
  const quickList = chatMode === "rag" ? ragQuickActions : agentQuickActions;

  return (
    <section aria-label="Trợ lý AgriMind" className="fixed z-50 bottom-3 right-3 w-[min(calc(100vw-1.5rem),470px)] h-[min(680px,calc(100dvh-1.5rem))] flex flex-col bg-white border border-slate-200 rounded-2xl shadow-2xl overflow-hidden">
      <header className="px-4 py-3 border-b border-slate-200 space-y-2.5 bg-white">
        <div className="flex items-center justify-between gap-3">
          <h2 className="font-bold flex items-center gap-2 text-slate-900">
            <Bot size={20} className="text-emerald-700" /> Trợ lý AgriMind
          </h2>
          <div className="flex items-center gap-2">
            <Link href="/knowledge" onClick={onClose} className="text-xs font-semibold text-emerald-700 hover:underline inline-flex items-center gap-0.5">
              Mở toàn trang <ArrowUpRight size={13} />
            </Link>
            <button type="button" onClick={onClose} aria-label="Đóng trợ lý" className="text-slate-500 hover:text-slate-800 p-1.5 rounded-lg">
              <X size={18} />
            </button>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-1 rounded-xl bg-slate-100 p-1 text-xs font-semibold">
          <button
            type="button"
            onClick={() => setChatMode("rag")}
            className={`rounded-lg py-1.5 flex items-center justify-center gap-1.5 transition-all ${
              chatMode === "rag" ? "bg-white text-emerald-800 shadow-sm" : "text-slate-500 hover:text-slate-800"
            }`}
          >
            <Sparkles size={13} /> Hỏi tri thức (RAG)
          </button>
          <button
            type="button"
            onClick={() => setChatMode("agent")}
            className={`rounded-lg py-1.5 flex items-center justify-center gap-1.5 transition-all ${
              chatMode === "agent" ? "bg-white text-emerald-800 shadow-sm" : "text-slate-500 hover:text-slate-800"
            }`}
          >
            <Bot size={13} /> Lệnh vận hành (Agent)
          </button>
        </div>
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-3 bg-[#F6F8F7]/60" aria-live="polite">
        {!messages.length && (
          <div className="space-y-2">
            <p className="text-xs text-slate-600">
              {chatMode === "rag"
                ? "Hỏi đáp kiến thức cây trồng, xử lý sự cố từ Cẩm nang & Chuyên gia Diễn đàn."
                : "Yêu cầu Multi-Agent lập kế hoạch tưới khu A hoặc tạo phiếu kiểm tra thiết bị."}
            </p>
            {quickList.map(text => (
              <button
                type="button"
                key={text}
                onClick={() => send(text)}
                className="w-full block text-left rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-xs font-medium text-slate-700 hover:border-emerald-400 hover:bg-emerald-50/40"
              >
                {text}
              </button>
            ))}
          </div>
        )}

        {messages.map(message => (
          <article
            key={message.id}
            className={`rounded-2xl p-3.5 text-sm whitespace-pre-wrap break-words ${
              message.role === "user"
                ? "ml-8 bg-emerald-700 text-white"
                : "mr-4 bg-white border border-slate-200 text-slate-800 shadow-sm"
            }`}
          >
            {message.agent_name && (
              <h3 className="mb-1 text-[11px] font-bold text-emerald-700">{message.agent_name}</h3>
            )}
            <p className="text-[13px] leading-relaxed">{message.content}</p>
            {message.citations && message.citations.length > 0 && (
              <div className="mt-2 pt-2 border-t border-slate-100 flex flex-wrap gap-1.5">
                {message.citations.map(c => (
                  <span key={c.chunk_id} className="inline-flex items-center gap-1 rounded-lg bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-[10px] font-semibold text-emerald-800">
                    <BookOpen size={11} /> {c.title}
                  </span>
                ))}
              </div>
            )}
            {message.escalateHref && (
              <Link href={message.escalateHref} onClick={onClose} className="mt-2 inline-flex items-center gap-1 text-xs font-bold text-emerald-700 hover:underline">
                Hỏi Chuyên gia trên Diễn đàn <ArrowUpRight size={13} />
              </Link>
            )}
          </article>
        ))}

        {phase && (
          <div className="flex justify-between items-center gap-3 text-xs text-slate-600">
            <span>{phase}</span>
            <button type="button" className="text-emerald-700 font-semibold" onClick={() => active.current?.abort()}>
              Dừng theo dõi
            </button>
          </div>
        )}
        {problem && <p role="alert" className="bg-rose-50 border border-rose-200 rounded-xl text-rose-700 p-3 text-xs">{problem}</p>}
        {sessionId && (
          <Link href="/plans-tasks" onClick={onClose} className="block text-xs font-semibold text-emerald-700 hover:underline">
            Xem kế hoạch và tác vụ của hệ thống →
          </Link>
        )}
        <div ref={end} />
      </div>

      <form className="p-3 flex gap-2 border-t border-slate-200 bg-white" onSubmit={event => { event.preventDefault(); send(input); }}>
        <input
          ref={inputRef}
          value={input}
          onChange={event => setInput(event.target.value)}
          className="input-field min-w-0 flex-1 py-2 text-sm"
          placeholder={chatMode === "rag" ? "Hỏi tri thức cây trồng, sâu bệnh, IoT…" : "Yêu cầu lập kế hoạch tưới hoặc kiểm tra…"}
          aria-label="Câu hỏi"
        />
        <button type="submit" disabled={!!phase || !input.trim()} className="btn-primary py-2 px-3.5" aria-label="Gửi câu hỏi">
          <Send size={16} />
        </button>
      </form>
    </section>
  );
}
