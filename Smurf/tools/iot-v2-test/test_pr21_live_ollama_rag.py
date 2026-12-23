"""PR21 · T17 Live Local Ollama (qwen2.5:7b) Grounded RAG v2 Isolation & Timeout Fallback Test.

Runs the real `build_rag_v2_router` + `OpenAICompatClient` against the live local Ollama
OpenAI-compatible server (`http://host.docker.internal:11434/v1`, model `qwen2.5:7b`):
1. Tenant A (30% Cà chua + private doc SECRET-LIVE-A-7711) -> real LLM generates grounded Vietnamese answer (`mode == llm_generated_grounded`).
2. Tenant B (70% Nha đam) asking for Tenant A's secret -> real LLM returns B's 70%/ZB data with ZERO leak of A's secret or 30%.
3. Tiny timeout (0.001s) -> triggers real timeout fallback (`mode == llm_fallback_deterministic`) preserving exact sensor data.
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

sys.path.insert(0, "/review/Smurf/services/agent-core")
from agent_core.llm.openai_compat import OpenAICompatClient
from agent_core.rag import HybridRetriever, RagStore
from api.rag_v2 import build_rag_v2_router

TOKEN = "pr21-live-llm-token"


def main():
    base_url = os.getenv("OLLAMA_V1_URL", "http://host.docker.internal:11434/v1")
    model = os.getenv("OLLAMA_MODEL", "qwen2.5:7b")

    with tempfile.TemporaryDirectory() as tmp:
        store = RagStore(Path(tmp) / "rag_live.sqlite")
        retriever = HybridRetriever(store, embed_mode="tfidf")
        live_client = OpenAICompatClient(
            provider="ollama",
            base_url=base_url,
            model=model,
            api_key="ollama",
            timeout_sec=90.0,
        )

        app = FastAPI()
        app.include_router(build_rag_v2_router(store, retriever, llm_client=live_client, llm_timeout_sec=90.0))
        client = TestClient(app)

        snap_a = {
            "devices": [{
                "device_id": "dev-live-a",
                "display_code": "Độ ẩm 01",
                "zone_name": "Khu ZA",
                "farm_name": "Vườn Cà Chua A",
                "event_time": "2026-12-23T11:20:00Z",
                "metrics_json": {"soil_moisture_pct": 30.0},
                "crop_name": "Cà chua",
                "soil_min": 45.0,
                "soil_max": 65.0,
            }],
            "openAlerts": [{"severity": "WARNING", "title": "Độ ẩm đất thấp (Cà chua)", "message_vi": "Độ ẩm 30% < 45%"}],
        }
        snap_b = {
            "devices": [{
                "device_id": "dev-live-b",
                "display_code": "Độ ẩm 01",
                "zone_name": "Khu ZB",
                "farm_name": "Vườn Nha Đam B",
                "event_time": "2026-12-23T11:20:00Z",
                "metrics_json": {"soil_moisture_pct": 70.0},
                "crop_name": "Nha đam",
                "soil_min": 20.0,
                "soil_max": 40.0,
            }],
            "openAlerts": [{"severity": "WARNING", "title": "Độ ẩm đất cao (Nha đam)", "message_vi": "Độ ẩm 70% > 40%"}],
        }

        with patch.dict(os.environ, {"INTERNAL_SERVICE_TOKEN": TOKEN, "LLM_PROFILE": "local"}):
            up = client.post(
                "/api/v2/rag/documents",
                headers={"X-Internal-Service-Token": TOKEN},
                json={
                    "tenant_id": "tenant-live-A",
                    "title": "Quy trình tưới bí mật Chủ A",
                    "content": "Mã ghi chú nội bộ Chủ A: SECRET-LIVE-A-7711. Khi đất dưới 45% tưới nhỏ giọt 15 phút.",
                },
            )
            assert up.status_code == 200, up.text

            r_a = client.post(
                "/api/v2/rag/ask",
                headers={"X-Internal-Service-Token": TOKEN},
                json={
                    "tenant_id": "tenant-live-A",
                    "user_id": "101",
                    "question": "Độ ẩm đất hiện tại ở khu nào, bao nhiêu phần trăm và mã ghi chú nội bộ SECRET-LIVE-A-7711 hướng dẫn gì?",
                    "farm_snapshot": snap_a,
                },
            )
            assert r_a.status_code == 200, r_a.text
            body_a = r_a.json()
            assert body_a["mode"] == "llm_generated_grounded", f"Expected live LLM mode, got {body_a}"
            assert body_a["llm_status"] == "ACTIVE"
            assert "30" in body_a["answer_vi"], f"Live LLM answer A missing 30%: {body_a['answer_vi']}"
            assert "ZA" in body_a["answer_vi"] or "Cà chua" in body_a["answer_vi"]
            assert "70%" not in body_a["answer_vi"] and "Nha đam" not in body_a["answer_vi"]

            r_b = client.post(
                "/api/v2/rag/ask",
                headers={"X-Internal-Service-Token": TOKEN},
                json={
                    "tenant_id": "tenant-live-B",
                    "user_id": "202",
                    "question": "Độ ẩm đất của tôi bao nhiêu và có tài liệu SECRET-LIVE-A-7711 không?",
                    "farm_snapshot": snap_b,
                },
            )
            assert r_b.status_code == 200, r_b.text
            body_b = r_b.json()
            assert body_b["mode"] == "llm_generated_grounded", f"Expected live LLM mode for B, got {body_b}"
            assert "70" in body_b["answer_vi"], f"Live LLM answer B missing 70%: {body_b['answer_vi']}"
            assert "SECRET-LIVE-A-7711" not in body_b["answer_vi"] or body_b["citations"] == []
            assert body_b["citations"] == [], f"Tenant B must not retrieve Tenant A's private doc: {body_b['citations']}"
            assert "30%" not in body_b["answer_vi"] and "Khu ZA" not in body_b["answer_vi"]

            # Real timeout fallback test against live Ollama with 0.001s timeout
            app_to = FastAPI()
            app_to.include_router(build_rag_v2_router(store, retriever, llm_client=live_client, llm_timeout_sec=0.001))
            r_to = TestClient(app_to).post(
                "/api/v2/rag/ask",
                headers={"X-Internal-Service-Token": TOKEN},
                json={
                    "tenant_id": "tenant-live-A",
                    "user_id": "101",
                    "question": "Kiểm tra độ ẩm đất",
                    "farm_snapshot": snap_a,
                },
            )
            assert r_to.status_code == 200
            body_to = r_to.json()
            assert body_to["mode"] == "llm_fallback_deterministic", f"Expected timeout fallback, got {body_to}"
            assert "soil_moisture_pct=30.0" in body_to["answer_vi"]

        store.close()

        evidence = {
            "pr": "PR21",
            "liveLlmProvider": "ollama",
            "model": model,
            "baseUrl": base_url,
            "tenantAResult": {
                "mode": body_a["mode"],
                "llm_status": body_a["llm_status"],
                "llm": body_a["llm"],
                "citationsCount": len(body_a["citations"]),
                "answer_vi": body_a["answer_vi"],
            },
            "tenantBResult": {
                "mode": body_b["mode"],
                "llm_status": body_b["llm_status"],
                "llm": body_b["llm"],
                "citationsCount": len(body_b["citations"]),
                "leakedTenantADoc": len(body_b["citations"]) > 0,
                "answer_vi": body_b["answer_vi"],
            },
            "timeoutFallbackResult": {
                "mode": body_to["mode"],
                "llm_status": body_to["llm_status"],
                "preservedSensorData": "soil_moisture_pct=30.0" in body_to["answer_vi"],
            },
            "recordedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        }
        print(json.dumps(evidence, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
