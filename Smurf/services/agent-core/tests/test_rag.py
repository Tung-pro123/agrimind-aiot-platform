"""Unit tests for Hybrid Knowledge RAG (Vietnamese folding, FTS5+TF-IDF, Forum ingest, LLM & fallback)."""
from __future__ import annotations

import json
from pathlib import Path

from agent_core.llm.client import ChatCompletionResult
from agent_core.rag import HybridRetriever, RagQAService, RagStore, fold_vietnamese


class _FakeLLM:
    def __init__(self, ok: bool = True, payload: dict | None = None):
        self.ok = ok
        self.payload = payload

    def chat(self, **kwargs):
        if not self.ok:
            return ChatCompletionResult(ok=False, content="", model="fake", provider="fake", duration_ms=1, error_message="offline")
        return ChatCompletionResult(
            ok=True,
            content=json.dumps(self.payload, ensure_ascii=False),
            model="fake-qwen",
            provider="local",
            duration_ms=12,
        )

    def is_reachable(self) -> bool:
        return self.ok


def _seeded_store(tmp_path: Path) -> tuple[RagStore, HybridRetriever]:
    store = RagStore(tmp_path / "rag.sqlite")
    kb_dir = Path(__file__).resolve().parent.parent / "knowledge"
    count = store.seed_knowledge_dir(kb_dir)
    assert count == 6
    # Second seed should be a no-op (content hash match)
    assert store.seed_knowledge_dir(kb_dir) == 0
    retriever = HybridRetriever(store, embed_mode="tfidf")
    return store, retriever


def test_vietnamese_accent_and_unaccented_retrieval(tmp_path: Path):
    assert fold_vietnamese("Độ ẩm đất Cà chua") == "do am dat ca chua"
    store, retriever = _seeded_store(tmp_path)
    try:
        # Unaccented query should retrieve Nha đam guide
        hits = retriever.search("nha dam thua am dat tren 40% bi thoi re", top_k=3)
        assert hits
        assert any("Nha đam" in h.title for h in hits[:2])

        # Pump fault query should retrieve IoT troubleshooting guide
        pump_hits = retriever.search("may bom co dien nhung luu luong 0 lit phut", top_k=3)
        assert pump_hits
        assert any("PUMP_FAULT" in h.content or "máy bơm" in h.title.lower() for h in pump_hits[:2])
    finally:
        store.close()


def test_forum_expert_ingest_and_grounded_citations(tmp_path: Path):
    store, retriever = _seeded_store(tmp_path)
    try:
        store.upsert_document(
            doc_id="forum:99",
            title="Xử lý lá cà chua đốm nâu sớm",
            content="## Câu hỏi\nCà chua xuất hiện đốm nâu vòng đồng tâm.\n## Giải đáp từ Chuyên gia\nTỉa bỏ lá già gần gốc và tránh tưới ướt tán lá buổi tối.",
            source_type="EXPERT_FORUM",
            source_url="/community/99",
            crop_tags=["Cà chua"],
            uploaded_by="Chuyên gia trên Diễn đàn",
        )
        fake_llm = _FakeLLM(
            ok=True,
            payload={
                "answer_vi": "Nên tỉa lá già gần gốc và không tưới ướt tán lá buổi tối.",
                "citations": ["SRC-1", "SRC-999"],  # SRC-999 must be filtered out
                "confidence": "HIGH",
                "recommend_ask_expert": False,
                "suggested_followups": ["Độ pH phù hợp cho cà chua?"],
            },
        )
        qa = RagQAService(store, retriever, llm_client=fake_llm)
        ans = qa.ask(question="lá cà chua bị đốm nâu vòng đồng tâm xử lý sao", user_id="user-1", include_farm_context=False)
        assert ans["mode"] == "llm"
        assert ans["confidence"] == "HIGH"
        assert len(ans["citations"]) == 1
        assert ans["citations"][0]["source_url"] == "/community/99"
        # History persisted
        hist = store.list_history("user-1")
        assert len(hist) == 1
        assert hist[0]["question"].startswith("lá cà chua")
    finally:
        store.close()


def test_extractive_fallback_when_llm_offline_and_insufficient_evidence(tmp_path: Path):
    store, retriever = _seeded_store(tmp_path)
    try:
        qa = RagQAService(store, retriever, llm_client=_FakeLLM(ok=False))
        fallback = qa.ask(question="xà lách bị nóng cháy mép lá trên 30 độ", include_farm_context=False)
        assert fallback["mode"] == "extractive_fallback"
        assert len(fallback["citations"]) >= 1
        assert "Xà lách" in fallback["citations"][0]["title"]

        # Unrelated question must admit insufficient evidence instead of hallucinating
        empty = qa.ask(question="giá cổ phiếu bitcoin hôm nay là bao nhiêu", include_farm_context=False)
        assert empty["mode"] == "insufficient_evidence"
        assert empty["recommend_ask_expert"] is True
        assert empty["citations"] == []
    finally:
        store.close()
