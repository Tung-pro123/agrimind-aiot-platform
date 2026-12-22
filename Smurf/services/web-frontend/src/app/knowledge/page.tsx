"use client";

import { useRef, useState, type ChangeEvent, type FormEvent } from "react";
import Link from "next/link";
import {
  Activity,
  ArrowUpRight,
  Award,
  BookOpen,
  CheckCircle2,
  Clock,
  FileText,
  History,
  Loader2,
  MessagesSquare,
  RefreshCw,
  Send,
  Sparkles,
  Trash2,
  Upload,
  Zap,
} from "lucide-react";
import Header from "../components/Header";
import Sidebar from "../components/Sidebar";
import { useAuth } from "../components/AuthProvider";
import { useApiResource } from "../hooks/useApiResource";
import { useWebSocket } from "../hooks/useWebSocket";
import { readApi } from "../lib/api";
import type { RagAnswerResponse, RagCitation, RagDocument, RagHistoryItem } from "../lib/types";

interface RagDocumentsResponse {
  total: number;
  embed_mode: string;
  data: RagDocument[];
}

interface RagHistoryResponse {
  total: number;
  data: RagHistoryItem[];
}

const SAMPLE_QUESTIONS = [
  "Độ ẩm đất 42% với cà chua ra hoa có cần tưới thêm không?",
  "Trồng nha đam mà độ ẩm đất trên 42% có bị thối rễ không?",
  "Xà lách gặp nhiệt độ không khí trên 30°C nên xử lý thế nào?",
  "Máy bơm PUMP_01 chạy 850W nhưng lưu lượng 0 L/phút cần kiểm tra gì?",
  "Phân biệt cảnh báo mưa bão STORM và mưa lớn RAIN như thế nào?",
];

function confidenceBadge(conf: string) {
  if (conf === "HIGH") return { label: "Độ tin cậy cao", cls: "bg-emerald-50 text-emerald-700 border-emerald-200" };
  if (conf === "MEDIUM") return { label: "Độ tin cậy trung bình", cls: "bg-amber-50 text-amber-800 border-amber-200" };
  return { label: "Chưa đủ căn cứ", cls: "bg-rose-50 text-rose-700 border-rose-200" };
}

function modeLabel(mode: string) {
  if (mode === "llm") return "AI diễn giải từ nguồn";
  if (mode === "fast_lookup") return "Tra cứu nhanh (< 50ms)";
  if (mode === "extractive_fallback") return "Trích xuất trực tiếp từ nguồn";
  return "Cần hỏi Chuyên gia";
}

function sourceTypeLabel(sourceType: string) {
  if (sourceType === "EXPERT_FORUM") return { label: "Chuyên gia Diễn đàn", cls: "bg-emerald-700 text-white" };
  if (sourceType === "UPLOADED_DOC") return { label: "Tài liệu tải lên", cls: "bg-sky-50 text-sky-800 border border-sky-200" };
  return { label: "Cẩm nang nông học", cls: "bg-slate-100 text-slate-700" };
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || "");
      const idx = result.indexOf(",");
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.onerror = () => reject(new Error("Không đọc được tệp đã chọn."));
    reader.readAsDataURL(file);
  });
}

export default function KnowledgeRagPage() {
  const { isAdmin, isExpert } = useAuth();
  const canManageDocs = isAdmin || isExpert;

  const docsRes = useApiResource<RagDocumentsResponse>("/rag/documents", 30000);
  const historyRes = useApiResource<RagHistoryResponse>("/rag/history?limit=20", 30000);
  const connected = useWebSocket(event => {
    if (event.type === "FORUM_COMMENT_CREATED" || event.type === "FORUM_POST_UPDATED") {
      docsRes.refresh();
    }
  });

  const [question, setQuestion] = useState("");
  const [includeFarmContext, setIncludeFarmContext] = useState(!isAdmin && !isExpert);
  const [sourceFilter, setSourceFilter] = useState("ALL");
  const [fastMode, setFastMode] = useState(false);

  const [turns, setTurns] = useState<RagAnswerResponse[]>([]);
  const [selectedCitation, setSelectedCitation] = useState<RagCitation | null>(null);
  const [rightTab, setRightTab] = useState<"citations" | "docs" | "history">("docs");

  const [asking, setAsking] = useState(false);
  const [askError, setAskError] = useState("");

  // Document management state (Admin / Expert)
  const [uploadTitle, setUploadTitle] = useState("");
  const [uploadingDoc, setUploadingDoc] = useState(false);
  const [syncingForum, setSyncingForum] = useState(false);
  const [docNotice, setDocNotice] = useState("");
  const [docError, setDocError] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);

  async function submitQuestion(text: string) {
    const q = text.trim();
    if (!q || asking) return;
    setAsking(true);
    setAskError("");
    setQuestion("");
    try {
      const res = await readApi<RagAnswerResponse>("/rag/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          question: q,
          include_farm_context: includeFarmContext,
          source_filter: sourceFilter === "ALL" ? null : sourceFilter,
          top_k: 5,
          fast_only: fastMode,
        }),
      });
      setTurns(prev => [...prev, res]);
      if (res.citations.length > 0) {
        setSelectedCitation(res.citations[0]);
        setRightTab("citations");
      }
      historyRes.refresh();
    } catch (err) {
      setAskError(err instanceof Error ? err.message : "Không kết nối được dịch vụ RAG.");
    } finally {
      setAsking(false);
    }
  }

  function handleFormSubmit(event: FormEvent) {
    event.preventDefault();
    submitQuestion(question);
  }

  async function handleFileUpload(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    setDocError("");
    setDocNotice("");
    setUploadingDoc(true);
    try {
      const base64 = await fileToBase64(file);
      const title = uploadTitle.trim() || file.name.replace(/\.(md|txt|pdf)$/i, "");
      await readApi("/rag/documents", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title,
          filename: file.name,
          content_base64: base64,
        }),
      });
      setUploadTitle("");
      setDocNotice(`Đã lập chỉ mục tài liệu "${title}" vào kho tri thức RAG.`);
      docsRes.refresh();
    } catch (err) {
      setDocError(err instanceof Error ? err.message : "Không tải lên được tài liệu.");
    } finally {
      setUploadingDoc(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  async function handleSyncForum() {
    setSyncingForum(true);
    setDocError("");
    setDocNotice("");
    try {
      const res = await readApi<{ received: number; indexed: number }>("/rag/sync-forum", { method: "POST" });
      setDocNotice(`Đã đồng bộ ${res.received} bài giải đáp của Chuyên gia (${res.indexed} bài cập nhật mới).`);
      docsRes.refresh();
    } catch (err) {
      setDocError(err instanceof Error ? err.message : "Không đồng bộ được từ Diễn đàn.");
    } finally {
      setSyncingForum(false);
    }
  }

  async function handleDeleteDoc(docId: string) {
    setDocError("");
    setDocNotice("");
    try {
      await readApi(`/rag/documents/${encodeURIComponent(docId)}`, { method: "DELETE" });
      setDocNotice("Đã gỡ tài liệu khỏi kho tri thức.");
      docsRes.refresh();
    } catch (err) {
      setDocError(err instanceof Error ? err.message : "Không xóa được tài liệu.");
    }
  }

  const docs = docsRes.data?.data ?? [];
  const history = historyRes.data?.data ?? [];

  return (
    <div className="min-h-screen bg-[#F6F8F7]">
      <Sidebar activePage="Knowledge" />
      <div className="md:ml-64">
        <Header title="Hỏi đáp Tri thức AI (RAG)" connected={connected} />
        <main className="max-w-7xl mx-auto p-5 md:p-7 space-y-6">
          {/* Hero */}
          <section className="auth-hero-panel rounded-2xl text-white p-6 md:p-7 flex flex-wrap items-center justify-between gap-5 shadow-md">
            <div className="space-y-2 max-w-2xl">
              <div className="inline-flex items-center gap-2 text-xs font-semibold text-emerald-200">
                <Sparkles size={15} /> Hybrid RAG · SQLite FTS5 + Vector Similarity + Trích dẫn nguồn
              </div>
              <h2 className="text-2xl md:text-[26px] font-bold text-white tracking-tight">
                Trợ lý Hỏi đáp Nông nghiệp có căn cứ
              </h2>
              <p className="text-sm text-emerald-100/90 leading-relaxed">
                Tra cứu đồng thời từ <strong>Cẩm nang nông học</strong>, <strong>câu trả lời Chuyên gia trên Diễn đàn</strong> và{" "}
                <strong>số đo cảm biến khu A hiện tại</strong>. Mọi câu trả lời đều kèm trích dẫn đoạn gốc để kiểm chứng.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <div className="rounded-xl bg-[#04231A]/75 border border-emerald-400/20 px-4 py-2.5 text-center">
                <p className="text-[11px] text-emerald-200/85">Tài liệu tri thức</p>
                <p className="text-xl font-bold font-mono text-white">{docsRes.data?.total ?? "—"}</p>
              </div>
              <Link
                href="/community"
                className="inline-flex items-center gap-2 rounded-xl bg-emerald-300 hover:bg-emerald-200 text-emerald-950 font-bold text-sm px-4 py-2.5 transition-colors"
              >
                <MessagesSquare size={16} />
                Hỏi Chuyên gia trên Diễn đàn
              </Link>
            </div>
          </section>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            {/* Left: Grounded RAG Q&A Thread */}
            <section className="lg:col-span-8 clean-card flex flex-col min-h-[600px]">
              {/* Options Header */}
              <div className="p-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-3 bg-slate-50/60">
                <div className="flex flex-wrap items-center gap-3">
                  <label className="inline-flex items-center gap-2 text-xs font-semibold text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={includeFarmContext}
                      onChange={e => setIncludeFarmContext(e.target.checked)}
                      className="h-4 w-4 accent-emerald-600 rounded"
                    />
                    <Activity size={14} className="text-emerald-700" />
                    Kèm cảm biến khu A
                  </label>

                  <select
                    aria-label="Lọc nguồn tri thức"
                    value={sourceFilter}
                    onChange={e => setSourceFilter(e.target.value)}
                    className="input-field py-1.5 w-auto text-xs font-semibold"
                  >
                    <option value="ALL">Tất cả nguồn tri thức</option>
                    <option value="GUIDE">Chỉ Cẩm nang nông học</option>
                    <option value="EXPERT_FORUM">Chỉ Chuyên gia Diễn đàn</option>
                    <option value="UPLOADED_DOC">Chỉ Tài liệu tải lên</option>
                  </select>
                </div>

                <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-600 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={fastMode}
                    onChange={e => setFastMode(e.target.checked)}
                    className="h-3.5 w-3.5 accent-emerald-600 rounded"
                  />
                  <Zap size={13} className="text-amber-500" />
                  Tra cứu siêu nhanh (không chờ LLM)
                </label>
              </div>

              {/* Messages */}
              <div className="flex-1 p-5 space-y-5 overflow-y-auto max-h-[580px]">
                {turns.length === 0 && (
                  <div className="space-y-4 py-4">
                    <div className="space-y-1">
                      <h3 className="font-bold text-slate-900 text-base">Bạn cần tra cứu hoặc giải đáp điều gì?</h3>
                      <p className="text-sm text-slate-500">
                        Chọn một câu hỏi gợi ý bên dưới hoặc nhập thắc mắc bằng tiếng Việt (có dấu hoặc không dấu đều hiểu).
                      </p>
                    </div>
                    <div className="grid sm:grid-cols-2 gap-2.5">
                      {SAMPLE_QUESTIONS.map(sample => (
                        <button
                          key={sample}
                          type="button"
                          onClick={() => submitQuestion(sample)}
                          className="text-left rounded-xl border border-slate-200 bg-white hover:border-emerald-400 hover:bg-emerald-50/40 p-3.5 text-xs font-medium text-slate-700 transition-colors"
                        >
                          {sample}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {turns.map((turn, idx) => {
                  const conf = confidenceBadge(turn.confidence);
                  const escalateHref = `/community?compose=1&title=${encodeURIComponent(turn.question.slice(0, 140))}&content=${encodeURIComponent(turn.question)}`;
                  return (
                    <div key={`${idx}-${turn.latency_ms}`} className="space-y-3">
                      {/* User Question */}
                      <div className="flex justify-end">
                        <div className="max-w-[85%] rounded-2xl rounded-tr-sm bg-emerald-700 text-white px-4 py-3 text-sm leading-relaxed shadow-sm">
                          {turn.question}
                        </div>
                      </div>

                      {/* RAG Grounded Answer */}
                      <article className="rounded-2xl rounded-tl-sm bg-[#F6F8F7] border border-slate-200/80 p-4 md:p-5 space-y-3.5">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-bold text-emerald-900 flex items-center gap-1.5">
                              <Sparkles size={14} className="text-emerald-700" />
                              AgriMind RAG
                            </span>
                            <span className={`rounded-full border px-2.5 py-0.5 font-semibold ${conf.cls}`}>
                              {conf.label}
                            </span>
                            <span className="rounded-full bg-white border border-slate-200 px-2.5 py-0.5 text-slate-600 font-medium">
                              {modeLabel(turn.mode)}
                            </span>
                          </div>
                          <span className="font-mono text-[11px] text-slate-400">{turn.latency_ms} ms</span>
                        </div>

                        <p className="text-sm text-slate-800 whitespace-pre-wrap leading-relaxed">{turn.answer_vi}</p>

                        {/* Live Farm Context Snapshot Used */}
                        {turn.farm_context?.crop_profile && (
                          <div className="rounded-xl bg-white border border-slate-200/80 px-3 py-2 text-xs text-slate-600 flex flex-wrap items-center gap-2">
                            <span className="font-semibold text-emerald-800 flex items-center gap-1">
                              <Activity size={13} /> Đã đối chiếu khu A:
                            </span>
                            <span>
                              {turn.farm_context.crop_profile.name} ({turn.farm_context.crop_profile.stage})
                            </span>
                            {turn.farm_context.devices?.SOIL_01?.metrics?.soil_moisture != null && (
                              <span className="font-mono bg-slate-50 border border-slate-200 rounded px-1.5 py-0.5">
                                Đất {String(turn.farm_context.devices.SOIL_01.metrics.soil_moisture)}%
                              </span>
                            )}
                            {turn.farm_context.devices?.WEATHER_01?.metrics?.temperature != null && (
                              <span className="font-mono bg-slate-50 border border-slate-200 rounded px-1.5 py-0.5">
                                KK {String(turn.farm_context.devices.WEATHER_01.metrics.temperature)}°C
                              </span>
                            )}
                          </div>
                        )}

                        {/* Citations Chips */}
                        {turn.citations.length > 0 && (
                          <div className="space-y-1.5">
                            <p className="text-[11px] font-semibold text-slate-500 uppercase tracking-wide">
                              Nguồn trích dẫn (bấm để xem đoạn gốc)
                            </p>
                            <div className="flex flex-wrap gap-2">
                              {turn.citations.map(cit => {
                                const isSelected = selectedCitation?.chunk_id === cit.chunk_id;
                                return (
                                  <button
                                    key={cit.chunk_id}
                                    type="button"
                                    onClick={() => {
                                      setSelectedCitation(cit);
                                      setRightTab("citations");
                                    }}
                                    className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition-all text-left ${
                                      isSelected
                                        ? "bg-emerald-700 text-white border-emerald-700 shadow-sm"
                                        : "bg-white text-slate-700 border-slate-200 hover:border-emerald-400"
                                    }`}
                                  >
                                    {cit.source_type === "EXPERT_FORUM" ? <Award size={13} /> : <BookOpen size={13} />}
                                    <span className="font-mono text-[11px]">[{cit.src_id}]</span>
                                    <span className="max-w-[200px] truncate">{cit.title}</span>
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        )}

                        {/* Suggested Followups */}
                        {turn.suggested_followups.length > 0 && (
                          <div className="flex flex-wrap gap-1.5 pt-1">
                            {turn.suggested_followups.map(fq => (
                              <button
                                key={fq}
                                type="button"
                                disabled={asking}
                                onClick={() => submitQuestion(fq)}
                                className="rounded-full bg-white border border-slate-200 hover:border-emerald-400 px-3 py-1 text-xs text-slate-600 hover:text-emerald-800 transition-colors"
                              >
                                + {fq}
                              </button>
                            ))}
                          </div>
                        )}

                        {/* Escalate to Expert Forum */}
                        <div className="pt-2.5 border-t border-slate-200/70 flex flex-wrap items-center justify-between gap-2">
                          <span className="text-xs text-slate-500">
                            {turn.recommend_ask_expert
                              ? "Câu hỏi này nên có thêm đánh giá trực tiếp từ Chuyên gia nông nghiệp."
                              : "Cần chuyên gia xem ảnh thực tế hoặc tư vấn sâu hơn?"}
                          </span>
                          <Link
                            href={escalateHref}
                            className={`inline-flex items-center gap-1 text-xs font-bold ${
                              turn.recommend_ask_expert
                                ? "rounded-lg bg-emerald-700 text-white px-3 py-1.5 hover:bg-emerald-800"
                                : "text-emerald-700 hover:underline"
                            }`}
                          >
                            Đăng câu hỏi lên Diễn đàn <ArrowUpRight size={14} />
                          </Link>
                        </div>
                      </article>
                    </div>
                  );
                })}

                {asking && (
                  <div className="rounded-2xl bg-[#F6F8F7] border border-slate-200 p-4 flex items-center gap-3 text-sm text-slate-600">
                    <Loader2 size={18} className="animate-spin text-emerald-700" />
                    <span>
                      {fastMode
                        ? "Đang truy xuất tài liệu từ kho tri thức…"
                        : "Đang truy xuất tài liệu và tổng hợp câu trả lời có trích dẫn…"}
                    </span>
                  </div>
                )}

                {askError && (
                  <p role="alert" className="rounded-xl bg-rose-50 border border-rose-200 px-4 py-3 text-sm text-rose-700">
                    {askError}
                  </p>
                )}
              </div>

              {/* Input Form */}
              <form onSubmit={handleFormSubmit} className="p-4 border-t border-slate-100 flex gap-2.5 bg-white">
                <input
                  type="text"
                  value={question}
                  onChange={e => setQuestion(e.target.value)}
                  placeholder="Nhập câu hỏi về cây trồng, độ ẩm, pH, sâu bệnh hoặc cảm biến IoT…"
                  className="input-field flex-1"
                />
                <button type="submit" disabled={asking || question.trim().length < 2} className="btn-primary shrink-0">
                  <Send size={16} />
                  Hỏi RAG
                </button>
              </form>
            </section>

            {/* Right: Citation Viewer, Knowledge Base Docs & History */}
            <aside className="lg:col-span-4 clean-card overflow-hidden">
              <div className="grid grid-cols-3 border-b border-slate-100 bg-slate-50/70 text-xs font-semibold">
                <button
                  type="button"
                  onClick={() => setRightTab("citations")}
                  className={`py-3 flex items-center justify-center gap-1.5 border-b-2 transition-colors ${
                    rightTab === "citations"
                      ? "border-emerald-700 text-emerald-800 bg-white"
                      : "border-transparent text-slate-500 hover:text-slate-800"
                  }`}
                >
                  <BookOpen size={14} /> Trích dẫn
                </button>
                <button
                  type="button"
                  onClick={() => setRightTab("docs")}
                  className={`py-3 flex items-center justify-center gap-1.5 border-b-2 transition-colors ${
                    rightTab === "docs"
                      ? "border-emerald-700 text-emerald-800 bg-white"
                      : "border-transparent text-slate-500 hover:text-slate-800"
                  }`}
                >
                  <FileText size={14} /> Tài liệu ({docs.length})
                </button>
                <button
                  type="button"
                  onClick={() => setRightTab("history")}
                  className={`py-3 flex items-center justify-center gap-1.5 border-b-2 transition-colors ${
                    rightTab === "history"
                      ? "border-emerald-700 text-emerald-800 bg-white"
                      : "border-transparent text-slate-500 hover:text-slate-800"
                  }`}
                >
                  <History size={14} /> Lịch sử
                </button>
              </div>

              <div className="p-5 space-y-4 max-h-[640px] overflow-y-auto">
                {/* Tab 1: Citation Inspector */}
                {rightTab === "citations" && (
                  selectedCitation ? (
                    <div className="space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${sourceTypeLabel(selectedCitation.source_type).cls}`}>
                          {sourceTypeLabel(selectedCitation.source_type).label}
                        </span>
                        <span className="text-xs font-mono font-semibold text-emerald-700">
                          Khớp {Math.round(selectedCitation.score * 100)}%
                        </span>
                      </div>
                      <div>
                        <h3 className="font-bold text-slate-900 text-sm">{selectedCitation.title}</h3>
                        <p className="text-xs text-slate-500 mt-0.5">Mục: {selectedCitation.section}</p>
                      </div>
                      <div className="rounded-xl bg-[#F6F8F7] border border-slate-200 p-3.5 text-xs text-slate-700 whitespace-pre-wrap leading-relaxed">
                        {selectedCitation.snippet}
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {selectedCitation.crop_tags.map(tag => (
                          <span key={tag} className="rounded-md bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-[11px] font-medium text-emerald-800">
                            {tag}
                          </span>
                        ))}
                      </div>
                      {selectedCitation.source_url && (
                        <Link
                          href={selectedCitation.source_url}
                          className="btn-secondary w-full text-xs"
                        >
                          Mở bài thảo luận gốc trên Diễn đàn <ArrowUpRight size={14} />
                        </Link>
                      )}
                    </div>
                  ) : (
                    <p className="text-xs text-slate-500 text-center py-8">
                      Bấm vào bất kỳ thẻ nguồn trích dẫn nào trong câu trả lời để đối chiếu đoạn văn bản gốc tại đây.
                    </p>
                  )
                )}

                {/* Tab 2: Knowledge Base Documents */}
                {rightTab === "docs" && (
                  <div className="space-y-4">
                    {docNotice && (
                      <p role="status" className="rounded-xl bg-emerald-50 border border-emerald-200 p-3 text-xs text-emerald-900 flex items-center gap-1.5">
                        <CheckCircle2 size={15} className="text-emerald-700 shrink-0" />
                        <span>{docNotice}</span>
                      </p>
                    )}
                    {docError && (
                      <p role="alert" className="rounded-xl bg-rose-50 border border-rose-200 p-3 text-xs text-rose-700">
                        {docError}
                      </p>
                    )}

                    {canManageDocs && (
                      <div className="rounded-xl bg-[#F6F8F7] border border-slate-200 p-3.5 space-y-2.5">
                        <p className="text-xs font-bold text-slate-900">Bổ sung Kho tri thức (Chuyên gia / Admin)</p>
                        <input
                          type="text"
                          value={uploadTitle}
                          onChange={e => setUploadTitle(e.target.value)}
                          placeholder="Tiêu đề tài liệu (tùy chọn)"
                          className="input-field py-1.5 text-xs"
                        />
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            disabled={uploadingDoc}
                            onClick={() => fileRef.current?.click()}
                            className="btn-primary py-1.5 px-3 text-xs flex-1"
                          >
                            {uploadingDoc ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />}
                            Tải .md / .txt / .pdf
                          </button>
                          <button
                            type="button"
                            disabled={syncingForum}
                            onClick={handleSyncForum}
                            className="btn-secondary py-1.5 px-3 text-xs"
                            title="Đồng bộ các câu trả lời đã xác thực từ Diễn đàn vào RAG"
                          >
                            <RefreshCw size={14} className={syncingForum ? "animate-spin" : ""} />
                            Đồng bộ Diễn đàn
                          </button>
                          <input
                            ref={fileRef}
                            type="file"
                            accept=".md,.txt,.pdf"
                            onChange={handleFileUpload}
                            className="hidden"
                          />
                        </div>
                      </div>
                    )}

                    <ul className="space-y-2.5">
                      {docs.map(doc => {
                        const badge = sourceTypeLabel(doc.source_type);
                        return (
                          <li key={doc.doc_id} className="rounded-xl border border-slate-200 bg-white p-3 space-y-1.5">
                            <div className="flex items-start justify-between gap-2">
                              <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${badge.cls}`}>
                                {badge.label}
                              </span>
                              <div className="flex items-center gap-1.5">
                                <span className="text-[11px] font-mono text-slate-400">{doc.chunk_count} đoạn</span>
                                {canManageDocs && doc.source_type !== "GUIDE" && (
                                  <button
                                    type="button"
                                    onClick={() => handleDeleteDoc(doc.doc_id)}
                                    aria-label="Xóa tài liệu"
                                    className="p-1 text-slate-400 hover:text-rose-600"
                                  >
                                    <Trash2 size={13} />
                                  </button>
                                )}
                              </div>
                            </div>
                            <p className="text-xs font-semibold text-slate-900 leading-snug">{doc.title}</p>
                            {doc.source_url && (
                              <Link href={doc.source_url} className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 hover:underline">
                                Mở bài gốc <ArrowUpRight size={12} />
                              </Link>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                )}

                {/* Tab 3: Q&A History */}
                {rightTab === "history" && (
                  history.length === 0 ? (
                    <p className="text-xs text-slate-500 text-center py-8">Chưa có lịch sử hỏi đáp nào được lưu.</p>
                  ) : (
                    <ul className="space-y-2.5">
                      {history.map(item => (
                        <li key={item.id}>
                          <button
                            type="button"
                            onClick={() => {
                              setTurns([
                                {
                                  question: item.question,
                                  answer_vi: item.answer_vi,
                                  confidence: item.confidence,
                                  mode: item.mode,
                                  citations: item.citations,
                                  farm_context: item.farm_context,
                                  recommend_ask_expert: item.recommend_ask_expert,
                                  suggested_followups: [],
                                  latency_ms: item.latency_ms,
                                },
                              ]);
                              if (item.citations[0]) {
                                setSelectedCitation(item.citations[0]);
                                setRightTab("citations");
                              }
                            }}
                            className="w-full text-left rounded-xl border border-slate-200 hover:border-emerald-400 bg-white p-3 space-y-1 transition-colors"
                          >
                            <p className="text-xs font-semibold text-slate-900 line-clamp-2">{item.question}</p>
                            <p className="text-[11px] text-slate-400 flex items-center gap-1.5">
                              <Clock size={11} />
                              {new Date(item.created_at * 1000).toLocaleString("vi-VN")} · {item.citations.length} nguồn
                            </p>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )
                )}
              </div>
            </aside>
          </div>
        </main>
      </div>
    </div>
  );
}
