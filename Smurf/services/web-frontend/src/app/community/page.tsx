"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import {
  Activity,
  Award,
  Bookmark,
  BookOpen,
  CheckCircle2,
  Clock,
  Heart,
  MessageSquare,
  MessagesSquare,
  Plus,
  Search,
  Sparkles,
  UserCheck,
} from "lucide-react";
import Header from "../components/Header";
import Sidebar from "../components/Sidebar";
import { useAuth } from "../components/AuthProvider";
import { useApiResource } from "../hooks/useApiResource";
import { useWebSocket } from "../hooks/useWebSocket";
import { apiOrigin, readApi } from "../lib/api";
import type { ForumPost, ForumPostsResponse } from "../lib/types";
import PostComposerModal from "./components/PostComposerModal";

function timeAgo(ts: number) {
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60000));
  if (diffMin < 1) return "Vừa xong";
  if (diffMin < 60) return `${diffMin} phút trước`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} giờ trước`;
  return new Date(ts).toLocaleDateString("vi-VN");
}

function statusPill(status: ForumPost["status"]) {
  if (status === "RESOLVED") {
    return {
      label: "Đã giải quyết",
      cls: "bg-emerald-50 text-emerald-700 border-emerald-200",
    };
  }
  if (status === "EXPERT_ANSWERED") {
    return {
      label: "Chuyên gia đã trả lời",
      cls: "bg-sky-50 text-sky-700 border-sky-200",
    };
  }
  return {
    label: "Chờ chuyên gia",
    cls: "bg-amber-50 text-amber-800 border-amber-200",
  };
}

function snapshotHighlights(post: ForumPost): string[] {
  const devs = post.telemetrySnapshot?.devices;
  if (!devs) return [];
  const chips: string[] = [];
  if (devs.SOIL_01?.soil_moisture != null) chips.push(`Đất ${devs.SOIL_01.soil_moisture}%`);
  if (devs.WEATHER_01?.temperature != null) chips.push(`KK ${devs.WEATHER_01.temperature}°C`);
  if (devs.WEATHER_01?.humidity != null) chips.push(`Ẩm KK ${devs.WEATHER_01.humidity}%`);
  if (devs.PH_01?.ph != null) chips.push(`pH ${devs.PH_01.ph}`);
  if (devs.TANK_01?.level != null) chips.push(`Bồn ${devs.TANK_01.level}%`);
  if (devs.PUMP_01?.power != null && Number(devs.PUMP_01.power) > 0) {
    chips.push(`Bơm ${devs.PUMP_01.power}W · ${devs.PUMP_01.flow_rate ?? 0} L/p`);
  }
  return chips.slice(0, 4);
}

export default function CommunityPage() {
  const { isExpert } = useAuth();
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<string>(isExpert ? "OPEN" : "ALL");
  const [categoryFilter, setCategoryFilter] = useState<string>("ALL");
  const [sort, setSort] = useState<"latest" | "popular">("latest");
  const [composerOpen, setComposerOpen] = useState(false);
  const [prefill, setPrefill] = useState<{ title?: string; content?: string; crop?: string }>({});

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("compose") === "1") {
      setPrefill({
        title: params.get("title") || "",
        content: params.get("content") || "",
        crop: params.get("crop") || "Cà chua",
      });
      setComposerOpen(true);
    }
  }, []);

  const queryParams = new URLSearchParams();
  if (search.trim()) queryParams.set("q", search.trim());
  if (categoryFilter !== "ALL") queryParams.set("category", categoryFilter);
  if (statusFilter === "MINE") queryParams.set("mine", "1");
  else if (statusFilter === "SAVED") queryParams.set("saved", "1");
  else if (statusFilter !== "ALL") queryParams.set("status", statusFilter);
  if (sort === "popular") queryParams.set("sort", "popular");

  const path = `/forum/posts${queryParams.toString() ? `?${queryParams.toString()}` : ""}`;
  const postsRes = useApiResource<ForumPostsResponse>(path, 15000);
  const connected = useWebSocket(event => {
    if (event.type.startsWith("FORUM_")) postsRes.refresh();
  });

  async function toggleLike(postId: number) {
    try {
      await readApi("/forum/likes/toggle", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetType: "POST", targetId: postId }),
      });
      postsRes.refresh();
    } catch {
      // ignore transient click errors
    }
  }

  async function toggleBookmark(postId: number) {
    try {
      await readApi("/forum/bookmarks/toggle", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ postId }),
      });
      postsRes.refresh();
    } catch {
      // ignore transient click errors
    }
  }

  const stats = postsRes.data?.stats;
  const posts = postsRes.data?.data ?? [];
  const categories = postsRes.data?.categories ?? [];
  const experts = postsRes.data?.experts ?? [];

  const statusTabs = [
    { id: "ALL", label: "Tất cả" },
    { id: "OPEN", label: `Chờ chuyên gia${stats ? ` (${stats.open})` : ""}` },
    { id: "EXPERT_ANSWERED", label: "Chuyên gia đã trả lời" },
    { id: "RESOLVED", label: "Đã giải quyết" },
    { id: "MINE", label: "Bài của tôi" },
    { id: "SAVED", label: "Đã lưu" },
  ];

  return (
    <div className="min-h-screen bg-[#F6F8F7]">
      <Sidebar activePage="Community" />
      <div className="md:ml-64">
        <Header title="Diễn đàn Nhà nông & Chuyên gia" connected={connected} />
        <main className="max-w-7xl mx-auto p-5 md:p-7 space-y-6">
          {/* Hero Banner */}
          <section className="auth-hero-panel rounded-2xl text-white p-6 md:p-7 flex flex-wrap items-center justify-between gap-5 shadow-md">
            <div className="space-y-2 max-w-2xl">
              <div className="inline-flex items-center gap-2 text-xs font-semibold text-emerald-200">
                <MessagesSquare size={15} /> Cộng đồng hỏi đáp nông nghiệp thông minh
              </div>
              <h2 className="text-2xl md:text-[26px] font-bold text-white tracking-tight">
                {isExpert ? "Hỗ trợ chẩn đoán cho nhà nông" : "Hỏi đáp trực tiếp cùng Chuyên gia nông nghiệp"}
              </h2>
              <p className="text-sm text-emerald-100/90 leading-relaxed">
                {isExpert
                  ? "Xem ảnh thực tế kèm số đo cảm biến IoT tại thời điểm hỏi. Câu trả lời của bạn sẽ tự động cập nhật vào Kho tri thức RAG."
                  : "Đăng câu hỏi kèm ảnh thực tế và bản chụp 6 cảm biến khu A để chuyên gia tư vấn chính xác theo từng giống cây."}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={() => {
                  setPrefill({});
                  setComposerOpen(true);
                }}
                className="inline-flex items-center gap-2 rounded-xl bg-emerald-300 hover:bg-emerald-200 text-emerald-950 font-bold text-sm px-4 py-2.5 shadow-sm transition-colors"
              >
                <Plus size={17} />
                Đặt câu hỏi mới
              </button>
              <Link
                href="/knowledge"
                className="inline-flex items-center gap-2 rounded-xl border border-white/25 bg-white/10 hover:bg-white/15 text-white font-semibold text-sm px-4 py-2.5 backdrop-blur-md transition-colors"
              >
                <Sparkles size={16} className="text-emerald-300" />
                Hỏi nhanh RAG AI
              </Link>
            </div>
          </section>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            {/* Main Feed Column */}
            <div className="lg:col-span-8 space-y-4">
              {/* Filter Bar */}
              <section className="clean-card p-4 space-y-3">
                <div className="flex flex-wrap items-center gap-2.5">
                  <div className="relative flex-1 min-w-[200px]">
                    <Search size={15} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" />
                    <input
                      type="search"
                      value={search}
                      onChange={e => setSearch(e.target.value)}
                      placeholder="Tìm câu hỏi, tên cây trồng hoặc triệu chứng…"
                      className="input-field py-2 pl-9 text-sm"
                    />
                  </div>
                  <select
                    aria-label="Sắp xếp"
                    value={sort}
                    onChange={e => setSort(e.target.value as "latest" | "popular")}
                    className="input-field py-2 w-auto text-xs font-semibold"
                  >
                    <option value="latest">Mới nhất</option>
                    <option value="popular">Nhiều tương tác</option>
                  </select>
                </div>

                <div className="flex flex-wrap gap-1.5">
                  {statusTabs.map(tab => (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setStatusFilter(tab.id)}
                      className={`rounded-full px-3 py-1 text-xs font-semibold transition-colors border ${
                        statusFilter === tab.id
                          ? "bg-emerald-700 text-white border-emerald-700"
                          : "bg-slate-50 text-slate-600 border-slate-200 hover:border-emerald-300"
                      }`}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>
              </section>

              {postsRes.error && (
                <p role="alert" className="rounded-xl bg-rose-50 border border-rose-200 p-4 text-sm text-rose-700">
                  Không tải được danh sách bài viết. {postsRes.error}
                </p>
              )}

              {!postsRes.data && !postsRes.error && (
                <div className="clean-card p-8 text-center text-sm text-slate-500">
                  Đang tải bảng tin cộng đồng…
                </div>
              )}

              {postsRes.data && posts.length === 0 && (
                <div className="clean-card p-8 text-center space-y-3">
                  <p className="text-sm text-slate-600">Chưa có bài viết nào khớp bộ lọc hiện tại.</p>
                  <button
                    type="button"
                    onClick={() => {
                      setStatusFilter("ALL");
                      setCategoryFilter("ALL");
                      setSearch("");
                    }}
                    className="btn-secondary text-xs"
                  >
                    Xem tất cả bài viết
                  </button>
                </div>
              )}

              {/* Post List */}
              {posts.map(post => {
                const st = statusPill(post.status);
                const chips = snapshotHighlights(post);
                const initials = post.authorName
                  .split(/\s+/)
                  .map(w => w[0])
                  .join("")
                  .slice(0, 2)
                  .toUpperCase();

                return (
                  <article key={post.id} className="clean-card p-5 space-y-3.5">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="flex items-center gap-3">
                        <span
                          className={`h-10 w-10 rounded-full text-xs font-bold flex items-center justify-center shrink-0 ${
                            post.authorRole === "EXPERT"
                              ? "bg-emerald-700 text-white"
                              : "bg-emerald-100 text-emerald-800"
                          }`}
                        >
                          {initials}
                        </span>
                        <div>
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-semibold text-sm text-slate-900">{post.authorName}</span>
                            <span
                              className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                                post.authorRole === "EXPERT"
                                  ? "bg-emerald-700 text-white"
                                  : "bg-slate-100 text-slate-600"
                              }`}
                            >
                              {post.authorRoleLabel}
                            </span>
                          </div>
                          <p className="text-xs text-slate-400 flex items-center gap-1.5 mt-0.5">
                            <Clock size={12} /> {timeAgo(post.createdAt)} · {post.category}
                            {post.cropName && (
                              <>
                                <span>·</span>
                                <span className="font-semibold text-emerald-700">{post.cropName}</span>
                              </>
                            )}
                          </p>
                        </div>
                      </div>

                      <span className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-semibold ${st.cls}`}>
                        {post.status === "RESOLVED" && <CheckCircle2 size={12} />}
                        {post.status === "EXPERT_ANSWERED" && <Award size={12} />}
                        {st.label}
                      </span>
                    </div>

                    <Link href={`/community/${post.id}`} className="block group space-y-1.5">
                      <h3 className="text-base md:text-[17px] font-bold text-slate-900 group-hover:text-emerald-700 transition-colors leading-snug">
                        {post.title}
                      </h3>
                      <p className="text-sm text-slate-600 line-clamp-3 leading-relaxed">{post.content}</p>
                    </Link>

                    {/* Attached IoT Sensor Snapshot Strip */}
                    {chips.length > 0 && (
                      <div className="rounded-xl bg-[#F6F8F7] border border-slate-200/80 px-3.5 py-2.5 flex flex-wrap items-center gap-2">
                        <span className="text-[11px] font-semibold text-emerald-800 flex items-center gap-1 mr-1">
                          <Activity size={13} /> Dữ liệu IoT kèm theo:
                        </span>
                        {chips.map(chip => (
                          <span
                            key={chip}
                            className="rounded-lg bg-white border border-slate-200 px-2 py-0.5 text-[11px] font-mono font-medium text-slate-700"
                          >
                            {chip}
                          </span>
                        ))}
                        {post.cropSnapshot?.name && (
                          <span className="rounded-lg bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-[11px] font-semibold text-emerald-800">
                            Hồ sơ: {post.cropSnapshot.name} ({post.cropSnapshot.stage})
                          </span>
                        )}
                      </div>
                    )}

                    {/* Attached Photos Preview */}
                    {post.images.length > 0 && (
                      <div className="grid grid-cols-3 gap-2">
                        {post.images.map(url => (
                          <Link
                            key={url}
                            href={`/community/${post.id}`}
                            className="rounded-xl overflow-hidden border border-slate-200 aspect-video bg-slate-100 block"
                          >
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img src={`${apiOrigin()}${url}`} alt="Ảnh minh họa câu hỏi" className="w-full h-full object-cover" />
                          </Link>
                        ))}
                      </div>
                    )}

                    {/* Action Footer */}
                    <div className="pt-2.5 border-t border-slate-100 flex items-center justify-between gap-3">
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => toggleLike(post.id)}
                          className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-semibold transition-colors ${
                            post.likedByMe
                              ? "bg-rose-50 text-rose-600"
                              : "text-slate-600 hover:bg-slate-100"
                          }`}
                        >
                          <Heart size={15} className={post.likedByMe ? "fill-rose-500 text-rose-500" : ""} />
                          {post.likeCount}
                        </button>
                        <Link
                          href={`/community/${post.id}`}
                          className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-100"
                        >
                          <MessageSquare size={15} />
                          {post.commentCount} phản hồi
                        </Link>
                      </div>

                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => toggleBookmark(post.id)}
                          aria-label={post.bookmarkedByMe ? "Bỏ lưu bài" : "Lưu bài"}
                          className={`p-1.5 rounded-lg transition-colors ${
                            post.bookmarkedByMe
                              ? "text-emerald-700 bg-emerald-50"
                              : "text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                          }`}
                        >
                          <Bookmark size={15} className={post.bookmarkedByMe ? "fill-emerald-700" : ""} />
                        </button>
                        <Link
                          href={`/community/${post.id}`}
                          className="text-xs font-semibold text-emerald-700 hover:underline"
                        >
                          {isExpert && post.status === "OPEN" ? "Trả lời câu hỏi →" : "Xem chi tiết →"}
                        </Link>
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>

            {/* Right Sidebar */}
            <aside className="lg:col-span-4 space-y-5">
              {/* RAG Quick Promo */}
              <section className="clean-card p-5 bg-gradient-to-br from-emerald-50/90 to-white border-emerald-200/80 space-y-3">
                <div className="flex items-center gap-2 text-emerald-800 font-bold text-sm">
                  <Sparkles size={17} /> Tra cứu tức thì bằng RAG AI
                </div>
                <p className="text-xs text-slate-600 leading-relaxed">
                  Hỏi đáp nhanh dựa trên <strong>Cẩm nang nông học</strong> và <strong>câu trả lời đã xác thực của Chuyên gia</strong> kèm ngữ cảnh cảm biến khu A.
                </p>
                <Link href="/knowledge" className="btn-primary w-full text-xs">
                  <BookOpen size={15} /> Mở Trợ lý Hỏi đáp RAG
                </Link>
              </section>

              {/* Active Experts */}
              <section className="clean-card p-5 space-y-3.5">
                <h2 className="font-bold text-slate-900 text-sm flex items-center gap-2">
                  <UserCheck size={16} className="text-emerald-700" />
                  Chuyên gia nông nghiệp ({experts.length})
                </h2>
                {experts.length === 0 ? (
                  <p className="text-xs text-slate-500">Chưa có tài khoản chuyên gia nào được cấp.</p>
                ) : (
                  <ul className="space-y-2.5">
                    {experts.map(exp => (
                      <li key={exp.id} className="flex items-center gap-3 rounded-xl bg-[#F6F8F7] p-2.5">
                        <span className="h-9 w-9 rounded-full bg-emerald-700 text-white text-xs font-bold flex items-center justify-center shrink-0">
                          {exp.name.split(/\s+/).map(w => w[0]).join("").slice(0, 2).toUpperCase()}
                        </span>
                        <div className="min-w-0">
                          <p className="text-xs font-semibold text-slate-900 truncate">{exp.name}</p>
                          <p className="text-[11px] text-emerald-700 font-medium">✓ Chuyên gia được xác thực</p>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              {/* Categories */}
              <section className="clean-card p-5 space-y-3">
                <h2 className="font-bold text-slate-900 text-sm">Chủ đề thảo luận</h2>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => setCategoryFilter("ALL")}
                    className={`rounded-lg px-3 py-1.5 text-xs font-semibold border transition-colors ${
                      categoryFilter === "ALL"
                        ? "bg-emerald-50 border-emerald-500 text-emerald-800"
                        : "bg-white border-slate-200 text-slate-600 hover:border-emerald-300"
                    }`}
                  >
                    Tất cả
                  </button>
                  {categories.map(cat => (
                    <button
                      key={cat}
                      type="button"
                      onClick={() => setCategoryFilter(cat)}
                      className={`rounded-lg px-3 py-1.5 text-xs font-semibold border transition-colors ${
                        categoryFilter === cat
                          ? "bg-emerald-50 border-emerald-500 text-emerald-800"
                          : "bg-white border-slate-200 text-slate-600 hover:border-emerald-300"
                      }`}
                    >
                      {cat}
                    </button>
                  ))}
                </div>
              </section>
            </aside>
          </div>
        </main>
      </div>

      <PostComposerModal
        isOpen={composerOpen}
        onClose={() => setComposerOpen(false)}
        onCreated={() => postsRes.refresh()}
        initialTitle={prefill.title}
        initialContent={prefill.content}
        initialCrop={prefill.crop}
      />
    </div>
  );
}
