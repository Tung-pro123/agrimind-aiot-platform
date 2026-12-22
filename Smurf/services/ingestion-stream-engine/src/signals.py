"""Short rolling confirmation on simulated measurements, independent of the generator."""
import math


def number(value):
    return type(value) in (float, int) and math.isfinite(value)


def classify(sample):
    device = sample.get("device_id")
    if device == "WEATHER_01":
        rain, wind = sample.get("rainfall"), sample.get("wind_speed")
        if number(rain) and number(wind) and rain >= 30:
            if wind >= 17:
                return "STORM", "Mưa lớn kèm gió mạnh", f"Mưa {rain} mm/h · Gió {wind} m/s"
            return "RAIN", "Mưa lớn", f"Mưa {rain} mm/h · Gió {wind} m/s"
    if device == "SOIL_01":
        moisture = sample.get("soil_moisture")
        if number(moisture) and 0 <= moisture < 25:
            return "DRY_SOIL", "Đất khô", f"Độ ẩm đất {moisture}%"
    if device == "PUMP_01":
        flow, power = sample.get("flow_rate"), sample.get("power")
        if number(flow) and number(power) and power >= 500 and 0 <= flow < 1:
            return "PUMP_FAULT", "Bơm có điện nhưng thiếu nước ra", f"{power} W · {flow} L/phút"
    return None


class SignalDetector:
    def __init__(self):
        self.state = {}

    def observe(self, sample):
        run = sample.get("simulation_id")
        device = sample.get("device_id")
        timestamp = sample.get("event_time")
        if not run or not number(timestamp) or device not in ("WEATHER_01", "SOIL_01", "PUMP_01"):
            return None
        previous_run, last, previous, count = self.state.get(device, (None, 0, None, 0))
        if timestamp <= last:
            return None
        signal = classify(sample)
        kind = signal[0] if signal else None
        if run != previous_run or previous != kind or timestamp - last > 4:
            count = 0
        count += 1
        self.state[device] = (run, timestamp, kind, count)
        if not signal or count != 3:
            return None
        kind, title, evidence = signal
        severity = "WARNING" if kind == "RAIN" else "HIGH"
        message = f"[Mô phỏng] {title}. {evidence}. Xác nhận qua 3 mẫu liên tiếp."
        return dict(station_id=device, simulation_id=run, signal=kind,
                    created_at=timestamp, severity=severity, message_vi=message,
                    source="AgriMind · Quy tắc mô phỏng")
