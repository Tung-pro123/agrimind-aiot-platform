"""FastAPI routes for AgriMind Knowledge RAG (/api/v1/rag/*)."""
from __future__ import annotations

import base64
import uuid
from typing import Any

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, Field

from agent_core.rag import HybridRetriever, RagQAService, RagStore, extract_text_from_upload


class AskRagRequest(BaseModel):
    question: str = Field(..., min_length=2, max_length=1500)
    user_id: str | None = None
    include_farm_context: bool = True
    crop_filter: str | None = None
    source_filter: str | None = None
    top_k: int = Field(default=5, ge=1, le=8)
    fast_only: bool = False


class UploadDocumentRequest(BaseModel):
    title: str = Field(..., min_length=2, max_length=180)
    filename: str = Field(default="document.md", max_length=180)
    content: str | None = None
    content_base64: str | None = None
    crop_tags: list[str] | None = None
    uploaded_by: str = "Quản trị viên"


class ForumPostIngestItem(BaseModel):
    post_id: int
    title: str
    category: str = ""
    crop_name: str = ""
    status: str = "EXPERT_ANSWERED"
    source_url: str = ""
    content: str


class ForumIngestRequest(BaseModel):
    posts: list[ForumPostIngestItem]


def build_rag_router(
    rag_store: RagStore,
    retriever: HybridRetriever,
    qa_service: RagQAService,
) -> APIRouter:
    router = APIRouter(prefix="/api/v1/rag", tags=["rag"])

    @router.post("/ask")
    def ask_rag(body: AskRagRequest) -> dict[str, Any]:
        return qa_service.ask(
            question=body.question,
            user_id=body.user_id,
            include_farm_context=body.include_farm_context,
            crop_filter=body.crop_filter,
            source_filter=body.source_filter,
            top_k=body.top_k,
            fast_only=body.fast_only,
        )

    @router.get("/history")
    def get_history(user_id: str = Query(..., min_length=1), limit: int = Query(default=20, ge=1, le=50)) -> dict[str, Any]:
        items = rag_store.list_history(user_id, limit=limit)
        return {"total": len(items), "data": items}

    @router.get("/documents")
    def list_documents() -> dict[str, Any]:
        docs = rag_store.list_documents()
        return {
            "total": len(docs),
            "embed_mode": retriever.embed_mode,
            "data": docs,
        }

    @router.post("/documents")
    def upload_document(body: UploadDocumentRequest) -> dict[str, Any]:
        if body.content_base64:
            try:
                raw = base64.b64decode(body.content_base64)
            except Exception as exc:  # noqa: BLE001
                raise HTTPException(status_code=400, detail="Dữ liệu tệp tải lên không hợp lệ.") from exc
            if len(raw) > 8 * 1024 * 1024:
                raise HTTPException(status_code=400, detail="Tệp vượt quá giới hạn 8 MB.")
            try:
                text = extract_text_from_upload(body.filename, raw)
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from exc
        elif body.content and body.content.strip():
            text = body.content.strip()
        else:
            raise HTTPException(status_code=400, detail="Cần cung cấp nội dung hoặc tệp tài liệu (.md, .txt, .pdf).")

        doc_id = f"upload:{uuid.uuid4().hex[:12]}"
        rag_store.upsert_document(
            doc_id=doc_id,
            title=body.title,
            content=text,
            source_type="UPLOADED_DOC",
            crop_tags=body.crop_tags,
            uploaded_by=body.uploaded_by,
            embeddings_fn=retriever.embed_texts,
        )
        created = next((d for d in rag_store.list_documents() if d["doc_id"] == doc_id), None)
        return {"created": True, "document": created}

    @router.delete("/documents/{doc_id:path}")
    def delete_document(doc_id: str) -> dict[str, Any]:
        if not rag_store.delete_document(doc_id):
            raise HTTPException(status_code=404, detail="Không tìm thấy tài liệu trong kho tri thức.")
        return {"deleted": True, "doc_id": doc_id}

    @router.post("/ingest/forum")
    def ingest_forum_posts(body: ForumIngestRequest) -> dict[str, Any]:
        updated = 0
        for item in body.posts:
            tags = [t for t in [item.crop_name, item.category] if t and t != "Chung"]
            changed = rag_store.upsert_document(
                doc_id=f"forum:{item.post_id}",
                title=item.title,
                content=item.content,
                source_type="EXPERT_FORUM",
                source_url=item.source_url or f"/community/{item.post_id}",
                crop_tags=tags,
                uploaded_by="Chuyên gia trên Diễn đàn",
                embeddings_fn=retriever.embed_texts,
            )
            if changed:
                updated += 1
        return {"received": len(body.posts), "indexed": updated}

    return router
