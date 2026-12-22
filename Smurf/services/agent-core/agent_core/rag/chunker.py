"""Vietnamese-aware text normalization, upload extraction, and heading-aware chunking."""
from __future__ import annotations

import io
import re
import unicodedata
from typing import Any

_CROP_TAG_PATTERNS: list[tuple[str, tuple[str, ...]]] = [
    ("Cà chua", ("ca chua", "tomato")),
    ("Xà lách", ("xa lach", "lettuce")),
    ("Nha đam", ("nha dam", "lo hoi", "aloe")),
    ("Thiết bị IoT", ("may bom", "pump_01", "pump_fault", "cam bien", "stale", "offline", "soil_01", "tank_01")),
    ("Dinh dưỡng & pH", ("ph_01", "do ph", "bon nuoc", "dinh duong")),
    ("Thời tiết", ("mua bao", "storm", "mua lon", "han han", "nang nong", "weather_01")),
]


VI_STOPWORDS: frozenset[str] = frozenset({
    "la", "co", "khong", "nhu", "the", "nao", "bao", "nhieu", "hom", "nay",
    "cho", "cua", "va", "hay", "hoac", "de", "bi", "duoc", "can", "nen",
    "thi", "khi", "voi", "mot", "cac", "nhung", "sao", "gi", "toi", "ban",
    "minh", "chung", "trong", "tren", "duoi", "ra", "vao", "den", "tu",
    "se", "da", "dang", "con", "nua", "vay", "kia", "may", "anh", "chi",
    "em", "nho", "xin", "hoi", "ve", "lam", "cach", "xu", "ly", "nay",
})


def fold_vietnamese(text: str) -> str:
    """Lowercase and strip Vietnamese diacritics so accented and unaccented queries both match."""
    if not text:
        return ""
    replaced = text.replace("đ", "d").replace("Đ", "D")
    decomposed = unicodedata.normalize("NFD", replaced)
    stripped = "".join(ch for ch in decomposed if unicodedata.category(ch) != "Mn")
    cleaned = re.sub(r"[^a-zA-Z0-9_\s./%-]+", " ", stripped).lower()
    return re.sub(r"\s+", " ", cleaned).strip()


def meaningful_tokens(text: str) -> list[str]:
    """Return accent-folded tokens excluding Vietnamese filler stopwords."""
    raw = [t for t in fold_vietnamese(text).split() if len(t) >= 2]
    filtered = [t for t in raw if t not in VI_STOPWORDS]
    return filtered or raw


def infer_crop_tags(title: str, content: str, explicit_tags: list[str] | None = None) -> list[str]:
    tags: list[str] = []
    seen: set[str] = set()
    for tag in explicit_tags or []:
        t = tag.strip()
        if t and t.lower() not in seen:
            seen.add(t.lower())
            tags.append(t)

    haystack = fold_vietnamese(f"{title} {content[:1800]}")
    for label, keywords in _CROP_TAG_PATTERNS:
        if any(kw in haystack for kw in keywords) and label.lower() not in seen:
            seen.add(label.lower())
            tags.append(label)
    return tags or ["Nông nghiệp chung"]


def extract_text_from_upload(filename: str, raw_bytes: bytes) -> str:
    """Extract UTF-8 text from .md, .txt, or .pdf uploads."""
    lower = (filename or "").lower()
    if lower.endswith(".pdf"):
        try:
            from pypdf import PdfReader
        except ImportError as exc:
            raise ValueError("Chưa cài thư viện pypdf để đọc tệp PDF.") from exc
        reader = PdfReader(io.BytesIO(raw_bytes))
        pages = [(page.extract_text() or "").strip() for page in reader.pages]
        text = "\n\n".join(p for p in pages if p)
        if not text.strip():
            raise ValueError("Không trích xuất được nội dung văn bản từ tệp PDF này.")
        return text

    if not (lower.endswith(".md") or lower.endswith(".txt")):
        raise ValueError("Chỉ hỗ trợ tài liệu định dạng .md, .txt hoặc .pdf.")

    try:
        text = raw_bytes.decode("utf-8")
    except UnicodeDecodeError:
        text = raw_bytes.decode("utf-8", errors="replace")
    if not text.strip():
        raise ValueError("Tệp tài liệu đang rỗng.")
    return text


def chunk_markdown(text: str, *, chunk_size: int = 580, overlap: int = 90) -> list[dict[str, Any]]:
    """Split text into heading-aware overlapping chunks."""
    normalized = text.replace("\r\n", "\n").strip()
    if not normalized:
        return []

    sections: list[tuple[str, list[str]]] = []
    current_heading = "Tổng quan"
    current_lines: list[str] = []

    for line in normalized.split("\n"):
        heading_match = re.match(r"^(#{1,3})\s+(.+)$", line.strip())
        if heading_match:
            if current_lines and "\n".join(current_lines).strip():
                sections.append((current_heading, current_lines))
            current_heading = heading_match.group(2).strip()
            current_lines = []
        else:
            current_lines.append(line)

    if current_lines and "\n".join(current_lines).strip():
        sections.append((current_heading, current_lines))

    chunks: list[dict[str, Any]] = []
    idx = 0
    for section_title, lines in sections:
        body = "\n".join(lines).strip()
        if not body:
            continue
        paragraphs = [p.strip() for p in re.split(r"\n\s*\n", body) if p.strip()]
        buffer = ""
        for para in paragraphs:
            candidate = f"{buffer}\n\n{para}".strip() if buffer else para
            if len(candidate) <= chunk_size:
                buffer = candidate
                continue
            if buffer:
                chunks.append(_make_chunk(idx, section_title, buffer))
                idx += 1
                tail = buffer[-overlap:].strip() if overlap > 0 and len(buffer) > overlap else ""
                buffer = f"{tail}\n{para}".strip() if tail else para
            else:
                # Single paragraph longer than chunk_size: slice with overlap
                start = 0
                while start < len(para):
                    part = para[start : start + chunk_size].strip()
                    if part:
                        chunks.append(_make_chunk(idx, section_title, part))
                        idx += 1
                    if start + chunk_size >= len(para):
                        break
                    start += max(1, chunk_size - overlap)
                buffer = ""
        if buffer:
            chunks.append(_make_chunk(idx, section_title, buffer))
            idx += 1

    return chunks


def _make_chunk(index: int, section: str, content: str) -> dict[str, Any]:
    return {
        "chunk_index": index,
        "section": section,
        "content": content,
        "content_folded": fold_vietnamese(f"{section} {content}"),
    }
