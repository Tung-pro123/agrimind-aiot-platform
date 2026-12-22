"use client";

import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import Link from "next/link";
import {
  Activity,
  BookOpen,
  ImagePlus,
  Loader2,
  Send,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useAuth } from "../../components/AuthProvider";
import { apiOrigin, apiUrl, readApi } from "../../lib/api";
import type { ForumPost, RagCitation } from "../../lib/types";

const CATEGORIES = [
  "Tưới tiêu & Độ ẩm",
  "Sâu bệnh",
  "Dinh dưỡng & pH",
  "Thời tiết",
  "Kỹ thuật giống",
  "Thiết bị IoT",
];

const QUICK_CROPS = ["Cà chua", "Xà lách", "Nha đam", "Toàn khu A"];

interface PostComposerModalProps {
  isOpen: boolean;
  onClose: () => void;
  onCreated: (post: ForumPost) => void;
  initialTitle?: string;
  initialContent?: string;
  initialCrop?: string;
}

export default function PostComposerModal({
  isOpen,
  onClose,
  onCreated,
  initialTitle = "",
  initialContent = "",
  initialCrop = "Cà chua",
}: PostComposerModalProps) {
  const { isAdmin, isExpert } = useAuth();
  const canAttachTelemetry = !isAdmin && !isExpert;

  const [title, setTitle] = useState(initialTitle);
  const [content, setContent] = useState(initialContent);
  const [category, setCategory] = useState(CATEGORIES[0]);
  const [cropName, setCropName] = useState(initialCrop);
  const [attachTelemetry, setAttachTelemetry] = useState(canAttachTelemetry);
  const [images, setImages] = useState<string[]>([]);
  const [uploading, setUploading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [ragHints, setRagHints] = useState<RagCitation[]>([]);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (isOpen) {
      if (initialTitle) setTitle(initialTitle);
      if (initialContent) setContent(initialContent);
      if (initialCrop) setCropName(initialCrop);
      setAttachTelemetry(canAttachTelemetry);
      setError("");
    }
  }, [isOpen, initialTitle, initialContent, initialCrop, canAttachTelemetry]);

  // Debounced instant RAG suggestion lookup while typing title
  useEffect(() => {
    if (!isOpen) return;
    const q = title.trim();
    if (q.length < 8) {
      setRagHints([]);
      return;
    }
    const timer = setTimeout(async () => {
      try {
        const res = await readApi<{ citations?: RagCitation[] }>("/rag/ask", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            question: q,
            include_farm_context: false,
            top_k: 2,
            fast_only: true,
          }),
        });
        setRagHints((res.citations ?? []).slice(0, 2));
      } catch {
        setRagHints([]);
      }
    }, 550);
    return () => clearTimeout(timer);
  }, [title, isOpen]);

  if (!isOpen) return null;

  async function handleFileSelect(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? []);
    if (!files.length) return;
    setError("");
    const remaining = 3 - images.length;
    if (remaining <= 0) {
      setError("Chỉ được đính kèm tối đa 3 ảnh cho mỗi câu hỏi.");
      return;
    }
    setUploading(true);
    try {
      for (const file of files.slice(0, remaining)) {
        if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
          throw new Error("Chỉ hỗ trợ ảnh JPEG, PNG hoặc WebP.");
        }
        if (file.size > 5 * 1024 * 1024) {
          throw new Error("Mỗi ảnh tối đa 5 MB.");
        }
        const resp = await fetch(apiUrl("/forum/uploads"), {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": file.type },
          body: file,
        });
        const body = await resp.json().catch(() => null);
        if (!resp.ok || !body?.url) {
          throw new Error(body?.message || "Tải ảnh lên thất bại.");
        }
        setImages(prev => [...prev, body.url]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Không thể tải ảnh lên.");
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setError("");
    if (title.trim().length < 5) {
      setError("Tiêu đề câu hỏi cần dài ít nhất 5 ký tự.");
      return;
    }
    if (content.trim().length < 10) {
      setError("Vui lòng mô tả chi tiết hơn (tối thiểu 10 ký tự).");
      return;
    }
    setSubmitting(true);
    try {
      const created = await readApi<ForumPost>("/forum/posts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: title.trim(),
          content: content.trim(),
          category,
          cropName: cropName.trim(),
          attachTelemetry: canAttachTelemetry && attachTelemetry,
          images,
        }),
      });
      setTitle("");
      setContent("");
      setImages([]);
      setRagHints([]);
      onCreated(created);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Không đăng được câu hỏi.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/55 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="composer-title"
    >
      <div className="bg-white rounded-2xl border border-slate-200 shadow-2xl w-full max-w-2xl my-auto overflow-hidden fade-in-up">
        <header className="px-6 py-4 border-b border-slate-100 flex items-center justify-between gap-3">
          <div>
            <h2 id="composer-title" className="text-lg font-bold text-slate-900">
              Đặt câu hỏi cho Chuyên gia nông nghiệp
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Mô tả triệu chứng, đính kèm ảnh và số đo cảm biến để nhận chẩn đoán sát thực tế.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Đóng cửa sổ"
            className="p-2 rounded-xl text-slate-400 hover:text-slate-700 hover:bg-slate-100"
          >
            <X size={18} />
          </button>
        </header>

        <form onSubmit={handleSubmit} className="p-6 space-y-4 max-h-[82vh] overflow-y-auto" noValidate>
          {error && (
            <p role="alert" className="rounded-xl bg-rose-50 border border-rose-200 px-4 py-3 text-sm font-medium text-rose-700">
              {error}
            </p>
          )}

          <div>
            <label htmlFor="post-title" className="block text-xs font-semibold text-slate-700 mb-1.5">
              Tiêu đề câu hỏi *
            </label>
            <input
              id="post-title"
              type="text"
              required
              maxLength={180}
              value={title}
              onChange={e => setTitle(e.target.value)}
              placeholder="Ví dụ: Cà chua ra hoa bị héo lá buổi trưa khi độ ẩm đất 40%..."
              className="input-field"
            />
          </div>

          {ragHints.length > 0 && (
            <div className="rounded-xl bg-emerald-50/70 border border-emerald-200/80 p-3.5 space-y-2">
              <p className="text-xs font-semibold text-emerald-900 flex items-center gap-1.5">
                <Sparkles size={14} className="text-emerald-700" />
                Gợi ý sẵn có từ Kho tri thức RAG (có thể giải đáp ngay):
              </p>
              <ul className="space-y-1.5">
                {ragHints.map(hint => (
                  <li key={hint.chunk_id} className="text-xs text-slate-700 bg-white/90 rounded-lg border border-emerald-100 p-2.5">
                    <div className="flex items-center justify-between gap-2 font-semibold text-slate-900">
                      <span className="flex items-center gap-1.5">
                        <BookOpen size={13} className="text-emerald-700 shrink-0" />
                        {hint.title}
                      </span>
                      {hint.source_url && (
                        <Link href={hint.source_url} onClick={onClose} className="text-emerald-700 hover:underline shrink-0">
                          Xem bài →
                        </Link>
                      )}
                    </div>
                    <p className="mt-1 text-slate-600 line-clamp-2">{hint.snippet}</p>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
            <div>
              <label htmlFor="post-category" className="block text-xs font-semibold text-slate-700 mb-1.5">
                Chủ đề
              </label>
              <select
                id="post-category"
                value={category}
                onChange={e => setCategory(e.target.value)}
                className="input-field"
              >
                {CATEGORIES.map(c => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="post-crop" className="block text-xs font-semibold text-slate-700 mb-1.5">
                Cây trồng liên quan
              </label>
              <input
                id="post-crop"
                type="text"
                maxLength={60}
                value={cropName}
                onChange={e => setCropName(e.target.value)}
                placeholder="Cà chua, Xà lách, Nha đam…"
                className="input-field"
              />
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {QUICK_CROPS.map(c => (
                  <button
                    key={c}
                    type="button"
                    onClick={() => setCropName(c)}
                    className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium border transition-colors ${
                      cropName === c
                        ? "bg-emerald-50 border-emerald-400 text-emerald-800"
                        : "bg-slate-50 border-slate-200 text-slate-600 hover:border-slate-300"
                    }`}
                  >
                    {c}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div>
            <label htmlFor="post-content" className="block text-xs font-semibold text-slate-700 mb-1.5">
              Mô tả chi tiết tình trạng & câu hỏi *
            </label>
            <textarea
              id="post-content"
              rows={5}
              required
              maxLength={5000}
              value={content}
              onChange={e => setContent(e.target.value)}
              placeholder="Mô tả triệu chứng trên cây, thời gian xuất hiện, chế độ tưới gần nhất và điều bạn muốn nhờ chuyên gia tư vấn…"
              className="input-field resize-y"
            />
          </div>

          {canAttachTelemetry && (
            <label className="flex items-start gap-3 rounded-xl bg-[#F6F8F7] border border-slate-200/80 p-3.5 cursor-pointer hover:border-emerald-300 transition-colors">
              <input
                type="checkbox"
                checked={attachTelemetry}
                onChange={e => setAttachTelemetry(e.target.checked)}
                className="mt-1 h-4 w-4 accent-emerald-600 rounded"
              />
              <div className="text-xs space-y-0.5">
                <p className="font-semibold text-slate-900 flex items-center gap-1.5">
                  <Activity size={14} className="text-emerald-700" />
                  Đính kèm bản chụp 6 cảm biến IoT & hồ sơ cây trồng khu A hiện tại
                </p>
                <p className="text-slate-500">
                  Hệ thống tự lấy số đo mới nhất từ SOIL_01, WEATHER_01, PH_01, TANK_01, PUMP_01, SUN_01 để chuyên gia đối chiếu chính xác.
                </p>
              </div>
            </label>
          )}

          {/* Image Upload */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-700">Ảnh thực tế (tối đa 3 ảnh · ≤ 5 MB/ảnh)</span>
              <button
                type="button"
                disabled={uploading || images.length >= 3}
                onClick={() => fileRef.current?.click()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-40"
              >
                {uploading ? <Loader2 size={14} className="animate-spin" /> : <ImagePlus size={14} />}
                {uploading ? "Đang tải ảnh…" : "Chọn ảnh"}
              </button>
              <input
                ref={fileRef}
                type="file"
                accept="image/jpeg,image/png,image/webp"
                multiple
                onChange={handleFileSelect}
                className="hidden"
              />
            </div>

            {images.length > 0 && (
              <div className="grid grid-cols-3 gap-2.5">
                {images.map(url => (
                  <div key={url} className="relative group rounded-xl overflow-hidden border border-slate-200 aspect-video bg-slate-100">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={`${apiOrigin()}${url}`} alt="Ảnh đính kèm" className="w-full h-full object-cover" />
                    <button
                      type="button"
                      onClick={() => setImages(prev => prev.filter(item => item !== url))}
                      aria-label="Xóa ảnh"
                      className="absolute top-1.5 right-1.5 p-1.5 rounded-lg bg-slate-900/70 text-white hover:bg-rose-600"
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-slate-100">
            <button type="button" onClick={onClose} className="btn-secondary">
              Hủy
            </button>
            <button type="submit" disabled={submitting || uploading} className="btn-primary">
              <Send size={15} />
              {submitting ? "Đang đăng câu hỏi…" : "Đăng lên Diễn đàn"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
