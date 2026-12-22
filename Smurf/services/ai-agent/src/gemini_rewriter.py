import json
import logging
import time
from typing import Dict, Any
from src.config import ai_settings

logger = logging.getLogger("gemini_rewriter")

class GeminiHumanizerAgent:
    """
    Gemini LLM Re-writer Agent.
    Takes technical Inference Engine outputs (anomalies, root causes, decisions)
    and humanizes them into natural, professional Vietnamese operational reports.
    """
    def __init__(self):
        self.client = None
        self._init_client()

    def _init_client(self):
        if ai_settings.GEMINI_API_KEY:
            try:
                from google import genai
                self.client = genai.Client(api_key=ai_settings.GEMINI_API_KEY)
                logger.info("✓ Gemini LLM Re-writer Agent initialized successfully")
            except Exception:
                logger.warning("Gemini client could not initialize")

    def humanize_report(self, inference_output: Dict[str, Any], predict_output: Dict[str, Any]) -> Dict[str, Any]:
        if not self.client or not ai_settings.GEMINI_API_KEY:
            # Fallback humanizer if API key unavailable
            return self._fallback_humanize(inference_output, predict_output)

        domain = ("vận hành nông trại và cảm biến" if inference_output.get("weather_data") is False
                  else "khí tượng và vận hành hạ tầng")
        prompt = f"""
Bạn viết báo cáo về {domain}.
Dưới đây là kết quả suy luận kỹ thuật thô từ hệ thống:

- Trạm: {inference_output.get('device_id')}
- Cấp độ rủi ro Fuzzy: {inference_output.get('fuzzy_level')}
- Bất thường ghi nhận: {json.dumps(inference_output.get('anomalies', []), ensure_ascii=False)}
- Nguyên nhân cốt lõi: {json.dumps(inference_output.get('root_causes', []), ensure_ascii=False)}
- Quyết định hành động: {json.dumps(inference_output.get('smart_decisions', []), ensure_ascii=False)}
- Dự báo xu hướng 6h: {predict_output.get('forecast_horizons', {}).get('6_hours')}

Hãy viết lại kết quả trên thành bản tin vận hành bằng tiếng Việt. Chỉ dùng số liệu và nhận định đã được cung cấp.
Trả về JSON thuần với cấu trúc:
{{
  "weather_condition": "Tóm tắt tình trạng theo dữ liệu đã có",
  "risk_score": 85,
  "risk_level": "LOW|MODERATE|HIGH|CRITICAL",
  "synoptic_analysis": "Đoạn phân tích 2-3 câu bằng tiếng Việt",
  "smart_operational_decisions": ["Danh sách các chỉ đạo vận hành"]
}}
"""
        try:
            model_name = ai_settings.AI_MODEL_NAME or "gemini-2.5-flash"
            response = self.client.models.generate_content(model=model_name, contents=prompt)
            text = response.text.strip()
            if text.startswith("```json"):
                text = text[7:]
            if text.endswith("```"):
                text = text[:-3]
            parsed = json.loads(text.strip())
            if not isinstance(parsed, dict) or any(not isinstance(parsed.get(key), str) for key in (
                "weather_condition", "synoptic_analysis",
            )):
                return self._fallback_humanize(inference_output, predict_output)
            parsed["risk_score"] = inference_output["fuzzy_score"]
            parsed["risk_level"] = inference_output["fuzzy_level"]
            parsed["smart_operational_decisions"] = inference_output.get("smart_decisions", [])
            parsed["source"] = f"GEMINI_AI ({model_name})"
            parsed["station_id"] = inference_output.get("device_id")
            parsed["generated_at"] = time.time()
            return parsed
        except Exception:
            logger.warning("Gemini API request failed, using local report")
            return self._fallback_humanize(inference_output, predict_output)

    def _fallback_humanize(self, inference_output: Dict[str, Any], predict_output: Dict[str, Any]) -> Dict[str, Any]:
        fuzzy_level = inference_output.get("fuzzy_level", "LOW")
        score = inference_output.get("fuzzy_score", 10.0)
        station_id = inference_output.get("device_id")
        causes = inference_output.get("root_causes", [])
        if inference_output.get("weather_data") is False:
            condition = "Cảm biến ghi nhận bất thường" if causes else "Chưa ghi nhận bất thường"
        else:
            condition = "Cảnh báo thời tiết" if causes else "Chưa ghi nhận bất thường thời tiết"
        return {
            "source": "HEURISTIC_OFFLINE_HUMANIZER",
            "station_id": station_id,
            "weather_condition": condition,
            "risk_score": score,
            "risk_level": fuzzy_level,
            "synoptic_analysis": " ".join(causes) if causes else f"{condition} tại {station_id}.",
            "smart_operational_decisions": inference_output.get("smart_decisions", []),
            "generated_at": time.time()
        }
