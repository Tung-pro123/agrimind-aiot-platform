"""AgriMind Multi-Tenant Stream Processing Engine v2 (PR07 / PR11 / PR12 / PR14).

Remediation guarantees implemented:
- R01: Closed windows are immutable (history-only policy for late samples whose window already closed);
       late samples never re-emit a 1-sample window overwriting a closed 60-sample minute, while still
       contributing to any larger window that remains open. Future-clock-skewed samples (> +5 min) are
       never admitted into normal statistical windows.
- R02: Fast signal confirmation keys include (tenant_id, source, farm_id, zone_id, binding_version,
       device_id, family, crop_profile_version). Moving a device to a new zone/binding cleanly closes
       open alerts of the previous binding with `close_reason='BINDING_CHANGED'` (no fake recovery,
       no inherited streak count in the new zone).
- R04: Profile lookup respects exact validity intervals [effective_from, effective_to) without stale
       15-second bucketing; supports explicit cache invalidation and sub-15s profile changes.
- R05: Advancing a device's stream watermark flushes ALL prior open scopes (old zone/binding/profile)
       for that device (marking partial windows when split) and cleans up expired buffers. Idle-device
       timeout flushes silent devices using each stream's own clock without cross-tenant coupling.
- R06: Strict half-open `[start, end)` intervals for TUMBLING_1M, SLIDING_10M (600 samples at 1 Hz),
       and HOURLY_1H.
- T09 (PR14): Ordered FIFO deduplication ring (OrderedDict), full checkpoint serialization/deserialization
       coupled with Kafka partition offset, and manual commit ONLY after Kafka output ack + PG checkpoint.
"""
from __future__ import annotations

import json
import logging
import math
import os
import time
from collections import OrderedDict
from datetime import datetime, timezone
from typing import Any, Callable

from kafka import ConsumerRebalanceListener, KafkaConsumer, KafkaProducer
from kafka.structs import OffsetAndMetadata, TopicPartition

logger = logging.getLogger("stream_v2")


class StalePartitionCheckpointError(RuntimeError):
    """Raised when a stale worker tries to overwrite a newer partition offset in stream_checkpoints."""


def _iso_to_epoch(value: Any) -> float | None:
    if isinstance(value, (int, float)) and math.isfinite(value):
        return float(value / 1000.0 if value > 1e11 else value)
    if isinstance(value, str) and value.strip():
        try:
            dt = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
            if dt.tzinfo is None:
                return None
            return dt.timestamp()
        except ValueError:
            return None
    return None


def _epoch_to_iso(ts: float) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).isoformat().replace("+00:00", "Z")


def _num(v: Any) -> bool:
    return type(v) in (int, float) and math.isfinite(v)


class DeviceBootSeqDedup:
    """PR24 / PR28: Window-horizon event-time bucketed deduplication per `(tenant, source, device, boot_id, seq)`.

    Fixes both PR28 findings without relying on arbitrary count-based eviction inside open windows:
    - Organizes merged inclusive seq intervals `[[lo, hi], ...]` into event-time buckets (`bucket_sec=3600`s)
      per `(tenant_id, source, device_id)` -> `{bucket_idx: {boot_id: [[lo, hi], ...]}}`.
    - Inside any active/open time bucket, NEVER evicts boots (fixes `boots=65+`) and NEVER evicts
      sparse intervals (fixes `sparse=2049+` even-seq streams); out-of-order backfill into gaps is
      admitted exactly once and merged seamlessly, while subsequent replays are rejected.
    - Memory stays strictly bounded over infinite runtime via `prune_before(stream_key, safe_before_ts)`,
      called by ScopedWindowManagerV2 once a bucket's HOURLY_1H window is closed AND older than the
      SLIDING_10M retention cutoff (mathematically lossless: a replay from a pruned bucket cannot alter
      any window).
    - Defensive cap (`max_active_entries_per_device=250_000`, >69x worst-case 1 Hz/hour): if an
      adversarial flood ever exceeds the cap inside an active horizon, fails closed (increments
      `memory_cap_rejections` and refuses silent double-counting rather than silently evicting active keys).
    - Seamlessly loads legacy v1/v2 (`seen_ids`/`seen_events`) and v3 (`devices` unbucketed) checkpoints.
    """

    def __init__(self, bucket_sec: int = 3600, max_active_entries_per_device: int = 250_000):
        self.bucket_sec = max(60, int(bucket_sec))
        self.max_active_entries_per_device = max_active_entries_per_device
        # {(tenant_id, source, device_id): {bucket_idx: {boot_id: [[lo, hi], ...]}}}
        self._buckets: dict[tuple[str, str, str], dict[int, dict[str, list[list[int]]]]] = {}
        # {(tenant_id, source, device_id): {bucket_idx: set[event_id]}} (only when boot_id/seq absent or legacy v1/v2)
        self._fallback_ids: dict[tuple[str, str, str], dict[int, set[str]]] = {}
        # Pre-v4 unbucketed intervals loaded from a v3 checkpoint (pruned once stream watermark advances safely)
        self._legacy_unbucketed: dict[tuple[str, str, str], dict[str, list[list[int]]]] = {}
        # Exact horizon timestamp per device after which all pre-v4 unbucketed/fallback[-1] keys can safely retire
        self._legacy_retire_after: dict[tuple[str, str, str], float] = {}
        self.memory_cap_rejections = 0

    @staticmethod
    def _contains_seq(intervals: list[list[int]], seq: int) -> bool:
        lo_i, hi_i = 0, len(intervals)
        while lo_i < hi_i:
            mid = (lo_i + hi_i) // 2
            if intervals[mid][0] <= seq:
                lo_i = mid + 1
            else:
                hi_i = mid
        return lo_i > 0 and intervals[lo_i - 1][1] >= seq

    @staticmethod
    def _insert_interval(intervals: list[list[int]], seq: int) -> bool:
        lo_i, hi_i = 0, len(intervals)
        while lo_i < hi_i:
            mid = (lo_i + hi_i) // 2
            if intervals[mid][0] <= seq:
                lo_i = mid + 1
            else:
                hi_i = mid
        pos = lo_i
        if pos > 0 and intervals[pos - 1][1] >= seq:
            return False  # Already seen!

        merge_left = pos > 0 and intervals[pos - 1][1] + 1 == seq
        merge_right = pos < len(intervals) and seq + 1 == intervals[pos][0]
        if merge_left and merge_right:
            intervals[pos - 1][1] = intervals[pos][1]
            del intervals[pos]
        elif merge_left:
            intervals[pos - 1][1] = seq
        elif merge_right:
            intervals[pos][0] = seq
        else:
            intervals.insert(pos, [seq, seq])
        return True

    def _active_entry_count(self, dev_key: tuple[str, str, str]) -> int:
        total = 0
        for boots in self._buckets.get(dev_key, {}).values():
            for ivs in boots.values():
                total += len(ivs)
        for ivs in self._legacy_unbucketed.get(dev_key, {}).values():
            total += len(ivs)
        for s in self._fallback_ids.get(dev_key, {}).values():
            total += len(s)
        return total

    def has_legacy_keys(self, stream_key: tuple[str, str, str]) -> bool:
        return (stream_key in self._legacy_unbucketed) or (
            stream_key in self._fallback_ids and -1 in self._fallback_ids[stream_key]
        )

    def set_legacy_retire_horizon(self, stream_key: tuple[str, str, str], upper_ts: float) -> None:
        """Sets the minimum `safe_before_ts` required before retiring pre-v4 unbucketed & fallback[-1] keys."""
        if not self.has_legacy_keys(stream_key):
            return
        if upper_ts > 0.0:
            ceil_end = float(math.ceil(upper_ts / self.bucket_sec) * self.bucket_sec)
        else:
            ceil_end = 0.0
        prev = self._legacy_retire_after.get(stream_key)
        if prev is None or ceil_end > prev:
            self._legacy_retire_after[stream_key] = ceil_end

    def _bucket_for(self, ev_ts: float | None) -> int:
        if ev_ts is None:
            return 0
        return int(math.floor(ev_ts / self.bucket_sec))

    def add_seq(
        self,
        tenant_id: str,
        source: str,
        device_id: str,
        boot_id: str,
        seq: int,
        *,
        ev_ts: float | None = None,
    ) -> bool:
        dev_key = (tenant_id, source, device_id)
        # 1. Check pre-v4 legacy unbucketed intervals (migrated from v1/v2/v3 checkpoint)
        leg_boots = self._legacy_unbucketed.get(dev_key)
        if leg_boots:
            leg_ivs = leg_boots.get(boot_id)
            if leg_ivs and self._contains_seq(leg_ivs, seq):
                return False

        # 2. Check ALL currently retained event-time buckets for this device (typically 1-2 buckets!)
        dev_buckets = self._buckets.get(dev_key)
        b_idx = self._bucket_for(ev_ts)
        if dev_buckets:
            for existing_b, boots in dev_buckets.items():
                if existing_b != b_idx:
                    other_ivs = boots.get(boot_id)
                    if other_ivs and self._contains_seq(other_ivs, seq):
                        return False

        if dev_buckets is None:
            dev_buckets = {}
            self._buckets[dev_key] = dev_buckets
        boots_map = dev_buckets.get(b_idx)
        if boots_map is None:
            boots_map = {}
            dev_buckets[b_idx] = boots_map
        intervals = boots_map.get(boot_id)
        if intervals is not None and self._contains_seq(intervals, seq):
            return False

        # Defensive memory cap (fail-closed, never silently evict active open-window keys!)
        if self._active_entry_count(dev_key) >= self.max_active_entries_per_device:
            self.memory_cap_rejections += 1
            logger.warning(
                "DeviceBootSeqDedup active entry cap (%d) reached for %s — refusing unverified admission to prevent silent double-counting",
                self.max_active_entries_per_device,
                dev_key,
            )
            return False

        if intervals is None:
            intervals = []
            boots_map[boot_id] = intervals
        return self._insert_interval(intervals, seq)

    def add_event(self, event: dict[str, Any], *, ev_ts: float | None = None) -> bool:
        tenant_id = str(event.get("tenant_id") or "")
        source = str(event.get("source") or "live")
        device_id = str(event.get("device_id") or "")
        dev_key = (tenant_id, source, device_id)
        boot_id = event.get("boot_id")
        seq_val = event.get("seq")
        ev_id = event.get("event_id")
        resolved_ts = ev_ts if ev_ts is not None else _iso_to_epoch(event.get("event_time"))
        b_idx = self._bucket_for(resolved_ts)

        # Check fallback IDs across retained buckets (including sentinel -1 from v1/v2 checkpoint migration)
        fb_buckets = self._fallback_ids.get(dev_key)
        if fb_buckets and isinstance(ev_id, str) and ev_id:
            for id_set in fb_buckets.values():
                if ev_id in id_set:
                    if isinstance(boot_id, str) and boot_id.strip() and type(seq_val) is int and seq_val >= 0:
                        self.add_seq(tenant_id, source, device_id, boot_id.strip(), seq_val, ev_ts=resolved_ts)
                    return False

        if isinstance(boot_id, str) and boot_id.strip() and type(seq_val) is int and seq_val >= 0:
            return self.add_seq(tenant_id, source, device_id, boot_id.strip(), seq_val, ev_ts=resolved_ts)

        if isinstance(ev_id, str) and ev_id:
            if self._active_entry_count(dev_key) >= self.max_active_entries_per_device:
                self.memory_cap_rejections += 1
                logger.warning("DeviceBootSeqDedup fallback cap reached for %s", dev_key)
                return False
            if fb_buckets is None:
                fb_buckets = {}
                self._fallback_ids[dev_key] = fb_buckets
            id_set = fb_buckets.setdefault(b_idx, set())
            if ev_id in id_set:
                return False
            id_set.add(ev_id)
        return True

    def prune_before(self, stream_key: tuple[str, str, str], safe_before_ts: float) -> int:
        """Drops event-time buckets whose upper bound `(bucket_idx + 1) * bucket_sec <= safe_before_ts`.
        Legacy pre-v4 unbucketed & fallback[-1] keys are ONLY retired once `safe_before_ts` crosses
        `self._legacy_retire_after[stream_key]` (guaranteeing EVERY open window that could contain a
        pre-v4 key has closed and aged past sliding cutoff). Returns total pruned units."""
        pruned = 0
        dev_buckets = self._buckets.get(stream_key)
        if dev_buckets:
            for b_idx in list(dev_buckets.keys()):
                if (b_idx + 1) * self.bucket_sec <= safe_before_ts:
                    del dev_buckets[b_idx]
                    pruned += 1
            if not dev_buckets:
                del self._buckets[stream_key]

        fb_buckets = self._fallback_ids.get(stream_key)
        if fb_buckets:
            for b_idx in list(fb_buckets.keys()):
                if b_idx >= 0 and (b_idx + 1) * self.bucket_sec <= safe_before_ts:
                    del fb_buckets[b_idx]
                    pruned += 1
            if not fb_buckets:
                del self._fallback_ids[stream_key]

        if self.has_legacy_keys(stream_key):
            retire_ts = self._legacy_retire_after.get(stream_key)
            if retire_ts is not None and safe_before_ts >= retire_ts:
                if stream_key in self._legacy_unbucketed:
                    del self._legacy_unbucketed[stream_key]
                    pruned += 1
                if stream_key in self._fallback_ids and -1 in self._fallback_ids[stream_key]:
                    self._fallback_ids[stream_key].pop(-1, None)
                    pruned += 1
                    if not self._fallback_ids[stream_key]:
                        del self._fallback_ids[stream_key]
                self._legacy_retire_after.pop(stream_key, None)
        return pruned

    def dump_state(self) -> dict[str, Any]:
        def enc(k: tuple[str, str, str]) -> str:
            return json.dumps(list(k), separators=(",", ":"))

        out: dict[str, Any] = {
            "fmt": "bucketed_v1",
            "bucket_sec": self.bucket_sec,
            "buckets": {
                enc(dk): {
                    str(b_idx): {boot: [[int(a), int(b)] for a, b in ivs] for boot, ivs in boots.items()}
                    for b_idx, boots in b_map.items()
                }
                for dk, b_map in self._buckets.items()
                if b_map
            },
            "memory_cap_rejections": self.memory_cap_rejections,
        }
        if self._fallback_ids:
            out["fallback_buckets"] = {
                enc(dk): {str(b_idx): sorted(ids) for b_idx, ids in b_map.items() if ids}
                for dk, b_map in self._fallback_ids.items()
                if b_map
            }
        if self._legacy_unbucketed:
            out["legacy_unbucketed"] = {
                enc(dk): {boot: [[int(a), int(b)] for a, b in ivs] for boot, ivs in boots.items()}
                for dk, boots in self._legacy_unbucketed.items()
                if boots
            }
        if self._legacy_retire_after:
            out["legacy_retire_after"] = {
                enc(dk): float(ts)
                for dk, ts in self._legacy_retire_after.items()
                if self.has_legacy_keys(dk)
            }
        return out

    def load_state(self, data: dict[str, Any]) -> None:
        self._buckets.clear()
        self._fallback_ids.clear()
        self._legacy_unbucketed.clear()
        self._legacy_retire_after.clear()
        self.memory_cap_rejections = int(data.get("memory_cap_rejections", 0))

        if data.get("fmt") == "bucketed_v1" or "buckets" in data:
            if data.get("bucket_sec"):
                self.bucket_sec = max(60, int(data["bucket_sec"]))
            for dk_raw, b_map_raw in (data.get("buckets") or {}).items():
                dk = tuple(json.loads(dk_raw))
                b_map: dict[int, dict[str, list[list[int]]]] = {}
                for b_str, boots_raw in (b_map_raw or {}).items():
                    b_map[int(b_str)] = {
                        str(boot): [[int(a), int(b)] for a, b in ivs] for boot, ivs in (boots_raw or {}).items()
                    }
                if b_map:
                    self._buckets[dk] = b_map
            for dk_raw, fb_map_raw in (data.get("fallback_buckets") or {}).items():
                dk = tuple(json.loads(dk_raw))
                fb_map = {int(b_str): set(str(eid) for eid in ids) for b_str, ids in (fb_map_raw or {}).items() if ids}
                if fb_map:
                    self._fallback_ids[dk] = fb_map
            for dk_raw, leg_raw in (data.get("legacy_unbucketed") or {}).items():
                dk = tuple(json.loads(dk_raw))
                self._legacy_unbucketed[dk] = {
                    str(boot): [[int(a), int(b)] for a, b in ivs] for boot, ivs in (leg_raw or {}).items()
                }
            for dk_raw, ret_ts in (data.get("legacy_retire_after") or {}).items():
                dk = tuple(json.loads(dk_raw))
                if self.has_legacy_keys(dk):
                    self._legacy_retire_after[dk] = float(ret_ts)
            return

        # Backward compatibility with PR24 v3 checkpoints (`devices` + `fallback_ids` unbucketed)
        for dk_raw, boots_raw in (data.get("devices") or {}).items():
            dk = tuple(json.loads(dk_raw))
            self._legacy_unbucketed[dk] = {
                str(boot): [[int(a), int(b)] for a, b in ivs] for boot, ivs in (boots_raw or {}).items()
            }
        for dk_raw, id_list in (data.get("fallback_ids") or {}).items():
            dk = tuple(json.loads(dk_raw))
            if id_list:
                self._fallback_ids[dk] = {-1: set(str(eid) for eid in id_list)}

    def load_legacy_seen_ids(self, legacy_items: list[str], *, is_signal_format: bool) -> None:
        """Migrates v1/v2 `seen_ids` or `seen_events` lists into per-device dedup seamlessly."""
        for raw in legacy_items or ():
            parts = str(raw).split("|")
            if is_signal_format and len(parts) == 5:
                tenant_id, source, device_id, boot_id, seq_str = parts
                if boot_id:
                    try:
                        dk = (tenant_id, source, device_id)
                        boots = self._legacy_unbucketed.setdefault(dk, {})
                        ivs = boots.setdefault(boot_id, [])
                        self._insert_interval(ivs, int(seq_str))
                        continue
                    except ValueError:
                        pass
            if len(parts) >= 4:
                dev_key = (parts[0], parts[1], parts[2])
                ev_id = parts[3]
                fb = self._fallback_ids.setdefault(dev_key, {}).setdefault(-1, set())
                fb.add(ev_id)


class OrderedDedupSet:
    """FIFO bounded deduplication store (replaces unordered set slicing for T09 determinism)."""

    def __init__(self, max_size: int = 100_000):
        self.max_size = max_size
        self._store: OrderedDict[str, None] = OrderedDict()

    def contains(self, key: str) -> bool:
        return key in self._store

    def add(self, key: str) -> bool:
        if key in self._store:
            return False
        self._store[key] = None
        while len(self._store) > self.max_size:
            self._store.popitem(last=False)
        return True

    def to_list(self) -> list[str]:
        return list(self._store.keys())

    def load_list(self, items: list[str]) -> None:
        self._store.clear()
        for item in items[-self.max_size :]:
            self._store[str(item)] = None


class PerStreamWatermark:
    def __init__(self, delay_sec: float = 5.0, max_future_skew_sec: float = 300.0):
        self.delay_sec = delay_sec
        self.max_future_skew_sec = max_future_skew_sec
        self._max_seen: dict[tuple[str, str, str], float] = {}
        self._last_wall: dict[tuple[str, str, str], float] = {}

    def observe(self, stream_key: tuple[str, str, str], event_ts: float, now_ts: float | None = None) -> tuple[bool, float, bool]:
        """Returns (is_on_time, current_watermark, is_future_skew)."""
        now_val = now_ts if now_ts is not None else time.time()
        if event_ts > now_val + self.max_future_skew_sec:
            wm = max(0.0, self._max_seen.get(stream_key, 0.0) - self.delay_sec)
            return False, wm, True

        self._last_wall[stream_key] = now_val
        prev_max = self._max_seen.get(stream_key, 0.0)
        if event_ts > prev_max:
            self._max_seen[stream_key] = event_ts
            prev_max = event_ts
        wm = max(0.0, prev_max - self.delay_sec)
        return event_ts >= wm, wm, False

    def watermark_for(self, stream_key: tuple[str, str, str]) -> float:
        return max(0.0, self._max_seen.get(stream_key, 0.0) - self.delay_sec)

    def dump_state(self) -> dict[str, Any]:
        return {
            "max_seen": {json.dumps(list(k)): v for k, v in self._max_seen.items()},
            "last_wall": {json.dumps(list(k)): v for k, v in self._last_wall.items()},
        }

    def load_state(self, data: dict[str, Any]) -> None:
        self._max_seen = {tuple(json.loads(k)): float(v) for k, v in (data.get("max_seen") or {}).items()}
        self._last_wall = {tuple(json.loads(k)): float(v) for k, v in (data.get("last_wall") or {}).items()}


class CapabilitySignalDetectorV2:
    """Evaluates fast alert rules scoped strictly by
    (tenant_id, source, farm_id, zone_id, binding_version, device_id, family, rule_profile_version)."""

    def __init__(self, confirm_samples: int = 3, max_gap_sec: float = 10.0, recover_samples: int = 2):
        self.confirm_samples = confirm_samples
        self.max_gap_sec = max_gap_sec
        self.recover_samples = recover_samples
        self._seq_dedup = DeviceBootSeqDedup(bucket_sec=3600)
        self._stream_max_ts: dict[tuple[str, str, str], float] = {}
        # Active binding per device stream: {(tenant, source, device): (farm, zone, binding_version)}
        self._device_binding: dict[tuple[str, str, str], tuple[str, str | None, int]] = {}
        # Rule state keyed by (tenant, source, farm, zone, binding_version, device, family)
        self._state: dict[tuple, dict[str, Any]] = {}

    def _classify_families(self, metrics: dict[str, Any], crop_profile: dict[str, Any] | None) -> list[tuple[str, str | None, str, str, str, int | None]]:
        """Returns list of (family, signal_type_or_None, severity, title, message_vi, rule_ver)."""
        out: list[tuple[str, str | None, str, str, str, int | None]] = []
        p_ver = int(crop_profile["version"]) if (crop_profile and crop_profile.get("version") is not None) else None

        rain = metrics.get("rainfall_mm_h")
        wind = metrics.get("wind_speed_m_s")
        if _num(rain) and _num(wind):
            if rain >= 30.0 and wind >= 17.0:
                out.append((
                    "WEATHER", "STORM", "HIGH",
                    "Cảnh báo mưa lớn kèm gió mạnh (ngưỡng thử)",
                    f"Mưa {rain} mm/h · Gió {wind} m/s (vượt ngưỡng thử 30 mm/h & 17 m/s).",
                    None,
                ))
            elif rain >= 30.0:
                out.append((
                    "WEATHER", "RAIN", "WARNING",
                    "Cảnh báo mưa lớn (ngưỡng thử)",
                    f"Mưa {rain} mm/h · Gió {wind} m/s.",
                    None,
                ))
            else:
                out.append(("WEATHER", None, "INFO", "Thời tiết bình thường", f"Mưa {rain} mm/h · Gió {wind} m/s.", None))

        soil = metrics.get("soil_moisture_pct")
        if _num(soil):
            if crop_profile and crop_profile.get("soil_min") is not None and crop_profile.get("soil_max") is not None:
                lo, hi = float(crop_profile["soil_min"]), float(crop_profile["soil_max"])
                cname, stage = crop_profile.get("crop_name", "Cây trồng"), crop_profile.get("stage", "")
                if soil < lo:
                    out.append((
                        "SOIL_MOISTURE", "DRY_SOIL", "HIGH" if soil < lo - 10 else "WARNING",
                        f"Độ ẩm đất thấp ({cname} · {stage})",
                        f"Độ ẩm đất {soil}% thấp hơn ngưỡng {lo}–{hi}% (hồ sơ v{p_ver or 1} · {cname}).",
                        p_ver,
                    ))
                elif soil > hi:
                    out.append((
                        "SOIL_MOISTURE", "WET_SOIL", "WARNING",
                        f"Độ ẩm đất cao ({cname} · {stage})",
                        f"Độ ẩm đất {soil}% cao hơn ngưỡng {lo}–{hi}% (hồ sơ v{p_ver or 1} · {cname}).",
                        p_ver,
                    ))
                else:
                    out.append(("SOIL_MOISTURE", None, "INFO", "Độ ẩm đất đạt ngưỡng", f"Độ ẩm đất {soil}% trong khoảng {lo}–{hi}%.", p_ver))
            else:
                if soil < 25.0:
                    out.append(("SOIL_MOISTURE", "DRY_SOIL", "WARNING", "Đất khô (chưa gán hồ sơ cây)", f"Độ ẩm đất {soil}% (< 25% ngưỡng mặc định).", None))
                else:
                    out.append(("SOIL_MOISTURE", None, "INFO", "Độ ẩm đất ổn định", f"Độ ẩm đất {soil}%.", None))

        air_t = metrics.get("air_temperature_c")
        if _num(air_t) and crop_profile and crop_profile.get("air_temp_min") is not None and crop_profile.get("air_temp_max") is not None:
            lo, hi = float(crop_profile["air_temp_min"]), float(crop_profile["air_temp_max"])
            cname = crop_profile.get("crop_name", "Cây trồng")
            if air_t > hi:
                out.append(("AIR_TEMP", "AIR_TEMP_HIGH", "WARNING", f"Nhiệt độ không khí cao ({cname})", f"Nhiệt độ KK {air_t}°C > {hi}°C.", p_ver))
            elif air_t < lo:
                out.append(("AIR_TEMP", "AIR_TEMP_LOW", "WARNING", f"Nhiệt độ không khí thấp ({cname})", f"Nhiệt độ KK {air_t}°C < {lo}°C.", p_ver))
            else:
                out.append(("AIR_TEMP", None, "INFO", "Nhiệt độ không khí đạt ngưỡng", f"Nhiệt độ KK {air_t}°C.", p_ver))

        power = metrics.get("power_w")
        flow = metrics.get("flow_rate_l_m")
        if _num(power) and _num(flow):
            if power >= 500.0 and flow < 1.0:
                out.append(("PUMP", "PUMP_FAULT", "HIGH", "Bơm có điện nhưng thiếu nước ra", f"Công suất {power} W · Lưu lượng {flow} L/phút.", None))
            else:
                out.append(("PUMP", None, "INFO", "Bơm hoạt động bình thường", f"{power} W · {flow} L/phút.", None))

        return out

    def _close_previous_binding_states(
        self,
        stream_key: tuple[str, str, str],
        old_binding: tuple[str, str | None, int],
        event: dict[str, Any],
    ) -> list[dict[str, Any]]:
        tenant_id, source, device_id = stream_key
        old_farm, old_zone, old_bver = old_binding
        emitted: list[dict[str, Any]] = []
        for skey in list(self._state.keys()):
            if skey[:6] == (tenant_id, source, old_farm, old_zone, old_bver, device_id):
                st = self._state.pop(skey)
                family = skey[6]
                if st.get("open_kind") is not None:
                    closed_kind = st["open_kind"]
                    emitted.append({
                        "schema_version": 2,
                        "action": "CLOSE",
                        "close_reason": "BINDING_CHANGED",
                        "dedup_key": f"{source}:{device_id}:{old_zone or 'none'}:b{old_bver}:{family}:{closed_kind}",
                        "tenant_id": tenant_id,
                        "farm_id": old_farm,
                        "zone_id": old_zone,
                        "device_id": device_id,
                        "binding_version": old_bver,
                        "source": source,
                        "signal_type": closed_kind,
                        "severity": "INFO",
                        "title": f"Đóng cảnh báo do đổi khu/liên kết: {closed_kind}",
                        "message_vi": f"Thiết bị chuyển sang khu mới (binding v{event.get('binding_version', 1)}); kết thúc cảnh báo cũ tại khu trước.",
                        "event_time": event["event_time"],
                        "evidence": {
                            "event_id": event["event_id"],
                            "close_reason": "BINDING_CHANGED",
                            "new_zone_id": event.get("zone_id"),
                            "new_binding_version": event.get("binding_version", 1),
                        },
                    })
        return emitted

    def observe(self, event: dict[str, Any], crop_profile: dict[str, Any] | None = None) -> list[dict[str, Any]]:
        tenant_id = event["tenant_id"]
        source = event.get("source", "live")
        farm_id = event["farm_id"]
        zone_id = event.get("zone_id")
        device_id = event["device_id"]
        binding_ver = int(event.get("binding_version", 1))
        event_ts = _iso_to_epoch(event.get("event_time"))
        if event_ts is None:
            return []

        stream_key = (tenant_id, source, device_id)
        if not self._seq_dedup.add_event(event, ev_ts=event_ts):
            return []  # Exact replay NEVER increments confirmation count (PR28 horizon-scoped dedup!)

        prev_max_ts = self._stream_max_ts.get(stream_key, 0.0)
        if event_ts > prev_max_ts:
            self._stream_max_ts[stream_key] = event_ts
            # Prune signal dedup buckets strictly older than 2 hours behind latest live signal sample
            if event_ts > 7200.0:
                self._seq_dedup.prune_before(stream_key, event_ts - 7200.0)

        emitted: list[dict[str, Any]] = []
        cur_binding = (farm_id, zone_id, binding_ver)
        prev_binding = self._device_binding.get(stream_key)

        if prev_binding is not None and prev_binding != cur_binding:
            # Only close previous binding when moving forward (or higher binding_version),
            # never let a late sample from an older binding wipe out the newer binding!
            if binding_ver >= prev_binding[2]:
                emitted.extend(self._close_previous_binding_states(stream_key, prev_binding, event))
                self._device_binding[stream_key] = cur_binding
            else:
                # Out-of-order late sample belonging to an already-retired binding: do not fire live alerts
                return []
        else:
            self._device_binding[stream_key] = cur_binding

        metrics = event.get("metrics") or {}
        for family, signal_type, severity, title, message_vi, rule_ver in self._classify_families(metrics, crop_profile):
            skey = (tenant_id, source, farm_id, zone_id, binding_ver, device_id, family)
            st = self._state.setdefault(
                skey,
                {
                    "kind": None,
                    "rule_ver": rule_ver,
                    "count": 0,
                    "last_ts": 0.0,
                    "started_ts": 0.0,
                    "open_kind": None,
                    "normal_count": 0,
                },
            )
            if event_ts < st["last_ts"]:
                continue

            # If crop profile version changed mid-streak, reset unconfirmed counter (R02/R04/R11)
            if st.get("rule_ver") != rule_ver:
                st["rule_ver"] = rule_ver
                if st["open_kind"] is None or st["kind"] != st["open_kind"]:
                    st["kind"] = None
                    st["count"] = 0

            if signal_type is None:
                st["kind"] = None
                st["count"] = 0
                st["last_ts"] = event_ts
                if st["open_kind"] is not None:
                    st["normal_count"] += 1
                    if st["normal_count"] >= self.recover_samples:
                        closed_kind = st["open_kind"]
                        st["open_kind"] = None
                        st["normal_count"] = 0
                        emitted.append({
                            "schema_version": 2,
                            "action": "CLOSE",
                            "close_reason": "RECOVERED",
                            "family": family,
                            "dedup_key": f"{source}:{device_id}:{zone_id or 'none'}:b{binding_ver}:{family}:{closed_kind}",
                            "tenant_id": tenant_id,
                            "farm_id": farm_id,
                            "zone_id": zone_id,
                            "device_id": device_id,
                            "binding_version": binding_ver,
                            "source": source,
                            "signal_type": closed_kind,
                            "severity": "INFO",
                            "title": f"Đã hồi phục: {closed_kind}",
                            "message_vi": message_vi,
                            "event_time": event["event_time"],
                            "evidence": {
                                "event_id": event["event_id"],
                                "close_reason": "RECOVERED",
                                "metrics": metrics,
                            },
                        })
                continue

            st["normal_count"] = 0
            if st["kind"] != signal_type or (st["last_ts"] > 0 and event_ts - st["last_ts"] > self.max_gap_sec):
                st["kind"] = signal_type
                st["count"] = 1
                st["started_ts"] = event_ts
            else:
                st["count"] += 1
            st["last_ts"] = event_ts

            if st["count"] == self.confirm_samples and st["open_kind"] != signal_type:
                prev_open = st["open_kind"]
                prev_dedup_key = None
                # PR23 (R11): When transitioning levels within the same rule family/binding/source
                # (e.g., RAIN <-> STORM, DRY_SOIL <-> WET_SOIL), close previous active alert FIRST!
                if prev_open is not None:
                    prev_dedup_key = f"{source}:{device_id}:{zone_id or 'none'}:b{binding_ver}:{family}:{prev_open}"
                    emitted.append({
                        "schema_version": 2,
                        "action": "CLOSE",
                        "close_reason": "LEVEL_CHANGED",
                        "family": family,
                        "replaced_by_signal_type": signal_type,
                        "dedup_key": prev_dedup_key,
                        "tenant_id": tenant_id,
                        "farm_id": farm_id,
                        "zone_id": zone_id,
                        "device_id": device_id,
                        "binding_version": binding_ver,
                        "source": source,
                        "signal_type": prev_open,
                        "severity": "INFO",
                        "title": f"Chuyển mức cảnh báo: {prev_open} → {signal_type}",
                        "message_vi": (
                            f"Tình trạng chuyển từ {prev_open} sang {signal_type} sau {self.confirm_samples} mẫu xác nhận."
                        ),
                        "event_time": event["event_time"],
                        "evidence": {
                            "event_id": event["event_id"],
                            "close_reason": "LEVEL_CHANGED",
                            "previous_signal_type": prev_open,
                            "next_signal_type": signal_type,
                            "metrics": metrics,
                        },
                    })

                st["open_kind"] = signal_type
                emitted.append({
                    "schema_version": 2,
                    "action": "OPEN",
                    "family": family,
                    "previous_dedup_key": prev_dedup_key,
                    "dedup_key": f"{source}:{device_id}:{zone_id or 'none'}:b{binding_ver}:{family}:{signal_type}",
                    "tenant_id": tenant_id,
                    "farm_id": farm_id,
                    "zone_id": zone_id,
                    "device_id": device_id,
                    "binding_version": binding_ver,
                    "display_code": event.get("display_code"),
                    "source": source,
                    "signal_type": signal_type,
                    "severity": severity,
                    "title": title,
                    "message_vi": f"{message_vi} Xác nhận qua {self.confirm_samples} mẫu hợp lệ.",
                    "sample_count": st["count"],
                    "started_at": _epoch_to_iso(st["started_ts"]),
                    "last_seen_at": event["event_time"],
                    "event_time": event["event_time"],
                    "evidence": {
                        "event_id": event["event_id"],
                        "metrics": metrics,
                        "binding_version": binding_ver,
                        "crop_profile_version": rule_ver,
                        "previous_signal_type": prev_open,
                    },
                })
        return emitted

    def dump_state(self) -> dict[str, Any]:
        return {
            "seq_dedup": self._seq_dedup.dump_state(),
            "stream_max_ts": {json.dumps(list(k), separators=(",", ":")): v for k, v in self._stream_max_ts.items()},
            "device_binding": {json.dumps(list(k)): list(v) for k, v in self._device_binding.items()},
            "state": {json.dumps(list(k)): v for k, v in self._state.items()},
        }

    def ensure_legacy_retire_horizons(self, extra_max_ts: dict[tuple[str, str, str], float] | None = None) -> None:
        legacy_keys = set(self._seq_dedup._legacy_unbucketed.keys()) | {
            dk for dk, fb in self._seq_dedup._fallback_ids.items() if -1 in fb
        }
        for dk in legacy_keys:
            upper = max(
                float(self._stream_max_ts.get(dk, 0.0)),
                float((extra_max_ts or {}).get(dk, 0.0)),
            )
            for skey, st in self._state.items():
                if (skey[0], skey[1], skey[5]) == dk:
                    upper = max(upper, float(st.get("last_ts", 0.0)))
            self._seq_dedup.set_legacy_retire_horizon(dk, upper)

    def load_state(self, data: dict[str, Any]) -> None:
        if "seq_dedup" in data and isinstance(data["seq_dedup"], dict):
            self._seq_dedup.load_state(data["seq_dedup"])
        else:
            self._seq_dedup.load_state({})
            self._seq_dedup.load_legacy_seen_ids(data.get("seen_ids") or [], is_signal_format=True)
        self._stream_max_ts = {tuple(json.loads(k)): float(v) for k, v in (data.get("stream_max_ts") or {}).items()}
        self._device_binding = {tuple(json.loads(k)): tuple(v) for k, v in (data.get("device_binding") or {}).items()}
        self._state = {tuple(json.loads(k)): dict(v) for k, v in (data.get("state") or {}).items()}
        self.ensure_legacy_retire_horizons()


def _new_win_acc() -> dict[str, Any]:
    return {"c": 0, "m": {}}


def _acc_add_sample(acc: dict[str, Any], ev_ts: float, metrics: dict[str, Any]) -> None:
    acc["c"] += 1
    m_map = acc["m"]
    for k, v in (metrics or {}).items():
        if _num(v):
            fv = float(v)
            slot = m_map.get(k)
            if slot is None:
                # [count, sum, min, max, first_ts, first_val, last_ts, last_val]
                m_map[k] = [1, fv, fv, fv, ev_ts, fv, ev_ts, fv]
            else:
                slot[0] += 1
                slot[1] += fv
                if fv < slot[2]:
                    slot[2] = fv
                if fv > slot[3]:
                    slot[3] = fv
                if ev_ts < slot[4]:
                    slot[4] = ev_ts
                    slot[5] = fv
                if ev_ts >= slot[6]:
                    slot[6] = ev_ts
                    slot[7] = fv


def _acc_finalize_metrics(acc: dict[str, Any]) -> dict[str, float]:
    computed: dict[str, float] = {}
    for k, slot in (acc.get("m") or {}).items():
        n, total, mn, mx, _fts, fval, _lts, lval = slot
        if n > 0:
            computed[f"{k}_avg"] = round(total / n, 2)
            computed[f"{k}_min"] = round(mn, 2)
            computed[f"{k}_max"] = round(mx, 2)
            computed[f"{k}_trend"] = round(lval - fval, 2)
    return computed


def _clone_acc(raw_bucket: Any) -> dict[str, Any]:
    """Deep-copies an incremental accumulator, seamlessly converting legacy event-list checkpoints."""
    if isinstance(raw_bucket, dict) and "c" in raw_bucket and "m" in raw_bucket:
        return {
            "c": int(raw_bucket["c"]),
            "m": {k: list(slot) for k, slot in (raw_bucket["m"] or {}).items()},
        }
    # Backward compatibility for pre-PR20 checkpoints storing raw event lists
    acc = _new_win_acc()
    if isinstance(raw_bucket, list):
        for ev in raw_bucket:
            if isinstance(ev, dict):
                ts = _iso_to_epoch(ev.get("event_time")) or 0.0
                _acc_add_sample(acc, ts, ev.get("metrics") or {})
    return acc


def _compact_metrics(metrics: dict[str, Any] | None) -> dict[str, float]:
    return {k: float(v) for k, v in (metrics or {}).items() if _num(v)}


class ScopedWindowManagerV2:
    """Computes TUMBLING_1M, SLIDING_10M (step 60s), and HOURLY_1H windows strictly scoped by
    (tenant_id, source, farm_id, zone_id, binding_version, device_id, crop_profile_version).

    Guarantees:
    - Half-open `[start, end)` intervals everywhere (R06: 600 samples for 10m @ 1 Hz).
    - Closed tumbling/hourly windows are immutable: late events arriving after `w_end <= watermark`
      do NOT re-open or re-emit a closed window (R01).
    - Advancing a device's stream watermark flushes ALL prior open scopes for that device (R05),
      preventing old zone/profile windows from hanging indefinitely.
    - PR20: Uses O(1) incremental accumulators for TUMBLING_1M and HOURLY_1H and compact
      numeric-only tuples for SLIDING_10M, dramatically cutting checkpoint size & serialization cost
      while preserving exact out-of-order accuracy.
    """

    def __init__(self, tumbling_sec: int = 60, sliding_sec: int = 600, sliding_step_sec: int = 60, hourly_sec: int = 3600):
        self.tumbling_sec = tumbling_sec
        self.sliding_sec = sliding_sec
        self.sliding_step_sec = sliding_step_sec
        self.hourly_sec = hourly_sec

        self._tumbling: dict[tuple, dict[int, dict[str, Any]]] = {}
        self._hourly: dict[tuple, dict[int, dict[str, Any]]] = {}
        self._sliding_buf: dict[tuple, list[tuple[float, dict[str, float]]]] = {}
        self._last_slide: dict[tuple, float] = {}
        # Tracks all active scopes belonging to a device stream (tenant, source, device) for R05 flushing
        self._stream_scopes: dict[tuple[str, str, str], set[tuple]] = {}
        # Tracks highest closed window_end per (stream_key, window_type) to enforce R01 immutability
        self._closed_watermark: dict[tuple[str, str, str, str], float] = {}
        self._seq_dedup = DeviceBootSeqDedup()
        self.late_dropped_from_closed = 0

    def _aggregate_sliding(self, pairs: list[tuple[float, dict[str, float]]]) -> dict[str, float]:
        acc = _new_win_acc()
        for ts, metrics in pairs:
            _acc_add_sample(acc, ts, metrics)
        return _acc_finalize_metrics(acc)

    def observe(self, event: dict[str, Any], watermark: float, crop_profile_version: int | None = None) -> list[dict[str, Any]]:
        ev_ts = _iso_to_epoch(event.get("event_time"))
        if ev_ts is None:
            return []

        tenant_id = event["tenant_id"]
        source = event.get("source", "live")
        farm_id = event["farm_id"]
        zone_id = event.get("zone_id")
        device_id = event["device_id"]
        binding_ver = int(event.get("binding_version", 1))
        stream_key = (tenant_id, source, device_id)

        # PR28: Distinguish accepted events from events eligible to contribute to ANY open window!
        t_idx = int(math.floor(ev_ts / self.tumbling_sec))
        t_end = (t_idx + 1) * self.tumbling_sec
        closed_t = self._closed_watermark.get((*stream_key, "TUMBLING_1M"), 0.0)
        t_eligible = t_end > watermark and t_end > closed_t

        h_idx = int(math.floor(ev_ts / self.hourly_sec))
        h_end = (h_idx + 1) * self.hourly_sec
        closed_h = self._closed_watermark.get((*stream_key, "HOURLY_1H"), 0.0)
        h_eligible = h_end > watermark and h_end > closed_h

        s_eligible = ev_ts >= watermark - self.sliding_sec

        if not (t_eligible or h_eligible or s_eligible):
            # Outside every open window horizon (including pruned closed hours): immutable drop, no dedup bloat!
            self.late_dropped_from_closed += 1
            return []

        # PR28: Exact horizon-scoped event-time bucketed dedup — never evicts active boots or sparse intervals!
        if not self._seq_dedup.add_event(event, ev_ts=ev_ts):
            return []

        compact_m = _compact_metrics(event.get("metrics"))
        scope = (tenant_id, source, farm_id, zone_id, binding_ver, device_id, crop_profile_version)
        self._stream_scopes.setdefault(stream_key, set()).add(scope)

        # 1. Tumbling 1m [start, end) — R01 immutable after close; PR20 O(1) incremental accumulator!
        if t_eligible:
            t_map = self._tumbling.setdefault(scope, {})
            acc = t_map.get(t_idx)
            if acc is None:
                acc = _new_win_acc()
                t_map[t_idx] = acc
            _acc_add_sample(acc, ev_ts, compact_m)
        else:
            self.late_dropped_from_closed += 1

        # 2. Hourly 1h [start, end) — late sample for closed 1m CAN still contribute to still-open 1h!
        if h_eligible:
            h_map = self._hourly.setdefault(scope, {})
            h_acc = h_map.get(h_idx)
            if h_acc is None:
                h_acc = _new_win_acc()
                h_map[h_idx] = h_acc
            _acc_add_sample(h_acc, ev_ts, compact_m)

        # 3. Sliding 10m compact buffer — admit if not older than retention cutoff
        if s_eligible:
            buf = self._sliding_buf.setdefault(scope, [])
            buf.append((ev_ts, compact_m))

        # R05: Flush ALL open scopes belonging to this device stream (not just current scope!)
        return self.flush_stream(stream_key, watermark)

    def flush_stream(
        self,
        stream_key: tuple[str, str, str],
        watermark: float,
        *,
        force_partial: bool = False,
        missing_data: bool = False,
    ) -> list[dict[str, Any]]:
        scopes = list(self._stream_scopes.get(stream_key, ()))
        emitted: list[dict[str, Any]] = []

        # Mark is_partial ONLY on window intervals actually split across >1 scope (or idle-flushed)
        tumbling_scope_counts: dict[int, int] = {}
        hourly_scope_counts: dict[int, int] = {}
        for sc in scopes:
            for idx in self._tumbling.get(sc, ()):
                tumbling_scope_counts[idx] = tumbling_scope_counts.get(idx, 0) + 1
            for idx in self._hourly.get(sc, ()):
                hourly_scope_counts[idx] = hourly_scope_counts.get(idx, 0) + 1

        for sc in scopes:
            emitted.extend(
                self._flush_scope(
                    stream_key,
                    sc,
                    watermark,
                    tumbling_scope_counts=tumbling_scope_counts,
                    hourly_scope_counts=hourly_scope_counts,
                    all_scopes=scopes,
                    force_partial=force_partial,
                    missing_data=missing_data,
                )
            )

        # Prune completely empty retired scopes so buffers never grow unbounded (R05 & R14)
        remaining: set[tuple] = set()
        for sc in scopes:
            has_t = bool(self._tumbling.get(sc))
            has_h = bool(self._hourly.get(sc))
            has_s = bool(self._sliding_buf.get(sc))
            if has_t or has_h or has_s:
                remaining.add(sc)
            else:
                self._tumbling.pop(sc, None)
                self._hourly.pop(sc, None)
                self._sliding_buf.pop(sc, None)
                self._last_slide.pop(sc, None)
        if remaining:
            self._stream_scopes[stream_key] = remaining
        else:
            self._stream_scopes.pop(stream_key, None)

        # PR28: Lossless horizon pruning of closed dedup buckets — only prunes buckets strictly
        # older than closed HOURLY_1H, older than SLIDING_10M cutoff, AND older than every open window!
        closed_h = self._closed_watermark.get((*stream_key, "HOURLY_1H"), 0.0)
        sliding_floor = watermark - self.sliding_sec - 30.0
        safe_prune_before = min(closed_h, sliding_floor)
        if safe_prune_before > 0.0:
            for sc in remaining:
                for idx in self._tumbling.get(sc, ()):
                    safe_prune_before = min(safe_prune_before, float(idx * self.tumbling_sec))
                for idx in self._hourly.get(sc, ()):
                    safe_prune_before = min(safe_prune_before, float(idx * self.hourly_sec))
            if safe_prune_before > 0.0:
                self._seq_dedup.prune_before(stream_key, safe_prune_before)

        return emitted

    def _flush_scope(
        self,
        stream_key: tuple[str, str, str],
        scope: tuple,
        watermark: float,
        *,
        tumbling_scope_counts: dict[int, int],
        hourly_scope_counts: dict[int, int],
        all_scopes: list[tuple],
        force_partial: bool = False,
        missing_data: bool = False,
    ) -> list[dict[str, Any]]:
        emitted: list[dict[str, Any]] = []

        # 1. Tumbling 1m: close when watermark >= w_end
        t_map = self._tumbling.get(scope, {})
        for win_idx in sorted(list(t_map.keys())):
            w_start = win_idx * self.tumbling_sec
            w_end = w_start + self.tumbling_sec
            if watermark >= w_end:
                acc = t_map.pop(win_idx)
                prev_closed = self._closed_watermark.get((*stream_key, "TUMBLING_1M"), 0.0)
                if w_end > prev_closed:
                    self._closed_watermark[(*stream_key, "TUMBLING_1M")] = float(w_end)
                partial = force_partial or (tumbling_scope_counts.get(win_idx, 1) > 1)
                emitted.append(
                    self._build_window(
                        scope,
                        "TUMBLING_1M",
                        w_start,
                        w_end,
                        int(acc["c"]),
                        _acc_finalize_metrics(acc),
                        is_partial=partial,
                        missing_data=missing_data,
                    )
                )

        # 2. Sliding 10m (step 60s) — strict half-open [w_start, w_end) (R06!)
        last_s = self._last_slide.get(scope)
        if last_s is None:
            self._last_slide[scope] = watermark
        elif watermark - last_s >= self.sliding_step_sec:
            w_end = watermark
            w_start = w_end - self.sliding_sec
            buf = self._sliding_buf.get(scope, [])
            recs = [(ts, m) for ts, m in buf if w_start <= ts < w_end]
            if recs:
                overlapping_scopes = sum(
                    1
                    for other_sc in all_scopes
                    if any(w_start <= ts < w_end for ts, _ in self._sliding_buf.get(other_sc, ()))
                )
                partial = force_partial or (overlapping_scopes > 1)
                emitted.append(
                    self._build_window(
                        scope,
                        f"SLIDING_{self.sliding_sec // 60}M",
                        w_start,
                        w_end,
                        len(recs),
                        self._aggregate_sliding(recs),
                        is_partial=partial,
                        missing_data=missing_data,
                    )
                )
            self._last_slide[scope] = watermark
            cutoff = watermark - self.sliding_sec - 30.0
            self._sliding_buf[scope] = [(ts, m) for ts, m in buf if ts >= cutoff]

        # 3. Hourly 1h: close when watermark >= w_end
        h_map = self._hourly.get(scope, {})
        for win_idx in sorted(list(h_map.keys())):
            w_start = win_idx * self.hourly_sec
            w_end = w_start + self.hourly_sec
            if watermark >= w_end:
                acc = h_map.pop(win_idx)
                prev_closed = self._closed_watermark.get((*stream_key, "HOURLY_1H"), 0.0)
                if w_end > prev_closed:
                    self._closed_watermark[(*stream_key, "HOURLY_1H")] = float(w_end)
                partial = force_partial or (hourly_scope_counts.get(win_idx, 1) > 1)
                emitted.append(
                    self._build_window(
                        scope,
                        "HOURLY_1H",
                        w_start,
                        w_end,
                        int(acc["c"]),
                        _acc_finalize_metrics(acc),
                        is_partial=partial,
                        missing_data=missing_data,
                    )
                )

        return emitted

    def flush_idle_streams(self, watermarks: PerStreamWatermark, now_ts: float, idle_timeout_sec: float = 120.0) -> list[dict[str, Any]]:
        """PR24 (R14): Closes eligible windows for streams silent beyond `idle_timeout_sec` using
        each stream's own last-activity clock and the processing clock (`now_ts - delay_sec`).

        - Never uses device A's clock to close device B's open windows.
        - On a short disconnect (e.g., 130s), closes finished TUMBLING_1M windows while keeping an
          ongoing HOURLY_1H window open until `now_ts - delay_sec >= hour_end`.
        - Once the hour finishes (e.g., 3720s), emits HOURLY_1H ONCE with actual observed samples
          (`is_partial=True`, `missing_data=True`, NEVER zero-padded) and prunes expired buffers.
        """
        emitted: list[dict[str, Any]] = []
        for stream_key in list(self._stream_scopes.keys()):
            last_wall = watermarks._last_wall.get(stream_key)
            if last_wall is None or (now_ts - last_wall) < idle_timeout_sec:
                continue
            max_ev = watermarks._max_seen.get(stream_key, 0.0)
            if max_ev <= 0.0:
                continue
            idle_wm = max(watermarks.watermark_for(stream_key), now_ts - watermarks.delay_sec)
            emitted.extend(
                self.flush_stream(
                    stream_key,
                    idle_wm,
                    force_partial=True,
                    missing_data=True,
                )
            )
        return emitted

    def _build_window(
        self,
        scope: tuple,
        win_type: str,
        w_start: float,
        w_end: float,
        record_count: int,
        metrics: dict[str, float],
        *,
        is_partial: bool = False,
        missing_data: bool = False,
    ) -> dict[str, Any]:
        tenant_id, source, farm_id, zone_id, binding_ver, device_id, profile_ver = scope
        w_start_iso = _epoch_to_iso(w_start)
        w_end_iso = _epoch_to_iso(w_end)
        return {
            "schema_version": 2,
            "revision": 1,
            "is_partial": bool(is_partial),
            "missing_data": bool(missing_data or is_partial),
            "binding_version": int(binding_ver),
            "window_key": (
                f"{tenant_id}:{source}:{zone_id or 'none'}:{device_id}:"
                f"b{binding_ver}:p{profile_ver or 0}:{win_type}:{int(w_end)}"
            ),
            "tenant_id": tenant_id,
            "farm_id": farm_id,
            "zone_id": zone_id,
            "device_id": device_id,
            "source": source,
            "window_type": win_type,
            "window_start": w_start_iso,
            "window_end": w_end_iso,
            "crop_profile_version": profile_ver,
            "record_count": record_count,
            "metrics": metrics,
            "anomalies": [],
        }

    def dump_state(self) -> dict[str, Any]:
        def enc(sc: tuple) -> str:
            return json.dumps(list(sc), separators=(",", ":"))

        return {
            "fmt": "inc_v2",
            "tumbling": {enc(sc): {str(idx): acc for idx, acc in m.items()} for sc, m in self._tumbling.items()},
            "hourly": {enc(sc): {str(idx): acc for idx, acc in m.items()} for sc, m in self._hourly.items()},
            "sliding_buf": {enc(sc): [[ts, m] for ts, m in buf] for sc, buf in self._sliding_buf.items()},
            "last_slide": {enc(sc): v for sc, v in self._last_slide.items()},
            "stream_scopes": {enc(sk): [list(sc) for sc in scs] for sk, scs in self._stream_scopes.items()},
            "closed_watermark": {enc(k): v for k, v in self._closed_watermark.items()},
            "seq_dedup": self._seq_dedup.dump_state(),
            "late_dropped_from_closed": self.late_dropped_from_closed,
        }

    def ensure_legacy_retire_horizons(self, max_seen_map: dict[tuple[str, str, str], float] | None = None) -> None:
        """Computes the exact safe retirement horizon for pre-v4 unbucketed & fallback[-1] keys
        from the maximum timestamp across stream watermarks, open windows, sliding buffers, and closed watermarks."""
        legacy_keys = set(self._seq_dedup._legacy_unbucketed.keys()) | {
            dk for dk, fb in self._seq_dedup._fallback_ids.items() if -1 in fb
        }
        for dk in legacy_keys:
            upper = float((max_seen_map or {}).get(dk, 0.0))
            for sc in self._stream_scopes.get(dk, ()):
                for win_idx in self._hourly.get(sc, ()):
                    upper = max(upper, float((win_idx + 1) * self.hourly_sec))
                for win_idx in self._tumbling.get(sc, ()):
                    upper = max(upper, float((win_idx + 1) * self.tumbling_sec))
                for ts, _ in self._sliding_buf.get(sc, ()):
                    upper = max(upper, float(ts))
            for cw_key, cw_val in self._closed_watermark.items():
                if cw_key[:3] == dk:
                    upper = max(upper, float(cw_val))
            self._seq_dedup.set_legacy_retire_horizon(dk, upper)

    def load_state(self, data: dict[str, Any]) -> None:
        def dec(s: str) -> tuple:
            return tuple(json.loads(s))

        self._tumbling = {
            dec(sc): {int(idx): _clone_acc(bucket) for idx, bucket in m.items()}
            for sc, m in (data.get("tumbling") or {}).items()
        }
        self._hourly = {
            dec(sc): {int(idx): _clone_acc(bucket) for idx, bucket in m.items()}
            for sc, m in (data.get("hourly") or {}).items()
        }
        loaded_sliding: dict[tuple, list[tuple[float, dict[str, float]]]] = {}
        for sc_raw, buf in (data.get("sliding_buf") or {}).items():
            items: list[tuple[float, dict[str, float]]] = []
            for pair in buf:
                ts = float(pair[0])
                second = pair[1]
                # Backward compatible with both legacy full event dict and compact numeric metrics dict
                if isinstance(second, dict) and "schema_version" in second and isinstance(second.get("metrics"), dict):
                    items.append((ts, _compact_metrics(second.get("metrics"))))
                elif isinstance(second, dict):
                    items.append((ts, _compact_metrics(second)))
            loaded_sliding[dec(sc_raw)] = items
        self._sliding_buf = loaded_sliding
        self._last_slide = {dec(sc): float(v) for sc, v in (data.get("last_slide") or {}).items()}
        self._stream_scopes = {
            dec(sk): {tuple(sc) for sc in scs} for sk, scs in (data.get("stream_scopes") or {}).items()
        }
        self._closed_watermark = {dec(k): float(v) for k, v in (data.get("closed_watermark") or {}).items()}
        if "seq_dedup" in data and isinstance(data["seq_dedup"], dict):
            self._seq_dedup.load_state(data["seq_dedup"])
        else:
            self._seq_dedup.load_state({})
            self._seq_dedup.load_legacy_seen_ids(data.get("seen_events") or [], is_signal_format=False)
        self.ensure_legacy_retire_horizons()
        self.late_dropped_from_closed = int(data.get("late_dropped_from_closed", 0))


class StreamEngineV2:
    """Orchestrates Watermark -> SignalDetector -> ScopedWindowManager on telemetry.raw.v2."""

    def __init__(
        self,
        profile_lookup: Callable[[str, str | None, str], dict[str, Any] | None] | None = None,
        delay_sec: float = 5.0,
        live_alert_max_age_sec: float = 300.0,
        clock: Callable[[], float] | None = None,
    ):
        self.watermarks = PerStreamWatermark(delay_sec=delay_sec)
        self.signals = CapabilitySignalDetectorV2()
        self.windows = ScopedWindowManagerV2()
        self.profile_lookup = profile_lookup
        self.live_alert_max_age_sec = float(live_alert_max_age_sec)
        self._clock = clock
        # Bounded immutable-interval profile cache: {(tenant_id, zone_id): [(eff_from_ts, eff_to_ts, profile)]}
        self._closed_profile_intervals: dict[tuple[str, str], list[tuple[float, float, dict[str, Any]]]] = {}
        self.future_skew_rejected = 0
        self.stale_alerts_suppressed = 0

    def invalidate_profile_cache(self, tenant_id: str | None = None, zone_id: str | None = None) -> None:
        if tenant_id is None:
            self._closed_profile_intervals.clear()
        elif zone_id is None:
            for k in [k for k in self._closed_profile_intervals if k[0] == tenant_id]:
                del self._closed_profile_intervals[k]
        else:
            self._closed_profile_intervals.pop((tenant_id, zone_id), None)

    def _resolve_profile(self, tenant_id: str, zone_id: str | None, event_time_iso: str) -> dict[str, Any] | None:
        """Resolves effective crop profile for exact event_time_iso without stale 15-second bucketing (R04).
        Only caches historical profiles with BOTH effective_from and a closed effective_to boundary."""
        if not zone_id or self.profile_lookup is None:
            return None
        ev_ts = _iso_to_epoch(event_time_iso)
        if ev_ts is not None:
            for eff_from, eff_to, prof in self._closed_profile_intervals.get((tenant_id, zone_id), ()):
                if eff_from <= ev_ts < eff_to:
                    return prof

        prof = self.profile_lookup(tenant_id, zone_id, event_time_iso)
        if prof is not None and prof.get("effective_from") and prof.get("effective_to"):
            f_ts = _iso_to_epoch(prof["effective_from"])
            t_ts = _iso_to_epoch(prof["effective_to"])
            if f_ts is not None and t_ts is not None and f_ts < t_ts:
                intervals = self._closed_profile_intervals.setdefault((tenant_id, zone_id), [])
                if not any(a == f_ts and b == t_ts for a, b, _ in intervals):
                    intervals.append((f_ts, t_ts, prof))
                    if len(intervals) > 64:
                        intervals.pop(0)
        return prof

    def process_event(self, event: dict[str, Any], now_ts: float | None = None) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        """Returns (alerts_emitted, windows_emitted)."""
        if not isinstance(event, dict) or event.get("schema_version") != 2:
            return [], []
        tenant_id = event.get("tenant_id")
        device_id = event.get("device_id")
        if not tenant_id or not device_id:
            return [], []

        ev_ts = _iso_to_epoch(event.get("event_time"))
        if ev_ts is None:
            return [], []

        proc_ts = now_ts if now_ts is not None else (self._clock() if self._clock is not None else time.time())
        stream_key = (tenant_id, event.get("source", "live"), device_id)
        is_on_time, wm, is_future_skew = self.watermarks.observe(stream_key, ev_ts, now_ts=proc_ts)
        if is_future_skew:
            # PR11: Do not admit future-clock-skewed samples into normal statistical windows or alerts
            self.future_skew_rejected += 1
            return [], []

        profile = self._resolve_profile(tenant_id, event.get("zone_id"), event["event_time"])
        profile_ver = profile.get("version") if profile else None

        # PR23 (R12): Separate historical stats/storage eligibility from live alert freshness!
        # Stale backfill (aged beyond max(live_alert_max_age_sec, 10 * sample_interval_sec) relative
        # to received_at OR processing time) NEVER opens, closes, or increments live alerts.
        received_ts = _iso_to_epoch(event.get("received_at"))
        ingest_lag = max(0.0, received_ts - ev_ts) if received_ts is not None else 0.0
        processing_age = max(0.0, proc_ts - ev_ts)
        sample_interval = max(1.0, float(event.get("sample_interval_sec") or 1.0))
        max_live_age = max(self.live_alert_max_age_sec, sample_interval * 10.0)
        is_fresh_for_live_alert = (ingest_lag <= max_live_age) and (processing_age <= max_live_age)

        alerts: list[dict[str, Any]] = []
        if is_on_time and is_fresh_for_live_alert:
            alerts = self.signals.observe(event, crop_profile=profile)
        elif not is_fresh_for_live_alert:
            self.stale_alerts_suppressed += 1

        windows = self.windows.observe(event, watermark=wm, crop_profile_version=profile_ver)
        return alerts, windows

    def flush_idle(self, now_ts: float | None = None, idle_timeout_sec: float = 120.0) -> list[dict[str, Any]]:
        return self.windows.flush_idle_streams(self.watermarks, now_ts if now_ts is not None else time.time(), idle_timeout_sec)

    def dump_checkpoint(self, *, topic: str | None = None, partition: int | None = None) -> dict[str, Any]:
        ckpt: dict[str, Any] = {
            "version": 4,
            "watermarks": self.watermarks.dump_state(),
            "signals": self.signals.dump_state(),
            "windows": self.windows.dump_state(),
            "future_skew_rejected": self.future_skew_rejected,
            "stale_alerts_suppressed": self.stale_alerts_suppressed,
        }
        if topic is not None and partition is not None:
            ckpt["partition_scope"] = {"topic": topic, "partition": int(partition)}
        return ckpt

    def load_checkpoint(
        self,
        checkpoint: dict[str, Any],
        *,
        expected_topic: str | None = None,
        expected_partition: int | None = None,
    ) -> None:
        if not checkpoint:
            return
        if not isinstance(checkpoint, dict) or checkpoint.get("version") not in (1, 2, 3, 4):
            raise ValueError(f"Unsupported or corrupted checkpoint format: version={checkpoint.get('version') if isinstance(checkpoint, dict) else type(checkpoint).__name__}")
        ver = int(checkpoint["version"])
        if ver in (1, 2, 3):
            logger.warning(
                "Loaded legacy v%d checkpoint for %s:%s — upgrading in place to v4 bucketed seq-interval format on next save",
                ver,
                expected_topic,
                expected_partition,
            )
        if ver >= 2:
            scope = checkpoint.get("partition_scope")
            if (
                isinstance(scope, dict)
                and expected_topic is not None
                and expected_partition is not None
                and (scope.get("topic") != expected_topic or int(scope.get("partition", -1)) != int(expected_partition))
            ):
                raise ValueError(
                    f"Checkpoint scope mismatch: expected {expected_topic}:{expected_partition}, got {scope}"
                )
        self.watermarks.load_state(checkpoint.get("watermarks") or {})
        self.signals.load_state(checkpoint.get("signals") or {})
        self.windows.load_state(checkpoint.get("windows") or {})
        self.signals.ensure_legacy_retire_horizons(self.watermarks._max_seen)
        self.windows.ensure_legacy_retire_horizons(self.watermarks._max_seen)
        self.future_skew_rejected = int(checkpoint.get("future_skew_rejected", 0))
        self.stale_alerts_suppressed = int(checkpoint.get("stale_alerts_suppressed", 0))


def _pg_worker_conn():
    import psycopg2

    conn = psycopg2.connect(
        host=os.getenv("PG_HOST", "postgres-v2"),
        port=int(os.getenv("PG_PORT", "5432")),
        dbname=os.getenv("PG_DATABASE", "agrimind_v2"),
        user=os.getenv("PG_WORKER_USER", "agrimind_worker"),
        password=os.getenv("PG_WORKER_PASSWORD", "agrimind_v2_worker_dev"),
    )
    return conn


def _build_pg_profile_lookup():
    conn = None

    def get_conn():
        nonlocal conn
        if conn is not None and conn.closed == 0:
            return conn
        conn = _pg_worker_conn()
        conn.autocommit = True
        return conn

    def lookup(tenant_id: str, zone_id: str | None, event_time_iso: str) -> dict[str, Any] | None:
        if not zone_id:
            return None
        try:
            c = get_conn()
            with c.cursor() as cur:
                cur.execute(
                    """
                    SELECT crop_name, stage, soil_min, soil_max, air_temp_min, air_temp_max,
                           air_hum_min, air_hum_max, version, effective_from, effective_to
                    FROM crop_profiles
                    WHERE tenant_id = %s AND zone_id = %s::uuid
                      AND effective_from <= %s::timestamptz
                      AND (effective_to IS NULL OR effective_to > %s::timestamptz)
                    ORDER BY version DESC LIMIT 1
                    """,
                    (tenant_id, zone_id, event_time_iso, event_time_iso),
                )
                r = cur.fetchone()
                if not r:
                    return None
                return {
                    "crop_name": r[0],
                    "stage": r[1],
                    "soil_min": float(r[2]),
                    "soil_max": float(r[3]),
                    "air_temp_min": float(r[4]),
                    "air_temp_max": float(r[5]),
                    "air_hum_min": float(r[6]),
                    "air_hum_max": float(r[7]),
                    "version": int(r[8]),
                    "effective_from": r[9].isoformat() if r[9] else None,
                    "effective_to": r[10].isoformat() if r[10] else None,
                }
        except Exception as exc:  # noqa: BLE001
            logger.warning("Profile lookup failed: %s", exc)
            return None

    return lookup


def _validate_stream_event_v2(event: Any) -> list[str]:
    """Returns list of missing/invalid required fields for a v2 stream event (empty if valid)."""
    if not isinstance(event, dict):
        return ["payload_not_object"]
    missing: list[str] = []
    if event.get("schema_version") != 2:
        missing.append("schema_version!=2")
    for field in ("tenant_id", "farm_id", "device_id", "event_time"):
        val = event.get(field)
        if not isinstance(val, str) or not val.strip():
            missing.append(field)
    if "event_time" not in missing and _iso_to_epoch(event.get("event_time")) is None:
        missing.append("event_time_invalid_iso")
    if not isinstance(event.get("metrics"), dict):
        missing.append("metrics_not_object")
    return missing


def _load_pg_checkpoint(conn, group_id: str, topic: str, partition: int) -> tuple[int | None, dict[str, Any] | None]:
    """Loads durable partition checkpoint from PostgreSQL.
    Returns (None, None) ONLY when SELECT succeeds with zero rows.
    Any DB error rolls back and propagates so the worker NEVER starts with empty state (R07)."""
    try:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT last_offset, state_json FROM stream_checkpoints
                WHERE consumer_group = %s AND topic = %s AND partition_id = %s
                """,
                (group_id, topic, partition),
            )
            row = cur.fetchone()
            if not row:
                return None, None
            return int(row[0]), row[1]
    except Exception:
        try:
            conn.rollback()
        except Exception:  # noqa: BLE001
            pass
        raise


def _save_pg_checkpoint(conn, group_id: str, topic: str, partition: int, offset: int, state: dict[str, Any]) -> tuple[int, float, float]:
    """Atomically persists partition checkpoint with monotonic offset guard (R08/R09).
    Returns (payload_bytes, serialize_ms, db_write_ms) for PR20 telemetry.
    Any DB error rolls back and propagates so Kafka offset is NEVER committed before durable save."""
    t_ser0 = time.perf_counter()
    serialized = json.dumps(state, separators=(",", ":"))
    serialize_ms = (time.perf_counter() - t_ser0) * 1000.0
    payload_bytes = len(serialized.encode("utf-8"))
    t_db0 = time.perf_counter()
    try:
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO stream_checkpoints (consumer_group, topic, partition_id, last_offset, state_json, updated_at)
                VALUES (%s, %s, %s, %s, %s::jsonb, now())
                ON CONFLICT (consumer_group, topic, partition_id) DO UPDATE SET
                    last_offset = EXCLUDED.last_offset,
                    state_json = EXCLUDED.state_json,
                    updated_at = now()
                WHERE stream_checkpoints.last_offset <= EXCLUDED.last_offset
                """,
                (group_id, topic, partition, offset, serialized),
            )
            if isinstance(cur.rowcount, int) and cur.rowcount == 0:
                raise StalePartitionCheckpointError(
                    f"Refused stale checkpoint overwrite for {group_id}:{topic}:{partition} at offset {offset}"
                )
        conn.commit()
        return payload_bytes, round(serialize_ms, 2), round((time.perf_counter() - t_db0) * 1000.0, 2)
    except Exception:
        try:
            conn.rollback()
        except Exception:  # noqa: BLE001
            pass
        raise


class _PartitionRebalanceListener(ConsumerRebalanceListener):
    """Cleans up per-partition RAM state immediately on revocation so a displaced worker
    never writes stale offsets or leaks state across rebalances (PR18 · R09)."""

    def __init__(
        self,
        partition_engines: dict[TopicPartition, StreamEngineV2],
        restored_offsets: dict[TopicPartition, int | None],
        paused_until: dict[TopicPartition, float],
        db_failures: dict[TopicPartition, int],
    ):
        self._engines = partition_engines
        self._offsets = restored_offsets
        self._paused = paused_until
        self._failures = db_failures

    def on_partitions_revoked(self, revoked):
        for tp in revoked or ():
            self._engines.pop(tp, None)
            self._offsets.pop(tp, None)
            self._paused.pop(tp, None)
            self._failures.pop(tp, None)
            logger.info("Revoked partition %s:%d — cleared in-memory engine state", tp.topic, tp.partition)

    def on_partitions_assigned(self, assigned):
        for tp in assigned or ():
            # Force clean lazy restore from PostgreSQL on next batch / assignment
            self._engines.pop(tp, None)
            self._offsets.pop(tp, None)
            self._paused.pop(tp, None)
            self._failures.pop(tp, None)
            logger.info("Assigned partition %s:%d — scheduled checkpoint restore", tp.topic, tp.partition)


def run_stream_engine_v2():
    brokers = [b.strip() for b in os.getenv("KAFKA_BOOTSTRAP_SERVERS", "redpanda-v2:29092").split(",") if b.strip()]
    group_id = os.getenv("KAFKA_STREAM_GROUP_ID", "agrimind-v2-stream-engine")
    topic_raw = os.getenv("TOPIC_RAW_V2", "telemetry.raw.v2")
    topic_windows = os.getenv("TOPIC_WINDOWS_V2", "telemetry.windows.v2")
    topic_alerts = os.getenv("TOPIC_ALERTS_V2", "alerts.v2")
    topic_dlq = os.getenv("TOPIC_DLQ_V2", "telemetry.dlq.v2")
    delay_sec = float(os.getenv("WATERMARK_DELAY_SECONDS", "5.0"))
    max_db_retries = int(os.getenv("STREAM_DB_RETRY_MAX", "3"))
    db_retry_backoff_sec = float(os.getenv("STREAM_DB_RETRY_BACKOFF_SEC", "1.0"))
    idle_check_interval_sec = float(os.getenv("STREAM_IDLE_CHECK_SEC", "15.0"))
    idle_timeout_sec = float(os.getenv("STREAM_IDLE_TIMEOUT_SEC", "120.0"))

    producer = None
    consumer = None
    for attempt in range(25):
        try:
            producer = KafkaProducer(
                bootstrap_servers=brokers,
                value_serializer=lambda v: json.dumps(v).encode("utf-8"),
                key_serializer=lambda k: k.encode("utf-8") if k else None,
                acks="all",
            )
            consumer = KafkaConsumer(
                bootstrap_servers=brokers,
                group_id=group_id,
                auto_offset_reset="earliest",
                enable_auto_commit=False,  # PR14/PR18: Manual commit ONLY after outputs flushed + PG checkpoint saved!
            )
            break
        except Exception as exc:  # noqa: BLE001
            if attempt == 24:
                raise
            logger.warning("StreamEngineV2 waiting for Kafka (%d/25): %s", attempt + 1, exc)
            time.sleep(2)

    ckpt_conn = _pg_worker_conn()
    ckpt_conn.autocommit = False
    profile_lookup = _build_pg_profile_lookup()

    # PR18 (R09): Strictly one isolated StreamEngineV2 instance per TopicPartition!
    partition_engines: dict[TopicPartition, StreamEngineV2] = {}
    restored_offsets: dict[TopicPartition, int | None] = {}
    paused_until: dict[TopicPartition, float] = {}
    db_failures: dict[TopicPartition, int] = {}

    listener = _PartitionRebalanceListener(partition_engines, restored_offsets, paused_until, db_failures)
    consumer.subscribe([topic_raw], listener=listener)

    def _pause_partition_on_db_error(tp: TopicPartition, rewind_offset: int | None, exc: Exception, stage: str) -> None:
        # Evict partially mutated RAM state immediately so next attempt reloads clean PG checkpoint (R08)
        partition_engines.pop(tp, None)
        restored_offsets.pop(tp, None)
        fails = db_failures.get(tp, 0) + 1
        db_failures[tp] = fails
        logger.error(
            "StreamEngineV2 DB error during %s for %s:%d (attempt %d/%d): %s",
            stage,
            tp.topic,
            tp.partition,
            fails,
            max_db_retries,
            exc,
        )
        if rewind_offset is not None:
            try:
                consumer.seek(tp, rewind_offset)
            except Exception:  # noqa: BLE001
                pass
        if fails >= max_db_retries:
            raise exc
        try:
            consumer.pause(tp)
        except Exception:  # noqa: BLE001
            pass
        backoff = min(30.0, db_retry_backoff_sec * (2 ** (fails - 1)))
        paused_until[tp] = time.monotonic() + backoff

    last_idle_wall = time.time()
    logger.info(
        "✓ StreamEngineV2 (per-partition checkpointed, manual-commit, DLQ=%s) listening on %s -> (%s, %s)",
        topic_dlq,
        topic_raw,
        topic_windows,
        topic_alerts,
    )
    try:
        while True:
            # Resume any partitions whose DB backoff window elapsed
            now_mono = time.monotonic()
            for tp in list(paused_until.keys()):
                if now_mono >= paused_until[tp]:
                    paused_until.pop(tp, None)
                    try:
                        consumer.resume(tp)
                        logger.info("Resumed partition %s:%d after DB retry backoff", tp.topic, tp.partition)
                    except Exception:  # noqa: BLE001
                        pass

            batches = consumer.poll(timeout_ms=500, max_records=200)
            for tp, messages in batches.items():
                if not messages:
                    continue
                first_offset = messages[0].offset

                # 1. Restore partition-local engine & checkpoint from PG (R07 & R09)
                if tp not in partition_engines:
                    try:
                        saved_offset, saved_state = _load_pg_checkpoint(ckpt_conn, group_id, tp.topic, tp.partition)
                    except Exception as load_exc:
                        _pause_partition_on_db_error(tp, first_offset, load_exc, "checkpoint_load")
                        continue

                    eng = StreamEngineV2(profile_lookup=profile_lookup, delay_sec=delay_sec)
                    if saved_state:
                        eng.load_checkpoint(saved_state, expected_topic=tp.topic, expected_partition=tp.partition)
                        logger.info(
                            "✓ Restored StreamEngineV2 checkpoint for %s:%d at offset %s",
                            tp.topic,
                            tp.partition,
                            saved_offset,
                        )
                    partition_engines[tp] = eng
                    restored_offsets[tp] = saved_offset

                    # Reconcile Kafka offset vs PG checkpoint if Kafka jumped ahead of checkpoint
                    if saved_offset is not None and first_offset > saved_offset + 1:
                        logger.warning(
                            "CHECKPOINT_BEHIND_KAFKA for %s:%d (pg=%d, kafka_first=%d) — rewinding consumer to %d",
                            tp.topic,
                            tp.partition,
                            saved_offset,
                            first_offset,
                            saved_offset + 1,
                        )
                        try:
                            consumer.seek(tp, saved_offset + 1)
                            continue
                        except Exception:  # noqa: BLE001
                            pass

                engine = partition_engines[tp]
                saved_watermark_offset = restored_offsets.get(tp)
                last_offset = None
                futures = []

                for msg in messages:
                    last_offset = msg.offset
                    if saved_watermark_offset is not None and msg.offset <= saved_watermark_offset:
                        continue
                    try:
                        event = json.loads(msg.value)
                    except Exception as parse_exc:  # noqa: BLE001
                        logger.warning("StreamEngineV2 routed malformed JSON %s:%d:%d to DLQ: %s", tp.topic, tp.partition, msg.offset, parse_exc)
                        futures.append(
                            producer.send(
                                topic_dlq,
                                key=f"{tp.topic}:{tp.partition}",
                                value={
                                    "status": "DEAD_LETTER",
                                    "reason_code": "INVALID_JSON",
                                    "source_topic": tp.topic,
                                    "partition": tp.partition,
                                    "offset": msg.offset,
                                    "reason": str(parse_exc)[:200],
                                    "raw_preview": (msg.value.decode("utf-8", errors="replace") if isinstance(msg.value, (bytes, bytearray)) else str(msg.value))[:300],
                                },
                            )
                        )
                        continue

                    missing_fields = _validate_stream_event_v2(event)
                    if missing_fields:
                        logger.warning(
                            "StreamEngineV2 routed invalid v2 payload %s:%d:%d to DLQ (%s)",
                            tp.topic,
                            tp.partition,
                            msg.offset,
                            ",".join(missing_fields),
                        )
                        futures.append(
                            producer.send(
                                topic_dlq,
                                key=f"{tp.topic}:{tp.partition}",
                                value={
                                    "status": "DEAD_LETTER",
                                    "reason_code": "MISSING_REQUIRED_FIELDS",
                                    "missing_fields": missing_fields,
                                    "source_topic": tp.topic,
                                    "partition": tp.partition,
                                    "offset": msg.offset,
                                    "tenant_id": event.get("tenant_id") if isinstance(event, dict) else None,
                                    "device_id": event.get("device_id") if isinstance(event, dict) else None,
                                    "event_id": event.get("event_id") if isinstance(event, dict) else None,
                                },
                            )
                        )
                        continue

                    alerts, windows = engine.process_event(event)
                    for a in alerts:
                        key = f"{a['tenant_id']}:{a['source']}:{a['device_id']}"
                        futures.append(producer.send(topic_alerts, key=key, value=a))
                    for w in windows:
                        key = f"{w['tenant_id']}:{w['source']}:{w.get('zone_id') or w['device_id']}"
                        futures.append(producer.send(topic_windows, key=key, value=w))

                if last_offset is not None:
                    # 2. Confirm ALL Kafka output acks BEFORE saving checkpoint & committing Kafka offset!
                    if futures:
                        producer.flush()
                        for fut in futures:
                            fut.get(timeout=10)

                    # 3. Persist partition checkpoint durably in PG BEFORE advancing Kafka offset (R08!)
                    try:
                        ckpt_payload = engine.dump_checkpoint(topic=tp.topic, partition=tp.partition)
                        _save_pg_checkpoint(ckpt_conn, group_id, tp.topic, tp.partition, last_offset, ckpt_payload)
                    except Exception as save_exc:
                        _pause_partition_on_db_error(tp, first_offset, save_exc, "checkpoint_save")
                        continue

                    db_failures.pop(tp, None)
                    restored_offsets[tp] = last_offset
                    consumer.commit({tp: OffsetAndMetadata(last_offset + 1, "")})

            # 4. Periodically flush idle silent devices per partition WITH output ack + durable checkpoint (PR18 & PR24 R14!)
            # Eagerly restore assigned partitions from PG even when ZERO new messages arrive after restart!
            now_wall = time.time()
            if now_wall - last_idle_wall >= idle_check_interval_sec:
                assigned_tps = consumer.assignment()
                if isinstance(assigned_tps, (set, list, tuple)):
                    for tp in assigned_tps:
                        if not isinstance(tp, TopicPartition) or tp in partition_engines or tp in paused_until:
                            continue
                        try:
                            saved_offset, saved_state = _load_pg_checkpoint(ckpt_conn, group_id, tp.topic, tp.partition)
                        except Exception as idle_load_exc:
                            _pause_partition_on_db_error(tp, None, idle_load_exc, "idle_checkpoint_load")
                            continue
                        if saved_state is not None and saved_offset is not None:
                            eng = StreamEngineV2(profile_lookup=profile_lookup, delay_sec=delay_sec)
                            eng.load_checkpoint(saved_state, expected_topic=tp.topic, expected_partition=tp.partition)
                            partition_engines[tp] = eng
                            restored_offsets[tp] = saved_offset
                            logger.info(
                                "✓ Eagerly restored idle partition %s:%d at offset %s for silent-stream checks",
                                tp.topic,
                                tp.partition,
                                saved_offset,
                            )

                for tp, engine in list(partition_engines.items()):
                    if tp in paused_until:
                        continue
                    cur_offset = restored_offsets.get(tp)
                    if cur_offset is None:
                        continue
                    idle_windows = engine.flush_idle(now_ts=now_wall, idle_timeout_sec=idle_timeout_sec)
                    if idle_windows:
                        idle_futs = []
                        for w in idle_windows:
                            key = f"{w['tenant_id']}:{w['source']}:{w.get('zone_id') or w['device_id']}"
                            idle_futs.append(producer.send(topic_windows, key=key, value=w))
                        producer.flush()
                        for fut in idle_futs:
                            fut.get(timeout=10)
                        try:
                            ckpt_payload = engine.dump_checkpoint(topic=tp.topic, partition=tp.partition)
                            _save_pg_checkpoint(ckpt_conn, group_id, tp.topic, tp.partition, cur_offset, ckpt_payload)
                        except Exception as idle_save_exc:
                            _pause_partition_on_db_error(tp, cur_offset + 1, idle_save_exc, "idle_checkpoint_save")
                last_idle_wall = now_wall
    finally:
        if consumer:
            consumer.close()
        if producer:
            producer.flush()
            producer.close()
        ckpt_conn.close()
