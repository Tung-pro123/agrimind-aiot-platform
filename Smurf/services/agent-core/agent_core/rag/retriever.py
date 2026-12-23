"""Hybrid RAG Retriever: SQLite FTS5 BM25 + TF-IDF/Ollama Embeddings + RRF Fusion."""
from __future__ import annotations

import logging
import threading
from dataclasses import dataclass
from typing import Any

import numpy as np
from openai import OpenAI
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.metrics.pairwise import cosine_similarity

from .chunker import fold_vietnamese, meaningful_tokens
from .store import RagStore

logger = logging.getLogger(__name__)


@dataclass
class RetrievedChunk:
    src_id: str
    chunk_id: str
    doc_id: str
    title: str
    section: str
    content: str
    source_type: str
    source_url: str
    crop_tags: list[str]
    uploaded_by: str
    score: float
    lexical_score: float
    vector_score: float


class HybridRetriever:
    def __init__(
        self,
        store: RagStore,
        *,
        embed_mode: str = "tfidf",
        embed_base_url: str = "",
        embed_model: str = "nomic-embed-text",
        embed_api_key: str = "not-needed",
    ) -> None:
        self.store = store
        self.embed_mode = (embed_mode or "tfidf").strip().lower()
        self.embed_base_url = embed_base_url
        self.embed_model = embed_model
        self.embed_api_key = embed_api_key

        self._lock = threading.RLock()
        self._cached_version = -1
        self._chunks: list[dict[str, Any]] = []
        self._word_vec: TfidfVectorizer | None = None
        self._char_vec: TfidfVectorizer | None = None
        self._word_matrix = None
        self._char_matrix = None
        self._embed_client: OpenAI | None = None

        if self.embed_mode == "ollama" and self.embed_base_url:
            self._embed_client = OpenAI(
                base_url=self.embed_base_url,
                api_key=self.embed_api_key or "not-needed",
                timeout=10.0,
                max_retries=0,
            )

    def embed_texts(self, texts: list[str]) -> list[list[float]] | None:
        if self.embed_mode != "ollama" or self._embed_client is None or not texts:
            return None
        try:
            resp = self._embed_client.embeddings.create(model=self.embed_model, input=texts)
            return [list(item.embedding) for item in resp.data]
        except Exception as exc:  # noqa: BLE001
            logger.warning("Ollama embeddings unavailable (%s), falling back to TF-IDF", exc)
            return None

    def _ensure_index(self) -> None:
        with self._lock:
            if self._cached_version == self.store.version:
                return
            self._chunks = self.store.get_all_chunks()
            corpus = [c["content_folded"] for c in self._chunks]
            if corpus:
                self._word_vec = TfidfVectorizer(ngram_range=(1, 2), sublinear_tf=True, min_df=1)
                self._word_matrix = self._word_vec.fit_transform(corpus)
                self._char_vec = TfidfVectorizer(analyzer="char_wb", ngram_range=(3, 5), sublinear_tf=True, min_df=1)
                self._char_matrix = self._char_vec.fit_transform(corpus)
            else:
                self._word_vec = None
                self._char_vec = None
                self._word_matrix = None
                self._char_matrix = None
            self._cached_version = self.store.version

    def _vector_scores(self, query: str, tenant_id: str | None = None) -> dict[str, float]:
        if not self._chunks:
            return {}

        allowed = lambda c: c.get("owner_tenant_id") is None or (tenant_id is not None and c.get("owner_tenant_id") == tenant_id)

        # Optional Ollama dense embedding cosine similarity if embeddings exist on chunks
        if self.embed_mode == "ollama" and self._embed_client is not None:
            has_dense = all(c.get("embedding") is not None for c in self._chunks)
            if has_dense:
                q_embs = self.embed_texts([query])
                if q_embs:
                    q_vec = np.asarray(q_embs[0], dtype=np.float32)
                    q_norm = float(np.linalg.norm(q_vec)) or 1.0
                    scores: dict[str, float] = {}
                    for chunk in self._chunks:
                        if not allowed(chunk):
                            continue
                        c_vec = np.asarray(chunk["embedding"], dtype=np.float32)
                        denom = q_norm * (float(np.linalg.norm(c_vec)) or 1.0)
                        scores[chunk["chunk_id"]] = max(0.0, float(np.dot(q_vec, c_vec) / denom))
                    return scores

        # Default fast dual-granularity TF-IDF cosine similarity (word 1-2 grams + char 3-5 grams)
        folded_q = " ".join(meaningful_tokens(query))
        if not folded_q or self._word_vec is None or self._char_vec is None:
            return {}
        w_sim = cosine_similarity(self._word_vec.transform([folded_q]), self._word_matrix).ravel()
        c_sim = cosine_similarity(self._char_vec.transform([folded_q]), self._char_matrix).ravel()
        combined = 0.72 * w_sim + 0.28 * c_sim
        return {
            self._chunks[i]["chunk_id"]: float(combined[i])
            for i in range(len(self._chunks))
            if allowed(self._chunks[i]) and float(combined[i]) > 0.01
        }

    def search(
        self,
        query: str,
        *,
        top_k: int = 5,
        crop_filter: str | None = None,
        source_filter: str | None = None,
        tenant_id: str | None = None,
    ) -> list[RetrievedChunk]:
        self._ensure_index()
        if not self._chunks or not (query or "").strip():
            return []

        chunk_by_id = {
            c["chunk_id"]: c
            for c in self._chunks
            if c.get("owner_tenant_id") is None or (tenant_id is not None and c.get("owner_tenant_id") == tenant_id)
        }
        fts_hits = self.store.search_fts(query, limit=30, tenant_id=tenant_id)
        vec_map = self._vector_scores(query, tenant_id=tenant_id)

        # Rank maps for Reciprocal Rank Fusion
        fts_rank: dict[str, int] = {cid: idx + 1 for idx, (cid, _) in enumerate(fts_hits)}
        fts_raw: dict[str, float] = dict(fts_hits)

        vec_sorted = sorted(vec_map.items(), key=lambda kv: kv[1], reverse=True)
        vec_rank: dict[str, int] = {cid: idx + 1 for idx, (cid, _) in enumerate(vec_sorted[:30])}

        candidate_ids = set(fts_rank.keys()) | set(vec_rank.keys())
        if not candidate_ids:
            return []

        crop_folded = fold_vietnamese(crop_filter or "")
        source_upper = (source_filter or "").strip().upper()
        rrf_k = 50.0

        scored: list[tuple[float, dict[str, Any], float, float]] = []
        for cid in candidate_ids:
            chunk = chunk_by_id.get(cid)
            if not chunk:
                continue
            if source_upper and source_upper != "ALL" and chunk["source_type"] != source_upper:
                continue

            lex_s = fts_raw.get(cid, 0.0)
            vec_s = vec_map.get(cid, 0.0)

            # Filter out weak accidental n-gram noise
            if lex_s <= 0.0 and vec_s < 0.08:
                continue

            rrf = 0.0
            if cid in fts_rank:
                rrf += 1.0 / (rrf_k + fts_rank[cid])
            if cid in vec_rank:
                rrf += 1.0 / (rrf_k + vec_rank[cid])

            # Blend RRF rank with raw vector similarity so relevance reflects actual closeness
            blended = (rrf * 28.0) + (vec_s * 0.75)

            if crop_folded and any(crop_folded in fold_vietnamese(tag) for tag in chunk["crop_tags"]):
                blended *= 1.15
            if chunk["source_type"] == "EXPERT_FORUM":
                blended *= 1.10

            scored.append((blended, chunk, lex_s, vec_s))

        scored.sort(key=lambda item: item[0], reverse=True)
        top = scored[: max(1, min(top_k, 10))]
        if not top:
            return []

        max_score = max(top[0][0], 1.0)
        results: list[RetrievedChunk] = []
        for idx, (raw_score, chunk, lex_s, vec_s) in enumerate(top, start=1):
            norm_score = round(min(0.99, max(0.05, raw_score / max(max_score, 1.35))), 3)
            results.append(
                RetrievedChunk(
                    src_id=f"SRC-{idx}",
                    chunk_id=chunk["chunk_id"],
                    doc_id=chunk["doc_id"],
                    title=chunk["title"],
                    section=chunk["section"],
                    content=chunk["content"],
                    source_type=chunk["source_type"],
                    source_url=chunk["source_url"],
                    crop_tags=chunk["crop_tags"],
                    uploaded_by=chunk["uploaded_by"],
                    score=norm_score,
                    lexical_score=round(lex_s, 3),
                    vector_score=round(vec_s, 3),
                )
            )
        return results
