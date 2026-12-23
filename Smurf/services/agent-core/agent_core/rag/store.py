"""Persistent SQLite WAL + FTS5 store for AgriMind Knowledge RAG."""
from __future__ import annotations

import hashlib
import json
import logging
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any

from .chunker import chunk_markdown, fold_vietnamese, infer_crop_tags, meaningful_tokens

logger = logging.getLogger(__name__)


class RagStore:
    def __init__(self, db_path: str | Path) -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self.version = 0
        self._conn = sqlite3.connect(str(self.db_path), check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        self._init_schema()

    def _init_schema(self) -> None:
        with self._lock:
            self._conn.executescript(
                """
                PRAGMA journal_mode = WAL;
                PRAGMA busy_timeout = 5000;

                CREATE TABLE IF NOT EXISTS rag_documents (
                    doc_id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    source_type TEXT NOT NULL,
                    source_url TEXT NOT NULL DEFAULT '',
                    crop_tags_json TEXT NOT NULL DEFAULT '[]',
                    uploaded_by TEXT NOT NULL DEFAULT 'Hệ thống',
                    owner_tenant_id TEXT,
                    chunk_count INTEGER NOT NULL DEFAULT 0,
                    content_hash TEXT NOT NULL,
                    updated_at REAL NOT NULL
                );

                CREATE TABLE IF NOT EXISTS rag_chunks (
                    chunk_id TEXT PRIMARY KEY,
                    doc_id TEXT NOT NULL,
                    chunk_index INTEGER NOT NULL,
                    section TEXT NOT NULL,
                    content TEXT NOT NULL,
                    content_folded TEXT NOT NULL,
                    embedding_json TEXT,
                    FOREIGN KEY (doc_id) REFERENCES rag_documents(doc_id) ON DELETE CASCADE
                );

                CREATE INDEX IF NOT EXISTS idx_rag_chunks_doc ON rag_chunks(doc_id, chunk_index);

                CREATE VIRTUAL TABLE IF NOT EXISTS rag_chunks_fts USING fts5(
                    chunk_id UNINDEXED,
                    doc_id UNINDEXED,
                    title,
                    section,
                    content,
                    content_folded
                );

                CREATE TABLE IF NOT EXISTS rag_history (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    user_id TEXT NOT NULL,
                    question TEXT NOT NULL,
                    answer_vi TEXT NOT NULL,
                    confidence TEXT NOT NULL,
                    mode TEXT NOT NULL,
                    citations_json TEXT NOT NULL DEFAULT '[]',
                    farm_context_json TEXT,
                    recommend_ask_expert INTEGER NOT NULL DEFAULT 0,
                    latency_ms INTEGER NOT NULL DEFAULT 0,
                    created_at REAL NOT NULL
                );

                CREATE INDEX IF NOT EXISTS idx_rag_history_user ON rag_history(user_id, id DESC);
                """
            )
            cols = {r[1] for r in self._conn.execute("PRAGMA table_info(rag_documents)").fetchall()}
            if "owner_tenant_id" not in cols:
                self._conn.execute("ALTER TABLE rag_documents ADD COLUMN owner_tenant_id TEXT")
            self._conn.execute("CREATE INDEX IF NOT EXISTS idx_rag_docs_owner ON rag_documents(owner_tenant_id)")
            self._conn.commit()

    def close(self) -> None:
        with self._lock:
            self._conn.close()

    def seed_knowledge_dir(self, knowledge_dir: str | Path) -> int:
        root = Path(knowledge_dir)
        if not root.exists():
            return 0
        ingested = 0
        for path in sorted(root.glob("*.md")):
            text = path.read_text(encoding="utf-8")
            first_line = next((ln.lstrip("# ").strip() for ln in text.splitlines() if ln.strip()), path.stem)
            doc_id = f"guide:{path.stem}"
            changed = self.upsert_document(
                doc_id=doc_id,
                title=first_line,
                content=text,
                source_type="GUIDE",
                source_url="",
                uploaded_by="Cẩm nang AgriMind",
            )
            if changed:
                ingested += 1
        return ingested

    def upsert_document(
        self,
        *,
        doc_id: str,
        title: str,
        content: str,
        source_type: str,
        source_url: str = "",
        crop_tags: list[str] | None = None,
        uploaded_by: str = "Hệ thống",
        owner_tenant_id: str | None = None,
        embeddings_fn=None,
    ) -> bool:
        """Insert or update a document and re-index its chunks. Returns True if modified."""
        clean_title = (title or doc_id).strip()[:180]
        clean_content = (content or "").strip()
        if not clean_content:
            return False

        tags = infer_crop_tags(clean_title, clean_content, crop_tags)
        digest = hashlib.sha256(f"{clean_title}\n{source_type}\n{source_url}\n{owner_tenant_id or ''}\n{','.join(tags)}\n{clean_content}".encode("utf-8")).hexdigest()

        with self._lock:
            existing = self._conn.execute(
                "SELECT content_hash FROM rag_documents WHERE doc_id = ?", (doc_id,)
            ).fetchone()
            if existing and existing["content_hash"] == digest:
                return False

            chunks = chunk_markdown(clean_content)
            if not chunks:
                return False

            vectors: list[list[float] | None] = [None] * len(chunks)
            if embeddings_fn is not None:
                try:
                    computed = embeddings_fn([f"{clean_title}\n{c['section']}\n{c['content']}" for c in chunks])
                    if computed and len(computed) == len(chunks):
                        vectors = computed
                except Exception as exc:  # noqa: BLE001
                    logger.warning("Embedding computation failed for %s, continuing with TF-IDF/FTS5: %s", doc_id, exc)

            # Delete previous chunks and FTS entries
            self._conn.execute("DELETE FROM rag_chunks_fts WHERE doc_id = ?", (doc_id,))
            self._conn.execute("DELETE FROM rag_chunks WHERE doc_id = ?", (doc_id,))

            now = time.time()
            self._conn.execute(
                """
                INSERT INTO rag_documents
                    (doc_id, title, source_type, source_url, crop_tags_json, uploaded_by, owner_tenant_id, chunk_count, content_hash, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(doc_id) DO UPDATE SET
                    title = excluded.title,
                    source_type = excluded.source_type,
                    source_url = excluded.source_url,
                    crop_tags_json = excluded.crop_tags_json,
                    uploaded_by = excluded.uploaded_by,
                    owner_tenant_id = excluded.owner_tenant_id,
                    chunk_count = excluded.chunk_count,
                    content_hash = excluded.content_hash,
                    updated_at = excluded.updated_at
                """,
                (
                    doc_id,
                    clean_title,
                    source_type,
                    source_url,
                    json.dumps(tags, ensure_ascii=False),
                    uploaded_by,
                    owner_tenant_id,
                    len(chunks),
                    digest,
                    now,
                ),
            )

            folded_title = fold_vietnamese(clean_title)
            for chunk, vec in zip(chunks, vectors):
                chunk_id = f"{doc_id}#{chunk['chunk_index']}"
                emb_json = json.dumps(vec) if vec is not None else None
                self._conn.execute(
                    """
                    INSERT INTO rag_chunks (chunk_id, doc_id, chunk_index, section, content, content_folded, embedding_json)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        chunk_id,
                        doc_id,
                        chunk["chunk_index"],
                        chunk["section"],
                        chunk["content"],
                        f"{folded_title} {chunk['content_folded']}".strip(),
                        emb_json,
                    ),
                )
                self._conn.execute(
                    """
                    INSERT INTO rag_chunks_fts (chunk_id, doc_id, title, section, content, content_folded)
                    VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    (
                        chunk_id,
                        doc_id,
                        clean_title,
                        chunk["section"],
                        chunk["content"],
                        f"{folded_title} {chunk['content_folded']}".strip(),
                    ),
                )

            self._conn.commit()
            self.version += 1
            return True

    def delete_document(self, doc_id: str) -> bool:
        with self._lock:
            cur = self._conn.execute("DELETE FROM rag_documents WHERE doc_id = ?", (doc_id,))
            self._conn.execute("DELETE FROM rag_chunks WHERE doc_id = ?", (doc_id,))
            self._conn.execute("DELETE FROM rag_chunks_fts WHERE doc_id = ?", (doc_id,))
            self._conn.commit()
            if cur.rowcount > 0:
                self.version += 1
                return True
            return False

    def list_documents(self, tenant_id: str | None = None) -> list[dict[str, Any]]:
        with self._lock:
            if tenant_id is None:
                rows = self._conn.execute(
                    """
                    SELECT doc_id, title, source_type, source_url, crop_tags_json, uploaded_by, owner_tenant_id, chunk_count, updated_at
                    FROM rag_documents
                    WHERE owner_tenant_id IS NULL
                    ORDER BY
                        CASE source_type WHEN 'EXPERT_FORUM' THEN 0 WHEN 'UPLOADED_DOC' THEN 1 ELSE 2 END,
                        updated_at DESC
                    """
                ).fetchall()
            else:
                rows = self._conn.execute(
                    """
                    SELECT doc_id, title, source_type, source_url, crop_tags_json, uploaded_by, owner_tenant_id, chunk_count, updated_at
                    FROM rag_documents
                    WHERE owner_tenant_id IS NULL OR owner_tenant_id = ?
                    ORDER BY
                        CASE WHEN owner_tenant_id = ? THEN 0 WHEN source_type = 'EXPERT_FORUM' THEN 1 ELSE 2 END,
                        updated_at DESC
                    """,
                    (tenant_id, tenant_id),
                ).fetchall()
            return [
                {
                    "doc_id": r["doc_id"],
                    "title": r["title"],
                    "source_type": r["source_type"],
                    "source_url": r["source_url"],
                    "crop_tags": json.loads(r["crop_tags_json"] or "[]"),
                    "uploaded_by": r["uploaded_by"],
                    "owner_tenant_id": r["owner_tenant_id"],
                    "visibility": "private" if r["owner_tenant_id"] else "public",
                    "chunk_count": int(r["chunk_count"]),
                    "updated_at": float(r["updated_at"]),
                }
                for r in rows
            ]

    def get_all_chunks(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                """
                SELECT c.chunk_id, c.doc_id, c.chunk_index, c.section, c.content, c.content_folded, c.embedding_json,
                       d.title, d.source_type, d.source_url, d.crop_tags_json, d.uploaded_by, d.owner_tenant_id
                FROM rag_chunks c
                JOIN rag_documents d ON d.doc_id = c.doc_id
                ORDER BY c.doc_id, c.chunk_index
                """
            ).fetchall()
            return [
                {
                    "chunk_id": r["chunk_id"],
                    "doc_id": r["doc_id"],
                    "chunk_index": int(r["chunk_index"]),
                    "section": r["section"],
                    "content": r["content"],
                    "content_folded": r["content_folded"],
                    "embedding": json.loads(r["embedding_json"]) if r["embedding_json"] else None,
                    "title": r["title"],
                    "source_type": r["source_type"],
                    "source_url": r["source_url"],
                    "crop_tags": json.loads(r["crop_tags_json"] or "[]"),
                    "uploaded_by": r["uploaded_by"],
                    "owner_tenant_id": r["owner_tenant_id"],
                }
                for r in rows
            ]

    def search_fts(self, query_text: str, limit: int = 20, tenant_id: str | None = None) -> list[tuple[str, float]]:
        """Run BM25 full-text search PRE-FILTERED by owner_tenant_id (NULL=public or exact tenant_id)."""
        tokens = meaningful_tokens(query_text)
        if not tokens:
            return []
        fts_expr = " OR ".join(f'"{tok}"' for tok in tokens[:18])
        with self._lock:
            try:
                if tenant_id is None:
                    rows = self._conn.execute(
                        """
                        SELECT f.chunk_id, bm25(rag_chunks_fts, 2.0, 1.5, 1.0, 1.2) AS rank_score
                        FROM rag_chunks_fts f
                        JOIN rag_documents d ON d.doc_id = f.doc_id
                        WHERE rag_chunks_fts MATCH ? AND d.owner_tenant_id IS NULL
                        ORDER BY rank_score ASC
                        LIMIT ?
                        """,
                        (fts_expr, limit),
                    ).fetchall()
                else:
                    rows = self._conn.execute(
                        """
                        SELECT f.chunk_id, bm25(rag_chunks_fts, 2.0, 1.5, 1.0, 1.2) AS rank_score
                        FROM rag_chunks_fts f
                        JOIN rag_documents d ON d.doc_id = f.doc_id
                        WHERE rag_chunks_fts MATCH ? AND (d.owner_tenant_id IS NULL OR d.owner_tenant_id = ?)
                        ORDER BY rank_score ASC
                        LIMIT ?
                        """,
                        (fts_expr, tenant_id, limit),
                    ).fetchall()
            except sqlite3.OperationalError:
                return []
            return [(r["chunk_id"], float(-r["rank_score"])) for r in rows]

    def save_history(
        self,
        *,
        user_id: str,
        question: str,
        answer_vi: str,
        confidence: str,
        mode: str,
        citations: list[dict[str, Any]],
        farm_context: dict[str, Any] | None,
        recommend_ask_expert: bool,
        latency_ms: int,
    ) -> int:
        with self._lock:
            cur = self._conn.execute(
                """
                INSERT INTO rag_history
                    (user_id, question, answer_vi, confidence, mode, citations_json, farm_context_json, recommend_ask_expert, latency_ms, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    str(user_id),
                    question,
                    answer_vi,
                    confidence,
                    mode,
                    json.dumps(citations, ensure_ascii=False),
                    json.dumps(farm_context, ensure_ascii=False) if farm_context else None,
                    1 if recommend_ask_expert else 0,
                    int(latency_ms),
                    time.time(),
                ),
            )
            self._conn.commit()
            return int(cur.lastrowid)

    def list_history(self, user_id: str, limit: int = 20) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                """
                SELECT id, question, answer_vi, confidence, mode, citations_json, farm_context_json,
                       recommend_ask_expert, latency_ms, created_at
                FROM rag_history
                WHERE user_id = ?
                ORDER BY id DESC
                LIMIT ?
                """,
                (str(user_id), max(1, min(limit, 50))),
            ).fetchall()
            return [
                {
                    "id": int(r["id"]),
                    "question": r["question"],
                    "answer_vi": r["answer_vi"],
                    "confidence": r["confidence"],
                    "mode": r["mode"],
                    "citations": json.loads(r["citations_json"] or "[]"),
                    "farm_context": json.loads(r["farm_context_json"]) if r["farm_context_json"] else None,
                    "recommend_ask_expert": bool(r["recommend_ask_expert"]),
                    "latency_ms": int(r["latency_ms"]),
                    "created_at": float(r["created_at"]),
                }
                for r in rows
            ]
