import math
from datetime import datetime, timezone


def parse_event_time(value):
    if isinstance(value, bool) or value is None:
        return None
    try:
        timestamp = float(value)
    except (TypeError, ValueError):
        if not isinstance(value, str):
            return None
        try:
            parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=timezone.utc)
            timestamp = parsed.timestamp()
        except (ValueError, OverflowError):
            return None
    if not math.isfinite(timestamp) or timestamp < 0:
        return None
    if timestamp >= 100_000_000_000:
        timestamp /= 1000
    return timestamp


def normalize_reading(data, device_fallback, received_at):
    metrics = data.get("metrics")
    record = {**metrics, **data} if isinstance(metrics, dict) else dict(data)
    device_id = next((str(record[key]) for key in ("device_code", "deviceCode", "device_id", "station_id")
                      if isinstance(record.get(key), (str, int)) and str(record[key]).strip()), device_fallback)
    event_time = next((timestamp for key in ("event_time", "epoch", "timestamp", "timestamp_iso")
                       if (timestamp := parse_event_time(record.get(key))) is not None), received_at)
    record.update(device_code=device_id, device_id=device_id, station_id=device_id,
                  event_time=event_time, timestamp=event_time)
    return record
