import logging
import math
from typing import Dict, List, Any
from src.aggregators import aggregate_window_records

logger = logging.getLogger("window_manager")

class WindowManager:
    """
    Stateful Window Manager supporting:
    - Tumbling Window (1 minute) -> topic_p
    - Unified Composite Sliding Window (10 minutes, slide 1 minute) -> topic_p (Merged device_id='device')
    - Hourly Window (1 hour) -> topic_h
    governed by Event-Time Watermarks.
    """
    def __init__(self, tumbling_size_sec: int = 60, sliding_size_sec: int = 600, sliding_step_sec: int = 60, hourly_size_sec: int = 3600):
        self.tumbling_size_sec = tumbling_size_sec
        self.sliding_size_sec = sliding_size_sec
        self.sliding_step_sec = sliding_step_sec
        self.hourly_size_sec = hourly_size_sec

        # State storage: {station_id: {window_id: [records]}}
        self.tumbling_windows: Dict[str, Dict[int, List[Dict[str, Any]]]] = {}
        self.hourly_windows: Dict[str, Dict[int, List[Dict[str, Any]]]] = {}
        
        # Sliding buffer of raw records: {station_id: [records]}
        self.sliding_buffers: Dict[str, List[Dict[str, Any]]] = {}
        self.global_last_slide_time = 0.0

    def assign_tumbling_window(self, station_id: str, record: Dict[str, Any], event_time: float):
        if station_id not in self.tumbling_windows:
            self.tumbling_windows[station_id] = {}

        window_idx = int(event_time // self.tumbling_size_sec)
        if window_idx not in self.tumbling_windows[station_id]:
            self.tumbling_windows[station_id][window_idx] = []
        self.tumbling_windows[station_id][window_idx].append(record)

    def assign_sliding_window(self, station_id: str, record: Dict[str, Any], event_time: float):
        if station_id not in self.sliding_buffers:
            self.sliding_buffers[station_id] = []

        self.sliding_buffers[station_id].append(record)

    def assign_hourly_window(self, station_id: str, record: Dict[str, Any], event_time: float):
        if station_id not in self.hourly_windows:
            self.hourly_windows[station_id] = {}

        window_idx = int(event_time // self.hourly_size_sec)
        if window_idx not in self.hourly_windows[station_id]:
            self.hourly_windows[station_id][window_idx] = []
        self.hourly_windows[station_id][window_idx].append(record)

    def advance_watermark_and_trigger(self, current_watermark: float) -> List[Dict[str, Any]]:
        """
        Closes all windows where window_end <= current_watermark and emits aggregations.
        """
        emitted_aggregations = []

        # ----------------------------------------------------------------------
        # 1. Check Tumbling 1m Windows (Per-Device)
        # ----------------------------------------------------------------------
        for station_id, windows in list(self.tumbling_windows.items()):
            closed_indices = []
            for win_idx, records in list(windows.items()):
                window_start = win_idx * self.tumbling_size_sec
                window_end = window_start + self.tumbling_size_sec

                if current_watermark >= window_end:
                    agg = aggregate_window_records(records, "TUMBLING_1M", window_start, window_end)
                    if agg:
                        emitted_aggregations.append(agg)
                    closed_indices.append(win_idx)

            for idx in closed_indices:
                del windows[idx]

        # ----------------------------------------------------------------------
        # 2. UNIFIED COMPOSITE SLIDING WINDOW (Slide every 1 minute)
        # Merges ALL 6 device sensors into a single record with device_id = "device"
        # ----------------------------------------------------------------------
        if self.global_last_slide_time == 0.0:
            self.global_last_slide_time = current_watermark

        if current_watermark - self.global_last_slide_time >= self.sliding_step_sec:
            window_end = current_watermark
            window_start = window_end - self.sliding_size_sec

            all_window_records = []
            for station_id, buffer in self.sliding_buffers.items():
                dev_recs = [r for r in buffer if window_start <= r.get("event_time", 0.0) <= window_end]
                all_window_records.extend(dev_recs)

            if all_window_records:
                window_label = f"SLIDING_{self.sliding_size_sec // 60}M"
                merged_agg = aggregate_window_records(all_window_records, window_label, window_start, window_end)
                
                if merged_agg:
                    # AI REQUIREMENT: Set device_id to "device" for merged composite payload
                    merged_agg["device_id"] = "device"
                    merged_agg["station_id"] = "device"
                    merged_agg["device_name"] = "Toàn trang trại"
                    emitted_aggregations.append(merged_agg)

            self.global_last_slide_time = current_watermark

            # Cleanup older records beyond retention window
            retention_cutoff = current_watermark - self.sliding_size_sec - 30.0
            for station_id in list(self.sliding_buffers.keys()):
                self.sliding_buffers[station_id] = [
                    r for r in self.sliding_buffers[station_id] if r.get("event_time", 0.0) >= retention_cutoff
                ]

        # ----------------------------------------------------------------------
        # 3. Check Hourly 1h Windows
        # ----------------------------------------------------------------------
        for station_id, windows in list(self.hourly_windows.items()):
            closed_indices = []
            for win_idx, records in list(windows.items()):
                window_start = win_idx * self.hourly_size_sec
                window_end = window_start + self.hourly_size_sec

                if current_watermark >= window_end:
                    agg = aggregate_window_records(records, "HOURLY_1H", window_start, window_end)
                    if agg:
                        emitted_aggregations.append(agg)
                    closed_indices.append(win_idx)

            for idx in closed_indices:
                del windows[idx]

        return emitted_aggregations
