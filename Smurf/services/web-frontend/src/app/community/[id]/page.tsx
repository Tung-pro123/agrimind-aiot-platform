"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import {
  Activity,
  ArrowLeft,
  Award,
  Bookmark,
  CheckCircle2,
  Clock,
  Heart,
  Loader2,
  Send,
  Sparkles,
  Trash2,
} from "lucide-react";
import Header from "../../components/Header";
import Sidebar from "../../components/Sidebar";
import { useAuth } from "../../components/AuthProvider";
import { useApiResource } from "../../hooks/useApiResource";
import { useWebSocket } from "../../hooks/useWebSocket";
import { apiOrigin, readApi } from "../../lib/api";
import type { ForumPostDetailResponse, RagAnswerResponse } from "../../lib/types";

function formatDateTime(ts: number) {
  return new Date(ts).toLocaleString("vi-VN", {
    hour: "2-digit",
    minute: "2-digit",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });
}

export default function CommunityPostDetailPage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const { user, isAdmin, isExpert } = useAuth();
  const postId = Number(params?.id);

  const detailRes = useApiResource<ForumPostDetailResponse>(
    Number.isInteger(postId) && postId > 0 ? `/forum/posts/${postId}` : "/forum/posts/0",
    15000,
  );
  const connected = useWebSocket(event => {
    if (event.type.startsWith("FORUM_")) detailRes.refresh();
  });

  const [reply, setReply] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [zoomImage, setZoomImage] = useState<string | null>(null);
  const [ragLoading, setRagLoading] = useState(false);
  const [ragPreview, setRagPreview] = useState<RagAnswerResponse | null>(null);

  const post = detailRes.data?.post;
  const comments = detailRes.data?.comments ?? [];

  const canDelete = Boolean(post && (user?.id === post.authorId || isAdmin));
  const canAccept = Boolean(post && (user?.id === post.authorId || isExpert || isAdmin));

  async function handleComment(event: FormEvent) {
    event.preventDefault();
    if (!post || reply.trim().length < 2) return;
    setSending(true);
    setError("");
    setNotice("");
    try {
      await readApi(`/forum/posts/${post.id}/comments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: reply.trim() }),
      });
      setReply("");
      if (isExpert) {
        setNotice("Đã gửi giải đáp Chuyên gia và đồng bộ vào Kho tri thức RAG.");
      }
      detailRes.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Không gửi được phản hồi.");
    } finally {
      setSending(false);
    }
  }

  async function handleAccept(commentId: number) {
    if (!post) return;
    setError("");
    setNotice("");
    try {
      await readApi(`/forum/posts/${post.id}/accept/${commentId}`, { method: "PATCH" });
      setNotice("Đã đánh dấu giải pháp chính thức và cập nhật vào Kho tri thức RAG.");
      detailRes.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Không thể đánh dấu giải pháp.");
    }
  }

  async function handleLike(targetType: "POST" | "COMMENT", targetId: number) {
    try {
      await readApi("/forum/likes/toggle", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetType, targetId }),
      });
      detailRes.refresh();
    } catch {
      // ignore
    }
  }

  async function handleBookmark() {
    if (!post) return;
    try {
      await readApi("/forum/bookmarks/toggle", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ postId: post.id }),
      });
      detailRes.refresh();
    } catch {
      // ignore
    }
  }

  async function handleDelete() {
    if (!post) return;
    try {
      await readApi(`/forum/posts/${post.id}`, { method: "DELETE" });
      router.replace("/community");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Không thể xóa bài viết.");
    }
  }

  async function loadRagSuggestion() {
    if (!post || ragLoading) return;
    setRagLoading(true);
    setError("");
    try {
      const res = await readApi<RagAnswerResponse>("/rag/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          question: `${post.title}\n${post.content}`,
          crop_filter: post.cropName || undefined,
          include_farm_context: false,
          fast_only: true,
          top_k: 3,
        }),
      });
      setRagPreview(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Không tra cứu được gợi ý RAG.");
    } finally {
      setRagLoading(false);
    }
  }

  return (
    <div className="min-h-screen bg-[#F6F8F7]">
      <Sidebar activePage="Community" />
      <div className="md:ml-64">
        <Header title="Chi tiết câu hỏi" connected={connected} />
        <main className="max-w-4xl mx-auto p-5 md:p-7 space-y-5">
          <div className="flex items-center justify-between gap-3">
            <Link href="/community" className="inline-flex items-center gap-1.5 text-sm font-semibold text-slate-600 hover:text-emerald-700">
              <ArrowLeft size={16} /> Quay lại Diễn đàn
            </Link>
            {canDelete && (
              <button
                type="button"
                onClick={handleDelete}
                className="inline-flex items-center gap-1.5 rounded-xl border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-100"
              >
                <Trash2 size={14} /> Xóa bài viết
              </button>
            )}
          </div>

          {notice && (
            <p role="status" className="rounded-xl bg-emerald-50 border border-emerald-200 px-4 py-3 text-sm font-medium text-emerald-900 flex items-center gap-2">
              <CheckCircle2 size={17} className="text-emerald-700 shrink-0" />
              <span>{notice}</span>
            </p>
          )}
          {(error || detailRes.error) && (
            <p role="alert" className="rounded-xl bg-rose-50 border border-rose-200 px-4 py-3 text-sm text-rose-700">
              {error || detailRes.error}
            </p>
          )}

          {!post && !detailRes.error && (
            <div className="clean-card p-8 text-center text-sm text-slate-500">Đang tải nội dung bài viết…</div>
          )}

          {post && (
            <>
              <article className="clean-card p-6 space-y-5">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
                      <span className="font-semibold text-slate-800">{post.authorName}</span>
                      <span className="rounded-full bg-slate-100 px-2 py-0.5 font-medium text-slate-600">
                        {post.authorRoleLabel}
                      </span>
                      <span>·</span>
                      <span className="inline-flex items-center gap-1">
                        <Clock size={12} /> {formatDateTime(post.createdAt)}
                      </span>
                    </div>
                    <h2 className="mt-2.5 text-xl md:text-2xl font-bold text-slate-900 leading-snug">
                      {post.title}
                    </h2>
                  </div>

                  <span
                    className={`rounded-full border px-3 py-1 text-xs font-semibold shrink-0 ${
                      post.status === "RESOLVED"
                        ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                        : post.status === "EXPERT_ANSWERED"
                          ? "bg-sky-50 text-sky-700 border-sky-200"
                          : "bg-amber-50 text-amber-800 border-amber-200"
                    }`}
                  >
                    {post.status === "RESOLVED"
                      ? "✓ Đã giải quyết"
                      : post.status === "EXPERT_ANSWERED"
                        ? "✓ Chuyên gia đã trả lời"
                        : "Chờ chuyên gia"}
                  </span>
                </div>

                <div className="flex flex-wrap gap-2 text-xs">
                  <span className="rounded-lg bg-slate-100 px-2.5 py-1 font-semibold text-slate-700">{post.category}</span>
                  {post.cropName && (
                    <span className="rounded-lg bg-emerald-50 border border-emerald-200 px-2.5 py-1 font-semibold text-emerald-800">
                      Cây trồng: {post.cropName}
                    </span>
                  )}
                </div>

                <p className="text-[15px] text-slate-700 whitespace-pre-wrap leading-relaxed">{post.content}</p>

                {/* Attached Images */}
                {post.images.length > 0 && (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    {post.images.map(url => (
                      <button
                        key={url}
                        type="button"
                        onClick={() => setZoomImage(`${apiOrigin()}${url}`)}
                        className="rounded-xl overflow-hidden border border-slate-200 aspect-video bg-slate-100 hover:opacity-95"
                      >
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={`${apiOrigin()}${url}`} alt="Ảnh thực tế đính kèm" className="w-full h-full object-cover" />
                      </button>
                    ))}
                  </div>
                )}

                {/* IoT Context Snapshot Card */}
                {(post.telemetrySnapshot?.devices || post.cropSnapshot) && (
                  <section className="rounded-2xl bg-[#F6F8F7] border border-slate-200/80 p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="text-xs font-bold text-emerald-900 flex items-center gap-1.5">
                        <Activity size={15} className="text-emerald-700" />
                        Bối cảnh cảm biến IoT & hồ sơ cây tại thời điểm đặt câu hỏi
                      </h3>
                      {post.telemetrySnapshot?.captured_at && (
                        <span className="text-[11px] font-mono text-slate-500">
                          Chụp lúc {formatDateTime(post.telemetrySnapshot.captured_at)}
                        </span>
                      )}
                    </div>

                    {post.cropSnapshot && (
                      <div className="rounded-xl bg-emerald-50/70 border border-emerald-200/70 px-3.5 py-2 text-xs text-emerald-950">
                        <strong>Hồ sơ đang áp dụng:</strong> {post.cropSnapshot.name} · {post.cropSnapshot.stage} (Ngưỡng đất{" "}
                        {post.cropSnapshot.soil[0]}–{post.cropSnapshot.soil[1]}% · Nhiệt độ KK {post.cropSnapshot.temperature[0]}–
                        {post.cropSnapshot.temperature[1]}°C · Ẩm KK {post.cropSnapshot.humidity[0]}–{post.cropSnapshot.humidity[1]}%)
                      </div>
                    )}

                    {post.telemetrySnapshot?.devices && (
                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                        {Object.entries(post.telemetrySnapshot.devices).map(([dev, vals]) => (
                          <div key={dev} className="rounded-xl bg-white border border-slate-200/80 p-3 text-xs">
                            <p className="font-mono font-semibold text-slate-900">{dev}</p>
                            <div className="mt-1 space-y-0.5 text-slate-600 font-mono">
                              {Object.entries(vals)
                                .filter(([, v]) => v !== null && v !== undefined)
                                .map(([k, v]) => (
                                  <div key={k} className="flex justify-between gap-2">
                                    <span className="text-slate-500 font-sans">{k}:</span>
                                    <span className="font-semibold text-slate-900">{String(v)}</span>
                                  </div>
                                ))}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>
                )}

                {/* Action Bar */}
                <div className="pt-3 border-t border-slate-100 flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => handleLike("POST", post.id)}
                      className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition-colors ${
                        post.likedByMe
                          ? "bg-rose-50 border-rose-200 text-rose-600"
                          : "bg-white border-slate-200 text-slate-700 hover:bg-slate-50"
                      }`}
                    >
                      <Heart size={15} className={post.likedByMe ? "fill-rose-500 text-rose-500" : ""} />
                      Hữu ích ({post.likeCount})
                    </button>
                    <button
                      type="button"
                      onClick={handleBookmark}
                      className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition-colors ${
                        post.bookmarkedByMe
                          ? "bg-emerald-50 border-emerald-200 text-emerald-700"
                          : "bg-white border-slate-200 text-slate-700 hover:bg-slate-50"
                      }`}
                    >
                      <Bookmark size={15} className={post.bookmarkedByMe ? "fill-emerald-700" : ""} />
                      {post.bookmarkedByMe ? "Đã lưu" : "Lưu bài"}
                    </button>
                  </div>

                  <button
                    type="button"
                    disabled={ragLoading}
                    onClick={loadRagSuggestion}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-1.5 text-xs font-semibold text-emerald-800 hover:bg-emerald-100 disabled:opacity-50"
                  >
                    {ragLoading ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
                    Xem gợi ý tham khảo từ RAG
                  </button>
                </div>

                {ragPreview && (
                  <div className="rounded-xl bg-emerald-50/60 border border-emerald-200 p-4 space-y-2 text-sm">
                    <p className="text-xs font-bold text-emerald-900 flex items-center gap-1.5">
                      <Sparkles size={14} /> Gợi ý tham khảo nhanh từ Kho tri thức RAG (chỉ mang tính tham khảo, chờ Chuyên gia xác nhận)
                    </p>
                    <p className="text-slate-700 whitespace-pre-wrap text-xs leading-relaxed">{ragPreview.answer_vi}</p>
                  </div>
                )}
              </article>

              {/* Comments & Verified Expert Replies */}
              <section className="space-y-3.5">
                <h3 className="font-bold text-slate-900 text-base">
                  Giải đáp & thảo luận ({comments.length})
                </h3>

                {comments.length === 0 && (
                  <div className="clean-card p-6 text-center text-sm text-slate-500">
                    Chưa có phản hồi nào. Hãy là người đầu tiên chia sẻ kinh nghiệm hoặc chờ Chuyên gia phản hồi.
                  </div>
                )}

                {comments.map(c => (
                  <article
                    key={c.id}
                    className={`clean-card p-5 space-y-3 ${
                      c.isAccepted
                        ? "border-emerald-500 ring-2 ring-emerald-500/15 bg-emerald-50/25"
                        : c.isExpertReply
                          ? "border-emerald-300 bg-emerald-50/15"
                          : ""
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-bold text-sm text-slate-900">{c.authorName}</span>
                        {c.isExpertReply ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-700 px-2.5 py-0.5 text-[11px] font-semibold text-white">
                            <Award size={12} /> ✓ Chuyên gia nông nghiệp
                          </span>
                        ) : (
                          <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600">
                            {c.authorRoleLabel}
                          </span>
                        )}
                        {c.isAccepted && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 border border-emerald-300 px-2.5 py-0.5 text-[11px] font-bold text-emerald-900">
                            <CheckCircle2 size={12} /> Giải pháp được chọn
                          </span>
                        )}
                      </div>
                      <span className="text-xs text-slate-400">{formatDateTime(c.createdAt)}</span>
                    </div>

                    <p className="text-sm text-slate-700 whitespace-pre-wrap leading-relaxed">{c.content}</p>

                    <div className="pt-2 border-t border-slate-100 flex items-center justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => handleLike("COMMENT", c.id)}
                        className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-semibold ${
                          c.likedByMe ? "bg-rose-50 text-rose-600" : "text-slate-600 hover:bg-slate-100"
                        }`}
                      >
                        <Heart size={14} className={c.likedByMe ? "fill-rose-500 text-rose-500" : ""} />
                        Hữu ích ({c.likeCount})
                      </button>

                      {canAccept && !c.isAccepted && (
                        <button
                          type="button"
                          onClick={() => handleAccept(c.id)}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-600 px-3 py-1 text-xs font-semibold text-emerald-700 hover:bg-emerald-50"
                        >
                          <CheckCircle2 size={14} /> Chọn làm giải pháp
                        </button>
                      )}
                    </div>
                  </article>
                ))}

                {/* Reply Composer */}
                <form onSubmit={handleComment} className="clean-card p-5 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label htmlFor="reply-box" className="text-sm font-bold text-slate-900">
                      {isExpert ? "Gửi tư vấn với tư cách Chuyên gia nông nghiệp" : "Viết bình luận hoặc bổ sung thông tin"}
                    </label>
                    {isExpert && (
                      <span className="text-xs font-medium text-emerald-700">
                        ✓ Tự động ghim nổi bật & đồng bộ vào kho RAG
                      </span>
                    )}
                  </div>
                  <textarea
                    id="reply-box"
                    rows={4}
                    required
                    maxLength={4000}
                    value={reply}
                    onChange={e => setReply(e.target.value)}
                    placeholder={
                      isExpert
                        ? "Nhập phân tích triệu chứng, đối chiếu số đo cảm biến và hướng xử lý cụ thể cho nhà nông…"
                        : "Nhập bình luận hoặc câu hỏi bổ sung…"
                    }
                    className="input-field resize-y"
                  />
                  <div className="flex justify-end">
                    <button type="submit" disabled={sending || reply.trim().length < 2} className="btn-primary">
                      <Send size={15} />
                      {sending ? "Đang gửi…" : isExpert ? "Gửi giải đáp Chuyên gia" : "Gửi bình luận"}
                    </button>
                  </div>
                </form>
              </section>
            </>
          )}
        </main>
      </div>

      {/* Lightbox Image Preview */}
      {zoomImage && (
        <div
          onClick={() => setZoomImage(null)}
          className="fixed inset-0 z-50 bg-slate-950/80 flex items-center justify-center p-4 cursor-zoom-out"
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={zoomImage} alt="Ảnh phóng to" className="max-w-full max-h-[90vh] rounded-xl shadow-2xl" />
        </div>
      )}
    </div>
  );
}
