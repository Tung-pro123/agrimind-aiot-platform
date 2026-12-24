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
import re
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
                f"Không tìm thấy khu \"{', '.join(unknown_mentions)}\" trong tài khoản của bạn. "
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

            dev_lines, evidence_devices = _build_device_evidence(scoped_snapshot)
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
                doc_lines = [f"• [{c.src_id} · {c.title}]: {c.content[:320]}" for c in verified_chunks[:3]]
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
                scope_rule = (
                    f" CHỈ phân tích đúng phạm vi khu: {', '.join(zone_scope['target_zone_labels'])}. "
                    "KHÔNG lấy ngưỡng hay cảnh báo của khu khác."
                    if scope_status in ("SINGLE_ZONE", "MULTI_ZONE_COMPARE")
                    else ""
                )
                system_prompt = (
                    "Bạn là trợ lý nông nghiệp AgriMind v2. CHỈ trả lời bằng tiếng Việt dựa trên dữ liệu cảm biến, "
                    "cảnh báo và trích dẫn tài liệu được cung cấp bên dưới cho đúng chủ trang trại này. "
                    "KHÔNG bịa số đo, KHÔNG suy đoán dữ liệu ngoài ngữ cảnh; luôn ghi rõ tên khu, tên thiết bị, giá trị kèm đơn vị (%, °C...), "
                    "giờ đo và khoảng áp dụng của hồ sơ cây (hoặc nêu rõ nếu chưa gắn hồ sơ / dữ liệu cũ / thiếu mẫu). "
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
                "zone_scope_status": scope_status,
                "resolved_zone_ids": target_zone_ids,
                "needs_zone_clarification": needs_zone_clarification,
                "ambiguous_zones": ambiguous_zones,
                "auto_irrigation_triggered": False,
                "answer_vi": final_answer,
                "citations": citations,
                "evidence": {
                    "devices": evidence_devices,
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
