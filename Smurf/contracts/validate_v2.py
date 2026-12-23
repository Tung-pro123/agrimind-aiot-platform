"""Shared Telemetry Event v2 validator (Python runtime).
Mirrors Smurf/contracts/validate_v2.mjs and Smurf/contracts/telemetry.v2.schema.json.
"""
from __future__ import annotations

import math
import re
from datetime import datetime
from typing import Any

METRIC_SPECS_V2: dict[str, dict[str, Any]] = {
    "soil_moisture_pct": {"min": 0.0, "max": 100.0, "unit": "%", "label": "Độ ẩm đất"},
    "soil_temperature_c": {"min": -40.0, "max": 85.0, "unit": "°C", "label": "Nhiệt độ đất"},
    "air_temperature_c": {"min": -50.0, "max": 80.0, "unit": "°C", "label": "Nhiệt độ không khí"},
    "air_humidity_pct": {"min": 0.0, "max": 100.0, "unit": "%", "label": "Độ ẩm không khí"},
    "rainfall_mm_h": {"min": 0.0, "max": 500.0, "unit": " mm/h", "label": "Cường độ mưa"},
    "wind_speed_m_s": {"min": 0.0, "max": 120.0, "unit": " m/s", "label": "Tốc độ gió"},
    "flow_rate_l_m": {"min": 0.0, "max": 5000.0, "unit": " L/phút", "label": "Lưu lượng nước"},
    "power_w": {"min": 0.0, "max": 100000.0, "unit": " W", "label": "Công suất bơm"},
    "ph": {"min": 0.0, "max": 14.0, "unit": "", "label": "Độ pH"},
    "tank_level_pct": {"min": 0.0, "max": 100.0, "unit": "%", "label": "Mực nước bồn"},
    "lux": {"min": 0.0, "max": 200000.0, "unit": " lux", "label": "Độ rọi ánh sáng"},
    "pump_on": {"min": 0.0, "max": 1.0, "unit": "", "label": "Trạng thái bơm", "enum_values": (0, 1)},
}

VALID_SOURCES = {"live", "test", "sim"}
VALID_TRANSPORTS = {"https", "mqtt", "web_tester", "simulator"}
VALID_QUALITIES = {"valid", "suspect", "conflict"}
VALID_DEVICE_TYPES = {"SOIL", "WEATHER", "PUMP", "PH", "TANK", "SUN", "CUSTOM"}
ISO_UTC_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$")

ALLOWED_TOP_KEYS = {
    "schema_version",
    "event_id",
    "tenant_id",
    "farm_id",
    "zone_id",
    "device_id",
    "display_code",
    "device_name",
    "device_type",
    "binding_version",
    "mapping_version",
    "source",
    "transport",
    "boot_id",
    "seq",
    "event_time",
    "received_at",
    "metrics",
    "quality",
    "simulation_id",
}


def _is_iso_with_tz(value: Any) -> bool:
    if not isinstance(value, str) or not ISO_UTC_RE.match(value):
        return False
    try:
        datetime.fromisoformat(value.replace("Z", "+00:00"))
        return True
    except ValueError:
        return False


def _is_real_int(value: Any) -> bool:
    return type(value) is int


def _is_real_number(value: Any) -> bool:
    return type(value) in (int, float) and math.isfinite(value)


def validate_telemetry_event_v2(event: Any) -> tuple[bool, list[str]]:
    errors: list[str] = []
    if not isinstance(event, dict):
        return False, ["event must be an object"]

    for key in event.keys():
        if key not in ALLOWED_TOP_KEYS:
            errors.append(f"unexpected field: {key}")

    if event.get("schema_version") != 2:
        errors.append("schema_version must be 2")

    for field in ("event_id", "tenant_id", "farm_id", "device_id", "boot_id"):
        val = event.get(field)
        if not isinstance(val, str) or not val.strip():
            errors.append(f"{field} must be a non-empty string")

    zone_id = event.get("zone_id")
    if zone_id is not None and (not isinstance(zone_id, str) or not zone_id.strip()):
        errors.append("zone_id must be a non-empty string or null")

    if "device_type" in event and event["device_type"] not in VALID_DEVICE_TYPES:
        errors.append("device_type is invalid")

    if not _is_real_int(event.get("binding_version")) or event["binding_version"] < 1:
        errors.append("binding_version must be an integer >= 1")
    if not _is_real_int(event.get("mapping_version")) or event["mapping_version"] < 1:
        errors.append("mapping_version must be an integer >= 1")
    if event.get("source") not in VALID_SOURCES:
        errors.append("source must be live, test, or sim")
    if event.get("transport") not in VALID_TRANSPORTS:
        errors.append("transport is invalid")
    if not _is_real_int(event.get("seq")) or event["seq"] < 0:
        errors.append("seq must be an integer >= 0")
    if not _is_iso_with_tz(event.get("event_time")):
        errors.append("event_time must be ISO-8601 with timezone")
    if not _is_iso_with_tz(event.get("received_at")):
        errors.append("received_at must be ISO-8601 with timezone")
    if event.get("quality") not in VALID_QUALITIES:
        errors.append("quality must be valid, suspect, or conflict")

    metrics = event.get("metrics")
    if not isinstance(metrics, dict) or len(metrics) == 0:
        errors.append("metrics must be a non-empty object")
    else:
        for k, v in metrics.items():
            spec = METRIC_SPECS_V2.get(k)
            if spec is None:
                errors.append(f"metrics.{k} is not in canonical catalog")
                continue
            if not _is_real_number(v):
                errors.append(f"metrics.{k} must be a finite number")
                continue
            enum_vals = spec.get("enum_values")
            if enum_vals is not None and v not in enum_vals:
                errors.append(f"metrics.{k} must be one of {enum_vals}")
                continue
            if v < spec["min"] or v > spec["max"]:
                errors.append(f"metrics.{k} out of range [{spec['min']}, {spec['max']}]")

    return len(errors) == 0, errors
