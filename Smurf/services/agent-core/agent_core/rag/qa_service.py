"""Grounded RAG Q&A service combining Hybrid Retrieval, Live IoT context, and LLM/Fallback."""
from __future__ import annotations

import json
import logging
import os
import time
from pathlib import Path
from typing import Any

from agent_core.llm.client import LLMClient
from agent_core.state.store import FarmStateStore

from .retriever import HybridRetriever, RetrievedChunk
from .store import RagStore

logger = logging.getLogger(__name__)

_RAG_RESPONSE_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "answer_vi": {"type": "string"},
        "citations": {"type": "array", "items": {"type": "string"}},
        "confidence": {"type": "string", "enum": ["HIGH", "MEDIUM", "LOW"]},
        "recommend_ask_expert": {"type": "boolean"},
        "suggested_followups": {"type": "array", "items": {"type": "string"}},
    },
    "required": ["answer_vi", "citations", "confidence", "recommend_ask_expert", "suggested_followups"],
    "additionalProperties": False,
}

_RAG_SYSTEM_PROMPT = """Bạn là Trợ lý Tri thức Nông nghiệp RAG của hệ thống AgriMind.
Nguyên tắc bắt buộc:
1. Chỉ trả lời dựa trên các đoạn tài liệu [SRC-1]..[SRC-K] và ngữ cảnh cảm biến IoT (nếu có) được cung cấp bên dưới.
2. Không tự bịa liều lượng phân bón, thuốc bảo vệ thực vật hay số liệu ngoài tài liệu. Nếu tài liệu không đủ thông tin, hãy nói rõ phần chưa có căn cứ và đặt recommend_ask_expert = true để nhà nông đăng hỏi Chuyên gia trên Diễn đàn.
3. Trong trường citations, chỉ liệt kê các mã nguồn thật (ví dụ ["SRC-1", "SRC-2"]) bạn đã dùng để trả lời.
4. Viết tiếng Việt rõ ràng, thực tế, dễ hiểu cho nhà nông (gạch đầu dòng ngắn gọn nếu có nhiều bước xử lý).
5. Trả đúng JSON theo schema yêu cầu."""


class RagQAService:
    def __init__(
        self,
        store: RagStore,
        retriever: HybridRetriever,
        farm_store: FarmStateStore | None = None,
        llm_client: LLMClient | None = None,
        crop_dir: str | None = None,
        llm_timeout_sec: float = 45.0,
    ) -> None:
        self.store = store
        self.retriever = retriever
        self.farm_store = farm_store
        self.llm_client = llm_client
        self.crop_dir = crop_dir or os.getenv("CROP_DIR", "")
        self.llm_timeout_sec = llm_timeout_sec

    def _read_crop_profile(self) -> dict[str, Any] | None:
        if not self.crop_dir:
            return None
        path = Path(self.crop_dir) / "zone-a.json"
        if not path.exists():
            return None
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except Exception:  # noqa: BLE001
            return None

    def _read_live_farm_context(self) -> dict[str, Any] | None:
        profile = self._read_crop_profile()
        devices_summary: dict[str, Any] = {}
        if self.farm_store is not None:
            try:
                now = time.time()
                states = self.farm_store.get_all_devices()
                for dev_id, state in states.items():
                    metrics = getattr(state, "metrics", None) or {}
                    last_ts = getattr(state, "last_event_time", None) or 0.0
                    age_sec = int(max(0.0, now - last_ts)) if last_ts else None
                    freshness = (
                        "OFFLINE"
                        if age_sec is None or age_sec > 600
                        else "STALE"
                        if age_sec > 60
                        else "FRESH"
                    )
                    if metrics:
                        devices_summary[dev_id] = {
                            "freshness": freshness,
                            "age_sec": age_sec,
                            "metrics": {k: round(v, 2) if isinstance(v, float) else v for k, v in metrics.items()},
                        }
            except Exception as exc:  # noqa: BLE001
                logger.warning("Could not read FarmStateStore for RAG context: %s", exc)

        if not profile and not devices_summary:
            return None
        return {"crop_profile": profile, "devices": devices_summary}

    def _format_farm_context_text(self, ctx: dict[str, Any] | None) -> str:
        if not ctx:
            return ""
        lines = ["=== NGỮ CẢNH THỰC TẾ KHU A ==="]
        profile = ctx.get("crop_profile")
        if isinstance(profile, dict):
            lines.append(
                f"- Hồ sơ cây đang áp dụng: {profile.get('name')} ({profile.get('stage')}) | "
                f"Ngưỡng đất {profile.get('soil')}% · Nhiệt độ KK {profile.get('temperature')}°C · Ẩm KK {profile.get('humidity')}%"
            )
        devices = ctx.get("devices") or {}
        for dev_id, info in devices.items():
            metrics = info.get("metrics") or {}
            pairs = ", ".join(f"{k}={v}" for k, v in metrics.items())
            lines.append(f"- {dev_id} [{info.get('freshness')}]: {pairs}")
        return "\n".join(lines)

    def ask(
        self,
        *,
        question: str,
        user_id: str | None = None,
        include_farm_context: bool = True,
        crop_filter: str | None = None,
        source_filter: str | None = None,
        top_k: int = 5,
        fast_only: bool = False,
    ) -> dict[str, Any]:
        started = time.monotonic()
        clean_q = (question or "").strip()
        farm_ctx = self._read_live_farm_context() if include_farm_context else None

        effective_crop = crop_filter
        if not effective_crop and farm_ctx and isinstance(farm_ctx.get("crop_profile"), dict):
            effective_crop = farm_ctx["crop_profile"].get("name")

        retrieved = self.retriever.search(
            clean_q,
            top_k=top_k,
            crop_filter=effective_crop,
            source_filter=source_filter,
        )

        # Evaluate evidence sufficiency (guard against stray stopword hits on unrelated queries)
        strong = bool(
            retrieved
            and (
                retrieved[0].vector_score >= 0.14
                or (retrieved[0].lexical_score >= 3.0 and retrieved[0].vector_score >= 0.08)
            )
        )

        if not strong:
            latency_ms = int((time.monotonic() - started) * 1000)
            answer = (
                "Hiện kho tri thức AgriMind chưa có đủ tài liệu xác thực cho câu hỏi này nên hệ thống không tự suy đoán. "
                "Bạn nên bấm nút bên dưới để đăng câu hỏi (kèm ảnh và số đo cảm biến hiện tại) lên Diễn đàn cho Chuyên gia nông nghiệp hỗ trợ."
            )
            result = {
                "question": clean_q,
                "answer_vi": answer,
                "confidence": "LOW",
                "mode": "insufficient_evidence",
                "citations": [],
                "farm_context": farm_ctx,
                "recommend_ask_expert": True,
                "suggested_followups": [
                    "Độ ẩm đất bao nhiêu là phù hợp với cây trồng khu A hiện tại?",
                    "Cách xử lý khi máy bơm PUMP_01 có điện nhưng lưu lượng bằng 0?",
                ],
                "latency_ms": latency_ms,
            }
            if user_id and not fast_only:
                self.store.save_history(
                    user_id=user_id,
                    question=clean_q,
                    answer_vi=answer,
                    confidence="LOW",
                    mode="insufficient_evidence",
                    citations=[],
                    farm_context=farm_ctx,
                    recommend_ask_expert=True,
                    latency_ms=latency_ms,
                )
            return result

        # Try grounded LLM generation unless fast_only requested
        llm_used = False
        parsed: dict[str, Any] | None = None
        if not fast_only and self.llm_client is not None:
            context_blocks = [
                f"[{c.src_id}] ({'Chuyên gia Diễn đàn' if c.source_type == 'EXPERT_FORUM' else 'Tài liệu'} · {c.title} · {c.section})\n{c.content}"
                for c in retrieved
            ]
            farm_text = self._format_farm_context_text(farm_ctx)
            user_prompt = (
                f"Câu hỏi của nhà nông: {clean_q}\n\n"
                f"{farm_text}\n\n" if farm_text else f"Câu hỏi của nhà nông: {clean_q}\n\n"
            ) + "=== TÀI LIỆU TRUY XUẤT ===\n" + "\n\n".join(context_blocks)

            try:
                res = self.llm_client.chat(
                    system_prompt=_RAG_SYSTEM_PROMPT,
                    user_prompt=user_prompt,
                    schema=_RAG_RESPONSE_SCHEMA,
                    schema_name="rag_answer",
                    temperature=0.2,
                    timeout_sec=self.llm_timeout_sec,
                )
                if res.ok and res.content:
                    candidate = json.loads(res.content)
                    if isinstance(candidate, dict) and isinstance(candidate.get("answer_vi"), str) and candidate["answer_vi"].strip():
                        parsed = candidate
                        llm_used = True
            except Exception as exc:  # noqa: BLE001
                logger.warning("RAG LLM generation fell back to extractive mode: %s", exc)

        src_map = {c.src_id: c for c in retrieved}
        if llm_used and parsed is not None:
            cited_ids = [cid for cid in parsed.get("citations", []) if cid in src_map]
            if not cited_ids:
                cited_ids = [c.src_id for c in retrieved[:2]]
            used_chunks = [src_map[cid] for cid in cited_ids]
            answer_vi = parsed["answer_vi"].strip()
            confidence = parsed.get("confidence", "MEDIUM")
            recommend_ask_expert = bool(parsed.get("recommend_ask_expert", confidence == "LOW"))
            followups = [str(f).strip() for f in parsed.get("suggested_followups", []) if str(f).strip()][:3]
            mode = "llm"
        else:
            used_chunks = retrieved[:3]
            answer_vi = self._build_extractive_answer(used_chunks, farm_ctx, fast_only=fast_only)
            confidence = "HIGH" if retrieved[0].score >= 0.7 else "MEDIUM"
            recommend_ask_expert = confidence != "HIGH"
            followups = self._default_followups(used_chunks)
            mode = "fast_lookup" if fast_only else "extractive_fallback"

        citations_payload = [self._serialize_citation(c) for c in used_chunks]
        latency_ms = int((time.monotonic() - started) * 1000)

        if user_id and not fast_only:
            self.store.save_history(
                user_id=user_id,
                question=clean_q,
                answer_vi=answer_vi,
                confidence=confidence,
                mode=mode,
                citations=citations_payload,
                farm_context=farm_ctx,
                recommend_ask_expert=recommend_ask_expert,
                latency_ms=latency_ms,
            )

        return {
            "question": clean_q,
            "answer_vi": answer_vi,
            "confidence": confidence,
            "mode": mode,
            "citations": citations_payload,
            "farm_context": farm_ctx,
            "recommend_ask_expert": recommend_ask_expert,
            "suggested_followups": followups,
            "latency_ms": latency_ms,
        }

    def _build_extractive_answer(
        self,
        chunks: list[RetrievedChunk],
        farm_ctx: dict[str, Any] | None,
        *,
        fast_only: bool,
    ) -> str:
        header = (
            "Kết quả tra cứu nhanh từ kho tri thức AgriMind:"
            if fast_only
            else "Tổng hợp trực tiếp từ kho tri thức AgriMind (chế độ trích xuất nhanh khi LLM không phản hồi):"
        )
        parts = [header]
        if farm_ctx and isinstance(farm_ctx.get("crop_profile"), dict):
            p = farm_ctx["crop_profile"]
            soil_val = ((farm_ctx.get("devices") or {}).get("SOIL_01") or {}).get("metrics", {}).get("soil_moisture")
            if soil_val is not None:
                parts.append(
                    f"• Ngữ cảnh hiện tại khu A: {p.get('name')} ({p.get('stage')}), độ ẩm đất SOIL_01 = {soil_val}% (ngưỡng đặt {p.get('soil')}%)."
                )
        for c in chunks:
            label = "Chuyên gia Diễn đàn" if c.source_type == "EXPERT_FORUM" else "Cẩm nang"
            snippet = c.content if len(c.content) <= 360 else c.content[:357].rstrip() + "…"
            parts.append(f"• [{c.src_id} · {label} — {c.title}]:\n{snippet}")
        return "\n\n".join(parts)

    def _default_followups(self, chunks: list[RetrievedChunk]) -> list[str]:
        tags = {t for c in chunks for t in c.crop_tags}
        suggestions: list[str] = []
        if "Cà chua" in tags:
            suggestions.append("Lịch tưới và độ pH phù hợp cho Cà chua giai đoạn ra hoa là bao nhiêu?")
        if "Nha đam" in tags:
            suggestions.append("Cách xử lý khi độ ẩm đất trồng Nha đam vượt quá 40%?")
        if "Xà lách" in tags:
            suggestions.append("Làm sao chống cháy mép lá Xà lách khi nhiệt độ không khí vượt 28°C?")
        if "Thiết bị IoT" in tags:
            suggestions.append("Cảm biến báo STALE hoặc OFFLINE cần kiểm tra những gì?")
        if len(suggestions) < 2:
            suggestions.append("Mực nước bồn TANK_01 xuống dưới 20% thì hệ thống xử lý thế nào?")
            suggestions.append("Phân biệt cảnh báo mưa bão STORM và mưa lớn RAIN như thế nào?")
        return suggestions[:3]

    def _serialize_citation(self, chunk: RetrievedChunk) -> dict[str, Any]:
        return {
            "src_id": chunk.src_id,
            "chunk_id": chunk.chunk_id,
            "doc_id": chunk.doc_id,
            "title": chunk.title,
            "section": chunk.section,
            "snippet": chunk.content,
            "source_type": chunk.source_type,
            "source_url": chunk.source_url,
            "crop_tags": chunk.crop_tags,
            "uploaded_by": chunk.uploaded_by,
            "score": chunk.score,
        }
