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
from datetime import datetime, timedelta, timezone
import inspect
import json
import logging
import os
import re
import threading
import time
import uuid
from collections import deque
from typing import Any, Callable
try:
    from zoneinfo import ZoneInfo
except ImportError:  # pragma: no cover
    ZoneInfo = None  # type: ignore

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


_WORD_CHAR = r"0-9a-zA-ZÀ-ỹ_"

_ZONE_STOPWORDS = {
    "này",
    "nào",
    "đó",
    "kia",
    "vực",
    "trồng",
    "khác",
    "đang",
    "cần",
    "có",
    "ở",
    "của",
    "và",
    "với",
    "hay",
    "hoặc",
    "là",
    "thế",
    "ra",
    "sao",
    "như",
    "tại",
    "trong",
    "ngoài",
    "đất",
    "vườn",
    "canh",
    "nông",
    "mình",
    "tôi",
    "bạn",
    "trên",
    "dưới",
    "đây",
    "ấy",
    "để",
    "cho",
    "về",
    "từ",
    "khi",
    "nếu",
    "vì",
    "do",
    "bị",
    "được",
    "không",
    "chưa",
    "đã",
    "sẽ",
}

_COMPARE_MARKERS = (
    "so sánh",
    "khác nhau",
    "khác gì",
    "giữa ",
    "cả hai khu",
    "tất cả các khu",
    "các khu",
    "mỗi khu",
    "từng khu",
)


def _safe_snippet(text: str, max_chars: int = 300) -> str:
    """Truncate a RAG chunk cleanly without leaving unclosed brackets, quotes, or mid-word cuts."""
    s = _norm_ws(text)
    if len(s) > max_chars:
        cut = s[:max_chars]
        # Prefer cutting at last sentence boundary or space
        last_sp = cut.rfind(" ")
        if last_sp > max_chars // 2:
            cut = cut[:last_sp]
        s = cut.rstrip(" ,;:-–—/([{")
    # Balance any unclosed brackets/quotes left by slicing
    for open_ch, close_ch in (("(", ")"), ("[", "]"), ("{", "}")):
        while s.count(open_ch) > s.count(close_ch):
            idx = s.rfind(open_ch)
            if idx < 0:
                break
            s = s[:idx].rstrip(" ,;:-–—/([{")
    if s.count('"') % 2 != 0:
        idx = s.rfind('"')
        if idx >= 0:
            s = s[:idx].rstrip(" ,;:-–—/")
    return s + ("..." if len(_norm_ws(text)) > len(s) else "")


def _norm_ws(text: str) -> str:
    return re.sub(r"\s+", " ", (text or "")).strip()


def _boundary_contains(haystack_norm_lower: str, needle_norm_lower: str) -> bool:
    if not needle_norm_lower:
        return False
    pat = rf"(?<![{_WORD_CHAR}])(?<![{_WORD_CHAR}]-){re.escape(needle_norm_lower)}(?![{_WORD_CHAR}])(?!-[{_WORD_CHAR}])"
    return re.search(pat, haystack_norm_lower) is not None


def _zone_name_aliases(zone_name: str) -> list[str]:
    zn = _norm_ws(zone_name).lower()
    aliases = [zn]
    if zn.startswith("khu vực "):
        aliases.append("khu " + zn[len("khu vực "):].strip())
    elif zn.startswith("khu "):
        aliases.append("khu vực " + zn[len("khu "):].strip())
    return aliases


def _build_zone_catalog(farm_snapshot: dict[str, Any]) -> list[dict[str, Any]]:
    by_id: dict[str, dict[str, Any]] = {}
    for z in farm_snapshot.get("zones") or []:
        zid = str(z.get("zone_id") or z.get("zoneId") or "").strip()
        zname = _norm_ws(str(z.get("zone_name") or z.get("name") or ""))
        if not zid or not zname:
            continue
        by_id[zid] = {
            "zone_id": zid,
            "zone_name": zname,
            "farm_id": z.get("farm_id") or z.get("farmId"),
            "farm_name": _norm_ws(str(z.get("farm_name") or z.get("farmName") or "")),
            "crop_name": z.get("crop_name"),
            "soil_min": z.get("soil_min"),
            "soil_max": z.get("soil_max"),
        }
    for d in farm_snapshot.get("devices") or []:
        zid = str(d.get("zone_id") or "").strip()
        zname = _norm_ws(str(d.get("zone_name") or ""))
        if not zname or zname == "Chưa gán khu":
            continue
        key = zid or f"name:{zname.lower()}"
        if key not in by_id:
            by_id[key] = {
                "zone_id": zid or key,
                "zone_name": zname,
                "farm_id": d.get("farm_id"),
                "farm_name": _norm_ws(str(d.get("farm_name") or "")),
                "crop_name": d.get("crop_name"),
                "soil_min": d.get("soil_min"),
                "soil_max": d.get("soil_max"),
            }
    return list(by_id.values())


def _extract_unknown_zone_mentions(q_low: str, catalog: list[dict[str, Any]]) -> list[str]:
    known_aliases: set[str] = set()
    known_suffixes: set[str] = set()
    for z in catalog:
        for alias in _zone_name_aliases(z["zone_name"]):
            known_aliases.add(alias)
            known_suffixes.add(alias)
            if alias.startswith("khu vực "):
                known_suffixes.add(alias[len("khu vực "):].strip())
            elif alias.startswith("khu "):
                known_suffixes.add(alias[len("khu "):].strip())

    # Remove exact matches of known full zone names first (longest first)
    masked = q_low
    for kl in sorted(known_aliases, key=len, reverse=True):
        pat = rf"(?<![{_WORD_CHAR}])(?<![{_WORD_CHAR}]-){re.escape(kl)}(?![{_WORD_CHAR}])(?!-[{_WORD_CHAR}])"
        masked = re.sub(pat, " ", masked)

    unknowns: list[str] = []
    # Match "khu <token>" or "khu vực <token>" remaining in masked text
    for m in re.finditer(rf"(?<![{_WORD_CHAR}])khu(?:\s+vực)?\s+([{_WORD_CHAR}-]+)", masked):
        tok = m.group(1).strip("-").lower()
        if not tok or tok in _ZONE_STOPWORDS:
            continue
        candidate = f"khu {tok}"
        if candidate not in known_aliases and tok not in known_suffixes:
            label = _norm_ws(m.group(0))
            if label not in unknowns:
                unknowns.append(label)
    return unknowns


def _resolve_zone_scope(
    question: str,
    farm_snapshot: dict[str, Any],
    selected_zone_id: str | None,
) -> dict[str, Any]:
    """PR38 (GS06) Strict boundary-aware zone scope resolver.

    Returns:
      - `status`: SINGLE_ZONE | MULTI_ZONE_COMPARE | AMBIGUOUS_ZONE | UNKNOWN_ZONE | ZONE_CONFLICT | AMBIGUOUS_DUPLICATE_ZONE_NAME | NO_ZONES
      - `needs_clarification`: bool
      - `target_zone_ids`: list[str] (empty if clarification needed or no zones)
      - `target_zone_labels`: list[str]
      - `clarification_message`: str | None
      - `ambiguous_zones`: list[str]
      - `catalog`: list[dict]
    """
    catalog = _build_zone_catalog(farm_snapshot)
    q_norm = _norm_ws(question)
    q_low = q_norm.lower()
    is_compare = any(m in q_low for m in _COMPARE_MARKERS)

    # 1. Find all known zone names mentioned in question with strict alphanumeric boundaries
    matched_zones: list[dict[str, Any]] = []
    matched_names_low: set[str] = set()
    for z in sorted(catalog, key=lambda x: len(x["zone_name"]), reverse=True):
        if any(_boundary_contains(q_low, alias) for alias in _zone_name_aliases(z["zone_name"])):
            matched_zones.append(z)
            matched_names_low.add(z["zone_name"].lower())

    # Narrow duplicate zone names across farms if user also named a specific farm
    if len(matched_zones) > 1 and len(matched_names_low) == 1:
        farm_narrowed = [
            z for z in matched_zones
            if z.get("farm_name") and _boundary_contains(q_low, z["farm_name"].lower())
        ]
        if len(farm_narrowed) == 1:
            matched_zones = farm_narrowed

    # 2. Detect explicit unknown zone references (e.g. "Khu A20" when only "Khu A" & "Khu A2" exist)
    unknown_mentions = _extract_unknown_zone_mentions(q_low, catalog)
    if unknown_mentions:
        avail = ", ".join(
            f"{z['zone_name']} ({z['farm_name']})" if z.get("farm_name") else z["zone_name"]
            for z in catalog
        ) or "chưa có khu nào"
        return {
            "status": "UNKNOWN_ZONE",
            "needs_clarification": True,
            "target_zone_ids": [],
            "target_zone_labels": [],
            "ambiguous_zones": [z["zone_name"] for z in catalog],
            "unknown_mentions": unknown_mentions,
            "clarification_message": (
                f"Không tìm thấy khu trồng bạn nêu trong tài khoản của bạn. "
                f"Các khu hiện có: {avail}. Vui lòng chọn hoặc nêu đúng tên khu bạn muốn kiểm tra."
            ),
            "catalog": catalog,
        }

    # 3. Explicit zone_id selected by UI/caller
    if selected_zone_id:
        sel = next((z for z in catalog if z["zone_id"] == selected_zone_id), None)
        if sel is None:
            avail = ", ".join(z["zone_name"] for z in catalog) or "chưa có khu nào"
            return {
                "status": "UNKNOWN_ZONE",
                "needs_clarification": True,
                "target_zone_ids": [],
                "target_zone_labels": [],
                "ambiguous_zones": [z["zone_name"] for z in catalog],
                "clarification_message": (
                    f"Không tìm thấy khu đã chọn (zone_id={selected_zone_id}) trong phạm vi tài khoản của bạn. "
                    f"Các khu hợp lệ: {avail}."
                ),
                "catalog": catalog,
            }
        # If question asks to compare multiple explicit zones including selected or others
        if is_compare and len(matched_zones) >= 2:
            ids = list(dict.fromkeys(z["zone_id"] for z in matched_zones))
            return {
                "status": "MULTI_ZONE_COMPARE",
                "needs_clarification": False,
                "target_zone_ids": ids,
                "target_zone_labels": [z["zone_name"] for z in matched_zones],
                "ambiguous_zones": [],
                "clarification_message": None,
                "catalog": catalog,
            }
        # Check for conflict between selected zone_id and an explicitly named different zone in question!
        conflicting = [z for z in matched_zones if z["zone_id"] != sel["zone_id"] and z["zone_name"].lower() != sel["zone_name"].lower()]
        if conflicting:
            other_names = ", ".join(dict.fromkeys(z["zone_name"] for z in conflicting))
            return {
                "status": "ZONE_CONFLICT",
                "needs_clarification": True,
                "target_zone_ids": [],
                "target_zone_labels": [],
                "ambiguous_zones": list(dict.fromkeys([sel["zone_name"], *[z["zone_name"] for z in conflicting]])),
                "clarification_message": (
                    f"Cần làm rõ khu trồng trước khi kết luận: Bạn đang chọn \"{sel['zone_name']}\" trên giao diện "
                    f"nhưng câu hỏi lại nhắc tới \"{other_names}\". Vui lòng chọn đúng khu hoặc xác nhận bạn muốn hỏi khu nào "
                    f"(hoặc dùng câu hỏi so sánh để xem cả hai khu tách biệt)."
                ),
                "catalog": catalog,
            }
        return {
            "status": "SINGLE_ZONE",
            "needs_clarification": False,
            "target_zone_ids": [sel["zone_id"]],
            "target_zone_labels": [sel["zone_name"]],
            "ambiguous_zones": [],
            "clarification_message": None,
            "catalog": catalog,
        }

    # 4. No zone_id selected -> resolve from question text
    if len(matched_zones) == 1:
        z = matched_zones[0]
        return {
            "status": "SINGLE_ZONE",
            "needs_clarification": False,
            "target_zone_ids": [z["zone_id"]],
            "target_zone_labels": [z["zone_name"]],
            "ambiguous_zones": [],
            "clarification_message": None,
            "catalog": catalog,
        }

    if len(matched_zones) > 1:
        # Case A: Same zone name duplicated across 2 farms without farm disambiguation!
        if len(matched_names_low) == 1 and not is_compare:
            labels = [
                f"{z['zone_name']} ({z['farm_name']})" if z.get("farm_name") else f"{z['zone_name']} ({z['zone_id']})"
                for z in matched_zones
            ]
            return {
                "status": "AMBIGUOUS_DUPLICATE_ZONE_NAME",
                "needs_clarification": True,
                "target_zone_ids": [],
                "target_zone_labels": [],
                "ambiguous_zones": labels,
                "clarification_message": (
                    f"Cần làm rõ khu trồng trước khi kết luận: Tài khoản của bạn có {len(matched_zones)} khu cùng tên "
                    f"\"{matched_zones[0]['zone_name']}\": {', '.join(labels)}. Vui lòng chọn cụ thể trang trại và khu muốn hỏi."
                ),
                "catalog": catalog,
            }
        # Case B: Explicit multi-zone comparison or user named multiple distinct zones
        if is_compare or len(matched_names_low) >= 2:
            ids = list(dict.fromkeys(z["zone_id"] for z in matched_zones))
            return {
                "status": "MULTI_ZONE_COMPARE",
                "needs_clarification": False,
                "target_zone_ids": ids,
                "target_zone_labels": list(dict.fromkeys(z["zone_name"] for z in matched_zones)),
                "ambiguous_zones": [],
                "clarification_message": None,
                "catalog": catalog,
            }

    # 5. No zone named in text and no zone_id passed
    if len(catalog) == 0:
        return {
            "status": "NO_ZONES",
            "needs_clarification": False,
            "target_zone_ids": [],
            "target_zone_labels": [],
            "ambiguous_zones": [],
            "clarification_message": None,
            "catalog": catalog,
        }
    if len(catalog) == 1:
        z = catalog[0]
        return {
            "status": "SINGLE_ZONE",
            "needs_clarification": False,
            "target_zone_ids": [z["zone_id"]],
            "target_zone_labels": [z["zone_name"]],
            "ambiguous_zones": [],
            "clarification_message": None,
            "catalog": catalog,
        }

    # Multiple zones exist, no zone selected, no zone named in text:
    if is_compare:
        return {
            "status": "MULTI_ZONE_COMPARE",
            "needs_clarification": False,
            "target_zone_ids": [z["zone_id"] for z in catalog],
            "target_zone_labels": [z["zone_name"] for z in catalog],
            "ambiguous_zones": [],
            "clarification_message": None,
            "catalog": catalog,
        }

    labels = [
        f"{z['zone_name']} ({z['farm_name']})" if z.get("farm_name") else z["zone_name"]
        for z in catalog
    ]
    return {
        "status": "AMBIGUOUS_ZONE",
        "needs_clarification": True,
        "target_zone_ids": [],
        "target_zone_labels": [],
        "ambiguous_zones": [z["zone_name"] for z in catalog],
        "clarification_message": (
            f"Cần làm rõ khu trồng trước khi kết luận: Không gian của bạn hiện có {len(catalog)} khu "
            f"({', '.join(labels)}) với dữ liệu/ngưỡng riêng. Vui lòng nêu rõ tên khu bạn muốn hỏi; "
            f"tóm tắt từng khu bên dưới (AgriMind chỉ khuyến nghị kiểm tra, không tự điều khiển tưới):"
        ),
        "catalog": catalog,
    }


def _filter_snapshot_for_zones(
    farm_snapshot: dict[str, Any],
    target_zone_ids: list[str],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Strictly filter devices and openAlerts to target_zone_ids ONLY (GS06)."""
    all_devices = list(farm_snapshot.get("devices") or [])
    all_alerts = list(farm_snapshot.get("openAlerts") or [])
    if not target_zone_ids:
        return all_devices, all_alerts

    zone_id_set = set(target_zone_ids)
    filtered_devices = [
        d for d in all_devices
        if str(d.get("zone_id") or "") in zone_id_set
        or (not d.get("zone_id") and f"name:{_norm_ws(str(d.get('zone_name') or '')).lower()}" in zone_id_set)
    ]
    allowed_dev_ids = {str(d.get("device_id") or "") for d in filtered_devices if d.get("device_id")}
    filtered_alerts = []
    for a in all_alerts:
        az = str(a.get("zone_id") or "").strip()
        ad = str(a.get("device_id") or "").strip()
        if az:
            if az in zone_id_set:
                filtered_alerts.append(a)
        elif ad:
            if ad in allowed_dev_ids:
                filtered_alerts.append(a)
        # Alerts without zone_id AND without device_id are excluded from single-zone evidence to prevent bleed!
    return filtered_devices, filtered_alerts


_KNOWN_CROPS_LOW = {
    "cà chua",
    "nha đam",
    "xà lách",
    "dâu tây",
    "dưa lưới",
    "ớt chuông",
    "rau muống",
    "cải ngọt",
    "húng quế",
}


def _filter_chunks_for_zone(
    chunks: list[Any],
    all_docs: dict[str, dict[str, Any]],
    scope: dict[str, Any],
    scoped_devices: list[dict[str, Any]],
    question: str = "",
) -> list[Any]:
    """Exclude private docs of another zone AND public crop guides of a conflicting crop when querying a single zone (GS06)."""
    if scope["status"] != "SINGLE_ZONE" or not scope["target_zone_ids"]:
        return chunks
    q_low = _norm_ws(question).lower()
    target_set = set(scope["target_zone_ids"])
    target_names_low = {_norm_ws(z["zone_name"]).lower() for z in scope["catalog"] if z["zone_id"] in target_set}
    other_names_low = {
        _norm_ws(z["zone_name"]).lower()
        for z in scope["catalog"]
        if z["zone_id"] not in target_set and _norm_ws(z["zone_name"]).lower() not in target_names_low
    }
    target_crops_low = {
        _norm_ws(str(d.get("crop_name") or "")).lower()
        for d in scoped_devices
        if d.get("crop_name")
    } | {
        _norm_ws(str(z.get("crop_name") or "")).lower()
        for z in scope["catalog"]
        if z["zone_id"] in target_set and z.get("crop_name")
    }
    catalog_other_crops = {
        _norm_ws(str(z.get("crop_name") or "")).lower()
        for z in scope["catalog"]
        if z["zone_id"] not in target_set and z.get("crop_name")
    }
    question_mentioned_crops = {c for c in (_KNOWN_CROPS_LOW | catalog_other_crops) if _boundary_contains(q_low, c)}
    other_crops_low = ((_KNOWN_CROPS_LOW | catalog_other_crops) - target_crops_low) - question_mentioned_crops

    kept = []
    for ch in chunks:
        doc_meta = all_docs.get(ch.doc_id) or {}
        is_private = doc_meta.get("source_type") == "PRIVATE_DOC" or doc_meta.get("owner_tenant_id") is not None
        tags_raw = doc_meta.get("crop_tags") or []
        if isinstance(tags_raw, str):
            try:
                tags_raw = json.loads(tags_raw)
            except ValueError:
                tags_raw = []
        tags_low = {_norm_ws(str(t)).lower() for t in tags_raw if str(t).strip()}
        title_low = _norm_ws(str(ch.title)).lower()
        text_low = _norm_ws(f"{ch.title} {ch.content}").lower()

        mentions_target_zone = any(_boundary_contains(text_low, tn) for tn in target_names_low)
        mentions_other_zone = any(_boundary_contains(text_low, on) for on in other_names_low)
        if is_private and mentions_other_zone and not mentions_target_zone:
            continue

        if other_crops_low:
            mentions_target_crop = (
                bool(tags_low & target_crops_low)
                or any(_boundary_contains(title_low, tc) for tc in target_crops_low)
                or (is_private and any(_boundary_contains(text_low, tc) for tc in target_crops_low))
            )
            mentions_other_crop_strict = (
                bool(tags_low & other_crops_low)
                or any(_boundary_contains(title_low, oc) for oc in other_crops_low)
                or any(_boundary_contains(text_low, oc) for oc in other_crops_low)
            )
            if mentions_other_crop_strict and not mentions_target_crop and not mentions_target_zone:
                continue
        kept.append(ch)
    return kept


def _fmt_num_clean(v: Any) -> str:
    try:
        f = float(v)
        if f.is_integer():
            return str(int(f))
        return f"{f:g}"
    except (TypeError, ValueError):
        return str(v)


def _compute_range_verdict(val: float, crop_name: str | None, lo: Any, hi: Any, unit: str) -> tuple[str, str]:
    if not crop_name or lo is None or hi is None:
        return "NO_PROFILE", "Chưa có hồ sơ cây trồng (chưa đủ ngưỡng để đánh giá cao/thấp; giữ nguyên số đo trực tiếp)"
    lo_f, hi_f, v_f = float(lo), float(hi), float(val)
    rng_str = f"{lo_f}–{hi_f}{unit}"
    if v_f < lo_f:
        return "LOW", f"THẤP hơn ngưỡng {crop_name} ({rng_str})"
    if v_f > hi_f:
        return "HIGH", f"CAO hơn ngưỡng {crop_name} ({rng_str})"
    return "IN_RANGE", f"TRONG KHOẢNG ngưỡng {crop_name} ({rng_str})"


def _compute_device_verdict(d: dict[str, Any]) -> tuple[str, str]:
    """Deterministic code-computed primary verdict for a single device (PR39/PR42)."""
    metrics = d.get("metrics_json") or {}
    if not metrics:
        return "NO_DATA", "Chưa có mẫu đo thực từ cảm biến (thiếu dữ liệu, không tự suy đoán)"
    crop_name = d.get("crop_name")
    if metrics.get("soil_moisture_pct") is not None:
        return _compute_range_verdict(float(metrics["soil_moisture_pct"]), crop_name, d.get("soil_min"), d.get("soil_max"), "%")
    if metrics.get("air_humidity_pct") is not None and d.get("air_hum_min") is not None and d.get("air_hum_max") is not None:
        return _compute_range_verdict(float(metrics["air_humidity_pct"]), crop_name, d.get("air_hum_min"), d.get("air_hum_max"), "%")
    if metrics.get("air_temperature_c") is not None and d.get("air_temp_min") is not None and d.get("air_temp_max") is not None:
        return _compute_range_verdict(float(metrics["air_temperature_c"]), crop_name, d.get("air_temp_min"), d.get("air_temp_max"), "°C")
    return "METRIC_ONLY", "Đã ghi nhận số đo trực tiếp từ cảm biến"


def _build_device_evidence(farm_snapshot: dict[str, Any]) -> tuple[list[str], list[dict[str, Any]], list[dict[str, Any]]]:
    lines: list[str] = []
    evidence_devices: list[dict[str, Any]] = []
    verified_facts: list[dict[str, Any]] = []
    devices = list(farm_snapshot.get("devices") or [])

    # PR46 (GS13): Detect duplicate display_code within the same zone OR across zones/farms and assign
    # safe, deterministic, non-sensitive disambiguators (NEVER raw UUIDs or tenant IDs!).
    same_zone_groups: dict[tuple[str, str], list[int]] = {}
    global_disp_groups: dict[str, list[int]] = {}
    for idx, d in enumerate(devices):
        z_key = str(d.get("zone_id") or _norm_ws(str(d.get("zone_name") or "Chưa gán khu")).lower())
        raw_disp = str(d.get("display_code") or d.get("name") or "Thiết bị").strip()
        disp_low = _norm_ws(raw_disp).lower()
        same_zone_groups.setdefault((z_key, disp_low), []).append(idx)
        global_disp_groups.setdefault(disp_low, []).append(idx)

    disambig_label_by_idx: dict[int, str] = {}
    is_dup_idx: set[int] = set()
    for idxs in same_zone_groups.values():
        if len(idxs) > 1:
            ordered = sorted(
                idxs,
                key=lambda i: (str(devices[i].get("device_id") or ""), str(devices[i].get("event_time") or ""), i),
            )
            for rank, orig_i in enumerate(ordered, start=1):
                raw_disp = str(devices[orig_i].get("display_code") or devices[orig_i].get("name") or "Thiết bị").strip()
                disambig_label_by_idx[orig_i] = f"{raw_disp} (cảm biến #{rank})"
                is_dup_idx.add(orig_i)
    for idxs in global_disp_groups.values():
        if len(idxs) > 1:
            for orig_i in idxs:
                if orig_i in disambig_label_by_idx:
                    continue
                d_i = devices[orig_i]
                raw_disp = str(d_i.get("display_code") or d_i.get("name") or "Thiết bị").strip()
                z_i = str(d_i.get("zone_name") or "Chưa gán khu").strip()
                f_i = str(d_i.get("farm_name") or "").strip()
                loc = f"{z_i} · {f_i}" if f_i else z_i
                disambig_label_by_idx[orig_i] = f"{raw_disp} ({loc})"
                is_dup_idx.add(orig_i)

    table_rows: list[str] = []
    for idx, d in enumerate(devices):
        metrics = d.get("metrics_json") or {}
        display = str(d.get("display_code") or d.get("name") or "Thiết bị").strip()
        is_dup = idx in is_dup_idx
        display_label = disambig_label_by_idx.get(idx, display)
        zone_name = d.get("zone_name") or "Chưa gán khu"
        farm_name = d.get("farm_name") or ""
        farm_tz = str(d.get("timezone") or "Asia/Ho_Chi_Minh").strip() or "Asia/Ho_Chi_Minh"
        ev_time = d.get("event_time") or "chưa có mẫu"
        ev_id = d.get("event_id")
        verdict_code, verdict_vi = _compute_device_verdict(d)
        verdict = verdict_vi if verdict_code in ("LOW", "HIGH", "IN_RANGE", "NO_PROFILE", "NO_DATA") else "Đã ghi nhận số đo trực tiếp"
        metric_str = _format_metrics_vi(metrics)
        age_sec = d.get("age_sec")
        is_stale = bool(d.get("is_stale"))
        if age_sec is None and isinstance(ev_time, str) and ev_time and ev_time != "chưa có mẫu":
            try:
                ev_dt = datetime.fromisoformat(ev_time.replace("Z", "+00:00"))
                age_sec = max(0, int((datetime.now(timezone.utc) - ev_dt).total_seconds()))
                interval = max(1, int(d.get("sample_interval_sec") or 1))
                is_stale = age_sec > max(300, interval * 10)
            except ValueError:
                pass
        freshness_status = "NO_DATA" if not metrics else ("STALE" if is_stale else "FRESH")
        stale_note = (
            f" [DỮ LIỆU CŨ · đo lúc {ev_time}, cách đây {max(1, round((age_sec or 0) / 60))} phút — "
            "cần kiểm tra nguồn điện, cảm biến và kết nối mạng trước khi kết luận hiện trạng; không kích hoạt cảnh báo tức thời]"
            if is_stale
            else ""
        )
        zone_cell = f"{zone_name} · {farm_name}" if farm_name else zone_name
        table_rows.append(
            f"| {display_label} | {zone_cell} | {ev_time} | {metric_str} | {verdict}{stale_note} |"
        )
        soil_range = [float(d["soil_min"]), float(d["soil_max"])] if d.get("soil_min") is not None and d.get("soil_max") is not None else None
        air_temp_range = [float(d["air_temp_min"]), float(d["air_temp_max"])] if d.get("air_temp_min") is not None and d.get("air_temp_max") is not None else None
        air_hum_range = [float(d["air_hum_min"]), float(d["air_hum_max"])] if d.get("air_hum_min") is not None and d.get("air_hum_max") is not None else None

        measurements: list[dict[str, Any]] = []
        for mk, mv in metrics.items():
            lbl, unit = _METRIC_LABELS_VI.get(mk, (mk, ""))
            u_clean = unit.strip()
            m_range = None
            m_verdict, m_verdict_vi = "METRIC_ONLY", "Số đo trực tiếp"
            try:
                fv = float(mv)
            except (TypeError, ValueError):
                fv = None
            if fv is not None:
                if mk == "soil_moisture_pct":
                    m_range = soil_range
                    m_verdict, m_verdict_vi = _compute_range_verdict(fv, d.get("crop_name"), d.get("soil_min"), d.get("soil_max"), "%")
                elif mk == "air_humidity_pct":
                    m_range = air_hum_range
                    if air_hum_range:
                        m_verdict, m_verdict_vi = _compute_range_verdict(fv, d.get("crop_name"), d.get("air_hum_min"), d.get("air_hum_max"), "%")
                elif mk == "air_temperature_c":
                    m_range = air_temp_range
                    if air_temp_range:
                        m_verdict, m_verdict_vi = _compute_range_verdict(fv, d.get("crop_name"), d.get("air_temp_min"), d.get("air_temp_max"), "°C")
            measurements.append({
                "metric_key": mk,
                "label_vi": lbl,
                "value": fv if fv is not None else mv,
                "unit": u_clean,
                "threshold_range": m_range,
                "verdict": m_verdict,
                "verdict_vi": m_verdict_vi,
            })

        evidence_devices.append({
            "device_id": d.get("device_id"),
            "zone_id": d.get("zone_id"),
            "farm_id": d.get("farm_id"),
            "display_code": display,
            "display_label": display_label,
            "is_duplicate_display_code": is_dup,
            "zone_name": zone_name,
            "farm_name": farm_name,
            "timezone": farm_tz,
            "event_id": ev_id,
            "event_time": ev_time,
            "age_sec": age_sec,
            "is_stale": is_stale,
            "freshness_status": freshness_status,
            "metrics": metrics,
            "crop_name": d.get("crop_name"),
            "stage": d.get("stage"),
            "profile_version": d.get("profile_version"),
            "soil_range": soil_range,
            "air_temp_range": air_temp_range,
            "air_hum_range": air_hum_range,
            "verdict": verdict_code,
            "verdict_vi": verdict_vi,
        })
        verified_facts.append({
            "device_id": d.get("device_id"),
            "zone_id": d.get("zone_id"),
            "farm_id": d.get("farm_id"),
            "farm_name": farm_name,
            "zone_name": zone_name,
            "timezone": farm_tz,
            "display_code": display,
            "display_label": display_label,
            "is_duplicate_display_code": is_dup,
            "event_id": ev_id,
            "metrics": metrics,
            "measurements": measurements,
            "event_time": ev_time,
            "age_sec": age_sec,
            "is_stale": is_stale,
            "freshness_status": freshness_status,
            "crop_name": d.get("crop_name"),
            "stage": d.get("stage"),
            "profile_version": d.get("profile_version"),
            "soil_range": soil_range,
            "air_temp_range": air_temp_range,
            "air_hum_range": air_hum_range,
            "verdict": verdict_code,
            "verdict_vi": verdict_vi,
            "requires_sensor_check": is_stale or verdict_code == "NO_DATA",
        })
    if table_rows:
        lines = [
            "| Thiết bị | Khu · Nông trại | Thời điểm đo | Số đo | Đánh giá theo hồ sơ cây |",
            "| --- | --- | --- | --- | --- |",
            *table_rows,
        ]
    return lines, evidence_devices, verified_facts


_DANGLING_TAIL_WORDS = {
    "thiết bị",
    "tại",
    "lúc",
    "của",
    "với",
    "và",
    "hoặc",
    "nhưng",
    "vì",
    "do",
    "nên",
    "để",
    "là",
    "ở",
    "trong",
    "ngoài",
    "trên",
    "dưới",
    "từ",
    "cho",
    "khoảng",
    "ngưỡng",
    "khu",
    "độ ẩm",
}


def _number_variants(val: float) -> list[str]:
    v = float(val)
    variants: list[str] = []
    if v.is_integer():
        iv = str(int(v))
        variants.extend([iv, f"{iv}.0", f"{iv},0"])
    else:
        s = f"{v:g}"
        variants.extend([s, s.replace(".", ",")])
        s1 = f"{v:.1f}"
        if s1 not in variants:
            variants.extend([s1, s1.replace(".", ",")])
    return list(dict.fromkeys(variants))


def _contains_exact_number(text: str, val: float, unit_regex: str = "") -> bool:
    for var in _number_variants(val):
        pat = rf"(?<![0-9.,]){re.escape(var)}(?![0-9.,]){unit_regex}"
        if re.search(pat, text, flags=re.IGNORECASE):
            return True
    return False


def _has_unnegated_phrase(text_low: str, phrases: tuple[str, ...]) -> bool:
    neg_prefix = r"(?:không|chưa|chẳng|đừng|không phải|không bị|không còn|không cần)\s+(?:\S+\s+){0,2}"
    for ph in phrases:
        for m in re.finditer(re.escape(ph), text_low):
            before = text_low[max(0, m.start() - 32):m.start()]
            if not re.search(neg_prefix + r"$", before):
                return True
    return False


_VN_TZ = timezone(timedelta(hours=7))


def _farm_tzinfo(tz_name: str | None):
    if tz_name and ZoneInfo is not None:
        try:
            return ZoneInfo(tz_name)
        except Exception:
            pass
    return _VN_TZ


def _parse_iso_utc(ts_str: str | None) -> datetime | None:
    if not ts_str or ts_str == "chưa có mẫu":
        return None
    try:
        dt = datetime.fromisoformat(str(ts_str).strip().replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except ValueError:
        return None


def _parse_tz_tag_offset_min(tag: str | None) -> int | None:
    """Return UTC offset in minutes for an explicit timezone marker, or None if untagged."""
    if not tag:
        return None
    t = _norm_ws(tag).upper()
    if t in ("Z", "UTC", "GMT", "UTC+0", "UTC+00:00", "+00:00", "+0000"):
        return 0
    if t in ("ICT", "GIỜ VN", "GIỜ VIỆT NAM"):
        return 420
    m = re.match(r"^(?:UTC|GMT)?\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?$", t)
    if m:
        sign = 1 if m.group(1) == "+" else -1
        hh = int(m.group(2))
        mm = int(m.group(3) or "0")
        return sign * (hh * 60 + mm)
    return None


def _validate_timestamps_against_facts(txt: str, verified_facts: list[dict[str, Any]]) -> list[str]:
    """PR42 (GS10) Strict sample-bound timestamp validator supporting UTC & UTC+7 equivalence,
    date rollovers, wrong dates/hours, missing time, and conflicting times for the same sample.
    """
    fact_times: list[dict[str, Any]] = []
    for f in verified_facts:
        if f.get("verdict") == "NO_DATA":
            continue
        dt_utc = _parse_iso_utc(f.get("event_time"))
        if dt_utc is None:
            continue
        dt_local = dt_utc.astimezone(_farm_tzinfo(f.get("timezone")))
        fact_times.append({
            "epoch_min": int(dt_utc.timestamp() // 60),
            "utc_date": dt_utc.strftime("%Y-%m-%d"),
            "utc_hm": (dt_utc.hour, dt_utc.minute),
            "local_date": dt_local.strftime("%Y-%m-%d"),
            "local_hm": (dt_local.hour, dt_local.minute),
            "local_offset_min": int((dt_local.utcoffset() or timedelta(hours=7)).total_seconds() // 60),
        })
    if not fact_times:
        return []

    failures: list[str] = []
    matched_instants: set[int] = set()
    total_time_mentions = 0
    masked = txt

    # 1. Full ISO / YYYY-MM-DD HH:MM timestamps (with optional TZ offset/tag)
    iso_re = re.compile(
        r"(?<![0-9])(\d{4}-\d{2}-\d{2})[tT ](\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?"
        r"(\s*(?:Z|UTC\s*[+-]\s*\d{1,2}(?::\d{2})?|GMT\s*[+-]\s*\d{1,2}(?::\d{2})?|UTC|GMT|ICT|[+-]\d{2}:?\d{2}))?",
        flags=re.IGNORECASE,
    )
    for m in iso_re.finditer(txt):
        total_time_mentions += 1
        d_str = m.group(1)
        hh, mm = int(m.group(2)), int(m.group(3))
        if hh > 23 or mm > 59:
            failures.append(f"WRONG_TIMESTAMP_TIME:{m.group(0).strip()}")
            continue
        off_min = _parse_tz_tag_offset_min(m.group(4))
        matched_this = False
        if off_min is not None:
            try:
                y, mo, da = (int(x) for x in d_str.split("-"))
                parsed_utc = datetime(y, mo, da, hh, mm, tzinfo=timezone(timedelta(minutes=off_min))).astimezone(timezone.utc)
                p_min = int(parsed_utc.timestamp() // 60)
                for ft in fact_times:
                    if p_min == ft["epoch_min"]:
                        matched_instants.add(ft["epoch_min"])
                        matched_this = True
                        break
            except ValueError:
                pass
        else:
            for ft in fact_times:
                if (d_str == ft["utc_date"] and (hh, mm) == ft["utc_hm"]) or (
                    d_str == ft["local_date"] and (hh, mm) == ft["local_hm"]
                ):
                    matched_instants.add(ft["epoch_min"])
                    matched_this = True
                    break
        if not matched_this:
            failures.append(f"WRONG_TIMESTAMP:{m.group(0).strip()}")
    masked = iso_re.sub(" ", masked)

    # 2. Vietnamese DD/MM/YYYY + HH:MM or HH:MM + (ngày) DD/MM/YYYY pairs
    dmy_hm_re = re.compile(
        r"(?:(?<![0-9])(\d{1,2})/(\d{1,2})/(\d{4})\s*(?:lúc|vào|,)?\s*(\d{1,2}):(\d{2})"
        r"|(?<![0-9])(\d{1,2}):(\d{2})\s*(?:(UTC\s*[+-]\s*\d{1,2}(?::\d{2})?|GMT\s*[+-]\s*\d{1,2}(?::\d{2})?|UTC|GMT|ICT|[+-]\d{2}:?\d{2}|giờ\s+VN|giờ\s+Việt\s+Nam))?\s*(?:ngày|,)?\s*(\d{1,2})/(\d{1,2})/(\d{4}))"
        r"(\s*(?:UTC\s*[+-]\s*\d{1,2}(?::\d{2})?|GMT\s*[+-]\s*\d{1,2}(?::\d{2})?|UTC|GMT|ICT|[+-]\d{2}:?\d{2}|giờ\s+VN|giờ\s+Việt\s+Nam))?",
        flags=re.IGNORECASE,
    )
    for m in dmy_hm_re.finditer(masked):
        total_time_mentions += 1
        if m.group(1) is not None:
            da, mo, y, hh, mm = int(m.group(1)), int(m.group(2)), int(m.group(3)), int(m.group(4)), int(m.group(5))
            tz_tag = m.group(12)
        else:
            hh, mm = int(m.group(6)), int(m.group(7))
            tz_tag = m.group(8) or m.group(12)
            da, mo, y = int(m.group(9)), int(m.group(10)), int(m.group(11))
        d_str = f"{y:04d}-{mo:02d}-{da:02d}"
        off_min = _parse_tz_tag_offset_min(tz_tag)
        matched_this = False
        if off_min is not None:
            try:
                parsed_utc = datetime(y, mo, da, hh, mm, tzinfo=timezone(timedelta(minutes=off_min))).astimezone(timezone.utc)
                p_min = int(parsed_utc.timestamp() // 60)
                for ft in fact_times:
                    if p_min == ft["epoch_min"]:
                        matched_instants.add(ft["epoch_min"])
                        matched_this = True
                        break
            except ValueError:
                pass
        else:
            for ft in fact_times:
                if (d_str == ft["utc_date"] and (hh, mm) == ft["utc_hm"]) or (
                    d_str == ft["local_date"] and (hh, mm) == ft["local_hm"]
                ):
                    matched_instants.add(ft["epoch_min"])
                    matched_this = True
                    break
        if not matched_this:
            failures.append(f"WRONG_TIMESTAMP:{m.group(0).strip()}")
    masked = dmy_hm_re.sub(" ", masked)

    # 3. Standalone HH:MM (with optional explicit TZ marker like UTC, UTC+7, +07:00, ICT, giờ VN)
    hm_re = re.compile(
        r"(?<![0-9:])(\d{1,2}):(\d{2})(?::\d{2})?"
        r"(\s*(?:UTC\s*[+-]\s*\d{1,2}(?::\d{2})?|GMT\s*[+-]\s*\d{1,2}(?::\d{2})?|UTC|GMT|ICT|Z|[+-]\d{2}:?\d{2}|giờ\s+VN|giờ\s+Việt\s+Nam))?(?![0-9:])",
        flags=re.IGNORECASE,
    )
    for m in hm_re.finditer(masked):
        total_time_mentions += 1
        hh, mm = int(m.group(1)), int(m.group(2))
        tz_tag = m.group(3)
        if hh > 23 or mm > 59:
            failures.append(f"WRONG_TIMESTAMP_TIME:{m.group(0).strip()}")
            continue
        off_min = _parse_tz_tag_offset_min(tz_tag)
        matched_this = False
        if off_min is not None:
            for ft in fact_times:
                # Convert fact UTC time to the mentioned offset and compare (hh, mm)
                dt_target = datetime.fromtimestamp(ft["epoch_min"] * 60, tz=timezone.utc).astimezone(timezone(timedelta(minutes=off_min)))
                if (dt_target.hour, dt_target.minute) == (hh, mm):
                    matched_instants.add(ft["epoch_min"])
                    matched_this = True
                    break
        else:
            for ft in fact_times:
                if (hh, mm) == ft["utc_hm"] or (hh, mm) == ft["local_hm"]:
                    matched_instants.add(ft["epoch_min"])
                    matched_this = True
                    break
        if not matched_this:
            failures.append(f"WRONG_TIMESTAMP_TIME:{m.group(0).strip()}")
    masked = hm_re.sub(" ", masked)

    # 4. Standalone dates (YYYY-MM-DD or DD/MM/YYYY) must match UTC or local date of a verified fact!
    valid_dates = {ft["utc_date"] for ft in fact_times} | {ft["local_date"] for ft in fact_times}
    for dm in re.finditer(r"\b(\d{4})-(\d{2})-(\d{2})\b", masked):
        d_str = f"{dm.group(1)}-{dm.group(2)}-{dm.group(3)}"
        if d_str not in valid_dates:
            failures.append(f"WRONG_DATE:{d_str}")
    for dm in re.finditer(r"\b(\d{1,2})/(\d{1,2})/(\d{4})\b", masked):
        d_str = f"{int(dm.group(3)):04d}-{int(dm.group(2)):02d}-{int(dm.group(1)):02d}"
        if d_str not in valid_dates:
            failures.append(f"WRONG_DATE:{dm.group(0)}")

    # 5. Missing timestamp or conflicting timestamps for single-instant sample
    if total_time_mentions == 0 or not matched_instants:
        if not any(f.startswith("WRONG_TIMESTAMP") for f in failures):
            failures.append("MISSING_TIMESTAMP")
    expected_instants = {ft["epoch_min"] for ft in fact_times}
    if len(expected_instants) == 1 and any(f.startswith("WRONG_TIMESTAMP") for f in failures) and matched_instants:
        failures.append("CONFLICTING_TIMESTAMPS")

    return list(dict.fromkeys(failures))


_NEG_PREFIX_RE = re.compile(
    r"(?:không|chưa|chẳng|đừng|không phải|không bị|không còn|không cần|không đo|chưa đo|chưa có|thiếu)\s+(?:(?:\S+\s+){0,3})?$",
    flags=re.IGNORECASE,
)


def _has_unnegated_metric_claim(text_low: str, phrases: tuple[str, ...]) -> bool:
    for ph in phrases:
        for m in re.finditer(rf"(?<![{_WORD_CHAR}]){re.escape(ph)}(?![{_WORD_CHAR}])", text_low):
            before = text_low[max(0, m.start() - 36):m.start()]
            if not _NEG_PREFIX_RE.search(before):
                return True
    return False


_LOW_CLAIM_RE = re.compile(
    r"(?:thấp\s+hơn|dưới|nhỏ\s+hơn|ít\s+hơn)\s+(?:ngưỡng|khoảng|mức|giới\s+hạn|tối\s+thiểu|\d)"
    r"|(?:quá\s+khô|đất\s+khô|thiếu\s+ẩm|thiếu\s+nước|cần\s+tưới\s+ngay|cần\s+tưới\s+bổ\s+sung)",
    flags=re.IGNORECASE,
)
_HIGH_CLAIM_RE = re.compile(
    r"(?:cao\s+hơn|vượt(?:\s+quá)?|trên|lớn\s+hơn)\s+(?:ngưỡng|khoảng|mức|giới\s+hạn|tối\s+đa|\d)"
    r"|(?:quá\s+ẩm|thừa\s+ẩm|ngập\s+úng|dư\s+ẩm)",
    flags=re.IGNORECASE,
)
_IN_RANGE_CLAIM_RE = re.compile(
    r"(?:nằm\s+trong|trong\s+khoảng|trong\s+ngưỡng|đạt\s+ngưỡng|đạt\s+mức|phù\s+hợp\s+với\s+(?:ngưỡng|khoảng)|đang\s+ổn\s+định)",
    flags=re.IGNORECASE,
)


def _scan_claim_polarity(text_low: str, pattern: re.Pattern[str]) -> tuple[bool, bool]:
    """Return (has_unnegated, has_negated) across all matches of pattern."""
    has_unneg = False
    has_neg = False
    for m in pattern.finditer(text_low):
        before = text_low[max(0, m.start() - 32):m.start()]
        if _NEG_PREFIX_RE.search(before):
            has_neg = True
        else:
            has_unneg = True
    return has_unneg, has_neg


def _has_negative_signed_value(text: str, val: float, unit_regex: str) -> bool:
    """Detect negative sign like '-30%' while distinguishing range hyphens like '20-30%'."""
    for var in _number_variants(val):
        pat = rf"(?<![0-9.,a-zA-ZÀ-ỹ])-\s*{re.escape(var)}(?![0-9.,]){unit_regex}"
        if re.search(pat, text, flags=re.IGNORECASE):
            return True
    return False


def _validate_llm_answer(
    ans_text: str,
    cited_sources: Any,
    verified_facts: list[dict[str, Any]],
    valid_src_ids: set[str],
    zone_scope: dict[str, Any],
    question: str,
) -> list[str]:
    """PR39/PR42 (GS07/GS10) Sample-bound grounded post-generation validator.

    Validates raw LLM output BEFORE any header injection so a verified header can NEVER mask
    contradictory timestamps, wrong metric types (soil vs air), wrong polarity, reversed ranges,
    negative values, wrong crops, nonexistent citations, or truncation.
    """
    failures: list[str] = []
    txt = (ans_text or "").strip()
    if not txt:
        return ["EMPTY_ANSWER"]

    # 1. Truncation & structural completeness (unbalanced brackets/quotes or dangling cut-off)
    for open_ch, close_ch in (("(", ")"), ("[", "]"), ("{", "}")):
        if txt.count(open_ch) != txt.count(close_ch):
            failures.append("TRUNCATED_UNBALANCED_BRACKET")
            break
    if txt.count('"') % 2 != 0:
        failures.append("TRUNCATED_UNBALANCED_QUOTE")
    if re.search(r"[,;:\-\–—/\(\[\{]\s*$", txt):
        failures.append("TRUNCATED_DANGLING_PUNCTUATION")
    txt_low = _norm_ws(txt).lower()
    for tail in _DANGLING_TAIL_WORDS:
        if re.search(rf"(?<![{_WORD_CHAR}]){re.escape(tail)}$", txt_low):
            failures.append("TRUNCATED_DANGLING_CLAUSE")
            break

    # 2. Citation validation: reject nonexistent source IDs!
    if isinstance(cited_sources, list):
        for sid in cited_sources:
            s_clean = str(sid).strip()
            if not s_clean:
                continue
            m_cid = re.match(r"^\[?(SRC-\d+|S\d+)\]?(?:\s*(?:[·:\-\(]).*)?$", s_clean, flags=re.IGNORECASE)
            canonical_id = m_cid.group(1).upper() if m_cid else s_clean
            if canonical_id not in valid_src_ids:
                failures.append(f"NONEXISTENT_CITATION:{s_clean}")
                break

    # 3. Non-actuation safety check
    if _has_unnegated_phrase(
        txt_low,
        ("đã bật máy bơm", "đã kích hoạt tưới", "hệ thống đã tự động tưới", "đã mở van tưới", "đang tự động tưới"),
    ):
        failures.append("AUTO_IRRIGATION_CLAIM")

    if not verified_facts:
        return list(dict.fromkeys(failures))

    q_low = _norm_ws(question).lower()
    scope_status = zone_scope.get("status")
    target_set = set(zone_scope.get("target_zone_ids") or [])

    # 4. Excluded zone leakage check in SINGLE_ZONE mode
    if scope_status == "SINGLE_ZONE" and target_set:
        target_names_low = {_norm_ws(z["zone_name"]).lower() for z in zone_scope.get("catalog") or [] if z["zone_id"] in target_set}
        other_names_low = {
            _norm_ws(z["zone_name"]).lower()
            for z in zone_scope.get("catalog") or []
            if z["zone_id"] not in target_set and _norm_ws(z["zone_name"]).lower() not in target_names_low
        }
        for oz in other_names_low:
            if _boundary_contains(txt_low, oz) and not _boundary_contains(q_low, oz):
                failures.append(f"WRONG_ZONE_LEAK:{oz}")
                break

    # 5. Wrong crop name check
    allowed_crops = {
        _norm_ws(str(f["crop_name"])).lower()
        for f in verified_facts
        if f.get("crop_name")
    }
    catalog_crops = {
        _norm_ws(str(z["crop_name"])).lower()
        for z in zone_scope.get("catalog") or []
        if z.get("crop_name")
    }
    q_crops = {c for c in (_KNOWN_CROPS_LOW | catalog_crops) if _boundary_contains(q_low, c)}
    disallowed_crops = ((_KNOWN_CROPS_LOW | catalog_crops) - allowed_crops) - q_crops
    for bad_crop in disallowed_crops:
        if _boundary_contains(txt_low, bad_crop):
            failures.append(f"WRONG_CROP:{bad_crop}")
            break

    # 6. Strict sample-bound timestamp & timezone equivalence check (GS10)
    failures.extend(_validate_timestamps_against_facts(txt, verified_facts))

    # 7. Strict metric-type binding check (soil moisture vs air humidity, soil temp vs air temp — GS10)
    has_soil_m = any("soil_moisture_pct" in (f.get("metrics") or {}) for f in verified_facts)
    has_air_h = any("air_humidity_pct" in (f.get("metrics") or {}) for f in verified_facts)
    has_soil_t = any("soil_temperature_c" in (f.get("metrics") or {}) for f in verified_facts)
    has_air_t = any("air_temperature_c" in (f.get("metrics") or {}) for f in verified_facts)

    if not has_air_h and _has_unnegated_metric_claim(txt_low, ("độ ẩm không khí", "độ ẩm kk", "ẩm không khí")):
        failures.append("WRONG_METRIC_TYPE:air_humidity_not_in_sample")
    if not has_soil_m and _has_unnegated_metric_claim(txt_low, ("độ ẩm đất", "ẩm đất")):
        failures.append("WRONG_METRIC_TYPE:soil_moisture_not_in_sample")
    if not has_air_t and _has_unnegated_metric_claim(txt_low, ("nhiệt độ không khí", "nhiệt độ kk")):
        failures.append("WRONG_METRIC_TYPE:air_temperature_not_in_sample")
    if not has_soil_t and _has_unnegated_metric_claim(txt_low, ("nhiệt độ đất",)):
        failures.append("WRONG_METRIC_TYPE:soil_temperature_not_in_sample")

    if "độ ẩm đất" in q_low and has_soil_m:
        if _has_unnegated_metric_claim(txt_low, ("độ ẩm không khí", "độ ẩm kk")) and not _has_unnegated_metric_claim(txt_low, ("độ ẩm đất", "ẩm đất")):
            failures.append("WRONG_METRIC_TYPE:expected_soil_moisture")
    if ("độ ẩm không khí" in q_low or "độ ẩm kk" in q_low) and has_air_h:
        if _has_unnegated_metric_claim(txt_low, ("độ ẩm đất", "ẩm đất")) and not _has_unnegated_metric_claim(txt_low, ("độ ẩm không khí", "độ ẩm kk")):
            failures.append("WRONG_METRIC_TYPE:expected_air_humidity")

    # Collect valid threshold ranges across scoped verified facts
    valid_pct_ranges: list[tuple[float, float]] = []
    all_metric_values_by_unit: dict[str, set[float]] = {
        "%": set(),
        "°c": set(),
        "lux": set(),
        "w": set(),
        "l/phút": set(),
        "mm/h": set(),
        "m/s": set(),
    }
    for f in verified_facts:
        if f.get("soil_range"):
            valid_pct_ranges.append((float(f["soil_range"][0]), float(f["soil_range"][1])))
        if f.get("air_hum_range"):
            valid_pct_ranges.append((float(f["air_hum_range"][0]), float(f["air_hum_range"][1])))
        for mk, mv in (f.get("metrics") or {}).items():
            try:
                fv = float(mv)
            except (TypeError, ValueError):
                continue
            if mk in ("soil_moisture_pct", "air_humidity_pct", "tank_level_pct"):
                all_metric_values_by_unit["%"].add(fv)
            elif mk in ("soil_temperature_c", "air_temperature_c"):
                all_metric_values_by_unit["°c"].add(fv)
            elif mk == "lux":
                all_metric_values_by_unit["lux"].add(fv)
            elif mk == "power_w":
                all_metric_values_by_unit["w"].add(fv)
            elif mk == "flow_rate_l_m":
                all_metric_values_by_unit["l/phút"].add(fv)
            elif mk == "rainfall_mm_h":
                all_metric_values_by_unit["mm/h"].add(fv)
            elif mk == "wind_speed_m_s":
                all_metric_values_by_unit["m/s"].add(fv)

    # 8. Threshold range consistency & order check (reject wrong, fabricated, OR reversed ranges like 65-45%!)
    range_matches = list(re.finditer(
        r"(?<![0-9.,])(\d+(?:[.,]\d+)?)\s*%?\s*(?:–|—|-|đến|tới)\s*(\d+(?:[.,]\d+)?)\s*%",
        txt,
        flags=re.IGNORECASE,
    ))
    for rm in range_matches:
        lo_m = float(rm.group(1).replace(",", "."))
        hi_m = float(rm.group(2).replace(",", "."))
        if lo_m > hi_m:
            failures.append(f"REVERSED_THRESHOLD_RANGE:{lo_m}-{hi_m}%")
            break
        if not valid_pct_ranges:
            failures.append(f"FABRICATED_RANGE_NO_PROFILE:{lo_m}-{hi_m}%")
            break
        if not any(abs(lo_m - vlo) < 1e-6 and abs(hi_m - vhi) < 1e-6 for vlo, vhi in valid_pct_ranges):
            failures.append(f"WRONG_THRESHOLD_RANGE:{lo_m}-{hi_m}%")
            break

    # 9. Per-device fact checks (value, sign, unit, verdict direction, stale, no-profile, no-data)
    single_dev = len(verified_facts) == 1
    for f in verified_facts:
        metrics = f.get("metrics") or {}
        verdict = f.get("verdict")

        if verdict == "NO_DATA":
            if not any(k in txt_low for k in ("chưa có mẫu", "chưa có số đo", "chưa có dữ liệu", "thiếu dữ liệu", "không có mẫu", "không có số đo")):
                failures.append("MISSING_NO_DATA_NOTICE")
            if re.search(r"(?<![0-9.,])\d+(?:[.,]\d+)?\s*%", txt):
                failures.append("FABRICATED_VALUE_NO_DATA")
            continue

        soil = metrics.get("soil_moisture_pct")
        if soil is not None:
            s_f = float(soil)
            if s_f >= 0 and _has_negative_signed_value(txt, s_f, r"\s*(?:%|phần trăm)"):
                failures.append(f"NEGATIVE_MOISTURE_VALUE:-{_fmt_num_clean(s_f)}%")

            wrong_unit_checks = [
                ("°c", r"\s*(?:°\s*c|độ\s*c)(?![a-zA-ZÀ-ỹ])"),
                ("lux", r"\s*lux(?![a-zA-ZÀ-ỹ])"),
                ("w", r"\s*w(?![a-zA-ZÀ-ỹ])"),
                ("l/phút", r"\s*l/phút"),
                ("mm/h", r"\s*mm/h"),
                ("m/s", r"\s*m/s"),
            ]
            for u_key, u_pat in wrong_unit_checks:
                if _contains_exact_number(txt, s_f, u_pat) and s_f not in all_metric_values_by_unit[u_key]:
                    failures.append(f"WRONG_UNIT:{u_key}")
                    break

            asks_temp_only = ("nhiệt độ" in q_low) and ("độ ẩm" not in q_low) and ("tưới" not in q_low) and ("kiểm tra" not in q_low)
            asks_air_hum_only = ("độ ẩm không khí" in q_low or "độ ẩm kk" in q_low) and ("độ ẩm đất" not in q_low)
            if not asks_temp_only and not asks_air_hum_only:
                if not _contains_exact_number(txt, s_f, r"\s*(?:%|phần trăm)"):
                    failures.append(f"MISSING_VERIFIED_MOISTURE:{_fmt_num_clean(s_f)}%")

        if verdict == "NO_PROFILE":
            if not any(k in txt_low for k in ("chưa có hồ sơ", "chưa gắn hồ sơ", "chưa có ngưỡng", "thiếu ngưỡng", "chưa đủ ngưỡng", "chưa gán hồ sơ")):
                failures.append("MISSING_NO_PROFILE_NOTICE")

        if f.get("is_stale"):
            txt_without_names = txt_low
            for nm in (f.get("zone_name"), f.get("display_code"), f.get("farm_name")):
                nm_low = _norm_ws(str(nm or "")).lower()
                if nm_low:
                    txt_without_names = txt_without_names.replace(nm_low, " ")
            if not any(k in txt_without_names for k in ("dữ liệu cũ", "mẫu cũ", "quá hạn", "lỗi thời", "không còn mới", "cách đây", "giờ trước", "phút trước", "đã cũ", "không phải dữ liệu mới")):
                failures.append("MISSING_STALE_WARNING")
            if not any(k in txt_without_names for k in ("nguồn", "cảm biến", "kết nối", "mạng", "kiểm tra thiết bị", "kiểm tra lại thiết bị")):
                failures.append("MISSING_STALE_SOURCE_CHECK")

        # Strict verdict polarity check (single-device global check; multi-device checked per-row below!)
        if single_dev:
            low_unneg, low_neg = _scan_claim_polarity(txt_low, _LOW_CLAIM_RE)
            high_unneg, high_neg = _scan_claim_polarity(txt_low, _HIGH_CLAIM_RE)
            in_unneg, in_neg = _scan_claim_polarity(txt_low, _IN_RANGE_CLAIM_RE)
            if verdict == "IN_RANGE":
                if low_unneg or high_unneg:
                    failures.append("CONTRADICTORY_VERDICT_EXPECTED_IN_RANGE")
                elif in_neg and not in_unneg:
                    failures.append("NEGATED_VERDICT_EXPECTED_IN_RANGE")
            elif verdict == "LOW":
                if high_unneg or in_unneg:
                    failures.append("CONTRADICTORY_VERDICT_EXPECTED_LOW")
                elif low_neg and not low_unneg:
                    failures.append("NEGATED_VERDICT_EXPECTED_LOW")
            elif verdict == "HIGH":
                if low_unneg or in_unneg:
                    failures.append("CONTRADICTORY_VERDICT_EXPECTED_HIGH")
                elif high_neg and not high_unneg:
                    failures.append("NEGATED_VERDICT_EXPECTED_HIGH")

    # 10. PR46 (GS13): Per-probe atomic row binding check across multiple sensors (never merge cross-sentence!)
    failures.extend(_validate_probe_row_binding(txt, verified_facts, question))

    return list(dict.fromkeys(failures))


_PCT_RANGE_RE = re.compile(
    r"(?<![0-9.,])(\d+(?:[.,]\d+)?)\s*%?\s*(?:–|—|-|đến|tới)\s*(\d+(?:[.,]\d+)?)\s*%",
    flags=re.IGNORECASE,
)
_STANDALONE_PCT_RE = re.compile(r"(?<![0-9.,])(-?\d+(?:[.,]\d+)?)\s*(?:%|phần\s+trăm)", flags=re.IGNORECASE)
_STANDALONE_TEMPC_RE = re.compile(r"(?<![0-9.,])(-?\d+(?:[.,]\d+)?)\s*(?:°\s*c|độ\s*c)(?![a-zA-ZÀ-ỹ])", flags=re.IGNORECASE)
_TIME_MENTION_RE = re.compile(r"(?<![0-9:])\d{1,2}:\d{2}(?::\d{2})?(?![0-9:])")
_STALE_PHRASE_RE = re.compile(
    r"(?:dữ liệu cũ|mẫu cũ|quá hạn|lỗi thời|không còn mới|cách đây|giờ trước|phút trước|đã cũ|không phải dữ liệu mới)",
    flags=re.IGNORECASE,
)


def _split_atomic_probe_segments(txt: str) -> list[str]:
    """Split visible answer into atomic claim rows (table rows, bullets, semicolon clauses,
    or individual sentences) WITHOUT ever merging a device name from sentence 1 with numbers in sentence 2.
    """
    segments: list[str] = []
    for raw_line in str(txt or "").splitlines():
        line = raw_line.strip()
        if not line:
            continue
        # Skip Markdown table separator or pure header row
        if re.match(r"^\|[\s:\-\|]+\|$", line):
            continue
        if line.startswith("|") and line.endswith("|"):
            cells_low = _norm_ws(line).lower()
            if "thiết bị" in cells_low and "thời điểm" in cells_low and "số đo" in cells_low:
                continue
            segments.append(line)
            continue
        # Split prose line on semicolons and sentence-ending punctuation (preserving decimals like 30.0% / .740Z,
        # while STILL splitting sentences ending in digits like "Khu A2. Độ ẩm..." or "Đầu dò 01. Độ ẩm...")
        for semi in re.split(r"\s*;\s*", line):
            for sent in re.split(r"[.!?](?:\s+|$)", semi):
                s_clean = sent.strip()
                if not s_clean:
                    continue
                # Split explicit contrast clauses (", còn ..." / ", trong khi ...") if they separate two probes
                sub_parts = re.split(r",\s*(?:còn|trong khi)\s+", s_clean, flags=re.IGNORECASE)
                for sp in sub_parts:
                    sp_clean = sp.strip()
                    if sp_clean:
                        segments.append(sp_clean)
    return segments


def _select_required_probes(verified_facts: list[dict[str, Any]], question: str) -> list[dict[str, Any]]:
    """Select probes relevant to the question's metric scope (so soil-only question on a zone with
    1 soil + 1 air sensor does not falsely require mentioning the air sensor, while 2+ soil sensors
    are ALL required).
    """
    q_low = _norm_ws(question).lower()
    asks_soil_only = (
        ("độ ẩm đất" in q_low or "ẩm đất" in q_low)
        and "không khí" not in q_low
        and "ẩm kk" not in q_low
        and "nhiệt độ" not in q_low
    )
    asks_air_only = (
        ("độ ẩm không khí" in q_low or "độ ẩm kk" in q_low)
        and "độ ẩm đất" not in q_low
        and "ẩm đất" not in q_low
    )
    if asks_soil_only:
        soil_facts = [f for f in verified_facts if "soil_moisture_pct" in (f.get("metrics") or {}) or f.get("verdict") == "NO_DATA"]
        if soil_facts:
            return soil_facts
    if asks_air_only:
        air_facts = [f for f in verified_facts if "air_humidity_pct" in (f.get("metrics") or {}) or f.get("verdict") == "NO_DATA"]
        if air_facts:
            return air_facts
    return list(verified_facts)


def _match_probes_in_segment(
    seg_low: str,
    facts: list[dict[str, Any]],
    *,
    allow_zone_fallback: bool,
    zone_fallback_facts: list[dict[str, Any]] | None = None,
) -> tuple[list[dict[str, Any]], list[str]]:
    """Identify which probe(s) an atomic segment refers to.
    If duplicate display_codes exist in the same zone, require the disambiguated `display_label`
    (e.g. 'Đầu dò 01 (cảm biến #1)' or '#1') — NEVER accept bare ambiguous duplicate names!
    """
    matched: list[dict[str, Any]] = []
    errors: list[str] = []

    # 1. Exact display_label / display_code match
    for f in facts:
        disp = _norm_ws(str(f.get("display_code") or "")).lower()
        lbl = _norm_ws(str(f.get("display_label") or disp)).lower()
        if not disp:
            continue
        if f.get("is_duplicate_display_code"):
            # Require distinguishing label (e.g. "đầu dò 01 (cảm biến #1)" or "cảm biến #1" alongside display_code)
            m_rank = re.search(r"#\s*(\d+)", lbl)
            rank_pat = rf"(?:cảm biến\s*#?\s*{m_rank.group(1)}|#\s*{m_rank.group(1)})" if m_rank else ""
            if _boundary_contains(seg_low, lbl) or (
                _boundary_contains(seg_low, disp) and rank_pat and re.search(rank_pat, seg_low)
            ):
                matched.append(f)
        else:
            if _boundary_contains(seg_low, disp):
                matched.append(f)

    # Check if a duplicated display_code was mentioned WITHOUT any disambiguator!
    if not matched:
        dup_codes = {
            _norm_ws(str(f.get("display_code") or "")).lower(): str(f.get("display_code") or "")
            for f in facts
            if f.get("is_duplicate_display_code") and f.get("display_code")
        }
        for d_low, d_orig in dup_codes.items():
            if _boundary_contains(seg_low, d_low):
                errors.append(f"AMBIGUOUS_DUPLICATE_DEVICE_NAME:{d_orig}")
                break

    # 2. Distinct-zone fallback ONLY when every required probe belongs to a unique zone (e.g. Khu A vs Khu A2)
    if not matched and not errors and allow_zone_fallback:
        fb_pool = zone_fallback_facts if zone_fallback_facts is not None else facts
        # Sort longest zone name first so "Khu A2" matches cleanly
        for f in sorted(fb_pool, key=lambda x: len(str(x.get("zone_name") or "")), reverse=True):
            z_low = _norm_ws(str(f.get("zone_name") or "")).lower()
            if z_low and _boundary_contains(seg_low, z_low):
                matched.append(f)

    return matched, errors


def _validate_probe_row_binding(txt: str, verified_facts: list[dict[str, Any]], question: str) -> list[str]:
    """PR46 (GS13): Validate per-probe binding of (device, metric/value, timestamp, range, verdict, freshness)
    on EVERY atomic segment so values, times, verdicts, or freshness can NEVER be swapped across probes
    or stitched across separate sentences.
    """
    required_facts = _select_required_probes(verified_facts, question)
    if len(required_facts) < 2:
        # Even for 1 required probe in a multi-device snapshot (e.g. soil + air sensor in same zone),
        # validate any segment that explicitly mentions a specific probe against that probe's facts!
        if len(verified_facts) < 2:
            return []

    failures: list[str] = []
    segments = _split_atomic_probe_segments(txt)
    # Zone fallback is ONLY safe when all required probes are in distinct zones (never when 2 probes share a zone!)
    zone_names = [_norm_ws(str(f.get("zone_name") or "")).lower() for f in required_facts]
    all_distinct_zones = len(zone_names) == len(set(zone_names)) and all(bool(z) for z in zone_names)

    # Track per-probe coverage across atomic segments
    covered_value: set[str] = set()
    covered_time: set[str] = set()
    covered_stale: set[str] = set()
    covered_no_profile: set[str] = set()
    covered_no_data: set[str] = set()

    is_multi_probe = len(required_facts) >= 2
    q_low = _norm_ws(question).lower()
    asks_temp_only = ("nhiệt độ" in q_low) and ("độ ẩm" not in q_low) and ("tưới" not in q_low) and ("kiểm tra" not in q_low)

    for seg in segments:
        seg_low = _norm_ws(seg).lower()
        seg_no_ranges = _PCT_RANGE_RE.sub(" ", seg)
        pct_vals = [float(m.group(1).replace(",", ".")) for m in _STANDALONE_PCT_RE.finditer(seg_no_ranges)]
        temp_vals = [float(m.group(1).replace(",", ".")) for m in _STANDALONE_TEMPC_RE.finditer(seg_no_ranges)]
        has_time = bool(_TIME_MENTION_RE.search(seg))
        low_u, low_n = _scan_claim_polarity(seg_low, _LOW_CLAIM_RE)
        high_u, high_n = _scan_claim_polarity(seg_low, _HIGH_CLAIM_RE)
        in_u, in_n = _scan_claim_polarity(seg_low, _IN_RANGE_CLAIM_RE)
        has_verdict_claim = low_u or low_n or high_u or high_n or in_u or in_n
        has_measurement_claim = bool(pct_vals or temp_vals or has_time or has_verdict_claim)

        matched, match_errs = _match_probes_in_segment(
            seg_low,
            verified_facts,
            allow_zone_fallback=all_distinct_zones,
            zone_fallback_facts=required_facts,
        )
        if match_errs:
            failures.extend(match_errs)
            continue

        if len(matched) == 0:
            # In multi-probe mode, an atomic sentence asserting standalone metric values, timestamps,
            # or verdict conclusions WITHOUT naming the probe MUST be rejected (no cross-sentence stitching!).
            # Shared zone/crop headers like "Khu A2 trồng Nha đam, ngưỡng 20–40%" have no standalone metric/time/verdict.
            if is_multi_probe and has_measurement_claim:
                failures.append("UNBOUND_PROBE_CLAIM")
            continue

        if len(matched) > 1:
            if has_measurement_claim:
                # Only allow multi-probe grouping if EVERY matched probe shares identical values, times, and verdicts!
                val_sigs = {
                    (
                        (f.get("metrics") or {}).get("soil_moisture_pct"),
                        (f.get("metrics") or {}).get("air_humidity_pct"),
                        f.get("event_time"),
                        f.get("verdict"),
                        bool(f.get("is_stale")),
                    )
                    for f in matched
                }
                if len(val_sigs) > 1:
                    failures.append("AMBIGUOUS_MULTI_PROBE_SEGMENT")
                    continue
            # All identical or pure list header without claims — validate against the first probe
            matched = [matched[0]]

        f = matched[0]
        fid = str(f.get("device_id") or f.get("display_label") or f.get("display_code"))
        flbl = str(f.get("display_label") or f.get("display_code") or fid)
        metrics = f.get("metrics") or {}
        verdict = f.get("verdict")

        # 1. Check NO_DATA probe
        if verdict == "NO_DATA":
            if pct_vals or temp_vals:
                failures.append(f"ROW_FABRICATED_VALUE_NO_DATA:{flbl}")
            if any(k in seg_low for k in ("chưa có mẫu", "chưa có số đo", "chưa có dữ liệu", "thiếu dữ liệu", "không có mẫu")):
                covered_no_data.add(fid)
            continue

        # 2. Check percentage values strictly against THIS probe's percentage metrics
        allowed_pct: set[float] = set()
        for mk in ("soil_moisture_pct", "air_humidity_pct", "tank_level_pct"):
            if metrics.get(mk) is not None:
                try:
                    allowed_pct.add(float(metrics[mk]))
                except (TypeError, ValueError):
                    pass
        for pv in pct_vals:
            if not any(abs(pv - ap) < 1e-6 for ap in allowed_pct):
                failures.append(f"ROW_VALUE_MISMATCH:{flbl}:{_fmt_num_clean(pv)}%")
                break
        if allowed_pct and any(any(abs(pv - ap) < 1e-6 for ap in allowed_pct) for pv in pct_vals):
            covered_value.add(fid)

        # 3. Check temperature values strictly against THIS probe's temperature metrics
        allowed_temp: set[float] = set()
        for mk in ("soil_temperature_c", "air_temperature_c"):
            if metrics.get(mk) is not None:
                try:
                    allowed_temp.add(float(metrics[mk]))
                except (TypeError, ValueError):
                    pass
        for tv in temp_vals:
            if not any(abs(tv - at) < 1e-6 for at in allowed_temp):
                failures.append(f"ROW_TEMP_MISMATCH:{flbl}:{_fmt_num_clean(tv)}°C")
                break
        if asks_temp_only and allowed_temp and any(any(abs(tv - at) < 1e-6 for at in allowed_temp) for tv in temp_vals):
            covered_value.add(fid)

        # 4. Check timestamp strictly against THIS single probe [f]
        if has_time:
            ts_errs = _validate_timestamps_against_facts(seg, [f])
            if ts_errs:
                failures.append(f"ROW_TIME_MISMATCH:{flbl}:{ts_errs[0]}")
            else:
                covered_time.add(fid)

        # 5. Check threshold range & NO_PROFILE strictly for THIS probe
        row_ranges: list[tuple[float, float]] = []
        if f.get("soil_range"):
            row_ranges.append((float(f["soil_range"][0]), float(f["soil_range"][1])))
        if f.get("air_hum_range"):
            row_ranges.append((float(f["air_hum_range"][0]), float(f["air_hum_range"][1])))
        seg_ranges = list(_PCT_RANGE_RE.finditer(seg))
        if verdict == "NO_PROFILE":
            if seg_ranges:
                failures.append(f"ROW_FABRICATED_RANGE_NO_PROFILE:{flbl}")
            if low_u or high_u or in_u:
                failures.append(f"ROW_VERDICT_ON_NO_PROFILE:{flbl}")
            if any(k in seg_low for k in ("chưa có hồ sơ", "chưa gắn hồ sơ", "chưa có ngưỡng", "thiếu ngưỡng", "chưa đủ ngưỡng", "chưa gán hồ sơ")):
                covered_no_profile.add(fid)
        else:
            for rm in seg_ranges:
                lo_r = float(rm.group(1).replace(",", "."))
                hi_r = float(rm.group(2).replace(",", "."))
                if lo_r > hi_r:
                    failures.append(f"ROW_REVERSED_RANGE:{flbl}:{lo_r}-{hi_r}%")
                    break
                if row_ranges and not any(abs(lo_r - vlo) < 1e-6 and abs(hi_r - vhi) < 1e-6 for vlo, vhi in row_ranges):
                    failures.append(f"ROW_WRONG_RANGE:{flbl}:{lo_r}-{hi_r}%")
                    break

        # 6. Check verdict polarity strictly for THIS probe (works for ALL probes in multi-probe zones — GS13!)
        if verdict == "IN_RANGE":
            if low_u or high_u:
                failures.append(f"ROW_VERDICT_MISMATCH:{flbl}:expected_IN_RANGE")
            elif in_n and not in_u:
                failures.append(f"ROW_VERDICT_NEGATED:{flbl}:expected_IN_RANGE")
        elif verdict == "LOW":
            if high_u or in_u:
                failures.append(f"ROW_VERDICT_MISMATCH:{flbl}:expected_LOW")
            elif low_n and not low_u:
                failures.append(f"ROW_VERDICT_NEGATED:{flbl}:expected_LOW")
        elif verdict == "HIGH":
            if low_u or in_u:
                failures.append(f"ROW_VERDICT_MISMATCH:{flbl}:expected_HIGH")
            elif high_n and not high_u:
                failures.append(f"ROW_VERDICT_NEGATED:{flbl}:expected_HIGH")

        # 7. Check per-probe freshness (stale vs fresh in the same zone!)
        seg_no_names = seg_low
        for nm in (f.get("zone_name"), f.get("display_code"), f.get("display_label"), f.get("farm_name")):
            nm_low = _norm_ws(str(nm or "")).lower()
            if nm_low:
                seg_no_names = seg_no_names.replace(nm_low, " ")
        stale_unneg = False
        for sm in _STALE_PHRASE_RE.finditer(seg_no_names):
            before = seg_no_names[max(0, sm.start() - 28):sm.start()]
            if not _NEG_PREFIX_RE.search(before):
                stale_unneg = True
                break
        if f.get("is_stale"):
            if stale_unneg:
                covered_stale.add(fid)
        else:
            if stale_unneg:
                failures.append(f"ROW_FALSE_STALE_ON_FRESH_PROBE:{flbl}")

    # 8. In multi-probe mode, verify EVERY required probe was actually bound with its own value, timestamp & status!
    if is_multi_probe:
        for f in required_facts:
            fid = str(f.get("device_id") or f.get("display_label") or f.get("display_code"))
            flbl = str(f.get("display_label") or f.get("display_code") or fid)
            verdict = f.get("verdict")
            if verdict == "NO_DATA":
                if fid not in covered_no_data:
                    failures.append(f"MISSING_PROBE_NO_DATA_ROW:{flbl}")
                continue
            if fid not in covered_value:
                failures.append(f"MISSING_PROBE_ROW:{flbl}")
            if f.get("event_time") and f.get("event_time") != "chưa có mẫu" and fid not in covered_time:
                failures.append(f"MISSING_PROBE_TIMESTAMP:{flbl}")
            if f.get("is_stale") and fid not in covered_stale:
                failures.append(f"MISSING_PROBE_STALE_ROW:{flbl}")
            if verdict == "NO_PROFILE" and fid not in covered_no_profile:
                failures.append(f"MISSING_PROBE_NO_PROFILE_ROW:{flbl}")

    return failures


def _ensure_visible_device_names(ans_text: str, verified_facts: list[dict[str, Any]]) -> str:
    """PR39 #4 / PR46: Keep user-visible device label in answer_vi (never raw UUIDs!)."""
    if not verified_facts or len(verified_facts) > 3:
        return ans_text
    ans_low = _norm_ws(ans_text).lower()
    missing_lines: list[str] = []
    for f in verified_facts:
        disp = str(f.get("display_label") or f.get("display_code") or "").strip()
        if disp and disp.lower() not in ans_low:
            z = f.get("zone_name") or "Chưa gán khu"
            ev = f.get("event_time") or "chưa có mẫu"
            missing_lines.append(f"Thiết bị \"{disp}\" ({z} · Đo lúc: {ev})")
    if not missing_lines:
        return ans_text
    return f"[Nguồn đo xác thực: {' ; '.join(missing_lines)}]\n{ans_text}"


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
    metrics_lock = threading.Lock()
    rag_metrics = {
        "ask_api_requests_total": 0,
        "ask_fast_only_requests_total": 0,
        "ask_explain_requests_total": 0,
        "llm_router_attempts_total": 0,
        "llm_direct_success_total": 0,
        "llm_fallback_total": 0,
        "clarification_total": 0,
    }

    @router.get("/metrics")
    def get_rag_metrics(
        x_internal_service_token: str | None = Header(default=None),
    ) -> dict[str, Any]:
        _require_internal_token(x_internal_service_token)
        with metrics_lock:
            snap = dict(rag_metrics)
        client_calls = getattr(llm_client, "chat_invocations_total", None) if llm_client is not None else 0
        llm_profile = os.getenv("LLM_PROFILE", "disabled").strip().lower()
        return {
            **snap,
            "llm_client_chat_invocations_total": int(client_calls) if isinstance(client_calls, int) else snap["llm_router_attempts_total"],
            "llm_profile": llm_profile,
            "llm_enabled": llm_profile not in ("disabled", "none", "off") and llm_client is not None,
        }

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
        with metrics_lock:
            rag_metrics["ask_api_requests_total"] += 1
            if body.fast_only:
                rag_metrics["ask_fast_only_requests_total"] += 1
            else:
                rag_metrics["ask_explain_requests_total"] += 1
        try:
            started = time.monotonic()

            # PR38 (GS06): Resolve target zone scope BEFORE filtering devices, alerts, docs & LLM prompt!
            zone_scope = _resolve_zone_scope(body.question, body.farm_snapshot, body.zone_id)
            needs_zone_clarification = bool(zone_scope["needs_clarification"])
            ambiguous_zones = list(zone_scope["ambiguous_zones"])
            scope_status = zone_scope["status"]
            target_zone_ids = list(zone_scope["target_zone_ids"])

            if scope_status in ("SINGLE_ZONE", "MULTI_ZONE_COMPARE"):
                scoped_devices_raw, open_alerts = _filter_snapshot_for_zones(body.farm_snapshot, target_zone_ids)
                scoped_snapshot = {"devices": scoped_devices_raw, "openAlerts": open_alerts}
            elif scope_status in ("UNKNOWN_ZONE", "ZONE_CONFLICT", "AMBIGUOUS_DUPLICATE_ZONE_NAME"):
                # Do NOT leak unrelated devices/alerts into clarification for unknown/conflicting zones!
                scoped_devices_raw, open_alerts = [], []
                scoped_snapshot = {"devices": [], "openAlerts": []}
            else:
                scoped_devices_raw = list(body.farm_snapshot.get("devices") or [])
                open_alerts = list(body.farm_snapshot.get("openAlerts") or [])
                scoped_snapshot = body.farm_snapshot

            # Pre-filtered Hybrid Search strictly limited to (public + body.tenant_id)
            retrieval_query = body.question
            if scope_status == "SINGLE_ZONE":
                scoped_crops = list(dict.fromkeys(
                    str(d.get("crop_name")).strip()
                    for d in scoped_devices_raw
                    if d.get("crop_name") and str(d.get("crop_name")).strip()
                ))
                if scoped_crops:
                    retrieval_query = f"{body.question} {' '.join(scoped_crops)}"
            retrieved = retriever.search(retrieval_query, top_k=10, tenant_id=body.tenant_id)
            # Double-check defense-in-depth: NEVER allow any chunk from another tenant
            tenant_verified_chunks = []
            all_docs = {d["doc_id"]: d for d in rag_store.list_documents(tenant_id=body.tenant_id)}
            for ch in retrieved:
                doc_meta = all_docs.get(ch.doc_id)
                if doc_meta is None:
                    continue
                if doc_meta.get("owner_tenant_id") not in (None, body.tenant_id):
                    continue
                tenant_verified_chunks.append(ch)
            # Exclude other-zone private docs AND conflicting-crop public guides when answering a single specific zone (GS06)
            verified_chunks = _filter_chunks_for_zone(
                tenant_verified_chunks, all_docs, zone_scope, scoped_devices_raw, body.question
            )

            dev_lines, evidence_devices, verified_facts = _build_device_evidence(scoped_snapshot)
            llm_profile = os.getenv("LLM_PROFILE", "disabled").strip().lower()
            llm_disabled = llm_profile in ("disabled", "none", "off") or llm_client is None

            # Always prepare deterministic grounded assembly as baseline & safe fallback
            deterministic_parts: list[str] = []
            if needs_zone_clarification and zone_scope.get("clarification_message"):
                deterministic_parts.append(zone_scope["clarification_message"])

            if dev_lines:
                if scope_status == "SINGLE_ZONE" and zone_scope["target_zone_labels"]:
                    header_dev = f"Dữ liệu cảm biến trực tiếp của {zone_scope['target_zone_labels'][0]}:"
                elif scope_status == "MULTI_ZONE_COMPARE":
                    header_dev = f"Dữ liệu cảm biến tách riêng từng khu ({', '.join(zone_scope['target_zone_labels'])}):"
                else:
                    header_dev = "Dữ liệu cảm biến trực tiếp trong không gian của bạn:"
                compare_extra: list[str] = []
                if scope_status == "MULTI_ZONE_COMPARE":
                    zones_with_devs = {str(d.get("zone_id") or "") for d in scoped_devices_raw}
                    for z in zone_scope["catalog"]:
                        if z["zone_id"] in target_zone_ids and z["zone_id"] not in zones_with_devs:
                            compare_extra.append(
                                f"• Khu \"{z['zone_name']}\" ({z.get('farm_name') or 'Nông trại'}): Chưa có thiết bị cảm biến nào được gắn hoặc chưa có dữ liệu trực tiếp."
                            )
                deterministic_parts.append(header_dev + "\n" + "\n".join(dev_lines + compare_extra))
            elif scope_status == "SINGLE_ZONE" and zone_scope["target_zone_labels"]:
                z_label = zone_scope["target_zone_labels"][0]
                deterministic_parts.append(
                    f"Khu \"{z_label}\" hiện chưa có thiết bị cảm biến nào được gắn hoặc chưa có dữ liệu trực tiếp "
                    "(thiếu dữ liệu, không tự suy đoán từ khu khác)."
                )
            elif not needs_zone_clarification:
                deterministic_parts.append("Không gian của bạn chưa có thiết bị cảm biến nào có dữ liệu trực tiếp (thiếu dữ liệu, không tự suy đoán).")

            if open_alerts:
                zone_name_by_id = {z["zone_id"]: z["zone_name"] for z in zone_scope["catalog"]}
                dev_zone_by_id = {
                    str(d.get("device_id") or ""): d.get("zone_name") or ""
                    for d in scoped_devices_raw
                }
                alert_lines = []
                for a in open_alerts[:10]:
                    az_name = (
                        a.get("zone_name")
                        or zone_name_by_id.get(str(a.get("zone_id") or ""))
                        or dev_zone_by_id.get(str(a.get("device_id") or ""))
                        or ""
                    )
                    z_prefix = f"{az_name} · " if az_name else ""
                    alert_lines.append(
                        f"• [{z_prefix}{a.get('severity')} · {'đã xác nhận đọc' if a.get('ack_at') else 'chưa xác nhận'}] "
                        f"{a.get('title')}: {a.get('message_vi')}"
                    )
                deterministic_parts.append("Cảnh báo đang mở trong phạm vi hỏi:\n" + "\n".join(alert_lines))

            if verified_chunks and scope_status not in ("UNKNOWN_ZONE", "ZONE_CONFLICT", "AMBIGUOUS_DUPLICATE_ZONE_NAME"):
                doc_lines = [f"• [{c.src_id}] ({c.title}): {_safe_snippet(c.content, 300)}" for c in verified_chunks[:3]]
                deterministic_parts.append("Tài liệu tham chiếu thuộc phạm vi của bạn:\n" + "\n".join(doc_lines))

            citations = (
                []
                if scope_status in ("UNKNOWN_ZONE", "ZONE_CONFLICT", "AMBIGUOUS_DUPLICATE_ZONE_NAME")
                else [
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
            )

            mode = (
                "clarification_required"
                if needs_zone_clarification
                else ("fast_snapshot_direct_data" if body.fast_only else "grounded_deterministic_llm_off")
            )
            llm_status = (
                "SKIPPED_CLARIFICATION"
                if needs_zone_clarification
                else ("PENDING_EXPLAIN" if (body.fast_only and not llm_disabled) else "DISABLED")
            )
            generation_source = (
                "deterministic_zone_clarification"
                if needs_zone_clarification
                else "deterministic_sensor_and_docs_assembly"
            )
            llm_meta: dict[str, Any] = {}
            llm_attempted = False
            llm_replied = False
            llm_validated_ok = False
            used_deterministic_fallback = False
            fallback_reason: str | None = None
            validation_failures: list[str] = []
            valid_src_ids = {c["src_id"] for c in citations}
            confidence = "LOW" if (needs_zone_clarification or not (evidence_devices or verified_chunks)) else "HIGH"
            suffix_note = (
                "(Yêu cầu làm rõ khu trồng trước khi kết luận; không tự suy đoán hay điều khiển tưới.)"
                if needs_zone_clarification
                else (
                    "(Hiển thị nhanh từ dữ liệu cảm biến & trích dẫn xác thực của bạn.)"
                    if body.fast_only
                    else "(Chế độ ghép dữ liệu & tài liệu — LLM đang tắt: câu trả lời được tổng hợp trực tiếp từ số đo cảm biến, cảnh báo quy tắc và trích dẫn đã xác thực đúng phạm vi, không qua sinh văn bản LLM.)"
                )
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

            if not llm_disabled and not body.fast_only and not needs_zone_clarification:
                llm_attempted = True
                with metrics_lock:
                    rag_metrics["llm_router_attempts_total"] += 1
                scope_rule = (
                    f" CHỈ phân tích đúng phạm vi khu: {', '.join(zone_scope['target_zone_labels'])}. "
                    "KHÔNG lấy ngưỡng hay cảnh báo của khu khác."
                    if scope_status in ("SINGLE_ZONE", "MULTI_ZONE_COMPARE")
                    else ""
                )
                system_prompt = (
                    "Bạn là trợ lý nông nghiệp AgriMind v2. CHỈ trả lời bằng tiếng Việt dựa trên dữ liệu cảm biến, "
                    "cảnh báo và trích dẫn tài liệu được cung cấp bên dưới cho đúng chủ trang trại này. "
                    "KHÔNG bịa số đo, KHÔNG suy đoán dữ liệu ngoài ngữ cảnh. "
                    "Trong trường answer_vi BẮT BUỘC ghi đủ: (1) tên khu trồng, (2) tên phân biệt đúng từng thiết bị, (3) giá trị đo kèm đơn vị (%, °C...), "
                    "(4) thời điểm đo chính xác của đúng thiết bị đó (giờ HH:MM hoặc chuỗi ISO từ dữ liệu), và "
                    "(5) khoảng ngưỡng cùng kết luận tương ứng của từng thiết bị (hoặc nêu rõ nếu chưa gắn hồ sơ / dữ liệu cũ cần kiểm tra nguồn điện, cảm biến và kết nối mạng / thiếu mẫu). "
                    "Khi có từ 2 thiết bị trở lên, viết MỖI thiết bị thành một câu riêng hoặc một hàng bảng riêng gắn đúng tên thiết bị với số đo, giờ đo và kết luận của chính nó; không gộp hay đảo dữ liệu giữa các thiết bị. "
                    "Trường cited_sources CHỈ ghi mã nguồn ngắn gọn như \"SRC-1\", \"SRC-2\" thực sự có trong ngữ cảnh (hoặc mảng rỗng [] nếu không trích dẫn tài liệu). "
                    "KHÔNG tự động điều khiển tưới hay máy bơm — chỉ khuyến nghị người quản lý kiểm tra."
                    + scope_rule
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
                        if not isinstance(parsed, dict):
                            raise ValueError("LLM JSON payload is not an object")
                        llm_replied = True
                        ans_text = str(parsed.get("answer_vi") or "").strip()
                        cited_sources = parsed.get("cited_sources") or []
                        validation_failures = _validate_llm_answer(
                            ans_text=ans_text,
                            cited_sources=cited_sources,
                            verified_facts=verified_facts,
                            valid_src_ids=valid_src_ids,
                            zone_scope=zone_scope,
                            question=body.question,
                        )
                        llm_meta = {
                            "provider": getattr(res, "provider", llm_profile),
                            "model": getattr(res, "model", "unknown"),
                            "duration_ms": int(getattr(res, "duration_ms", 0)),
                        }
                        if not validation_failures:
                            llm_validated_ok = True
                            final_answer = _ensure_visible_device_names(ans_text, verified_facts)
                            confidence = str(parsed.get("confidence") or confidence)
                            mode = "llm_generated_grounded"
                            llm_status = "ACTIVE"
                            generation_source = "llm_with_verified_context"
                        else:
                            used_deterministic_fallback = True
                            fallback_reason = f"VALIDATION_FAILED:{','.join(validation_failures)}"
                            mode = "llm_fallback_deterministic"
                            llm_status = "VALIDATION_FALLBACK"
                            generation_source = "deterministic_fallback_after_validation_failure"
                            llm_meta["validation_failures"] = validation_failures
                            safe_reason_codes = list(dict.fromkeys(f.split(":", 1)[0] for f in validation_failures))
                            final_answer = "\n\n".join(
                                deterministic_parts
                                + [
                                    "(Phản hồi từ mô hình ngôn ngữ chưa khớp đầy đủ bằng chứng xác thực hoặc bị cắt dở — "
                                    f"hệ thống tự động giữ dữ liệu cảm biến trực tiếp. Lý do: {', '.join(safe_reason_codes)}.)"
                                ]
                            )
                    except (ValueError, TypeError) as parse_err:
                        used_deterministic_fallback = True
                        fallback_reason = "PARSE_ERROR"
                        mode = "llm_fallback_deterministic"
                        llm_status = "PARSE_ERROR_FALLBACK"
                        generation_source = "deterministic_fallback_after_llm_error"
                        llm_meta = {"error": str(parse_err)}
                        final_answer = "\n\n".join(
                            deterministic_parts
                            + ["(LLM trả về định dạng không hợp lệ — đã tự động chuyển sang chế độ tổng hợp trực tiếp dữ liệu cảm biến & tài liệu.)"]
                        )
                else:
                    used_deterministic_fallback = True
                    fallback_reason = "TIMEOUT_OR_ERROR"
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

            response_category = (
                "CLARIFICATION_REQUIRED"
                if needs_zone_clarification
                else (
                    "LLM_DIRECT"
                    if mode == "llm_generated_grounded"
                    else ("DETERMINISTIC_FALLBACK" if used_deterministic_fallback else "DETERMINISTIC_LLM_OFF")
                )
            )
            has_stale_data = any(bool(f.get("is_stale")) for f in verified_facts)
            explanation_sample_times = [
                {
                    "device_id": f.get("device_id"),
                    "zone_id": f.get("zone_id"),
                    "display_code": f.get("display_code"),
                    "event_time": f.get("event_time"),
                }
                for f in verified_facts
            ]
            with metrics_lock:
                if needs_zone_clarification:
                    rag_metrics["clarification_total"] += 1
                elif mode == "llm_generated_grounded":
                    rag_metrics["llm_direct_success_total"] += 1
                elif used_deterministic_fallback:
                    rag_metrics["llm_fallback_total"] += 1

            latency_ms = int((time.monotonic() - started) * 1000)
            return {
                "correlation_id": correlation_id,
                "tenant_id": body.tenant_id,
                "question": body.question,
                "mode": mode,
                "response_category": response_category,
                "has_stale_data": has_stale_data,
                "explanation_sample_times": explanation_sample_times,
                "generation_source": generation_source,
                "llm_enabled": not llm_disabled,
                "llm_attempted": llm_attempted,
                "llm_replied": llm_replied,
                "llm_validated_ok": llm_validated_ok,
                "used_deterministic_fallback": used_deterministic_fallback,
                "fallback_reason": fallback_reason,
                "validation_failures": validation_failures,
                "effective_llm_timeout_sec": effective_timeout,
                "llm_status": llm_status,
                "llm": llm_meta or None,
                "confidence": confidence,
                "zone_scope_status": scope_status,
                "resolved_zone_ids": target_zone_ids,
                "needs_zone_clarification": needs_zone_clarification,
                "ambiguous_zones": ambiguous_zones,
                "auto_irrigation_triggered": False,
                "answer_vi": final_answer,
                "citations": citations,
                "evidence": {
                    "devices": evidence_devices,
                    "verified_facts": verified_facts,
                    "open_alerts_count": len(open_alerts),
                    "alerts": [
                        {
                            "alert_id": a.get("alert_id"),
                            "zone_id": a.get("zone_id"),
                            "device_id": a.get("device_id"),
                            "severity": a.get("severity"),
                            "title": a.get("title"),
                        }
                        for a in open_alerts[:10]
                    ],
                },
                "latency_ms": latency_ms,
            }
        finally:
            if not release_delegated:
                limiter.release(body.tenant_id)

    return router
