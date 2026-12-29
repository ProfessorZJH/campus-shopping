"""无状态双模式向量投影数据源：受限只读 MySQL 加载器（强制 READ ONLY）与单测/评测内存数据源。

安全红线（ADR-003 / ADR-026）：
1. Python 严禁拥有任何 MySQL 写权限；所有连接建立后首条语句强制执行
   `SET SESSION TRANSACTION READ ONLY`，并在客户端层拦截任何非只读 SQL 或越权表访问。
2. 仅允许读取 3 张 AI 投影表：`ai_product_vector`、`ai_knowledge_chunk`、`ai_vector_index_meta`。
3. 向量二进制编码统一为 IEEE-754 little-endian float32（`<f4`），写入前完成 L2 归一化。
"""
from __future__ import annotations

import base64
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
import hashlib
import json
import math
import re
import ssl
import struct
import threading
import time
from typing import Any

try:
    import numpy as np
except ImportError:  # pragma: no cover - 生产依赖已锁定 numpy，此处提供纯标准库安全兜底
    np = None  # type: ignore[assignment]

from .config import Settings
from .observability import failure, observed

ALLOWED_VECTOR_TABLES = frozenset({"ai_product_vector", "ai_knowledge_chunk", "ai_vector_index_meta"})
FORBIDDEN_SQL_PREFIX_RE = re.compile(
    r"^\s*(?:INSERT|UPDATE|DELETE|REPLACE|MERGE|CREATE|ALTER|DROP|TRUNCATE|RENAME|GRANT|REVOKE|CALL|LOAD|LOCK|UNLOCK|SET\s+GLOBAL)\b",
    re.IGNORECASE,
)
FORBIDDEN_TABLE_RE = re.compile(
    r"\b(?:iam_|trd_|inv_|ful_|mer_|cat_|ai_document\b|async_outbox|ai_sync_checkpoint)\w*",
    re.IGNORECASE,
)
_WRITE_KEYWORD_ANYWHERE_RE = re.compile(
    r"\b(?:INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|DROP\s+TABLE|ALTER\s+TABLE|TRUNCATE\s+TABLE|CREATE\s+TABLE)\b",
    re.IGNORECASE,
)
_SAFE_READONLY_INIT_SQL = "SET SESSION TRANSACTION READ ONLY"


class ReadOnlyViolationError(PermissionError):
    """Python 只读数据库边界拦截到写操作或越权表访问时抛出。"""


class VectorValidationError(ValueError):
    """静态安全的向量编码、维度或输入参数错误。"""


class VectorSourceUnavailableError(RuntimeError):
    """只读向量事实投影源不可用（脱敏，不含数据库凭据或连接串）。"""


def normalize_and_encode_f32(vector: Sequence[float]) -> tuple[bytes, str, float, list[float]]:
    """对输入浮点向量计算原始 L2 范数、执行 L2 单位化，并编码为 IEEE-754 little-endian float32。"""
    if isinstance(vector, (str, bytes, bytearray)) or not isinstance(vector, Sequence) or not vector:
        raise VectorValidationError("向量不能为空")
    dim = len(vector)
    if dim > 8192:
        raise VectorValidationError("向量维度超出上限 8192")

    vals: list[float] = []
    sq_sum = 0.0
    for item in vector:
        if isinstance(item, bool) or not isinstance(item, (int, float)):
            raise VectorValidationError("向量分量必须为有限数值")
        fval = float(item)
        if not math.isfinite(fval):
            raise VectorValidationError("向量包含非有限数值")
        vals.append(fval)
        sq_sum += fval * fval

    raw_norm = math.sqrt(sq_sum)
    if not math.isfinite(raw_norm) or raw_norm <= 0.0:
        raise VectorValidationError("向量范数必须大于 0")

    if np is not None:
        arr = np.asarray(vals, dtype="<f4")
        f32_norm = float(np.linalg.norm(arr))
        if not math.isfinite(f32_norm) or f32_norm <= 0.0:
            raise VectorValidationError("float32 向量范数无效")
        arr = (arr / np.float32(f32_norm)).astype("<f4", copy=False)
        blob = arr.tobytes()
        unit_list = arr.tolist()
    else:
        unit = [v / raw_norm for v in vals]
        blob = struct.pack(f"<{dim}f", *unit)
        unpacked = list(struct.unpack(f"<{dim}f", blob))
        n2 = math.sqrt(sum(x * x for x in unpacked)) or 1.0
        unit_f32 = [x / n2 for x in unpacked]
        blob = struct.pack(f"<{dim}f", *unit_f32)
        unit_list = list(struct.unpack(f"<{dim}f", blob))

    b64 = base64.b64encode(blob).decode("ascii")
    return blob, b64, round(raw_norm, 6), unit_list


def encode_raw_f32_base64(vector: Sequence[float]) -> str:
    """将任意有限浮点向量按原值（不强制单位化）编码为紧凑 little-endian float32 base64，供 Redis Embedding 缓存使用。"""
    if isinstance(vector, (str, bytes, bytearray)) or not isinstance(vector, Sequence) or not vector:
        raise VectorValidationError("向量不能为空")
    dim = len(vector)
    if dim > 8192:
        raise VectorValidationError("向量维度超出上限 8192")
    vals: list[float] = []
    for item in vector:
        if isinstance(item, bool) or not isinstance(item, (int, float)):
            raise VectorValidationError("向量分量必须为有限数值")
        fval = float(item)
        if not math.isfinite(fval):
            raise VectorValidationError("向量包含非有限数值")
        vals.append(fval)
    if np is not None:
        arr = np.asarray(vals, dtype="<f4")
        if not bool(np.all(np.isfinite(arr))):
            raise VectorValidationError("float32 溢出为非有限值")
        blob = arr.tobytes()
    else:
        blob = struct.pack(f"<{dim}f", *vals)
        if not all(math.isfinite(x) for x in struct.unpack(f"<{dim}f", blob)):
            raise VectorValidationError("float32 溢出为非有限值")
    return base64.b64encode(blob).decode("ascii")


def decode_f32_blob(blob: bytes | bytearray | memoryview, expected_dim: int | None = None) -> list[float]:
    """校验并解码 IEEE-754 little-endian float32 二进制向量。"""
    raw = bytes(blob)
    if not raw or len(raw) % 4 != 0:
        raise VectorValidationError("vector_blob 字节长度非法")
    dim = len(raw) // 4
    if dim < 1 or dim > 8192:
        raise VectorValidationError("vector_blob 维度超出合法范围")
    if expected_dim is not None and expected_dim > 0 and dim != expected_dim:
        raise VectorValidationError("vector_blob 维度与声明的 embeddingDim 不一致")
    if np is not None:
        arr = np.frombuffer(raw, dtype="<f4")
        if not bool(np.all(np.isfinite(arr))):
            raise VectorValidationError("vector_blob 含非有限浮点值")
        return arr.astype(np.float32, copy=True).tolist()
    vals = list(struct.unpack(f"<{dim}f", raw))
    if not all(math.isfinite(v) for v in vals):
        raise VectorValidationError("vector_blob 含非有限浮点值")
    return vals


def decode_f32_base64(b64: str, expected_dim: int | None = None) -> tuple[bytes, list[float]]:
    if not isinstance(b64, str) or not b64.strip():
        raise VectorValidationError("vectorBase64 不能为空")
    try:
        raw = base64.b64decode(b64.strip(), validate=True)
    except Exception:
        raise VectorValidationError("vectorBase64 不是合法 Base64 编码") from None
    vals = decode_f32_blob(raw, expected_dim=expected_dim)
    return raw, vals


def _normalize_attr_scalar(raw_val: Any) -> str:
    if raw_val is None:
        return ""
    if isinstance(raw_val, bool):
        return "true" if raw_val else "false"
    if isinstance(raw_val, (int, float)):
        return str(raw_val) if math.isfinite(raw_val) else ""
    if isinstance(raw_val, (list, tuple, set, frozenset)):
        parts: list[str] = []
        for item in raw_val:
            for tok in _normalize_attr_scalar(item).split(","):
                clean = tok.strip()
                if clean and clean not in parts:
                    parts.append(clean)
        return ",".join(parts)
    parts = []
    for tok in str(raw_val).split(","):
        clean = tok.strip()
        if clean and clean not in parts:
            parts.append(clean)
    return ",".join(parts)


def _parse_filter_meta(raw: Any) -> tuple[int, dict[str, str]]:
    """从 filter_meta_json 提取 (min_price_cent, attributes)。"""
    if raw is None or raw == "":
        return 0, {}
    data: Any = raw
    if isinstance(raw, (bytes, bytearray)):
        try:
            data = json.loads(raw.decode("utf-8"))
        except Exception:
            return 0, {}
    elif isinstance(raw, str):
        try:
            data = json.loads(raw)
        except Exception:
            return 0, {}
    if not isinstance(data, Mapping):
        return 0, {}
    raw_price = data.get("minPriceCent", data.get("min_price_cent", 0))
    min_price = int(raw_price) if isinstance(raw_price, (int, float)) and not isinstance(raw_price, bool) and math.isfinite(raw_price) else 0
    raw_attrs = data.get("attributes")
    attrs: dict[str, str] = {}
    if isinstance(raw_attrs, Mapping):
        for k, v in raw_attrs.items():
            if isinstance(k, str) and k.strip() and v is not None:
                norm_v = _normalize_attr_scalar(v)[:128]
                if norm_v:
                    attrs[k.strip()[:64]] = norm_v
    return max(0, min_price), attrs


def _coerce_datetime_epoch(val: Any) -> float:
    if val is None:
        return time.time()
    if isinstance(val, (int, float)) and not isinstance(val, bool):
        return float(val)
    if isinstance(val, datetime):
        if val.tzinfo is None:
            return val.replace(tzinfo=timezone.utc).timestamp()
        return val.timestamp()
    if isinstance(val, str):
        try:
            dt = datetime.fromisoformat(val.replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt.timestamp()
        except ValueError:
            return time.time()
    return time.time()


@dataclass(frozen=True)
class ProductVectorRow:
    product_id: str
    merchant_id: str
    category_code: str
    is_active: bool
    source_version: int
    content_hash: str
    embedding_model: str
    embedding_dim: int
    vector_blob: bytes
    vector_norm: float = 1.0
    sync_status: str = "SYNCED"
    min_price_cent: int = 0
    attributes: dict[str, str] = field(default_factory=dict)
    index_text: str = ""
    updated_at: float = field(default_factory=time.time)


@dataclass(frozen=True)
class KnowledgeChunkRow:
    chunk_id: str
    document_id: str
    root_id: str
    base_id: str
    merchant_id: str | None
    visibility: str
    document_version: int
    source_version: int
    ordinal: int
    title: str
    body: str
    content_hash: str
    external_allowed: bool
    is_active: bool
    embedding_model: str
    embedding_dim: int
    vector_blob: bytes
    vector_norm: float = 1.0
    sync_status: str = "SYNCED"
    updated_at: float = field(default_factory=time.time)


@dataclass(frozen=True)
class IndexMetaRow:
    index_scope: str
    active_model: str = ""
    active_dim: int = 0
    milvus_collection: str = ""
    rebuild_status: str = "IDLE"
    rebuild_generation: int = 1


@dataclass(frozen=True)
class FallbackReadiness:
    ok: bool
    reason: str
    active_count: int
    estimated_memory_bytes: int


def assert_readonly_sql(sql: str) -> str:
    """应用层强制 SQL 只读与表名白名单双重校验。"""
    if not isinstance(sql, str) or not sql.strip():
        raise ReadOnlyViolationError("SQL 语句不能为空")
    stripped = sql.strip()
    if stripped.upper() == _SAFE_READONLY_INIT_SQL:
        return stripped
    if ";" in stripped.rstrip(";"):
        raise ReadOnlyViolationError("禁止多语句 SQL 执行")
    if FORBIDDEN_SQL_PREFIX_RE.match(stripped) or _WRITE_KEYWORD_ANYWHERE_RE.search(stripped):
        raise ReadOnlyViolationError("Python 向量服务严禁执行任何写 SQL")
    if not re.match(r"^\s*SELECT\b", stripped, re.IGNORECASE):
        raise ReadOnlyViolationError("Python 向量服务仅允许执行 SELECT 只读查询")
    if FORBIDDEN_TABLE_RE.search(stripped):
        raise ReadOnlyViolationError("严禁访问交易表或非授权表")
    referenced_tables = re.findall(r"\b(?:FROM|JOIN)\s+`?([a-zA-Z0-9_]+)`?", stripped, re.IGNORECASE)
    for tbl in referenced_tables:
        if tbl.lower() not in ALLOWED_VECTOR_TABLES:
            raise ReadOnlyViolationError(f"表 {tbl} 不在 campus_ai_ro 只读白名单内")
    return stripped


class ReadOnlyConnectionWrapper:
    """包装 DB-API 连接：在初始化时强制执行 `SET SESSION TRANSACTION READ ONLY`，并拦截任何写 SQL。"""

    def __init__(self, raw_conn: Any):
        self._conn = raw_conn
        self._enforce_session_readonly()

    def _enforce_session_readonly(self) -> None:
        cur = self._conn.cursor()
        try:
            cur.execute(_SAFE_READONLY_INIT_SQL)
        finally:
            close_fn = getattr(cur, "close", None)
            if callable(close_fn):
                close_fn()

    def cursor(self, cursor_cls: Any = None) -> ReadOnlyCursorWrapper:
        if cursor_cls is not None:
            try:
                raw_cur = self._conn.cursor(cursor_cls)
            except TypeError:
                raw_cur = self._conn.cursor()
        else:
            raw_cur = self._conn.cursor()
        return ReadOnlyCursorWrapper(raw_cur)

    def close(self) -> None:
        close_fn = getattr(self._conn, "close", None)
        if callable(close_fn):
            close_fn()

    def __enter__(self) -> ReadOnlyConnectionWrapper:
        return self

    def __exit__(self, *_: Any) -> None:
        self.close()


class ReadOnlyCursorWrapper:
    def __init__(self, raw_cursor: Any):
        self._cursor = raw_cursor

    def execute(self, sql: str, params: Any = None) -> Any:
        checked = assert_readonly_sql(sql)
        if params is None:
            return self._cursor.execute(checked)
        return self._cursor.execute(checked, params)

    def executemany(self, sql: str, seq_of_params: Any) -> Any:
        raise ReadOnlyViolationError("Python 只读连接禁止 executemany 写操作")

    def fetchone(self) -> Any:
        return self._cursor.fetchone()

    def fetchmany(self, size: int = 256) -> Any:
        fetchmany_fn = getattr(self._cursor, "fetchmany", None)
        if callable(fetchmany_fn):
            return fetchmany_fn(size)
        rows = []
        for _ in range(size):
            item = self._cursor.fetchone()
            if item is None:
                break
            rows.append(item)
        return rows

    def fetchall(self) -> Any:
        return self._cursor.fetchall()

    def close(self) -> None:
        close_fn = getattr(self._cursor, "close", None)
        if callable(close_fn):
            close_fn()

    def __iter__(self):
        return iter(self._cursor)

    def __enter__(self) -> ReadOnlyCursorWrapper:
        return self

    def __exit__(self, *_: Any) -> None:
        self.close()


class MemoryVectorSource:
    """单测与离线基准评测使用的线程安全内存向量事实源（与 MySQL 3 张投影表字段及状态机完全同构）。"""

    storage_kind = "MEMORY"

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._closed = False
        self._products: dict[str, ProductVectorRow] = {}
        self._knowledge_chunks: dict[str, KnowledgeChunkRow] = {}
        self._doc_fingerprints: dict[str, tuple[str, str, int]] = {}
        self._index_meta: dict[str, IndexMetaRow] = {
            "PRODUCT": IndexMetaRow(index_scope="PRODUCT"),
            "KNOWLEDGE": IndexMetaRow(index_scope="KNOWLEDGE"),
        }

    def _ensure_open(self) -> None:
        if self._closed:
            raise VectorSourceUnavailableError("内存向量投影源已关闭")

    def ping(self) -> bool:
        with self._lock:
            return not self._closed

    def close(self) -> None:
        with self._lock:
            self._closed = True

    def set_index_meta(self, meta: IndexMetaRow) -> None:
        with self._lock:
            self._ensure_open()
            self._index_meta[meta.index_scope] = meta

    def get_index_meta(self, scope: str) -> IndexMetaRow:
        with self._lock:
            self._ensure_open()
            return self._index_meta.get(scope, IndexMetaRow(index_scope=scope))

    def put_product(self, row: ProductVectorRow) -> bool:
        """按 source_version 幂等写入内存投影（仅当 incoming.source_version >= existing.source_version 生效）。"""
        with self._lock:
            self._ensure_open()
            existing = self._products.get(row.product_id)
            if existing is not None and row.source_version < existing.source_version:
                return False
            self._products[row.product_id] = row
            return True

    def deactivate_product(self, product_id: str, *, source_version: int | None = None, sync_status: str = "DELETED") -> bool:
        with self._lock:
            self._ensure_open()
            existing = self._products.get(product_id)
            if existing is None:
                return False
            if source_version is not None and source_version < existing.source_version:
                return False
            next_ver = source_version if source_version is not None else (existing.source_version + 1)
            self._products[product_id] = ProductVectorRow(
                product_id=existing.product_id,
                merchant_id=existing.merchant_id,
                category_code=existing.category_code,
                is_active=False,
                source_version=next_ver,
                content_hash=existing.content_hash,
                embedding_model=existing.embedding_model,
                embedding_dim=existing.embedding_dim,
                vector_blob=existing.vector_blob,
                vector_norm=existing.vector_norm,
                sync_status=sync_status,
                min_price_cent=existing.min_price_cent,
                attributes=dict(existing.attributes),
                index_text=existing.index_text,
                updated_at=time.time(),
            )
            return True

    def get_doc_fingerprint(self, document_id: str) -> tuple[str, str, int] | None:
        with self._lock:
            self._ensure_open()
            return self._doc_fingerprints.get(document_id)

    def put_knowledge_document(
        self,
        document_id: str,
        *,
        fingerprint: str,
        model: str,
        version: int,
        chunks: Sequence[KnowledgeChunkRow],
    ) -> None:
        with self._lock:
            self._ensure_open()
            stale = [cid for cid, c in self._knowledge_chunks.items() if c.document_id == document_id]
            for cid in stale:
                self._knowledge_chunks.pop(cid, None)
            for chunk in chunks:
                self._knowledge_chunks[chunk.chunk_id] = chunk
            self._doc_fingerprints[document_id] = (fingerprint, model, version)

    def put_knowledge_chunks(self, chunks: Sequence[KnowledgeChunkRow]) -> int:
        written = 0
        with self._lock:
            self._ensure_open()
            for chunk in chunks:
                existing = self._knowledge_chunks.get(chunk.chunk_id)
                if existing is not None and chunk.source_version < existing.source_version:
                    continue
                self._knowledge_chunks[chunk.chunk_id] = chunk
                written += 1
        return written

    def delete_knowledge_document(self, document_id: str) -> int:
        with self._lock:
            self._ensure_open()
            stale = [cid for cid, c in self._knowledge_chunks.items() if c.document_id == document_id]
            for cid in stale:
                self._knowledge_chunks.pop(cid, None)
            self._doc_fingerprints.pop(document_id, None)
            return len(stale)

    def load_active_products(self, *, active_model: str, active_dim: int) -> tuple[list[ProductVectorRow], float]:
        with self._lock:
            self._ensure_open()
            watermark = 0.0
            out: list[ProductVectorRow] = []
            for row in self._products.values():
                watermark = max(watermark, row.updated_at)
                if (
                    row.is_active
                    and row.sync_status in ("EMBEDDED", "SYNCED")
                    and row.vector_blob
                    and (not active_model or row.embedding_model == active_model)
                    and (active_dim <= 0 or row.embedding_dim == active_dim)
                ):
                    out.append(row)
            out.sort(key=lambda r: r.product_id)
            return out, (watermark or time.time())

    def load_delta_products(self, *, since_epoch: float) -> tuple[list[ProductVectorRow], float]:
        with self._lock:
            self._ensure_open()
            cutoff = max(0.0, since_epoch - 2.0)
            max_ts = since_epoch
            out: list[ProductVectorRow] = []
            for row in self._products.values():
                if row.updated_at >= cutoff:
                    out.append(row)
                    max_ts = max(max_ts, row.updated_at)
            out.sort(key=lambda r: (r.updated_at, r.product_id))
            return out, max_ts

    def load_active_knowledge_chunks(
        self,
        *,
        allowed_doc_ids: Sequence[str] | None = None,
    ) -> list[KnowledgeChunkRow]:
        with self._lock:
            self._ensure_open()
            allowed_set = set(allowed_doc_ids) if allowed_doc_ids is not None else None
            out = [
                c
                for c in self._knowledge_chunks.values()
                if c.is_active
                and c.sync_status in ("EMBEDDED", "SYNCED")
                and (allowed_set is None or c.document_id in allowed_set)
            ]
            out.sort(key=lambda c: (c.document_id, c.ordinal))
            return out

    def load_delta_knowledge_chunks(self, *, since_epoch: float) -> tuple[list[KnowledgeChunkRow], float]:
        with self._lock:
            self._ensure_open()
            cutoff = max(0.0, since_epoch - 2.0)
            max_ts = since_epoch
            out: list[KnowledgeChunkRow] = []
            for chunk in self._knowledge_chunks.values():
                if chunk.updated_at >= cutoff:
                    out.append(chunk)
                    max_ts = max(max_ts, chunk.updated_at)
            out.sort(key=lambda c: (c.updated_at, c.chunk_id))
            return out, max_ts

    def list_doc_titles(self) -> list[tuple[str, str]]:
        with self._lock:
            self._ensure_open()
            seen: dict[str, str] = {}
            for chunk in sorted(self._knowledge_chunks.values(), key=lambda c: (c.document_id, c.ordinal)):
                if chunk.is_active and chunk.document_id not in seen:
                    seen[chunk.document_id] = chunk.title
            return list(seen.items())

    def check_fallback_readiness(
        self,
        *,
        scope: str,
        expected_model: str,
        expected_dim: int,
        max_memory_mb: int,
        allowed_doc_ids: Sequence[str] | None = None,
        external_doc_ids: Iterable[str] | None = None,
    ) -> FallbackReadiness:
        with self._lock:
            self._ensure_open()
            meta = self._index_meta.get(scope.upper())
            if meta is not None and meta.rebuild_status != "IDLE":
                return FallbackReadiness(False, f"REBUILD_IN_PROGRESS:{meta.rebuild_status}", 0, 0)

            est_bytes = self.estimate_total_memory_bytes()
            if est_bytes > max_memory_mb * 1024 * 1024:
                return FallbackReadiness(False, "EXACT_MAX_MEMORY_EXCEEDED", 0, est_bytes)

            if scope == "product":
                active_rows = [r for r in self._products.values() if r.is_active]
                if not active_rows:
                    return FallbackReadiness(False, "EMPTY_EXACT_PRODUCT_INDEX", 0, est_bytes)
                for row in active_rows:
                    if row.sync_status not in ("EMBEDDED", "SYNCED") or not row.vector_blob:
                        return FallbackReadiness(False, "INCOMPLETE_PRODUCT_VECTORS", len(active_rows), est_bytes)
                    if expected_model and row.embedding_model != expected_model:
                        return FallbackReadiness(False, "PRODUCT_EMBEDDING_MODEL_MISMATCH", len(active_rows), est_bytes)
                    if expected_dim > 0 and (row.embedding_dim != expected_dim or len(row.vector_blob) != expected_dim * 4):
                        return FallbackReadiness(False, "PRODUCT_EMBEDDING_DIM_MISMATCH", len(active_rows), est_bytes)
                return FallbackReadiness(True, "OK", len(active_rows), est_bytes)

            allowed_set = set(allowed_doc_ids or ())
            egress_set = set(external_doc_ids or ())
            target_docs = allowed_set & egress_set if allowed_set else egress_set
            active_chunks = [
                c
                for c in self._knowledge_chunks.values()
                if c.is_active and c.external_allowed and (not target_docs or c.document_id in target_docs)
            ]
            if not active_chunks:
                return FallbackReadiness(False, "EMPTY_EXACT_KNOWLEDGE_INDEX", 0, est_bytes)
            for chunk in active_chunks:
                if chunk.sync_status not in ("EMBEDDED", "SYNCED") or not chunk.vector_blob:
                    return FallbackReadiness(False, "INCOMPLETE_KNOWLEDGE_VECTORS", len(active_chunks), est_bytes)
                if expected_model and chunk.embedding_model != expected_model:
                    return FallbackReadiness(False, "KNOWLEDGE_EMBEDDING_MODEL_MISMATCH", len(active_chunks), est_bytes)
                if expected_dim > 0 and (chunk.embedding_dim != expected_dim or len(chunk.vector_blob) != expected_dim * 4):
                    return FallbackReadiness(False, "KNOWLEDGE_EMBEDDING_DIM_MISMATCH", len(active_chunks), est_bytes)
            return FallbackReadiness(True, "OK", len(active_chunks), est_bytes)

    def estimate_total_memory_bytes(self) -> int:
        with self._lock:
            prod_bytes = sum(len(r.vector_blob) + 256 for r in self._products.values() if r.is_active)
            kb_bytes = sum(len(c.vector_blob) + len(c.body.encode("utf-8")) + 256 for c in self._knowledge_chunks.values() if c.is_active)
            return prod_bytes + kb_bytes

    def get_sync_backlog(self) -> dict[tuple[str, str], int]:
        """实时统计未同步状态积压量，严禁将 PENDING/EMBEDDED/FAILED/PENDING_DELETE 计为 SYNCED。"""
        backlog: dict[tuple[str, str], int] = {
            ("product", "PENDING"): 0,
            ("product", "EMBEDDED"): 0,
            ("product", "FAILED"): 0,
            ("product", "PENDING_DELETE"): 0,
            ("knowledge", "PENDING"): 0,
            ("knowledge", "EMBEDDED"): 0,
            ("knowledge", "FAILED"): 0,
        }
        with self._lock:
            if self._closed:
                return backlog
            for p in self._products.values():
                key = ("product", p.sync_status)
                if key in backlog:
                    backlog[key] += 1
            for c in self._knowledge_chunks.values():
                key = ("knowledge", c.sync_status)
                if key in backlog:
                    backlog[key] += 1
        return backlog


class MySqlReadOnlyVectorSource:
    """基于 `campus_ai_ro` 只读账号与 `SET SESSION TRANSACTION READ ONLY` 的流式 MySQL 向量投影加载器。"""

    storage_kind = "MYSQL_RO"

    def __init__(
        self,
        settings: Settings,
        *,
        connect_factory: Callable[..., Any] | None = None,
        connect_timeout: float = 5.0,
        read_timeout: float = 15.0,
    ) -> None:
        self.settings = settings
        self._connect_factory = connect_factory
        self._connect_timeout = max(0.5, float(connect_timeout))
        self._read_timeout = max(1.0, float(read_timeout))
        self._closed = False
        self._backlog_lock = threading.Lock()
        self._cached_backlog: tuple[float, dict[tuple[str, str], int]] | None = None

    def _build_ssl_param(self) -> dict[str, Any] | None:
        mode = (self.settings.mysql_ro_ssl_mode or "DISABLED").upper()
        if mode == "DISABLED":
            return None
        ctx = ssl.create_default_context()
        if mode in ("PREFERRED", "REQUIRED"):
            ctx.check_hostname = False
            ctx.verify_mode = ssl.CERT_NONE
        elif mode == "VERIFY_CA":
            ctx.check_hostname = False
            ctx.verify_mode = ssl.CERT_REQUIRED
        else:  # VERIFY_IDENTITY
            ctx.check_hostname = True
            ctx.verify_mode = ssl.CERT_REQUIRED
        return {"ssl": ctx}

    def open_readonly_connection(self) -> ReadOnlyConnectionWrapper:
        if self._closed:
            raise VectorSourceUnavailableError("MySQL 只读向量加载器已关闭")
        try:
            if self._connect_factory is not None:
                raw_conn = self._connect_factory()
            else:
                import pymysql

                conn_kwargs: dict[str, Any] = {
                    "host": self.settings.mysql_ro_host,
                    "port": int(self.settings.mysql_ro_port),
                    "user": self.settings.mysql_ro_user,
                    "password": self.settings.mysql_ro_password,
                    "database": self.settings.mysql_ro_db,
                    "charset": "utf8mb4",
                    "autocommit": True,
                    "connect_timeout": self._connect_timeout,
                    "read_timeout": self._read_timeout,
                    "write_timeout": self._connect_timeout,
                }
                ssl_kw = self._build_ssl_param()
                if ssl_kw:
                    conn_kwargs.update(ssl_kw)
                raw_conn = pymysql.connect(**conn_kwargs)
            return ReadOnlyConnectionWrapper(raw_conn)
        except ReadOnlyViolationError:
            raise
        except Exception as error:
            failure("mysql.vector_load", error)
            raise VectorSourceUnavailableError("MySQL 只读向量事实源连接不可用") from None

    def _streaming_cursor_cls(self) -> Any:
        if self._connect_factory is not None:
            return None
        try:
            import pymysql.cursors

            return pymysql.cursors.SSCursor
        except Exception:
            return None

    def ping(self) -> bool:
        if self._closed:
            return False
        try:
            with self.open_readonly_connection() as conn:
                with conn.cursor() as cur:
                    cur.execute("SELECT 1")
                    row = cur.fetchone()
                    return row is not None
        except Exception:
            return False

    def close(self) -> None:
        self._closed = True

    @staticmethod
    def _row_to_product(row: Any) -> ProductVectorRow:
        if isinstance(row, Mapping):
            product_id = str(row["product_id"])
            merchant_id = str(row["merchant_id"])
            category_code = str(row.get("category_code") or "")
            is_active = bool(int(row.get("is_active", 0)))
            source_version = int(row.get("source_version", 1))
            content_hash = str(row.get("content_hash") or "")
            embedding_model = str(row.get("embedding_model") or "")
            embedding_dim = int(row.get("embedding_dim") or 0)
            vector_blob = bytes(row.get("vector_blob") or b"")
            vector_norm = float(row.get("vector_norm") or 0.0)
            sync_status = str(row.get("sync_status") or "PENDING")
            filter_meta_raw = row.get("filter_meta_json")
            index_text = str(row.get("index_text") or "")
            updated_at = _coerce_datetime_epoch(row.get("updated_at"))
        else:
            (
                product_id,
                merchant_id,
                category_code,
                is_active_raw,
                source_version,
                content_hash,
                embedding_model,
                embedding_dim,
                vector_blob_raw,
                vector_norm,
                sync_status,
                filter_meta_raw,
                index_text,
                updated_at_raw,
            ) = row
            product_id = str(product_id)
            merchant_id = str(merchant_id)
            category_code = str(category_code or "")
            is_active = bool(int(is_active_raw or 0))
            source_version = int(source_version or 1)
            content_hash = str(content_hash or "")
            embedding_model = str(embedding_model or "")
            embedding_dim = int(embedding_dim or 0)
            vector_blob = bytes(vector_blob_raw or b"")
            vector_norm = float(vector_norm or 0.0)
            sync_status = str(sync_status or "PENDING")
            index_text = str(index_text or "")
            updated_at = _coerce_datetime_epoch(updated_at_raw)
        min_price, attrs = _parse_filter_meta(filter_meta_raw)
        return ProductVectorRow(
            product_id=product_id,
            merchant_id=merchant_id,
            category_code=category_code,
            is_active=is_active,
            source_version=source_version,
            content_hash=content_hash,
            embedding_model=embedding_model,
            embedding_dim=embedding_dim,
            vector_blob=vector_blob,
            vector_norm=vector_norm,
            sync_status=sync_status,
            min_price_cent=min_price,
            attributes=attrs,
            index_text=index_text,
            updated_at=updated_at,
        )

    @staticmethod
    def _row_to_chunk(row: Any) -> KnowledgeChunkRow:
        if isinstance(row, Mapping):
            return KnowledgeChunkRow(
                chunk_id=str(row["chunk_id"]),
                document_id=str(row["document_id"]),
                root_id=str(row.get("root_id") or ""),
                base_id=str(row.get("base_id") or ""),
                merchant_id=str(row["merchant_id"]) if row.get("merchant_id") is not None else None,
                visibility=str(row.get("visibility") or "PUBLIC"),
                document_version=int(row.get("document_version") or 1),
                source_version=int(row.get("source_version") or 1),
                ordinal=int(row.get("ordinal") or 0),
                title=str(row.get("title") or ""),
                body=str(row.get("body") or ""),
                content_hash=str(row.get("content_hash") or ""),
                external_allowed=bool(int(row.get("external_allowed", 0))),
                is_active=bool(int(row.get("is_active", 0))),
                embedding_model=str(row.get("embedding_model") or ""),
                embedding_dim=int(row.get("embedding_dim") or 0),
                vector_blob=bytes(row.get("vector_blob") or b""),
                vector_norm=float(row.get("vector_norm") or 0.0),
                sync_status=str(row.get("sync_status") or "PENDING"),
                updated_at=_coerce_datetime_epoch(row.get("updated_at")),
            )
        (
            chunk_id,
            document_id,
            root_id,
            base_id,
            merchant_id,
            visibility,
            document_version,
            source_version,
            ordinal,
            title,
            body,
            content_hash,
            external_allowed,
            is_active,
            embedding_model,
            embedding_dim,
            vector_blob,
            vector_norm,
            sync_status,
            updated_at,
        ) = row
        return KnowledgeChunkRow(
            chunk_id=str(chunk_id),
            document_id=str(document_id),
            root_id=str(root_id or ""),
            base_id=str(base_id or ""),
            merchant_id=str(merchant_id) if merchant_id is not None else None,
            visibility=str(visibility or "PUBLIC"),
            document_version=int(document_version or 1),
            source_version=int(source_version or 1),
            ordinal=int(ordinal or 0),
            title=str(title or ""),
            body=str(body or ""),
            content_hash=str(content_hash or ""),
            external_allowed=bool(int(external_allowed or 0)),
            is_active=bool(int(is_active or 0)),
            embedding_model=str(embedding_model or ""),
            embedding_dim=int(embedding_dim or 0),
            vector_blob=bytes(vector_blob or b""),
            vector_norm=float(vector_norm or 0.0),
            sync_status=str(sync_status or "PENDING"),
            updated_at=_coerce_datetime_epoch(updated_at),
        )

    def get_index_meta(self, scope: str) -> IndexMetaRow:
        sql = (
            "SELECT index_scope, active_model, active_dim, milvus_collection, rebuild_status, rebuild_generation "
            "FROM ai_vector_index_meta WHERE index_scope = %s"
        )
        with self.open_readonly_connection() as conn:
            with conn.cursor() as cur:
                cur.execute(sql, (scope.upper(),))
                row = cur.fetchone()
                if row is None:
                    return IndexMetaRow(index_scope=scope.upper())
                if isinstance(row, Mapping):
                    return IndexMetaRow(
                        index_scope=str(row["index_scope"]),
                        active_model=str(row.get("active_model") or ""),
                        active_dim=int(row.get("active_dim") or 0),
                        milvus_collection=str(row.get("milvus_collection") or ""),
                        rebuild_status=str(row.get("rebuild_status") or "IDLE"),
                        rebuild_generation=int(row.get("rebuild_generation") or 1),
                    )
                return IndexMetaRow(
                    index_scope=str(row[0]),
                    active_model=str(row[1] or ""),
                    active_dim=int(row[2] or 0),
                    milvus_collection=str(row[3] or ""),
                    rebuild_status=str(row[4] or "IDLE"),
                    rebuild_generation=int(row[5] or 1),
                )

    @observed("mysql.vector_load")
    def load_active_products(self, *, active_model: str, active_dim: int) -> tuple[list[ProductVectorRow], float]:
        clauses = ["is_active = 1", "sync_status IN ('EMBEDDED', 'SYNCED')", "vector_blob IS NOT NULL"]
        params: list[Any] = []
        if active_model:
            clauses.append("embedding_model = %s")
            params.append(active_model)
        if active_dim > 0:
            clauses.append("embedding_dim = %s")
            params.append(int(active_dim))
        sql = (
            "SELECT product_id, merchant_id, category_code, is_active, source_version, content_hash, "
            "embedding_model, embedding_dim, vector_blob, vector_norm, sync_status, filter_meta_json, index_text, updated_at "
            "FROM ai_product_vector WHERE " + " AND ".join(clauses) + " ORDER BY product_id"
        )
        out: list[ProductVectorRow] = []
        watermark = 0.0
        ss_cls = self._streaming_cursor_cls()
        with self.open_readonly_connection() as conn:
            with conn.cursor(ss_cls) as cur:
                cur.execute(sql, tuple(params) if params else None)
                while True:
                    batch = cur.fetchmany(256)
                    if not batch:
                        break
                    for raw in batch:
                        parsed = self._row_to_product(raw)
                        if parsed.vector_blob:
                            out.append(parsed)
                            watermark = max(watermark, parsed.updated_at)
        return out, (watermark or time.time())

    def load_delta_products(self, *, since_epoch: float) -> tuple[list[ProductVectorRow], float]:
        cutoff_dt = datetime.fromtimestamp(max(0.0, since_epoch - 2.0), tz=timezone.utc).replace(tzinfo=None)
        sql = (
            "SELECT product_id, merchant_id, category_code, is_active, source_version, content_hash, "
            "embedding_model, embedding_dim, vector_blob, vector_norm, sync_status, filter_meta_json, index_text, updated_at "
            "FROM ai_product_vector WHERE updated_at >= %s ORDER BY updated_at, product_id"
        )
        out: list[ProductVectorRow] = []
        max_ts = since_epoch
        with self.open_readonly_connection() as conn:
            with conn.cursor() as cur:
                cur.execute(sql, (cutoff_dt,))
                for raw in cur.fetchall() or ():
                    parsed = self._row_to_product(raw)
                    out.append(parsed)
                    max_ts = max(max_ts, parsed.updated_at)
        return out, max_ts

    @observed("mysql.vector_load")
    def load_active_knowledge_chunks(
        self,
        *,
        allowed_doc_ids: Sequence[str] | None = None,
    ) -> list[KnowledgeChunkRow]:
        base_cols = (
            "chunk_id, document_id, root_id, base_id, merchant_id, visibility, document_version, source_version, "
            "ordinal, title, body, content_hash, external_allowed, is_active, embedding_model, embedding_dim, "
            "vector_blob, vector_norm, sync_status, updated_at"
        )
        out: list[KnowledgeChunkRow] = []
        ss_cls = self._streaming_cursor_cls()
        with self.open_readonly_connection() as conn:
            if allowed_doc_ids is None:
                sql = (
                    f"SELECT {base_cols} FROM ai_knowledge_chunk "
                    "WHERE is_active = 1 AND sync_status IN ('EMBEDDED', 'SYNCED') "
                    "ORDER BY document_id, ordinal"
                )
                with conn.cursor(ss_cls) as cur:
                    cur.execute(sql)
                    while True:
                        batch = cur.fetchmany(256)
                        if not batch:
                            break
                        for raw in batch:
                            out.append(self._row_to_chunk(raw))
            else:
                unique_ids = list(dict.fromkeys(allowed_doc_ids))
                if not unique_ids:
                    return []
                with conn.cursor() as cur:
                    for start in range(0, len(unique_ids), 200):
                        batch_ids = unique_ids[start : start + 200]
                        placeholders = ",".join("%s" for _ in batch_ids)
                        sql = (
                            f"SELECT {base_cols} FROM ai_knowledge_chunk "
                            f"WHERE is_active = 1 AND sync_status IN ('EMBEDDED', 'SYNCED') "
                            f"AND document_id IN ({placeholders}) ORDER BY document_id, ordinal"
                        )
                        cur.execute(sql, tuple(batch_ids))
                        for raw in cur.fetchall() or ():
                            out.append(self._row_to_chunk(raw))
        out.sort(key=lambda c: (c.document_id, c.ordinal))
        return out

    def load_delta_knowledge_chunks(self, *, since_epoch: float) -> tuple[list[KnowledgeChunkRow], float]:
        cutoff_dt = datetime.fromtimestamp(max(0.0, since_epoch - 2.0), tz=timezone.utc).replace(tzinfo=None)
        base_cols = (
            "chunk_id, document_id, root_id, base_id, merchant_id, visibility, document_version, source_version, "
            "ordinal, title, body, content_hash, external_allowed, is_active, embedding_model, embedding_dim, "
            "vector_blob, vector_norm, sync_status, updated_at"
        )
        sql = f"SELECT {base_cols} FROM ai_knowledge_chunk WHERE updated_at >= %s ORDER BY updated_at, chunk_id"
        out: list[KnowledgeChunkRow] = []
        max_ts = since_epoch
        with self.open_readonly_connection() as conn:
            with conn.cursor() as cur:
                cur.execute(sql, (cutoff_dt,))
                for raw in cur.fetchall() or ():
                    parsed = self._row_to_chunk(raw)
                    out.append(parsed)
                    max_ts = max(max_ts, parsed.updated_at)
        return out, max_ts

    def list_doc_titles(self) -> list[tuple[str, str]]:
        sql = (
            "SELECT DISTINCT document_id, title FROM ai_knowledge_chunk "
            "WHERE is_active = 1 AND sync_status IN ('EMBEDDED', 'SYNCED') ORDER BY document_id"
        )
        with self.open_readonly_connection() as conn:
            with conn.cursor() as cur:
                cur.execute(sql)
                out: list[tuple[str, str]] = []
                for row in cur.fetchall() or ():
                    if isinstance(row, Mapping):
                        out.append((str(row["document_id"]), str(row["title"])))
                    else:
                        out.append((str(row[0]), str(row[1])))
                return out

    def check_fallback_readiness(
        self,
        *,
        scope: str,
        expected_model: str,
        expected_dim: int,
        max_memory_mb: int,
        allowed_doc_ids: Sequence[str] | None = None,
        external_doc_ids: Iterable[str] | None = None,
    ) -> FallbackReadiness:
        meta = self.get_index_meta("PRODUCT" if scope == "product" else "KNOWLEDGE")
        if meta.rebuild_status != "IDLE":
            return FallbackReadiness(False, f"REBUILD_IN_PROGRESS:{meta.rebuild_status}", 0, 0)

        with self.open_readonly_connection() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT COALESCE(SUM(OCTET_LENGTH(vector_blob) + 256), 0) FROM ai_product_vector WHERE is_active = 1"
                )
                p_mem_row = cur.fetchone()
                p_mem = int(next(iter(p_mem_row.values())) if isinstance(p_mem_row, Mapping) else (p_mem_row[0] or 0))

                cur.execute(
                    "SELECT COALESCE(SUM(OCTET_LENGTH(vector_blob) + OCTET_LENGTH(body) + 256), 0) "
                    "FROM ai_knowledge_chunk WHERE is_active = 1"
                )
                k_mem_row = cur.fetchone()
                k_mem = int(next(iter(k_mem_row.values())) if isinstance(k_mem_row, Mapping) else (k_mem_row[0] or 0))
                est_bytes = p_mem + k_mem
                if est_bytes > max_memory_mb * 1024 * 1024:
                    return FallbackReadiness(False, "EXACT_MAX_MEMORY_EXCEEDED", 0, est_bytes)

                if scope == "product":
                    cur.execute(
                        "SELECT COUNT(*), "
                        "SUM(CASE WHEN sync_status IN ('EMBEDDED','SYNCED') AND vector_blob IS NOT NULL AND OCTET_LENGTH(vector_blob) > 0 THEN 1 ELSE 0 END), "
                        "SUM(CASE WHEN (%s = '' OR embedding_model = %s) AND (%s <= 0 OR (embedding_dim = %s AND OCTET_LENGTH(vector_blob) = %s)) THEN 1 ELSE 0 END) "
                        "FROM ai_product_vector WHERE is_active = 1",
                        (expected_model, expected_model, expected_dim, expected_dim, expected_dim * 4),
                    )
                    stats = cur.fetchone()
                    if isinstance(stats, Mapping):
                        vals = list(stats.values())
                        total_cnt, ready_cnt, match_cnt = int(vals[0] or 0), int(vals[1] or 0), int(vals[2] or 0)
                    else:
                        total_cnt, ready_cnt, match_cnt = int(stats[0] or 0), int(stats[1] or 0), int(stats[2] or 0)
                    if total_cnt <= 0:
                        return FallbackReadiness(False, "EMPTY_EXACT_PRODUCT_INDEX", 0, est_bytes)
                    if ready_cnt < total_cnt:
                        return FallbackReadiness(False, "INCOMPLETE_PRODUCT_VECTORS", total_cnt, est_bytes)
                    if match_cnt < total_cnt:
                        return FallbackReadiness(False, "PRODUCT_MODEL_OR_DIM_MISMATCH", total_cnt, est_bytes)
                    return FallbackReadiness(True, "OK", total_cnt, est_bytes)

                allowed_set = set(allowed_doc_ids or ())
                egress_set = set(external_doc_ids or ())
                target_docs = sorted(allowed_set & egress_set) if allowed_set else sorted(egress_set)
                params: list[Any] = [expected_model, expected_model, expected_dim, expected_dim, expected_dim * 4]
                doc_filter = ""
                if target_docs:
                    placeholders = ",".join("%s" for _ in target_docs)
                    doc_filter = f" AND document_id IN ({placeholders})"
                    params.extend(target_docs)
                cur.execute(
                    "SELECT COUNT(*), "
                    "SUM(CASE WHEN sync_status IN ('EMBEDDED','SYNCED') AND vector_blob IS NOT NULL AND OCTET_LENGTH(vector_blob) > 0 THEN 1 ELSE 0 END), "
                    "SUM(CASE WHEN (%s = '' OR embedding_model = %s) AND (%s <= 0 OR (embedding_dim = %s AND OCTET_LENGTH(vector_blob) = %s)) THEN 1 ELSE 0 END) "
                    f"FROM ai_knowledge_chunk WHERE is_active = 1 AND external_allowed = 1{doc_filter}",
                    tuple(params),
                )
                stats = cur.fetchone()
                if isinstance(stats, Mapping):
                    vals = list(stats.values())
                    total_cnt, ready_cnt, match_cnt = int(vals[0] or 0), int(vals[1] or 0), int(vals[2] or 0)
                else:
                    total_cnt, ready_cnt, match_cnt = int(stats[0] or 0), int(stats[1] or 0), int(stats[2] or 0)
                if total_cnt <= 0:
                    return FallbackReadiness(False, "EMPTY_EXACT_KNOWLEDGE_INDEX", 0, est_bytes)
                if ready_cnt < total_cnt:
                    return FallbackReadiness(False, "INCOMPLETE_KNOWLEDGE_VECTORS", total_cnt, est_bytes)
                if match_cnt < total_cnt:
                    return FallbackReadiness(False, "KNOWLEDGE_MODEL_OR_DIM_MISMATCH", total_cnt, est_bytes)
                return FallbackReadiness(True, "OK", total_cnt, est_bytes)

    def get_sync_backlog(self) -> dict[tuple[str, str], int]:
        backlog: dict[tuple[str, str], int] = {
            ("product", "PENDING"): 0,
            ("product", "EMBEDDED"): 0,
            ("product", "FAILED"): 0,
            ("product", "PENDING_DELETE"): 0,
            ("knowledge", "PENDING"): 0,
            ("knowledge", "EMBEDDED"): 0,
            ("knowledge", "FAILED"): 0,
        }
        if self._closed:
            return backlog
        now = time.monotonic()
        with self._backlog_lock:
            if self._cached_backlog is not None and now - self._cached_backlog[0] < 5.0:
                return dict(self._cached_backlog[1])
        try:
            with self.open_readonly_connection() as conn:
                with conn.cursor() as cur:
                    cur.execute(
                        "SELECT sync_status, COUNT(*) FROM ai_product_vector "
                        "WHERE sync_status IN ('PENDING','EMBEDDED','FAILED','PENDING_DELETE') GROUP BY sync_status"
                    )
                    for row in cur.fetchall() or ():
                        st, cnt = (
                            (str(row["sync_status"]), int(list(row.values())[1]))
                            if isinstance(row, Mapping)
                            else (str(row[0]), int(row[1]))
                        )
                        if ("product", st) in backlog:
                            backlog[("product", st)] = cnt
                    cur.execute(
                        "SELECT sync_status, COUNT(*) FROM ai_knowledge_chunk "
                        "WHERE sync_status IN ('PENDING','EMBEDDED','FAILED') GROUP BY sync_status"
                    )
                    for row in cur.fetchall() or ():
                        st, cnt = (
                            (str(row["sync_status"]), int(list(row.values())[1]))
                            if isinstance(row, Mapping)
                            else (str(row[0]), int(row[1]))
                        )
                        if ("knowledge", st) in backlog:
                            backlog[("knowledge", st)] = cnt
            with self._backlog_lock:
                self._cached_backlog = (now, dict(backlog))
        except Exception as error:
            failure("mysql.sync_backlog", error)
        return backlog


def create_vector_source(settings: Settings) -> MemoryVectorSource | MySqlReadOnlyVectorSource:
    if settings.mysql_ro_configured:
        return MySqlReadOnlyVectorSource(settings)
    return MemoryVectorSource()
