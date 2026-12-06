"""独立进程解析文本 PDF；拒绝加密/超长文件，不执行附件、脚本或 OCR，并返回结构化页数与字符数元数据。"""
from __future__ import annotations

import io
import json
import re
import sys
from typing import Any

MAX_PDF_BYTES = 2_000_000
MAX_PDF_PAGES = 50
MAX_EXTRACTED_CHARS = 100_000

_CONTROL_CHARS_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u200b-\u200d\ufeff]")
_HORIZONTAL_SPACE_RE = re.compile(r"[ \t\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]+")
_MULTI_NEWLINE_RE = re.compile(r"\n{3,}")


def normalize_extracted_text(text: str) -> str:
    """清理控制字符/零宽字符并规整换行与水平空白，保留正常段落结构。"""
    if not text:
        return ""
    cleaned = text.replace("\r\n", "\n").replace("\r", "\n")
    cleaned = _CONTROL_CHARS_RE.sub("", cleaned)
    lines = [_HORIZONTAL_SPACE_RE.sub(" ", line).strip() for line in cleaned.split("\n")]
    normalized = _MULTI_NEWLINE_RE.sub("\n\n", "\n".join(lines)).strip()
    return normalized


def extract_pdf_bytes(raw: bytes) -> dict[str, Any]:
    """在严格 2MB / 50页 / 100k字符 / 非加密 / 无OCR 边界内提取文本并返回结构化诊断元数据。"""
    if not raw or len(raw) > MAX_PDF_BYTES:
        raise ValueError("文件大小须为1至2000000字节")
    from pypdf import PdfReader

    reader = PdfReader(io.BytesIO(raw), strict=True)
    if reader.is_encrypted:
        raise ValueError("仅支持未加密的文本PDF")
    page_count = len(reader.pages)
    if page_count < 1 or page_count > MAX_PDF_PAGES:
        raise ValueError("仅支持1至50页的文本PDF")

    texts: list[str] = []
    raw_total = 0
    for page in reader.pages:
        page_text = page.extract_text() or ""
        raw_total += len(page_text)
        if raw_total > MAX_EXTRACTED_CHARS:
            raise ValueError("提取文字超过100000字符")
        normalized_page = normalize_extracted_text(page_text)
        if normalized_page:
            texts.append(normalized_page)

    text = normalize_extracted_text("\n".join(texts))
    if not text:
        raise ValueError("没有可提取文字，扫描件不在本版范围")
    if len(text) > MAX_EXTRACTED_CHARS:
        raise ValueError("提取文字超过100000字符")
    return {
        "text": text,
        "pageCount": page_count,
        "charCount": len(text),
    }


def _write_json_utf8(payload: dict[str, Any]) -> None:
    data = (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8")
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()


def main() -> int:
    try:
        import resource

        resource.setrlimit(resource.RLIMIT_AS, (384 * 1024 * 1024, 384 * 1024 * 1024))
        resource.setrlimit(resource.RLIMIT_CPU, (5, 5))
    except ImportError:
        pass
    try:
        raw = sys.stdin.buffer.read(MAX_PDF_BYTES + 1)
        result = extract_pdf_bytes(raw)
        _write_json_utf8(result)
        return 0
    except Exception:
        _write_json_utf8({"error": "PDF无法安全解析或不符合文本PDF范围"})
        return 1


if __name__ == "__main__":
    sys.exit(main())
