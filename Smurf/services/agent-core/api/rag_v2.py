"""Tenant-scoped RAG & Grounded AI v2 router (/api/v2/rag/*) for PR08 & PR16 (T17).

- Protected by X-Internal-Service-Token (called exclusively by NestJS with verified tenant_id)
- Pre-filters private documents strictly by `owner_tenant_id == tenant_id` (plus public guides)
- Uses server-verified `farm_snapshot` from PostgreSQL RLS (NEVER shared FarmStateStore)
- Explicitly distinguishes:
  - `grounded_deterministic_llm_off`: LLM_PROFILE is disabled or fast_only=True — deterministic assembly of sensor data + alerts + docs
  - `llm_generated_grounded`: Active LLM generated a grounded Vietnamese answer constrained to the tenant's verified context
  - `llm_fallback_deterministic`: Active LLM timed out / returned an error — cleanly fell back to deterministic assembly
- Enforces per-tenant concurrency semaphore + sliding-window rate limit so one tenant cannot starve others
- Supports optional `permission_checker(tenant_id, user_id, perm_version)` to cancel mid-flight if permissions are revoked
"""
from __future__ import annotations

import asyncio
import inspect
import json
import logging
import os
import threading
import time
import uuid
from collections import deque
from typing import Any, Callable

from fastapi import APIRouter, Header, HTTPException, Query, Request
from pydantic import BaseModel, Field

from agent_core.rag import HybridRetriever, RagStore

logger = logging.getLogger(__name__)

RAG_V2_ANSWER_SCHEMA = {
    "type": "object",
    "properties": {
        "answer_vi": {"type": "string"},
        "cited_sources": {"type": "array", "items": {"type": "string"}},
        "confidence": {"type": "string", "enum": ["HIGH", "MEDIUM", "LOW"]},
    },
    "required": ["answer_vi", "cited_sources", "confidence"],
    "additionalProperties": False,
}


class AskV2Request(BaseModel):
    tenant_id: str = Field(..., min_length=1, max_length=64)
    user_id: str = Field(..., min_length=1, max_length=64)
    perm_version: int = Field(default=1, ge=1)
    question: str = Field(..., min_length=2, max_length=1500)
    zone_id: str | None = Field(default=None, max_length=64)
    fast_only: bool = False
    correlation_id: str | None = Field(default=None, max_length=96)
    llm_timeout_sec: float | None = Field(default=None, ge=1.0, le=180.0)
    farm_snapshot: dict[str, Any] = Field(default_factory=dict)


class PrivateDocUploadRequest(BaseModel):
    tenant_id: str = Field(..., min_length=1, max_length=64)
    title: str = Field(..., min_length=2, max_length=180)
    content: str = Field(..., min_length=2)
    crop_tags: list[str] = Field(default_factory=list)
    uploaded_by: str = "Chủ trang trại"


class _TenantRateLimiter:
    """Per-tenant concurrency cap + per-minute rate limit so one tenant cannot starve others (PR16)."""

    def __init__(self, max_per_minute: int = 20, max_concurrent: int = 2):
        self.max_per_minute = max_per_minute
        self.max_concurrent = max_concurrent
        self._lock = threading.Lock()
        self._hits: dict[str, deque[float]] = {}
        self._inflight: dict[str, int] = {}

    def acquire(self, tenant_id: str) -> None:
        now = time.monotonic()
        with self._lock:
            q = self._hits.setdefault(tenant_id, deque())
            while q and (now - q[0]) > 60.0:
                q.popleft()
            if len(q) >= self.max_per_minute:
                raise HTTPException(
                    status_code=429,
                    detail="Vượt giới hạn tần suất hỏi AI cho tài khoản của bạn. Vui lòng thử lại sau ít giây.",
                    headers={"Retry-After": "10"},
                )
            cur = self._inflight.get(tenant_id, 0)
            if cur >= self.max_concurrent:
                raise HTTPException(
                    status_code=429,
                    detail="Tài khoản đang có yêu cầu AI song song vượt giới hạn. Vui lòng chờ lượt trước hoàn tất.",
                    headers={"Retry-After": "3"},
                )
            q.append(now)
            self._inflight[tenant_id] = cur + 1

    def release(self, tenant_id: str) -> None:
        with self._lock:
            cur = self._inflight.get(tenant_id, 0)
            if cur <= 1:
                self._inflight.pop(tenant_id, None)
            else:
                self._inflight[tenant_id] = cur - 1


def _require_internal_token(token: str | None) -> None:
    expected = os.getenv("INTERNAL_SERVICE_TOKEN", "agrimind_v2_internal_test_token")
    if not token or token.strip() != expected:
        raise HTTPException(status_code=401, detail="Invalid internal service token")


_METRIC_LABELS_VI: dict[str, tuple[str, str]] = {
    "soil_moisture_pct": ("Độ ẩm đất", "%"),
    "soil_temperature_c": ("Nhiệt độ đất", "°C"),
    "air_temperature_c": ("Nhiệt độ không khí", "°C"),
    "air_humidity_pct": ("Độ ẩm không khí", "%"),
    "rainfall_mm_h": ("Lượng mưa", " mm/h"),
    "wind_speed_m_s": ("Tốc độ gió", " m/s"),
    "flow_rate_l_m": ("Lưu lượng", " L/phút"),
    "power_w": ("Công suất", " W"),
    "ph": ("Độ pH", ""),
    "tank_level_pct": ("Mực nước bồn", "%"),
    "lux": ("Cường độ ánh sáng", " lux"),
}


def _format_metrics_vi(metrics: dict[str, Any]) -> str:
    if not metrics:
        return "Chưa có số đo thực (thiếu dữ liệu từ cảm biến)"
    parts: list[str] = []
    for k, v in metrics.items():
        lbl, unit = _METRIC_LABELS_VI.get(k, (k, ""))
        parts.append(f"{lbl} {v}{unit} ({k}={v})")
    return ", ".join(parts)


def _detect_ambiguous_zone(
    question: str,
    evidence_devices: list[dict[str, Any]],
    selected_zone_id: str | None,
) -> tuple[bool, list[str]]:
    if selected_zone_id:
        return False, []
    distinct_zones: list[str] = []
    for d in evidence_devices:
        z = (d.get("zone_name") or "").strip()
        if z and z != "Chưa gán khu" and z not in distinct_zones:
            distinct_zones.append(z)
    if len(distinct_zones) < 2:
        return False, []
    q_low = (question or "").lower()
    # Check if user explicitly named one of the zones (prefer longer zone names first to avoid "Khu A" matching "Khu A2")
    sorted_zones = sorted(distinct_zones, key=len, reverse=True)
    matched_zones: list[str] = []
    remaining_q = q_low
    for z in sorted_zones:
        zl = z.lower()
        if zl in remaining_q:
            matched_zones.append(z)
            remaining_q = remaining_q.replace(zl, " ")
    if len(matched_zones) == 1:
        return False, []
    ambiguous_markers = (
        "khu này",
        "khu vực này",
        "vườn này",
        "ở đây",
        "cần kiểm tra",
        "vì sao khu",
        "tại sao khu",
    )
    if any(m in q_low for m in ambiguous_markers):
        return True, distinct_zones
    return False, []


def _build_device_evidence(farm_snapshot: dict[str, Any]) -> tuple[list[str], list[dict[str, Any]]]:
    lines: list[str] = []
    evidence_devices: list[dict[str, Any]] = []
    devices = farm_snapshot.get("devices") or []
    for d in devices:
        metrics = d.get("metrics_json") or {}
        display = d.get("display_code") or d.get("name") or d.get("device_id")
        zone_name = d.get("zone_name") or "Chưa gán khu"
        farm_name = d.get("farm_name") or ""
        ev_time = d.get("event_time") or "chưa có mẫu"
        soil = metrics.get("soil_moisture_pct")
        verdict = ""
        if soil is not None and d.get("crop_name") and d.get("soil_min") is not None and d.get("soil_max") is not None:
            lo, hi = float(d["soil_min"]), float(d["soil_max"])
            if float(soil) < lo:
                verdict = f" → THẤP hơn ngưỡng {d['crop_name']} ({lo}–{hi}%)"
            elif float(soil) > hi:
                verdict = f" → CAO hơn ngưỡng {d['crop_name']} ({lo}–{hi}%)"
            else:
                verdict = f" → TRONG KHOẢNG ngưỡng {d['crop_name']} ({lo}–{hi}%)"
        elif soil is not None and not d.get("crop_name"):
            verdict = " → Chưa có hồ sơ cây trồng (chưa đủ ngưỡng để đánh giá cao/thấp; giữ nguyên số đo trực tiếp)"
        metric_str = _format_metrics_vi(metrics)
        age_sec = d.get("age_sec")
        is_stale = bool(d.get("is_stale"))
        if age_sec is None and isinstance(ev_time, str) and ev_time and ev_time != "chưa có mẫu":
            try:
                from datetime import datetime, timezone
                ev_dt = datetime.fromisoformat(ev_time.replace("Z", "+00:00"))
                age_sec = max(0, int((datetime.now(timezone.utc) - ev_dt).total_seconds()))
                interval = max(1, int(d.get("sample_interval_sec") or 1))
                is_stale = age_sec > max(300, interval * 10)
            except ValueError:
                pass
        stale_note = (
            f" | [DỮ LIỆU CŨ · cách đây {max(1, round((age_sec or 0) / 60))} phút, không kích hoạt cảnh báo tức thời]"
            if is_stale
            else ""
        )
        lines.append(
            f"• Thiết bị \"{display}\" ({zone_name}{(' · ' + farm_name) if farm_name else ''}): "
            f"{metric_str} | Đo lúc: {ev_time}{verdict}{stale_note}"
        )
        evidence_devices.append({
            "device_id": d.get("device_id"),
            "zone_id": d.get("zone_id"),
            "display_code": display,
            "zone_name": zone_name,
            "farm_name": farm_name,
            "event_time": ev_time,
            "age_sec": age_sec,
            "is_stale": is_stale,
            "metrics": metrics,
            "crop_name": d.get("crop_name"),
            "soil_range": [d.get("soil_min"), d.get("soil_max")] if d.get("soil_min") is not None else None,
        })
    return lines, evidence_devices


def build_rag_v2_router(
    rag_store: RagStore,
    retriever: HybridRetriever,
    *,
    llm_client: Any = None,
    llm_timeout_sec: float | None = None,
    max_per_minute: int = 20,
    max_concurrent: int = 2,
    permission_checker: Callable[[str, str, int], bool] | None = None,
) -> APIRouter:
    router = APIRouter(prefix="/api/v2/rag", tags=["rag-v2"])
    limiter = _TenantRateLimiter(max_per_minute=max_per_minute, max_concurrent=max_concurrent)

    @router.get("/documents")
    def list_docs(
        tenant_id: str = Query(..., min_length=1),
        x_internal_service_token: str | None = Header(default=None),
    ) -> dict[str, Any]:
        _require_internal_token(x_internal_service_token)
        docs = rag_store.list_documents(tenant_id=tenant_id)
        return {"tenant_id": tenant_id, "total": len(docs), "data": docs}

    @router.post("/documents")
    def upload_private_doc(
        body: PrivateDocUploadRequest,
        x_internal_service_token: str | None = Header(default=None),
    ) -> dict[str, Any]:
        _require_internal_token(x_internal_service_token)
        doc_id = f"private:{body.tenant_id}:{uuid.uuid4().hex[:10]}"
        rag_store.upsert_document(
            doc_id=doc_id,
            title=body.title,
            content=body.content,
            source_type="PRIVATE_DOC",
            crop_tags=body.crop_tags,
            uploaded_by=body.uploaded_by,
            owner_tenant_id=body.tenant_id,
        )
        created = next((d for d in rag_store.list_documents(tenant_id=body.tenant_id) if d["doc_id"] == doc_id), None)
        return {"created": True, "tenant_id": body.tenant_id, "document": created}

    @router.post("/ask")
    async def ask_scoped(
        body: AskV2Request,
        request: Request,
        x_internal_service_token: str | None = Header(default=None),
        x_correlation_id: str | None = Header(default=None),
    ) -> dict[str, Any]:
        _require_internal_token(x_internal_service_token)
        correlation_id = (body.correlation_id or x_correlation_id or f"corr-{uuid.uuid4().hex[:12]}").strip()[:96]
        if permission_checker is not None and not permission_checker(body.tenant_id, body.user_id, body.perm_version):
            raise HTTPException(status_code=403, detail="Quyền truy cập đã bị thu hồi trước khi xử lý AI.")

        limiter.acquire(body.tenant_id)
        release_delegated = False
        try:
            started = time.monotonic()

            # Pre-filtered Hybrid Search strictly limited to (public + body.tenant_id)
            retrieved = retriever.search(body.question, top_k=5, tenant_id=body.tenant_id)
            # Double-check defense-in-depth: NEVER allow any chunk from another tenant
            verified_chunks = []
            all_docs = {d["doc_id"]: d for d in rag_store.list_documents(tenant_id=body.tenant_id)}
            for ch in retrieved:
                doc_meta = all_docs.get(ch.doc_id)
                if doc_meta is None:
                    continue
                if doc_meta.get("owner_tenant_id") not in (None, body.tenant_id):
                    continue
                verified_chunks.append(ch)

            dev_lines, evidence_devices = _build_device_evidence(body.farm_snapshot)
            open_alerts = body.farm_snapshot.get("openAlerts") or []
            needs_zone_clarification, ambiguous_zones = _detect_ambiguous_zone(
                body.question, evidence_devices, body.zone_id
            )
            llm_profile = os.getenv("LLM_PROFILE", "disabled").strip().lower()
            llm_disabled = llm_profile in ("disabled", "none", "off") or llm_client is None

            # Always prepare deterministic grounded assembly as baseline & safe fallback
            deterministic_parts: list[str] = []
            if needs_zone_clarification:
                zones_joined = ", ".join(ambiguous_zones)
                deterministic_parts.append(
                    f"Cần làm rõ khu trồng trước khi kết luận: Không gian của bạn hiện có {len(ambiguous_zones)} khu "
                    f"({zones_joined}) với dữ liệu/ngưỡng riêng. Vui lòng nêu rõ tên khu bạn muốn hỏi; "
                    f"tóm tắt từng khu bên dưới (AgriMind chỉ khuyến nghị kiểm tra, không tự điều khiển tưới):"
                )
            if dev_lines:
                deterministic_parts.append("Dữ liệu cảm biến trực tiếp trong không gian của bạn:\n" + "\n".join(dev_lines))
            else:
                deterministic_parts.append("Không gian của bạn chưa có thiết bị cảm biến nào có dữ liệu trực tiếp (thiếu dữ liệu, không tự suy đoán).")

            if open_alerts:
                alert_lines = [
                    f"• [{a.get('severity')} · {'đã xác nhận đọc' if a.get('ack_at') else 'chưa xác nhận'}] "
                    f"{a.get('title')}: {a.get('message_vi')}"
                    for a in open_alerts[:5]
                ]
                deterministic_parts.append("Cảnh báo đang mở:\n" + "\n".join(alert_lines))

            if verified_chunks:
                doc_lines = [f"• [{c.src_id} · {c.title}]: {c.content[:320]}" for c in verified_chunks[:3]]
                deterministic_parts.append("Tài liệu tham chiếu thuộc phạm vi của bạn:\n" + "\n".join(doc_lines))

            citations = [
                {
                    "src_id": c.src_id,
                    "doc_id": c.doc_id,
                    "title": c.title,
                    "section": c.section,
                    "snippet": c.content[:400],
                    "source_type": c.source_type,
                    "score": c.score,
                }
                for c in verified_chunks[:3]
            ]

            mode = "fast_snapshot_direct_data" if body.fast_only else "grounded_deterministic_llm_off"
            llm_status = "PENDING_EXPLAIN" if (body.fast_only and not llm_disabled) else "DISABLED"
            generation_source = "deterministic_sensor_and_docs_assembly"
            llm_meta: dict[str, Any] = {}
            confidence = "HIGH" if (evidence_devices or verified_chunks) else "LOW"
            suffix_note = (
                "(Hiển thị nhanh từ dữ liệu cảm biến & trích dẫn xác thực của bạn.)"
                if body.fast_only
                else "(Chế độ ghép dữ liệu & tài liệu — LLM đang tắt: câu trả lời được tổng hợp trực tiếp từ số đo cảm biến, cảnh báo quy tắc và trích dẫn đã xác thực của riêng bạn, không qua sinh văn bản LLM.)"
            )
            final_answer = "\n\n".join(deterministic_parts + [suffix_note])
            configured_timeout = (
                llm_timeout_sec if llm_timeout_sec is not None else float(os.getenv("RAG_LLM_TIMEOUT_SEC", "55"))
            )
            effective_timeout = (
                min(configured_timeout, float(body.llm_timeout_sec))
                if body.llm_timeout_sec is not None
                else configured_timeout
            )

            if not llm_disabled and not body.fast_only:
                clarify_rule = (
                    f" BẮT BUỘC hỏi làm rõ người dùng muốn xem khu nào trong danh sách ({', '.join(ambiguous_zones)}) "
                    "trước khi kết luận cuối cùng, đồng thời tóm tắt số đo và khoảng ngưỡng riêng của từng khu."
                    if needs_zone_clarification
                    else ""
                )
                system_prompt = (
                    "Bạn là trợ lý nông nghiệp AgriMind v2. CHỈ trả lời bằng tiếng Việt dựa trên dữ liệu cảm biến, "
                    "cảnh báo và trích dẫn tài liệu được cung cấp bên dưới cho đúng chủ trang trại này. "
                    "KHÔNG bịa số đo, KHÔNG suy đoán dữ liệu ngoài ngữ cảnh; luôn ghi rõ tên khu, giá trị kèm đơn vị (%, °C...), "
                    "giờ đo và khoảng áp dụng của hồ sơ cây (hoặc nêu rõ nếu chưa gắn hồ sơ / dữ liệu cũ / thiếu mẫu). "
                    "KHÔNG tự động điều khiển tưới hay máy bơm — chỉ khuyến nghị người quản lý kiểm tra."
                    + clarify_rule
                )
                user_prompt = (
                    f"Câu hỏi: {body.question}\n\n"
                    f"Ngữ cảnh đã xác thực cho tenant {body.tenant_id}:\n"
                    + "\n\n".join(deterministic_parts)
                )

                cancel_event = threading.Event()
                chat_sig = inspect.signature(llm_client.chat)
                supports_cancel = "cancel_event" in chat_sig.parameters

                def _run_llm_and_release():
                    try:
                        kwargs: dict[str, Any] = {
                            "system_prompt": system_prompt,
                            "user_prompt": user_prompt,
                            "schema": RAG_V2_ANSWER_SCHEMA,
                            "schema_name": "rag_v2_grounded_answer",
                            "temperature": 0.1,
                            "timeout_sec": effective_timeout,
                        }
                        if supports_cancel:
                            kwargs["cancel_event"] = cancel_event
                        return llm_client.chat(**kwargs)
                    finally:
                        # Release concurrency slot once the provider HTTP connection closes/completes
                        limiter.release(body.tenant_id)

                release_delegated = True
                llm_task = asyncio.create_task(asyncio.to_thread(_run_llm_and_release))
                while not llm_task.done():
                    if await request.is_disconnected():
                        cancel_event.set()
                        logger.info(
                            "[RAG_V2_CLIENT_DISCONNECTED] correlation_id=%s tenant=%s (aborted upstream LLM socket=%s)",
                            correlation_id,
                            body.tenant_id,
                            supports_cancel,
                        )
                        raise HTTPException(status_code=499, detail="Client closed AI request before completion.")
                    await asyncio.sleep(0.12)
                res = await llm_task

                # Re-check permissions AFTER LLM finishes (mid-flight revocation cancellation!)
                if permission_checker is not None and not permission_checker(body.tenant_id, body.user_id, body.perm_version):
                    raise HTTPException(status_code=403, detail="Quyền truy cập đã thay đổi trong lúc AI đang xử lý.")

                if getattr(res, "ok", False) and getattr(res, "content", ""):
                    try:
                        parsed = json.loads(res.content)
                        ans_text = str(parsed.get("answer_vi") or "").strip()
                        if ans_text:
                            final_answer = ans_text
                            confidence = str(parsed.get("confidence") or confidence)
                            mode = "llm_generated_grounded"
                            llm_status = "ACTIVE"
                            generation_source = "llm_with_verified_context"
                            llm_meta = {
                                "provider": getattr(res, "provider", llm_profile),
                                "model": getattr(res, "model", "unknown"),
                                "duration_ms": int(getattr(res, "duration_ms", 0)),
                            }
                    except (ValueError, TypeError) as parse_err:
                        mode = "llm_fallback_deterministic"
                        llm_status = "PARSE_ERROR_FALLBACK"
                        generation_source = "deterministic_fallback_after_llm_error"
                        llm_meta = {"error": str(parse_err)}
                        final_answer = "\n\n".join(
                            deterministic_parts
                            + ["(LLM trả về định dạng không hợp lệ — đã tự động chuyển sang chế độ tổng hợp trực tiếp dữ liệu cảm biến & tài liệu.)"]
                        )
                else:
                    mode = "llm_fallback_deterministic"
                    llm_status = "TIMEOUT_OR_ERROR_FALLBACK"
                    generation_source = "deterministic_fallback_after_llm_error"
                    llm_meta = {
                        "provider": getattr(res, "provider", llm_profile),
                        "model": getattr(res, "model", "unknown"),
                        "duration_ms": int(getattr(res, "duration_ms", 0)),
                        "error": getattr(res, "error_message", "LLM request failed"),
                    }
                    final_answer = "\n\n".join(
                        deterministic_parts
                        + ["(LLM quá hạn hoặc tạm gián đoạn — dữ liệu đo và cảnh báo vẫn hoạt động bình thường; kết quả được tổng hợp trực tiếp từ dữ liệu xác thực của bạn.)"]
                    )

            latency_ms = int((time.monotonic() - started) * 1000)
            return {
                "correlation_id": correlation_id,
                "tenant_id": body.tenant_id,
                "question": body.question,
                "mode": mode,
                "generation_source": generation_source,
                "llm_enabled": not llm_disabled,
                "effective_llm_timeout_sec": effective_timeout,
                "llm_status": llm_status,
                "llm": llm_meta or None,
                "confidence": confidence,
                "needs_zone_clarification": needs_zone_clarification,
                "ambiguous_zones": ambiguous_zones,
                "auto_irrigation_triggered": False,
                "answer_vi": final_answer,
                "citations": citations,
                "evidence": {
                    "devices": evidence_devices,
                    "open_alerts_count": len(open_alerts),
                },
                "latency_ms": latency_ms,
            }
        finally:
            if not release_delegated:
                limiter.release(body.tenant_id)

    return router
