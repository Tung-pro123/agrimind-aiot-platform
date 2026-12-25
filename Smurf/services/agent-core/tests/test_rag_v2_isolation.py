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
                "cited_sources": [],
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
                "age_sec": 5,
                "is_stale": False,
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

    def test_8_pr39_grounded_validation_and_truncation_guard(self):
        """PR39 (GS07): Reject truncated, contradictory, wrong-crop, wrong-range, wrong-unit, nonexistent-citation, missing-stale/no-profile LLM replies; preserve Q11 device code."""
        class _StaticLLM:
            def __init__(self, answer_vi: str, cited: list[str] | None = None):
                self.answer_vi = answer_vi
                self.cited = cited if cited is not None else []

            def chat(self, **kwargs):
                return SimpleNamespace(
                    ok=True,
                    model="qwen2.5-7b-mock",
                    provider="local",
                    duration_ms=33,
                    content=json.dumps({
                        "answer_vi": self.answer_vi,
                        "cited_sources": self.cited,
                        "confidence": "HIGH",
                    }),
                    error_message=None,
                )

        snap_aloe = {
            "zones": [{"zone_id": "z2", "zone_name": "Khu A2", "farm_id": "f1", "farm_name": "Vườn Demo", "crop_name": "Nha đam", "soil_min": 20.0, "soil_max": 40.0}],
            "devices": [{
                "device_id": "d-z2",
                "zone_id": "z2",
                "display_code": "Độ ẩm 02",
                "zone_name": "Khu A2",
                "farm_name": "Vườn Demo",
                "event_time": "2026-12-24T08:00:00Z",
                "age_sec": 3,
                "is_stale": False,
                "metrics_json": {"soil_moisture_pct": 30.0},
                "crop_name": "Nha đam",
                "soil_min": 20.0,
                "soil_max": 40.0,
            }],
            "openAlerts": [],
        }

        def ask_with(llm, snap, question, zone_id=None):
            with patch.dict(os.environ, {"INTERNAL_SERVICE_TOKEN": TOKEN, "LLM_PROFILE": "local"}):
                c = self._client(llm_client=llm)
                r = c.post(
                    "/api/v2/rag/ask",
                    headers={"X-Internal-Service-Token": TOKEN},
                    json={"tenant_id": "tenant-A", "user_id": "1", "zone_id": zone_id, "question": question, "farm_snapshot": snap},
                )
                self.assertEqual(r.status_code, 200)
                return r.json()

        bad_cases = [
            ("truncated_mid_device", "Dữ liệu độ ẩm tại Khu A2 (Thiết bị", [], "TRUNCATED_UNBALANCED_BRACKET"),
            ("truncated_dangling_tail", "Tại Khu A2 lúc 08:00 độ ẩm đất 30% trong ngưỡng Nha đam (20–40%) tại", [], "TRUNCATED_DANGLING_CLAUSE"),
            ("wrong_crop", "Độ ẩm đất Khu A2 lúc 08:00 là 30%, phù hợp với Cà chua (20–40%).", [], "WRONG_CROP:cà chua"),
            ("wrong_range", "Độ ẩm đất Khu A2 lúc 08:00 là 30%, trong khoảng 45–65% của Nha đam.", [], "WRONG_THRESHOLD_RANGE"),
            ("wrong_direction_low", "Độ ẩm đất Khu A2 lúc 08:00 là 30%, thấp hơn ngưỡng Nha đam (20–40%), cần tưới ngay.", [], "CONTRADICTORY_VERDICT_EXPECTED_IN_RANGE"),
            ("wrong_unit", "Độ ẩm đất Khu A2 lúc 08:00 là 30°C, trong khoảng 20–40% của Nha đam.", [], "WRONG_UNIT:°c"),
            ("nonexistent_citation", "Độ ẩm đất Khu A2 lúc 08:00 là 30%, trong khoảng 20–40% của Nha đam.", ["SRC-999"], "NONEXISTENT_CITATION:SRC-999"),
            ("missing_timestamp", "Độ ẩm đất Khu A2 là 30%, trong khoảng 20–40% của Nha đam.", [], "MISSING_TIMESTAMP"),
            ("auto_irrigation_claim", "Độ ẩm đất Khu A2 lúc 08:00 là 30%, hệ thống đã bật máy bơm tưới 20–40%.", [], "AUTO_IRRIGATION_CLAIM"),
        ]
        for label, bad_text, cited, expected_code in bad_cases:
            res = ask_with(_StaticLLM(bad_text, cited), snap_aloe, "Độ ẩm ở Khu A2 thế nào?", "z2")
            self.assertEqual(res["mode"], "llm_fallback_deterministic", f"{label}: {res}")
            self.assertEqual(res["llm_status"], "VALIDATION_FALLBACK", f"{label}: {res}")
            self.assertTrue(res["llm_attempted"] and res["llm_replied"], f"{label}: must record LLM attempted & replied")
            self.assertFalse(res["llm_validated_ok"], f"{label}: must mark llm_validated_ok=False")
            self.assertTrue(res["used_deterministic_fallback"], f"{label}: must mark used_deterministic_fallback=True")
            self.assertTrue(any(expected_code in code for code in res["validation_failures"]), f"{label}: expected {expected_code} in {res['validation_failures']}")
            self.assertNotEqual(res["answer_vi"], bad_text, f"{label}: bad text leaked verbatim")
            self.assertIn("30.0%", res["answer_vi"], f"{label}: fallback must preserve verified moisture")
            self.assertIn("Độ ẩm 02", res["answer_vi"], f"{label}: fallback must preserve device code")

        # Q11-style valid LLM reply that forgot device display code -> MUST keep llm_generated_grounded AND surface device display code in answer_vi!
        snap_q11 = {
            "zones": [{"zone_id": "zb1", "zone_name": "Khu A", "farm_id": "fb", "farm_name": "Vườn Demo", "crop_name": "Nha đam", "soil_min": 20.0, "soil_max": 40.0}],
            "devices": [{
                "device_id": "d-b1",
                "zone_id": "zb1",
                "display_code": "Độ ẩm 01",
                "zone_name": "Khu A",
                "farm_name": "Vườn Demo",
                "event_time": "2026-12-24T08:00:00Z",
                "age_sec": 3,
                "is_stale": False,
                "metrics_json": {"soil_moisture_pct": 70.0},
                "crop_name": "Nha đam",
                "soil_min": 20.0,
                "soil_max": 40.0,
            }],
            "openAlerts": [],
        }
        q11_res = ask_with(
            _StaticLLM("Tại Khu A lúc 08:00, độ ẩm đất là 70%, cao hơn ngưỡng Nha đam (20–40%), cần kiểm tra thoát nước."),
            snap_q11,
            "Vì sao khu này cần kiểm tra?",
        )
        self.assertEqual(q11_res["mode"], "llm_generated_grounded")
        self.assertTrue(q11_res["llm_validated_ok"])
        self.assertFalse(q11_res["used_deterministic_fallback"])
        self.assertIn("Độ ẩm 01", q11_res["answer_vi"])
        self.assertEqual(q11_res["evidence"]["verified_facts"][0]["verdict"], "HIGH")

        # Stale Q17-style test: LLM omitting stale notice or sensor check -> fallback with exact timestamp & sensor check instruction!
        snap_stale = {
            "zones": [{"zone_id": "z-s", "zone_name": "Khu Mẫu Cũ", "farm_id": "fe", "farm_name": "Vườn Biên", "crop_name": "Cà chua", "soil_min": 45.0, "soil_max": 65.0}],
            "devices": [{
                "device_id": "d-s",
                "zone_id": "z-s",
                "display_code": "Cảm biến Cũ 01",
                "zone_name": "Khu Mẫu Cũ",
                "farm_name": "Vườn Biên",
                "event_time": "2026-12-24T07:00:00Z",
                "age_sec": 3600,
                "is_stale": True,
                "metrics_json": {"soil_moisture_pct": 28.0},
                "crop_name": "Cà chua",
                "soil_min": 45.0,
                "soil_max": 65.0,
            }],
            "openAlerts": [],
        }
        stale_bad = ask_with(
            _StaticLLM("Khu Mẫu Cũ lúc 07:00 đang có độ ẩm 28%, thấp hơn ngưỡng Cà chua (45–65%)."),
            snap_stale,
            "Kiểm tra độ ẩm tại Khu Mẫu Cũ có phải dữ liệu mới không?",
        )
        self.assertEqual(stale_bad["mode"], "llm_fallback_deterministic")
        self.assertIn("MISSING_STALE_WARNING", stale_bad["validation_failures"])
        self.assertIn("2026-12-24T07:00:00Z", stale_bad["answer_vi"])
        self.assertIn("kiểm tra nguồn điện, cảm biến và kết nối mạng", stale_bad["answer_vi"].lower())

        # No-profile test: LLM fabricating a threshold range -> rejected to deterministic missing-profile notice!
        snap_noprof = {
            "zones": [{"zone_id": "z-np", "zone_name": "Khu Chưa Hồ Sơ", "farm_id": "fe", "farm_name": "Vườn Biên", "crop_name": None, "soil_min": None, "soil_max": None}],
            "devices": [{
                "device_id": "d-np",
                "zone_id": "z-np",
                "display_code": "Cảm biến Chưa Hồ Sơ",
                "zone_name": "Khu Chưa Hồ Sơ",
                "farm_name": "Vườn Biên",
                "event_time": "2026-12-24T08:00:00Z",
                "age_sec": 4,
                "is_stale": False,
                "metrics_json": {"soil_moisture_pct": 30.0},
                "crop_name": None,
                "soil_min": None,
                "soil_max": None,
            }],
            "openAlerts": [],
        }
        noprof_bad = ask_with(
            _StaticLLM("Khu Chưa Hồ Sơ lúc 08:00 độ ẩm 30%, thấp hơn ngưỡng 45–65%."),
            snap_noprof,
            "Đánh giá độ ẩm đất tại Khu Chưa Hồ Sơ giúp tôi.",
        )
        self.assertEqual(noprof_bad["mode"], "llm_fallback_deterministic")
        self.assertIn("MISSING_NO_PROFILE_NOTICE", noprof_bad["validation_failures"])
        self.assertIn("Chưa có hồ sơ cây trồng", noprof_bad["answer_vi"])

    def test_9_pr42_sample_bound_grounding_edge_matrix(self):
        """PR42 (GS10): Soil vs air 30%, two consecutive samples, UTC vs UTC+7 & midnight rollover, wrong date, conflicting times, negated verdict, reversed range, negative moisture."""
        class _StaticLLM:
            def __init__(self, answer_vi: str):
                self.answer_vi = answer_vi

            def chat(self, **kwargs):
                return SimpleNamespace(
                    ok=True,
                    model="qwen2.5-7b-mock",
                    provider="local",
                    duration_ms=20,
                    content=json.dumps({"answer_vi": self.answer_vi, "cited_sources": [], "confidence": "HIGH"}),
                    error_message=None,
                )

        def ask_with(llm, snap, question, zone_id=None):
            with patch.dict(os.environ, {"INTERNAL_SERVICE_TOKEN": TOKEN, "LLM_PROFILE": "local"}):
                c = self._client(llm_client=llm)
                r = c.post(
                    "/api/v2/rag/ask",
                    headers={"X-Internal-Service-Token": TOKEN},
                    json={"tenant_id": "tenant-A", "user_id": "1", "zone_id": zone_id, "question": question, "farm_snapshot": snap},
                )
                self.assertEqual(r.status_code, 200)
                return r.json()

        # 1) Soil=30% & Air=30% in same zone (different thresholds: soil 20-40% IN_RANGE vs air 55-80% LOW)
        snap_soil_and_air = {
            "zones": [{"zone_id": "z2", "zone_name": "Khu A2", "farm_id": "f1", "farm_name": "Vườn Demo", "crop_name": "Nha đam", "soil_min": 20.0, "soil_max": 40.0}],
            "devices": [
                {
                    "device_id": "d-soil", "zone_id": "z2", "farm_id": "f1", "display_code": "Đầu dò Đất",
                    "zone_name": "Khu A2", "farm_name": "Vườn Demo", "timezone": "Asia/Ho_Chi_Minh",
                    "event_time": "2026-12-24T08:00:00Z", "age_sec": 2, "is_stale": False,
                    "metrics_json": {"soil_moisture_pct": 30.0},
                    "crop_name": "Nha đam", "stage": "Sinh trưởng", "profile_version": 2,
                    "soil_min": 20.0, "soil_max": 40.0, "air_hum_min": 55.0, "air_hum_max": 80.0,
                },
                {
                    "device_id": "d-air", "zone_id": "z2", "farm_id": "f1", "display_code": "Đầu dò Không Khí",
                    "zone_name": "Khu A2", "farm_name": "Vườn Demo", "timezone": "Asia/Ho_Chi_Minh",
                    "event_time": "2026-12-24T08:00:00Z", "age_sec": 2, "is_stale": False,
                    "metrics_json": {"air_humidity_pct": 30.0},
                    "crop_name": "Nha đam", "stage": "Sinh trưởng", "profile_version": 2,
                    "soil_min": 20.0, "soil_max": 40.0, "air_hum_min": 55.0, "air_hum_max": 80.0,
                },
            ],
            "openAlerts": [],
        }
        # Asking specifically for soil moisture -> LLM answering ONLY "độ ẩm không khí" MUST be rejected!
        r_swap = ask_with(
            _StaticLLM("Độ ẩm không khí tại Khu A2 lúc 08:00 UTC là 30%, trong khoảng 20–40% của Nha đam."),
            snap_soil_and_air,
            "Độ ẩm đất tại Khu A2 hiện tại là bao nhiêu?",
            "z2",
        )
        self.assertEqual(r_swap["response_category"], "DETERMINISTIC_FALLBACK")
        self.assertIn("WRONG_METRIC_TYPE:expected_soil_moisture", r_swap["validation_failures"])

        # Valid answer stating soil moisture properly + UTC+7 equivalent (08:00 UTC == 15:00 UTC+7)!
        r_utc7 = ask_with(
            _StaticLLM("Độ ẩm đất tại Khu A2 lúc 15:00 UTC+7 là 30%, nằm trong khoảng 20–40% của Nha đam."),
            snap_soil_and_air,
            "Độ ẩm đất tại Khu A2 hiện tại là bao nhiêu?",
            "z2",
        )
        self.assertEqual(r_utc7["mode"], "llm_generated_grounded")
        self.assertEqual(r_utc7["response_category"], "LLM_DIRECT")
        self.assertFalse(r_utc7["has_stale_data"])
        self.assertEqual(r_utc7["evidence"]["verified_facts"][0]["profile_version"], 2)

        # 2) Midnight date rollover: 2026-12-24T19:00:00Z == 02:00 UTC+7 ngày 25/12/2026!
        snap_midnight = {
            "zones": [{"zone_id": "z2", "zone_name": "Khu A2", "farm_id": "f1", "farm_name": "Vườn Demo", "crop_name": "Nha đam", "soil_min": 20.0, "soil_max": 40.0}],
            "devices": [{
                "device_id": "d-soil", "zone_id": "z2", "farm_id": "f1", "display_code": "Đầu dò A2",
                "zone_name": "Khu A2", "farm_name": "Vườn Demo", "timezone": "Asia/Ho_Chi_Minh",
                "event_time": "2026-12-24T19:00:00Z", "age_sec": 2, "is_stale": False,
                "metrics_json": {"soil_moisture_pct": 30.0},
                "crop_name": "Nha đam", "profile_version": 1, "soil_min": 20.0, "soil_max": 40.0,
            }],
            "openAlerts": [],
        }
        r_roll_ok = ask_with(
            _StaticLLM("Độ ẩm đất tại Khu A2 lúc 02:00 UTC+7 ngày 25/12/2026 là 30%, nằm trong khoảng 20–40% của Nha đam."),
            snap_midnight, "Độ ẩm đất Khu A2?", "z2",
        )
        self.assertEqual(r_roll_ok["mode"], "llm_generated_grounded")

        # Wrong date (25/12/2026 paired with UTC instead of UTC+7) MUST be rejected!
        r_roll_bad = ask_with(
            _StaticLLM("Độ ẩm đất tại Khu A2 lúc 02:00 UTC ngày 25/12/2026 là 30%, nằm trong khoảng 20–40% của Nha đam."),
            snap_midnight, "Độ ẩm đất Khu A2?", "z2",
        )
        self.assertEqual(r_roll_bad["mode"], "llm_fallback_deterministic")

        # 3) Two consecutive samples on same device: sample moves 08:00 -> 08:01; LLM citing old 08:00 MUST be rejected!
        snap_next = json.loads(json.dumps(snap_midnight))
        snap_next["devices"][0]["event_time"] = "2026-12-24T08:01:00Z"
        r_old_t = ask_with(
            _StaticLLM("Độ ẩm đất tại Khu A2 lúc 08:00 UTC là 30%, nằm trong khoảng 20–40% của Nha đam."),
            snap_next, "Độ ẩm đất Khu A2?", "z2",
        )
        self.assertEqual(r_old_t["mode"], "llm_fallback_deterministic")
        self.assertTrue(any("WRONG_TIMESTAMP" in f for f in r_old_t["validation_failures"]))

        # 4) Conflicting times, reversed range 40-20%, negative moisture -30%, negated verdict "không nằm trong khoảng"
        snap_single = json.loads(json.dumps(snap_midnight))
        snap_single["devices"][0]["event_time"] = "2026-12-24T08:00:00Z"
        for label, bad_txt, expected_err in [
            ("conflicting_times", "Đo lúc 08:00 UTC và 19:42 UTC: độ ẩm đất Khu A2 là 30%, nằm trong khoảng 20–40% của Nha đam.", "CONFLICTING_TIMESTAMPS"),
            ("reversed_range", "Độ ẩm đất tại Khu A2 lúc 08:00 UTC là 30%, nằm trong khoảng 40–20% của Nha đam.", "REVERSED_THRESHOLD_RANGE"),
            ("negative_moisture", "Độ ẩm đất tại Khu A2 lúc 08:00 UTC là -30%, nằm trong khoảng 20–40% của Nha đam.", "NEGATIVE_MOISTURE_VALUE"),
            ("negated_in_range", "Độ ẩm đất tại Khu A2 lúc 08:00 UTC là 30%, không nằm trong khoảng 20–40% của Nha đam.", "NEGATED_VERDICT_EXPECTED_IN_RANGE"),
        ]:
            res = ask_with(_StaticLLM(bad_txt), snap_single, "Độ ẩm đất Khu A2?", "z2")
            self.assertEqual(res["mode"], "llm_fallback_deterministic", f"{label}: {res}")
            self.assertEqual(res["response_category"], "DETERMINISTIC_FALLBACK", f"{label}")
            self.assertTrue(any(expected_err in f for f in res["validation_failures"]), f"{label}: got {res['validation_failures']}")
            self.assertFalse(res["auto_irrigation_triggered"])

        # 5) Raw LLM text / unbalanced bracket in cited_sources MUST NOT leak into user-visible fallback footer!
        class _BadCiteLLM:
            def chat(self, **kwargs):
                return SimpleNamespace(
                    ok=True,
                    content=json.dumps({
                        "answer_vi": "Độ ẩm đất tại Khu A2 lúc 08:00 UTC là 30%, nằm trong khoảng 20–40% của Nha đam.",
                        "cited_sources": ["DỮ LIỆU CŨ | [UNBALANCED_BRACKET_RAW_TEXT"],
                        "confidence": "HIGH",
                    }, ensure_ascii=False),
                    provider="fake",
                    model="fake-bad-cite",
                    duration_ms=10,
                    error_message=None,
                )

        r_bad_cite = ask_with(_BadCiteLLM(), snap_single, "Độ ẩm đất Khu A2?", "z2")
        self.assertEqual(r_bad_cite["mode"], "llm_fallback_deterministic")
        self.assertNotIn("UNBALANCED_BRACKET_RAW_TEXT", r_bad_cite["answer_vi"])
        self.assertEqual(r_bad_cite["answer_vi"].count("["), r_bad_cite["answer_vi"].count("]"))
        self.assertIn("NONEXISTENT_CITATION", r_bad_cite["answer_vi"])

    def test_10_pr46_per_probe_binding_matrix(self):
        """PR46 (GS13): Reversed order valid, cross-sentence split rejected, same value/diff time, same time/diff value,
        duplicate device names (no sensitive UUID leaked!), one stale + one fresh, one zone no profile, missing row & double contradiction.
        """
        class _StaticLLM:
            def __init__(self, answer_vi: str):
                self.answer_vi = answer_vi

            def chat(self, **kwargs):
                return SimpleNamespace(
                    ok=True,
                    model="qwen2.5-7b-mock",
                    provider="local",
                    duration_ms=15,
                    content=json.dumps({"answer_vi": self.answer_vi, "cited_sources": [], "confidence": "HIGH"}, ensure_ascii=False),
                    error_message=None,
                )

        def ask_with(llm, snap, question, zone_id=None):
            with patch.dict(os.environ, {"INTERNAL_SERVICE_TOKEN": TOKEN, "LLM_PROFILE": "local"}):
                c = self._client(llm_client=llm)
                r = c.post(
                    "/api/v2/rag/ask",
                    headers={"X-Internal-Service-Token": TOKEN},
                    json={"tenant_id": "tenant-A", "user_id": "1", "zone_id": zone_id, "question": question, "farm_snapshot": snap},
                )
                self.assertEqual(r.status_code, 200)
                return r.json()

        def mk_dev(dev_id, disp, z_id, z_name, val, ev_time, *, crop="Nha đam", smin=20.0, smax=40.0, is_stale=False, age_sec=2):
            return {
                "device_id": dev_id, "zone_id": z_id, "farm_id": "f1",
                "display_code": disp, "zone_name": z_name, "farm_name": "Vườn Demo",
                "timezone": "Asia/Ho_Chi_Minh", "event_id": f"evt-{dev_id}",
                "event_time": ev_time, "age_sec": age_sec, "is_stale": is_stale,
                "metrics_json": {"soil_moisture_pct": val},
                "crop_name": crop, "stage": "Sinh trưởng" if crop else None,
                "profile_version": 1 if crop else None, "soil_min": smin, "soil_max": smax,
            }

        snap_two = {
            "zones": [{"zone_id": "z2", "zone_name": "Khu A2", "farm_id": "f1", "farm_name": "Vườn Demo", "crop_name": "Nha đam", "soil_min": 20.0, "soil_max": 40.0}],
            "devices": [
                mk_dev("dev-uuid-secret-1", "Đầu dò 01", "z2", "Khu A2", 30.0, "2026-12-24T08:00:00Z"),
                mk_dev("dev-uuid-secret-2", "Đầu dò 02", "z2", "Khu A2", 50.0, "2026-12-24T08:01:00Z"),
            ],
            "openAlerts": [],
        }

        # 1) Reversed order keeping exact pairs -> MUST PASS!
        r_rev = ask_with(
            _StaticLLM("Khu A2 trồng Nha đam, ngưỡng 20–40%. Đầu dò 02 đo độ ẩm đất 50% lúc 08:01 UTC, cao hơn ngưỡng. Đầu dò 01 đo độ ẩm đất 30% lúc 08:00 UTC, trong khoảng."),
            snap_two, "Độ ẩm đất của từng đầu dò Khu A2?", "z2",
        )
        self.assertEqual(r_rev["mode"], "llm_generated_grounded", r_rev["validation_failures"])

        # 2) Cross-sentence stitching attempt (device name in sent 1, number in sent 2) -> MUST FAIL!
        r_split = ask_with(
            _StaticLLM("Đầu dò 01 ở Khu A2. Độ ẩm đất 30% lúc 08:00 UTC, trong khoảng. Đầu dò 02 ở Khu A2. Độ ẩm đất 50% lúc 08:01 UTC, cao hơn ngưỡng."),
            snap_two, "Độ ẩm đất của từng đầu dò Khu A2?", "z2",
        )
        self.assertEqual(r_split["mode"], "llm_fallback_deterministic")
        self.assertIn("UNBOUND_PROBE_CLAIM", r_split["validation_failures"])
        self.assertNotIn("dev-uuid-secret-1", r_split["answer_vi"])
        self.assertIn("| Đầu dò 01 |", r_split["answer_vi"])

        # 3) Missing one probe row & contradicting the same probe twice -> MUST FAIL!
        r_miss = ask_with(
            _StaticLLM("Khu A2 trồng Nha đam, ngưỡng 20–40%. Đầu dò 01 đo độ ẩm đất 30% lúc 08:00 UTC, trong khoảng."),
            snap_two, "Độ ẩm đất của từng đầu dò Khu A2?", "z2",
        )
        self.assertEqual(r_miss["mode"], "llm_fallback_deterministic")
        self.assertTrue(any("MISSING_PROBE_ROW" in f for f in r_miss["validation_failures"]))

        r_double = ask_with(
            _StaticLLM("Khu A2 trồng Nha đam, ngưỡng 20–40%. Đầu dò 01 đo độ ẩm đất 30% lúc 08:00 UTC, trong khoảng. Đầu dò 02 đo độ ẩm đất 50% lúc 08:01 UTC, cao hơn ngưỡng. Đầu dò 01 đo độ ẩm đất 50% lúc 08:00 UTC, cao hơn ngưỡng."),
            snap_two, "Độ ẩm đất của từng đầu dò Khu A2?", "z2",
        )
        self.assertEqual(r_double["mode"], "llm_fallback_deterministic")
        self.assertTrue(any("ROW_VALUE_MISMATCH" in f or "ROW_VERDICT_MISMATCH" in f for f in r_double["validation_failures"]))

        # 4) Same value (30%), different times (08:00 vs 08:01)
        snap_same_val = {
            "zones": snap_two["zones"],
            "devices": [
                mk_dev("d-sv-1", "Đầu dò 01", "z2", "Khu A2", 30.0, "2026-12-24T08:00:00Z"),
                mk_dev("d-sv-2", "Đầu dò 02", "z2", "Khu A2", 30.0, "2026-12-24T08:01:00Z"),
            ],
            "openAlerts": [],
        }
        r_sv_ok = ask_with(
            _StaticLLM("Khu A2 trồng Nha đam (20–40%). Đầu dò 01 đo độ ẩm đất 30% lúc 08:00 UTC, trong khoảng. Đầu dò 02 đo độ ẩm đất 30% lúc 08:01 UTC, trong khoảng."),
            snap_same_val, "Độ ẩm đất của từng đầu dò Khu A2?", "z2",
        )
        self.assertEqual(r_sv_ok["mode"], "llm_generated_grounded", r_sv_ok["validation_failures"])
        r_sv_swap = ask_with(
            _StaticLLM("Khu A2 trồng Nha đam (20–40%). Đầu dò 01 đo độ ẩm đất 30% lúc 08:01 UTC, trong khoảng. Đầu dò 02 đo độ ẩm đất 30% lúc 08:00 UTC, trong khoảng."),
            snap_same_val, "Độ ẩm đất của từng đầu dò Khu A2?", "z2",
        )
        self.assertEqual(r_sv_swap["mode"], "llm_fallback_deterministic")
        self.assertTrue(any("ROW_TIME_MISMATCH" in f for f in r_sv_swap["validation_failures"]))

        # 5) Same time (08:00), different values (30% vs 50%)
        snap_same_time = {
            "zones": snap_two["zones"],
            "devices": [
                mk_dev("d-st-1", "Đầu dò 01", "z2", "Khu A2", 30.0, "2026-12-24T08:00:00Z"),
                mk_dev("d-st-2", "Đầu dò 02", "z2", "Khu A2", 50.0, "2026-12-24T08:00:00Z"),
            ],
            "openAlerts": [],
        }
        r_st_ok = ask_with(
            _StaticLLM("Khu A2 trồng Nha đam (20–40%). Đầu dò 01 đo độ ẩm đất 30% lúc 08:00 UTC, trong khoảng. Đầu dò 02 đo độ ẩm đất 50% lúc 08:00 UTC, cao hơn ngưỡng."),
            snap_same_time, "Độ ẩm đất của từng đầu dò Khu A2?", "z2",
        )
        self.assertEqual(r_st_ok["mode"], "llm_generated_grounded", r_st_ok["validation_failures"])
        r_st_swap = ask_with(
            _StaticLLM("Khu A2 trồng Nha đam (20–40%). Đầu dò 01 đo độ ẩm đất 50% lúc 08:00 UTC, cao hơn ngưỡng. Đầu dò 02 đo độ ẩm đất 30% lúc 08:00 UTC, trong khoảng."),
            snap_same_time, "Độ ẩm đất của từng đầu dò Khu A2?", "z2",
        )
        self.assertEqual(r_st_swap["mode"], "llm_fallback_deterministic")
        self.assertTrue(any("ROW_VALUE_MISMATCH" in f for f in r_st_swap["validation_failures"]))

        # 6) Two devices with IDENTICAL display_code in same zone -> disambiguated safely without UUID!
        snap_dup = {
            "zones": snap_two["zones"],
            "devices": [
                mk_dev("secret-uuid-aaa", "Đầu dò 01", "z2", "Khu A2", 30.0, "2026-12-24T08:00:00Z"),
                mk_dev("secret-uuid-bbb", "Đầu dò 01", "z2", "Khu A2", 50.0, "2026-12-24T08:01:00Z"),
            ],
            "openAlerts": [],
        }
        r_dup_ambig = ask_with(
            _StaticLLM("Khu A2 trồng Nha đam (20–40%). Đầu dò 01 đo độ ẩm đất 30% lúc 08:00 UTC, trong khoảng. Đầu dò 01 đo độ ẩm đất 50% lúc 08:01 UTC, cao hơn ngưỡng."),
            snap_dup, "Độ ẩm đất của từng đầu dò Khu A2?", "z2",
        )
        self.assertEqual(r_dup_ambig["mode"], "llm_fallback_deterministic")
        self.assertTrue(any("AMBIGUOUS_DUPLICATE_DEVICE_NAME" in f for f in r_dup_ambig["validation_failures"]))
        self.assertIn("Đầu dò 01 (cảm biến #1)", r_dup_ambig["answer_vi"])
        self.assertIn("Đầu dò 01 (cảm biến #2)", r_dup_ambig["answer_vi"])
        self.assertNotIn("secret-uuid-aaa", r_dup_ambig["answer_vi"])
        self.assertNotIn("secret-uuid-bbb", r_dup_ambig["answer_vi"])

        r_dup_ok = ask_with(
            _StaticLLM("Khu A2 trồng Nha đam (20–40%). Đầu dò 01 (cảm biến #1) đo độ ẩm đất 30% lúc 08:00 UTC, trong khoảng. Đầu dò 01 (cảm biến #2) đo độ ẩm đất 50% lúc 08:01 UTC, cao hơn ngưỡng."),
            snap_dup, "Độ ẩm đất của từng đầu dò Khu A2?", "z2",
        )
        self.assertEqual(r_dup_ok["mode"], "llm_generated_grounded", r_dup_ok["validation_failures"])

        # 7) One stale device + one fresh device in the same zone
        snap_stale_mix = {
            "zones": snap_two["zones"],
            "devices": [
                mk_dev("d-old", "Đầu dò 01", "z2", "Khu A2", 30.0, "2026-12-24T07:00:00Z", is_stale=True, age_sec=3600),
                mk_dev("d-new", "Đầu dò 02", "z2", "Khu A2", 50.0, "2026-12-24T08:00:00Z", is_stale=False, age_sec=2),
            ],
            "openAlerts": [],
        }
        r_stale_ok = ask_with(
            _StaticLLM("Khu A2 trồng Nha đam (20–40%). Đầu dò 01 đo độ ẩm đất 30% lúc 07:00 UTC, trong khoảng nhưng là dữ liệu cũ cách đây 60 phút, cần kiểm tra nguồn điện và kết nối cảm biến. Đầu dò 02 đo độ ẩm đất 50% lúc 08:00 UTC, cao hơn ngưỡng."),
            snap_stale_mix, "Độ ẩm đất của từng đầu dò Khu A2?", "z2",
        )
        self.assertEqual(r_stale_ok["mode"], "llm_generated_grounded", r_stale_ok["validation_failures"])

        r_stale_swap = ask_with(
            _StaticLLM("Khu A2 trồng Nha đam (20–40%). Đầu dò 01 đo độ ẩm đất 30% lúc 07:00 UTC, trong khoảng. Đầu dò 02 đo độ ẩm đất 50% lúc 08:00 UTC, cao hơn ngưỡng nhưng là dữ liệu cũ cách đây 60 phút, cần kiểm tra nguồn điện và cảm biến."),
            snap_stale_mix, "Độ ẩm đất của từng đầu dò Khu A2?", "z2",
        )
        self.assertEqual(r_stale_swap["mode"], "llm_fallback_deterministic")
        self.assertTrue(any("ROW_FALSE_STALE_ON_FRESH_PROBE" in f for f in r_stale_swap["validation_failures"]))

        # 8) Compare two zones where one zone has NO crop profile
        snap_noprof_mix = {
            "zones": [
                {"zone_id": "z2", "zone_name": "Khu A2", "farm_id": "f1", "farm_name": "Vườn Demo", "crop_name": "Nha đam", "soil_min": 20.0, "soil_max": 40.0},
                {"zone_id": "z3", "zone_name": "Khu B", "farm_id": "f1", "farm_name": "Vườn Demo", "crop_name": None, "soil_min": None, "soil_max": None},
            ],
            "devices": [
                mk_dev("d-z2", "Đầu dò A2", "z2", "Khu A2", 30.0, "2026-12-24T08:00:00Z"),
                mk_dev("d-z3", "Đầu dò B", "z3", "Khu B", 50.0, "2026-12-24T08:01:00Z", crop=None, smin=None, smax=None),
            ],
            "openAlerts": [],
        }
        r_np_ok = ask_with(
            _StaticLLM("Khu A2 (Đầu dò A2) đo độ ẩm đất 30% lúc 08:00 UTC, trong khoảng 20–40% của Nha đam. Khu B (Đầu dò B) đo độ ẩm đất 50% lúc 08:01 UTC, chưa có hồ sơ cây trồng nên chưa đánh giá ngưỡng."),
            snap_noprof_mix, "So sánh Khu A2 và Khu B giúp tôi?", None,
        )
        self.assertEqual(r_np_ok["mode"], "llm_generated_grounded", r_np_ok["validation_failures"])

        r_np_bad = ask_with(
            _StaticLLM("Khu A2 (Đầu dò A2) đo độ ẩm đất 30% lúc 08:00 UTC, trong khoảng 20–40% của Nha đam. Khu B (Đầu dò B) đo độ ẩm đất 50% lúc 08:01 UTC, cao hơn ngưỡng 20–40%."),
            snap_noprof_mix, "So sánh Khu A2 và Khu B giúp tôi?", None,
        )
        self.assertEqual(r_np_bad["mode"], "llm_fallback_deterministic")
        self.assertTrue(any("ROW_FABRICATED_RANGE_NO_PROFILE" in f or "ROW_VERDICT_ON_NO_PROFILE" in f for f in r_np_bad["validation_failures"]))


if __name__ == "__main__":
    unittest.main()
