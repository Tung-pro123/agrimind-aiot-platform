import logging
from typing import Dict, Any

logger = logging.getLogger("fuzzy_engine")

class FuzzyLogicEngine:
    """
    Fuzzy Logic Engine Module.
    Evaluates membership functions for pressure drop, heat index, and rainfall intensity.
    Returns fuzzy risk score (0 - 100) and risk membership level.
    """
    def evaluate_fuzzy_risk(self, aggregated_data: Dict[str, Any]) -> Dict[str, Any]:
        metrics = aggregated_data.get("metrics", {})
        pressure = metrics.get("pressure_avg", 1012.0)
        pressure_trend = metrics.get("pressure_trend_hpa", metrics.get("pressure_trend", 0.0))
        rainfall = metrics.get("rainfall_avg_mm_h", metrics.get("rainfall_avg", 0.0))
        weather_data = any(key in metrics for key in (
            "pressure_avg", "pressure_trend_hpa", "pressure_trend", "rainfall_avg_mm_h", "rainfall_avg",
        ))
        anomalies = [item for item in aggregated_data.get("anomalies", []) if isinstance(item, dict)]

        # Fuzzy Risk Scoring Logic
        fuzzy_score = 10.0
        if weather_data:
            if pressure < 1000.0:
                fuzzy_score += (1000.0 - pressure) * 2.5
            if pressure_trend < -1.5:
                fuzzy_score += abs(pressure_trend) * 8.0
            if rainfall > 20.0:
                fuzzy_score += (rainfall - 20.0) * 1.5
        else:
            scores = {"WARNING": 30.0, "HIGH": 60.0, "CRITICAL": 85.0}
            fuzzy_score = max((scores.get(item.get("severity"), 10.0) for item in anomalies), default=10.0)

        fuzzy_score = min(100.0, max(5.0, round(fuzzy_score, 1)))

        if fuzzy_score >= 80:
            fuzzy_level = "CRITICAL"
        elif fuzzy_score >= 50:
            fuzzy_level = "HIGH"
        elif fuzzy_score >= 25:
            fuzzy_level = "MODERATE"
        else:
            fuzzy_level = "LOW"

        return {
            "device_id": aggregated_data.get("device_id") or aggregated_data.get("station_id"),
            "fuzzy_score": fuzzy_score,
            "fuzzy_level": fuzzy_level,
            "weather_data": weather_data,
            "anomalies": anomalies,
            "pressure_trend": pressure_trend,
            "window_type": aggregated_data.get("window_type")
        }
