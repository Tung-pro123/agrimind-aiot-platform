"""PR16 · T17 Tenant-Scoped RAG v2 Tests (LLM-off deterministic, Live Mocked LLM, Timeout Fallback, Revocation & Per-Tenant Rate Limit)."""
from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from agent_core.rag import HybridRetriever, RagStore
from api.rag_v2 import build_rag_v2_router

TOKEN = "test-internal-token"


class _FakeLLMOk:
    def __init__(self, on_call=None):
        self.calls = 0
        self._on_call = on_call

    def chat(self, *, system_prompt, user_prompt, schema, schema_name, temperature=0.1, timeout_sec=None):
        self.calls += 1
        if self._on_call:
            self._on_call()
        return SimpleNamespace(
            ok=True,
            model="qwen2.5-7b-test",
            provider="local",
            duration_ms=42,
            content=json.dumps({
                "answer_vi": "Độ ẩm đất tại Khu A (Độ ẩm 01) đang là 30.0% lúc 2026-12-23T08:00:00Z, thấp hơn ngưỡng Cà chua (45–65%).",
                "cited_sources": ["S1"],
                "confidence": "HIGH",
            }),
            error_message=None,
        )


class _FakeLLMTimeout:
    def chat(self, **kwargs):
        return SimpleNamespace(
            ok=False,
            model="qwen2.5-7b-test",
            provider="local",
            duration_ms=15001,
            content="",
            error_message="ReadTimeout: LLM exceeded 15s",
        )


class RagV2PR16Tests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.store = RagStore(Path(self._tmp.name) / "rag.sqlite")
        self.retriever = HybridRetriever(self.store, embed_mode="tfidf")
        self.snapshot_a = {
            "devices": [{
                "device_id": "dev-A",
                "display_code": "Độ ẩm 01",
                "zone_name": "Khu A",
                "farm_name": "Vườn A",
                "event_time": "2026-12-23T08:00:00Z",
                "metrics_json": {"soil_moisture_pct": 30.0},
                "crop_name": "Cà chua",
                "soil_min": 45.0,
                "soil_max": 65.0,
            }],
            "openAlerts": [{"severity": "WARNING", "title": "Đất khô", "message_vi": "Độ ẩm 30% < 45%"}],
        }

    def tearDown(self):
        self.store.close()
        self._tmp.cleanup()

    def _client(self, **router_kwargs):
        app = FastAPI()
        app.include_router(build_rag_v2_router(self.store, self.retriever, **router_kwargs))
        return TestClient(app)

    def test_1_private_doc_isolation_and_deterministic_llm_off_mode(self):
        with patch.dict(os.environ, {"INTERNAL_SERVICE_TOKEN": TOKEN, "LLM_PROFILE": "disabled"}):
            c = self._client()
            up = c.post(
                "/api/v2/rag/documents",
                headers={"X-Internal-Service-Token": TOKEN},
                json={
                    "tenant_id": "tenant-A",
                    "title": "Sổ tay riêng chủ A",
                    "content": "Mã bí mật tưới riêng của chủ A là SECRET-ALPHA-9988.",
                },
            )
            self.assertEqual(up.status_code, 200)

            # Tenant A sees own private doc and explicit deterministic-off mode
            r_a = c.post(
                "/api/v2/rag/ask",
                headers={"X-Internal-Service-Token": TOKEN},
                json={
                    "tenant_id": "tenant-A",
                    "user_id": "1",
                    "question": "Mã bí mật tưới riêng SECRET-ALPHA-9988 là gì?",
                    "farm_snapshot": self.snapshot_a,
                },
            )
            self.assertEqual(r_a.status_code, 200)
            body_a = r_a.json()
            self.assertEqual(body_a["mode"], "grounded_deterministic_llm_off")
            self.assertEqual(body_a["generation_source"], "deterministic_sensor_and_docs_assembly")
            self.assertEqual(body_a["llm_status"], "DISABLED")
            self.assertIn("SECRET-ALPHA-9988", body_a["answer_vi"])

            # Tenant B NEVER sees Tenant A's secret document
            r_b = c.post(
                "/api/v2/rag/ask",
                headers={"X-Internal-Service-Token": TOKEN},
                json={
                    "tenant_id": "tenant-B",
                    "user_id": "2",
                    "question": "Mã bí mật tưới riêng SECRET-ALPHA-9988 là gì?",
                    "farm_snapshot": {"devices": [], "openAlerts": []},
                },
            )
            self.assertEqual(r_b.status_code, 200)
            self.assertNotIn("SECRET-ALPHA-9988", r_b.json()["answer_vi"])
            self.assertEqual(r_b.json()["citations"], [])

    def test_2_active_llm_path_generates_grounded_response(self):
        fake_llm = _FakeLLMOk()
        with patch.dict(os.environ, {"INTERNAL_SERVICE_TOKEN": TOKEN, "LLM_PROFILE": "local"}):
            c = self._client(llm_client=fake_llm, llm_timeout_sec=5.0)
            r = c.post(
                "/api/v2/rag/ask",
                headers={"X-Internal-Service-Token": TOKEN},
                json={
                    "tenant_id": "tenant-A",
                    "user_id": "1",
                    "question": "Độ ẩm đất Khu A hiện tại ra sao?",
                    "farm_snapshot": self.snapshot_a,
                },
            )
            self.assertEqual(r.status_code, 200)
            body = r.json()
            self.assertEqual(fake_llm.calls, 1)
            self.assertEqual(body["mode"], "llm_generated_grounded")
            self.assertEqual(body["llm_status"], "ACTIVE")
            self.assertEqual(body["llm"]["model"], "qwen2.5-7b-test")
            self.assertIn("30.0%", body["answer_vi"])

    def test_3_llm_timeout_falls_back_cleanly_preserving_sensor_evidence(self):
        with patch.dict(os.environ, {"INTERNAL_SERVICE_TOKEN": TOKEN, "LLM_PROFILE": "local"}):
            c = self._client(llm_client=_FakeLLMTimeout(), llm_timeout_sec=1.0)
            r = c.post(
                "/api/v2/rag/ask",
                headers={"X-Internal-Service-Token": TOKEN},
                json={
                    "tenant_id": "tenant-A",
                    "user_id": "1",
                    "question": "Kiểm tra độ ẩm đất Khu A",
                    "farm_snapshot": self.snapshot_a,
                },
            )
            self.assertEqual(r.status_code, 200)
            body = r.json()
            self.assertEqual(body["mode"], "llm_fallback_deterministic")
            self.assertEqual(body["llm_status"], "TIMEOUT_OR_ERROR_FALLBACK")
            self.assertIn("ReadTimeout", body["llm"]["error"])
            self.assertIn("soil_moisture_pct=30.0", body["answer_vi"])

    def test_4_mid_flight_permission_revocation_returns_403(self):
        revoked = {"flag": False}

        def revoke_during_llm():
            revoked["flag"] = True

        with patch.dict(os.environ, {"INTERNAL_SERVICE_TOKEN": TOKEN, "LLM_PROFILE": "local"}):
            c = self._client(
                llm_client=_FakeLLMOk(on_call=revoke_during_llm),
                permission_checker=lambda _t, _u, _pv: not revoked["flag"],
            )
            r = c.post(
                "/api/v2/rag/ask",
                headers={"X-Internal-Service-Token": TOKEN},
                json={
                    "tenant_id": "tenant-A",
                    "user_id": "1",
                    "perm_version": 1,
                    "question": "Độ ẩm đất Khu A?",
                    "farm_snapshot": self.snapshot_a,
                },
            )
            self.assertEqual(r.status_code, 403)

    def test_5_per_tenant_rate_limit_isolates_noisy_tenant_from_others(self):
        with patch.dict(os.environ, {"INTERNAL_SERVICE_TOKEN": TOKEN, "LLM_PROFILE": "disabled"}):
            c = self._client(max_per_minute=2, max_concurrent=1)
            for _ in range(2):
                ok = c.post(
                    "/api/v2/rag/ask",
                    headers={"X-Internal-Service-Token": TOKEN},
                    json={"tenant_id": "tenant-A", "user_id": "1", "question": "Hỏi lần đầu"},
                )
                self.assertEqual(ok.status_code, 200)
            # 3rd request from Tenant A hits 429
            throttled = c.post(
                "/api/v2/rag/ask",
                headers={"X-Internal-Service-Token": TOKEN},
                json={"tenant_id": "tenant-A", "user_id": "1", "question": "Hỏi vượt quota"},
            )
            self.assertEqual(throttled.status_code, 429)
            # Meanwhile Tenant B is completely unaffected!
            ok_b = c.post(
                "/api/v2/rag/ask",
                headers={"X-Internal-Service-Token": TOKEN},
                json={"tenant_id": "tenant-B", "user_id": "2", "question": "Hỏi từ chủ B"},
            )
            self.assertEqual(ok_b.status_code, 200)

    def test_6_pr37_ambiguous_multi_zone_missing_profile_and_stale_data(self):
        """PR37: Ambiguous 'khu này' asks clarification across 2 zones, includes units, handles missing profile & 1-hour stale data."""
        snapshot_two_zones = {
            "devices": [
                {
                    "device_id": "dev-A1",
                    "zone_id": "z-a1",
                    "display_code": "Độ ẩm 01",
                    "zone_name": "Khu A",
                    "farm_name": "Vườn A",
                    "event_time": "2026-12-24T08:00:00Z",
                    "age_sec": 5,
                    "is_stale": False,
                    "metrics_json": {"soil_moisture_pct": 30.0},
                    "crop_name": "Cà chua",
                    "soil_min": 45.0,
                    "soil_max": 65.0,
                },
                {
                    "device_id": "dev-A2",
                    "zone_id": "z-a2",
                    "display_code": "Độ ẩm 02",
                    "zone_name": "Khu A2",
                    "farm_name": "Vườn A",
                    "event_time": "2026-12-24T08:00:00Z",
                    "age_sec": 5,
                    "is_stale": False,
                    "metrics_json": {"soil_moisture_pct": 30.0},
                    "crop_name": "Nha đam",
                    "soil_min": 20.0,
                    "soil_max": 40.0,
                },
            ],
            "openAlerts": [],
        }
        with patch.dict(os.environ, {"INTERNAL_SERVICE_TOKEN": TOKEN, "LLM_PROFILE": "disabled"}):
            c = self._client()
            # 1. Ambiguous question "Vì sao khu này cần kiểm tra?" must ask clarification
            r_amb = c.post(
                "/api/v2/rag/ask",
                headers={"X-Internal-Service-Token": TOKEN},
                json={
                    "tenant_id": "tenant-A",
                    "user_id": "1",
                    "question": "Vì sao khu này cần kiểm tra?",
                    "farm_snapshot": snapshot_two_zones,
                },
            )
            self.assertEqual(r_amb.status_code, 200)
            b_amb = r_amb.json()
            self.assertTrue(b_amb["needs_zone_clarification"])
            self.assertEqual(b_amb["ambiguous_zones"], ["Khu A", "Khu A2"])
            self.assertFalse(b_amb["auto_irrigation_triggered"])
            self.assertIn("Cần làm rõ khu trồng", b_amb["answer_vi"])
            self.assertIn("Độ ẩm đất 30.0%", b_amb["answer_vi"])
            self.assertIn("45.0–65.0%", b_amb["answer_vi"])
            self.assertIn("20.0–40.0%", b_amb["answer_vi"])

            # 2. Specific question naming "Khu A2" must NOT trigger ambiguity
            r_spec = c.post(
                "/api/v2/rag/ask",
                headers={"X-Internal-Service-Token": TOKEN},
                json={
                    "tenant_id": "tenant-A",
                    "user_id": "1",
                    "question": "Vì sao Khu A2 có độ ẩm 30% vẫn ổn?",
                    "farm_snapshot": snapshot_two_zones,
                },
            )
            self.assertEqual(r_spec.status_code, 200)
            self.assertFalse(r_spec.json()["needs_zone_clarification"])

            # 3. Missing crop profile + 1-hour stale reading preserves sensor value & states limitations
            snap_edge = {
                "devices": [{
                    "device_id": "dev-edge",
                    "zone_id": "z-edge",
                    "display_code": "Độ ẩm 01",
                    "zone_name": "Khu Mới",
                    "farm_name": "Vườn A",
                    "event_time": "2026-12-24T07:00:00Z",
                    "age_sec": 3600,
                    "is_stale": True,
                    "metrics_json": {"soil_moisture_pct": 30.0},
                    "crop_name": None,
                    "soil_min": None,
                    "soil_max": None,
                }],
                "openAlerts": [],
            }
            r_edge = c.post(
                "/api/v2/rag/ask",
                headers={"X-Internal-Service-Token": TOKEN},
                json={
                    "tenant_id": "tenant-A",
                    "user_id": "1",
                    "question": "Đánh giá độ ẩm đất Khu Mới giúp tôi",
                    "farm_snapshot": snap_edge,
                },
            )
            self.assertEqual(r_edge.status_code, 200)
            ans_edge = r_edge.json()["answer_vi"]
            self.assertIn("Độ ẩm đất 30.0%", ans_edge)
            self.assertIn("Chưa có hồ sơ cây trồng", ans_edge)
            self.assertIn("DỮ LIỆU CŨ", ans_edge)

    def test_7_pr38_strict_zone_scoping_matrix(self):
        """PR38 (GS06): Strict zone scoping across A=17%/A2=30%, A=30%/A2=30%, A20 unknown, conflict, duplicate farm zone, empty zone, private doc filter, compare."""
        class _RecordingLLM:
            def __init__(self, reply: str):
                self.reply = reply
                self.prompts: list[str] = []

            def chat(self, *, system_prompt, user_prompt, **kwargs):
                self.prompts.append(user_prompt)
                return SimpleNamespace(
                    ok=True,
                    model="qwen2.5-7b-test",
                    provider="local",
                    duration_ms=25,
                    content=json.dumps({
                        "answer_vi": self.reply,
                        "cited_sources": [],
                        "confidence": "HIGH",
                    }),
                    error_message=None,
                )

        snap_diff = {
            "zones": [
                {"zone_id": "z-a1", "zone_name": "Khu A", "farm_id": "f1", "farm_name": "Vườn Bắc", "crop_name": "Cà chua", "soil_min": 45.0, "soil_max": 65.0},
                {"zone_id": "z-a2", "zone_name": "Khu A2", "farm_id": "f1", "farm_name": "Vườn Bắc", "crop_name": "Nha đam", "soil_min": 20.0, "soil_max": 40.0},
                {"zone_id": "z-empty", "zone_name": "Khu Trống", "farm_id": "f1", "farm_name": "Vườn Bắc", "crop_name": None, "soil_min": None, "soil_max": None},
                {"zone_id": "z-dup-1", "zone_name": "Khu Chung", "farm_id": "f1", "farm_name": "Vườn Bắc", "crop_name": "Cà chua", "soil_min": 45.0, "soil_max": 65.0},
                {"zone_id": "z-dup-2", "zone_name": "Khu Chung", "farm_id": "f2", "farm_name": "Vườn Nam", "crop_name": "Nha đam", "soil_min": 20.0, "soil_max": 40.0},
            ],
            "devices": [
                {
                    "device_id": "dev-a1",
                    "zone_id": "z-a1",
                    "farm_id": "f1",
                    "display_code": "Độ ẩm A1",
                    "zone_name": "Khu A",
                    "farm_name": "Vườn Bắc",
                    "event_time": "2026-12-24T08:00:00Z",
                    "age_sec": 4,
                    "is_stale": False,
                    "metrics_json": {"soil_moisture_pct": 17.0},
                    "crop_name": "Cà chua",
                    "soil_min": 45.0,
                    "soil_max": 65.0,
                },
                {
                    "device_id": "dev-a2",
                    "zone_id": "z-a2",
                    "farm_id": "f1",
                    "display_code": "Độ ẩm A2",
                    "zone_name": "Khu A2",
                    "farm_name": "Vườn Bắc",
                    "event_time": "2026-12-24T08:00:00Z",
                    "age_sec": 4,
                    "is_stale": False,
                    "metrics_json": {"soil_moisture_pct": 30.0},
                    "crop_name": "Nha đam",
                    "soil_min": 20.0,
                    "soil_max": 40.0,
                },
                {
                    "device_id": "dev-nam",
                    "zone_id": "z-dup-2",
                    "farm_id": "f2",
                    "display_code": "Độ ẩm Nam",
                    "zone_name": "Khu Chung",
                    "farm_name": "Vườn Nam",
                    "event_time": "2026-12-24T08:00:00Z",
                    "age_sec": 4,
                    "is_stale": False,
                    "metrics_json": {"soil_moisture_pct": 28.0},
                    "crop_name": "Nha đam",
                    "soil_min": 20.0,
                    "soil_max": 40.0,
                },
            ],
            "openAlerts": [
                {
                    "alert_id": "al-1",
                    "zone_id": "z-a1",
                    "device_id": "dev-a1",
                    "zone_name": "Khu A",
                    "severity": "WARNING",
                    "title": "DRY_ONLY_Z1",
                    "message_vi": "Độ ẩm đất Khu A 17% thấp hơn ngưỡng 45% của Cà chua",
                },
            ],
        }

        with patch.dict(os.environ, {"INTERNAL_SERVICE_TOKEN": TOKEN, "LLM_PROFILE": "local"}):
            rec = _RecordingLLM("Tại Khu A2 (Độ ẩm A2), độ ẩm đất là 30.0% lúc 2026-12-24T08:00:00Z, trong khoảng 20–40% của Nha đam.")
            c = self._client(llm_client=rec)

            # Upload zone-specific private docs AND public guides for conflicting crops
            self.store.upsert_document(
                doc_id="guide:tomato-public",
                title="Cẩm nang chăm sóc Cà chua",
                content="Cà chua cần độ ẩm đất 45–65%, nếu xuống 30% cần kiểm tra tưới ngay.",
                source_type="GUIDE",
                crop_tags=["Cà chua"],
                owner_tenant_id=None,
            )
            self.store.upsert_document(
                doc_id="guide:aloe-public",
                title="Cẩm nang chăm sóc Nha đam",
                content="Nha đam chịu hạn, độ ẩm đất phù hợp 20–40%, độ ẩm 30% là ổn định.",
                source_type="GUIDE",
                crop_tags=["Nha đam"],
                owner_tenant_id=None,
            )
            c.post(
                "/api/v2/rag/documents",
                headers={"X-Internal-Service-Token": TOKEN},
                json={
                    "tenant_id": "tenant-A",
                    "title": "Nhật ký Khu A",
                    "content": "Khu A trồng Cà chua, lưu ý độ ẩm đất khô SECRET-ZONE-A-ONLY.",
                },
            )
            c.post(
                "/api/v2/rag/documents",
                headers={"X-Internal-Service-Token": TOKEN},
                json={
                    "tenant_id": "tenant-A",
                    "title": "Nhật ký Khu A2",
                    "content": "Khu A2 trồng Nha đam, chịu hạn tốt SECRET-ZONE-A2-ONLY.",
                },
            )

            # 1) Uppercase + extra spaces "KHU   A2" with A=17% / A2=30% -> excludes A, Cà chua, DRY_ONLY_Z1 & Khu A private doc!
            r_a2 = c.post(
                "/api/v2/rag/ask",
                headers={"X-Internal-Service-Token": TOKEN},
                json={
                    "tenant_id": "tenant-A",
                    "user_id": "1",
                    "question": "Độ ẩm   KHU   A2 thế nào? Có lưu ý nhật ký nào không?",
                    "farm_snapshot": snap_diff,
                },
            )
            self.assertEqual(r_a2.status_code, 200)
            b_a2 = r_a2.json()
            self.assertEqual(b_a2["zone_scope_status"], "SINGLE_ZONE")
            self.assertEqual(b_a2["resolved_zone_ids"], ["z-a2"])
            self.assertEqual([d["zone_id"] for d in b_a2["evidence"]["devices"]], ["z-a2"])
            self.assertEqual(b_a2["evidence"]["open_alerts_count"], 0)
            self.assertEqual(len(rec.prompts), 1)
            self.assertNotIn("Cà chua", rec.prompts[0])
            self.assertNotIn("DRY_ONLY_Z1", rec.prompts[0])
            self.assertNotIn("SECRET-ZONE-A-ONLY", rec.prompts[0])
            self.assertNotIn("17.0", rec.prompts[0])

            # 2) Unknown zone "Khu A20" & hyphenated "Khu A-2" MUST NOT prefix-match Khu A / A2 or call LLM!
            for q_unk in ("Còn Khu A20?", "Còn Khu A-2?"):
                r_unk = c.post(
                    "/api/v2/rag/ask",
                    headers={"X-Internal-Service-Token": TOKEN},
                    json={"tenant_id": "tenant-A", "user_id": "1", "question": q_unk, "farm_snapshot": snap_diff},
                )
                self.assertEqual(r_unk.status_code, 200)
                b_unk = r_unk.json()
                self.assertEqual(b_unk["zone_scope_status"], "UNKNOWN_ZONE")
                self.assertTrue(b_unk["needs_zone_clarification"])
                self.assertEqual(b_unk["evidence"]["devices"], [])
                self.assertIn("Không tìm thấy", b_unk["answer_vi"])
            self.assertEqual(len(rec.prompts), 1)

            # 3) Conflict: UI zone_id=z-a1 (Khu A) vs text mentioning Khu A2 -> ZONE_CONFLICT!
            r_conf = c.post(
                "/api/v2/rag/ask",
                headers={"X-Internal-Service-Token": TOKEN},
                json={
                    "tenant_id": "tenant-A",
                    "user_id": "1",
                    "zone_id": "z-a1",
                    "question": "Độ ẩm Khu A2 thế nào?",
                    "farm_snapshot": snap_diff,
                },
            )
            self.assertEqual(r_conf.status_code, 200)
            b_conf = r_conf.json()
            self.assertEqual(b_conf["zone_scope_status"], "ZONE_CONFLICT")
            self.assertTrue(b_conf["needs_zone_clarification"])
            self.assertEqual(b_conf["evidence"]["devices"], [])
            self.assertEqual(len(rec.prompts), 1)

            # 4) Duplicate zone name across 2 farms -> asks clarification unless farm is named!
            r_dup = c.post(
                "/api/v2/rag/ask",
                headers={"X-Internal-Service-Token": TOKEN},
                json={
                    "tenant_id": "tenant-A",
                    "user_id": "1",
                    "question": "Độ ẩm Khu Chung thế nào?",
                    "farm_snapshot": snap_diff,
                },
            )
            self.assertEqual(r_dup.status_code, 200)
            b_dup = r_dup.json()
            self.assertEqual(b_dup["zone_scope_status"], "AMBIGUOUS_DUPLICATE_ZONE_NAME")
            self.assertTrue(b_dup["needs_zone_clarification"])
            self.assertIn("Vườn Bắc", b_dup["answer_vi"])
            self.assertIn("Vườn Nam", b_dup["answer_vi"])

            r_dup_ok = c.post(
                "/api/v2/rag/ask",
                headers={"X-Internal-Service-Token": TOKEN},
                json={
                    "tenant_id": "tenant-A",
                    "user_id": "1",
                    "fast_only": True,
                    "question": "Độ ẩm Khu Chung ở Vườn Nam thế nào?",
                    "farm_snapshot": snap_diff,
                },
            )
            self.assertEqual(r_dup_ok.status_code, 200)
            self.assertEqual(r_dup_ok.json()["resolved_zone_ids"], ["z-dup-2"])

            # 5) Empty zone (0 devices) -> reports missing device cleanly without leaking other zones!
            r_empty = c.post(
                "/api/v2/rag/ask",
                headers={"X-Internal-Service-Token": TOKEN},
                json={
                    "tenant_id": "tenant-A",
                    "user_id": "1",
                    "fast_only": True,
                    "question": "Độ ẩm Khu Trống thế nào?",
                    "farm_snapshot": snap_diff,
                },
            )
            self.assertEqual(r_empty.status_code, 200)
            b_empty = r_empty.json()
            self.assertEqual(b_empty["zone_scope_status"], "SINGLE_ZONE")
            self.assertEqual(b_empty["resolved_zone_ids"], ["z-empty"])
            self.assertEqual(b_empty["evidence"]["devices"], [])
            self.assertIn("chưa có thiết bị", b_empty["answer_vi"].lower())
            self.assertNotIn("Cà chua", b_empty["answer_vi"])
            self.assertNotIn("DRY_ONLY_Z1", b_empty["answer_vi"])

            # 6) Explicit comparison keeps both zones separate with individual thresholds & zone-tagged alerts
            r_cmp = c.post(
                "/api/v2/rag/ask",
                headers={"X-Internal-Service-Token": TOKEN},
                json={
                    "tenant_id": "tenant-A",
                    "user_id": "1",
                    "fast_only": True,
                    "question": "So sánh Khu A với Khu A2",
                    "farm_snapshot": snap_diff,
                },
            )
            self.assertEqual(r_cmp.status_code, 200)
            b_cmp = r_cmp.json()
            self.assertEqual(b_cmp["zone_scope_status"], "MULTI_ZONE_COMPARE")
            self.assertEqual(set(b_cmp["resolved_zone_ids"]), {"z-a1", "z-a2"})
            self.assertIn("17.0%", b_cmp["answer_vi"])
            self.assertIn("30.0%", b_cmp["answer_vi"])
            self.assertIn("45.0–65.0%", b_cmp["answer_vi"])
            self.assertIn("20.0–40.0%", b_cmp["answer_vi"])
            self.assertIn("[Khu A · WARNING", b_cmp["answer_vi"])

            # 7) Old case: 30% at BOTH A and A2 -> asking A2 gives IN_RANGE Nha đam (20-40%), no Tomato alert!
            snap_same30 = json.loads(json.dumps(snap_diff))
            snap_same30["devices"][0]["metrics_json"]["soil_moisture_pct"] = 30.0
            r_same30 = c.post(
                "/api/v2/rag/ask",
                headers={"X-Internal-Service-Token": TOKEN},
                json={
                    "tenant_id": "tenant-A",
                    "user_id": "1",
                    "fast_only": True,
                    "question": "Độ ẩm Khu A2 là 30% có ổn không?",
                    "farm_snapshot": snap_same30,
                },
            )
            self.assertEqual(r_same30.status_code, 200)
            b_s30 = r_same30.json()
            self.assertEqual([d["zone_id"] for d in b_s30["evidence"]["devices"]], ["z-a2"])
            self.assertIn("TRONG KHOẢNG ngưỡng Nha đam", b_s30["answer_vi"])
            self.assertNotIn("Cà chua", b_s30["answer_vi"])
            self.assertNotIn("DRY_ONLY_Z1", b_s30["answer_vi"])


if __name__ == "__main__":
    unittest.main()
