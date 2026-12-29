"""Wave 2 双运行模式向量检索内核：Exact（内存精确余弦 + 只读 MySQL 流式投影）与 Milvus（版本化集合 + HNSW/IVF_FLAT + 标量过滤）。

严格遵守 ADR-026 与 WAVE2-VECTOR-AND-REDIS-PLAN.md：
1. Exact 与 Milvus 共用同一 Embedding 向量（float32 L2 归一化）、同一 `VectorFilterSpec` 过滤语义及同一 `VectorMeta` 诊断结构。
2. 内部知识（`external_allowed=False`）物理零外发双重拦截：强制 `local-char-ngram-v1` + 本地精确检索，绝不写入 Milvus。
3. 显式故障与降级策略（`VECTOR_MILVUS_FAILURE_POLICY=fail_fast|fallback_to_exact`）：严禁静默返空或伪降级。
"""
from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
import hashlib
import inspect
import json
import logging
import math
import re
import threading
import time
from typing import Any

import httpx

try:
    import numpy as np
except ImportError:  # pragma: no cover
    np = None  # type: ignore[assignment]

from .config import Settings
from .milvus_rest import MilvusCircuitOpenError, MilvusRestClient, MilvusRestError
from .mysql_vector_source import (
    ALLOWED_VECTOR_TABLES,
    FallbackReadiness,
    IndexMetaRow,
    KnowledgeChunkRow,
    MemoryVectorSource,
    MySqlReadOnlyVectorSource,
    ProductVectorRow,
    ReadOnlyConnectionWrapper,
    ReadOnlyViolationError,
    VectorSourceUnavailableError,
    VectorValidationError,
    assert_readonly_sql,
    create_vector_source,
    decode_f32_base64,
    decode_f32_blob,
    encode_raw_f32_base64,
    normalize_and_encode_f32,
)
from .observability import failure, format_structured_log, record_vector_fallback, record_vector_search

_logger = logging.getLogger("uvicorn.error")

LOCAL_INTERNAL_MODEL = "local-char-ngram-v1"
LOCAL_INTERNAL_DIM = 256

_VERSIONED_COLLECTION_RE = re.compile(r"^[a-zA-Z0-9_-]+__[0-9a-f]{8}_\d+d$")
_SAFE_COLLECTION_BASE_RE = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")
_FORBIDDEN_FILTER_TOKEN_RE = re.compile(r'[\x00-\x1f\x7f\ud800-\udfff"\'\\;]|--|/\*|\*/')
_SAFE_ATTR_KEY_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,64}$")
_MILVUS_DOC_BATCH = 64
_MILVUS_UPSERT_BATCH = 32


class VectorBackendUnavailableError(RuntimeError):
    """显式受控向量后端异常（对应 HTTP 503，绝不泄露连接串、凭据或下游原文）。"""

    def __init__(
        self,
        error_code: str,
        message: str = "向量检索服务暂不可用",
        *,
        retryable: bool = True,
        reason: str | None = None,
        status_code: int = 503,
    ) -> None:
        super().__init__(message)
        self.error_code = error_code
        self.retryable = bool(retryable)
        self.reason = reason
        self.status_code = int(status_code)

    def to_payload(self, detail: str | None = None) -> dict[str, Any]:
        body: dict[str, Any] = {
            "detail": detail or str(self) or "向量检索服务暂不可用",
            "errorCode": self.error_code,
            "retryable": self.retryable,
        }
        if self.reason:
            body["reason"] = self.reason
        return body


def classify_milvus_error(error: BaseException) -> str:
    if isinstance(error, MilvusCircuitOpenError):
        return "MILVUS_CIRCUIT_OPEN"
    if isinstance(error, (httpx.TimeoutException, TimeoutError)):
        return "MILVUS_TIMEOUT"
    msg = str(error).lower()
    if "circuit" in msg and "open" in msg:
        return "MILVUS_CIRCUIT_OPEN"
    if "timed out" in msg or "timeout" in msg or "deadline" in msg:
        return "MILVUS_TIMEOUT"
    return "MILVUS_UNAVAILABLE"


def classify_embedding_error(error: BaseException) -> str:
    cls_name = type(error).__name__
    if "CircuitOpen" in cls_name:
        return "EMBEDDING_CIRCUIT_OPEN"
    if isinstance(error, (httpx.TimeoutException, TimeoutError)):
        return "EMBEDDING_TIMEOUT"
    status = getattr(getattr(error, "response", None), "status_code", None)
    if status == 429:
        return "EMBEDDING_RATE_LIMITED"
    if status in (408, 504):
        return "EMBEDDING_TIMEOUT"
    return "EMBEDDING_UPSTREAM_ERROR"


def versioned_collection_name(base_collection: str, model_tag: str, dim: int) -> str:
    """按 `<base>__<sha256(model_tag)[:8]>_<dim>d` 生成版本化物理集合名，防止模型/维度漂移混维污染。"""
    clean_base = (base_collection or "").strip()
    if not clean_base or not _SAFE_COLLECTION_BASE_RE.fullmatch(clean_base):
        raise VectorValidationError("Milvus 集合基础名称非法")
    if isinstance(dim, bool) or not isinstance(dim, int) or not 1 <= dim <= 8192:
        raise VectorValidationError("Milvus 集合向量维度非法")
    if clean_base.startswith("eval_") or _VERSIONED_COLLECTION_RE.fullmatch(clean_base):
        return clean_base
    model_norm = (model_tag or LOCAL_INTERNAL_MODEL).strip() or LOCAL_INTERNAL_MODEL
    model8 = hashlib.sha256(model_norm.encode("utf-8")).hexdigest()[:8]
    physical = f"{clean_base}__{model8}_{dim}d"
    if len(physical) > 64:
        physical = f"{clean_base[:48]}__{model8}_{dim}d"
    return physical


def parse_attribute_tokens(raw_val: Any) -> tuple[str, ...]:
    """将结构化属性值（单值、逗号拼接多值、列表、布尔或数值）规范化为有序去重原子标签元组。"""
    if raw_val is None:
        return ()
    if isinstance(raw_val, bool):
        return ("true" if raw_val else "false",)
    if isinstance(raw_val, (int, float)):
        return (str(raw_val),) if math.isfinite(raw_val) else ()
    items = raw_val if isinstance(raw_val, (list, tuple, set, frozenset)) else (raw_val,)
    out: list[str] = []
    for item in items:
        if item is None:
            continue
        if isinstance(item, bool):
            tok_src = "true" if item else "false"
        else:
            tok_src = str(item)
        for tok in tok_src.split(","):
            clean = tok.strip()
            if clean and clean not in out:
                out.append(clean)
    return tuple(out)


def normalize_attribute_value(raw_val: Any) -> str:
    return ",".join(parse_attribute_tokens(raw_val))


def canonical_tags_str(attributes: Mapping[str, Any] | None) -> str:
    """将商品属性字典编码为定界字符串 `|k=v|...`（多值拆分为独立定界令牌），保证 Milvus `LIKE "%|k=v|%"` 与 Exact 100% 等价。"""
    if not attributes or not isinstance(attributes, Mapping):
        return ""
    parts: list[str] = []
    for k in sorted(attributes.keys()):
        if not isinstance(k, str):
            continue
        ck = k.strip().replace("|", "").replace("=", "")
        if not ck or _FORBIDDEN_FILTER_TOKEN_RE.search(ck):
            continue
        for tok in parse_attribute_tokens(attributes[k]):
            cv = tok.replace("|", "").strip()
            if not cv or _FORBIDDEN_FILTER_TOKEN_RE.search(cv):
                continue
            parts.append(f"|{ck}={cv}|")
    joined = "".join(parts)
    return joined[:2048]


def matches_structured_attributes(
    item_attributes: Mapping[str, Any] | None,
    *,
    required_attributes: Mapping[str, Any] | None = None,
    excluded_attributes: Mapping[str, Any] | None = None,
    category_code: str = "",
) -> bool:
    """Exact 向量后端、混合检索层与符号核验器 100% 共用的结构化属性布尔核验函数。"""
    attrs = item_attributes if isinstance(item_attributes, Mapping) else {}

    def _tokens_for(key: str) -> set[str]:
        if key in ("categoryCode", "category"):
            toks = set(parse_attribute_tokens(attrs.get("categoryCode") or attrs.get("category")))
            if category_code and category_code.strip():
                toks.add(category_code.strip())
            return toks
        return set(parse_attribute_tokens(attrs.get(key)))

    if required_attributes:
        for k, req_val in required_attributes.items():
            if req_val is None:
                continue
            actual = _tokens_for(k)
            if isinstance(req_val, (list, tuple, set, frozenset)):
                options = parse_attribute_tokens(req_val)
                if options and not (actual & set(options)):
                    return False
            else:
                req_tokens = parse_attribute_tokens(req_val)
                if not req_tokens or not (set(req_tokens) <= actual):
                    return False

    if excluded_attributes:
        for k, exc_val in excluded_attributes.items():
            if exc_val is None:
                continue
            exc_tokens = parse_attribute_tokens(exc_val)
            if exc_tokens and (_tokens_for(k) & set(exc_tokens)):
                return False

    return True


def _escape_milvus_like(text: str) -> str:
    return text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _validate_safe_token(val: Any, label: str, *, max_len: int = 64) -> str:
    if not isinstance(val, str):
        raise VectorValidationError(f"{label} 必须为字符串")
    cleaned = val.strip()
    if not cleaned or len(cleaned) > max_len or _FORBIDDEN_FILTER_TOKEN_RE.search(cleaned):
        raise VectorValidationError(f"{label} 格式非法")
    return cleaned


@dataclass(frozen=True)
class VectorMeta:
    configured_backend: str
    effective_backend: str
    index_type: str
    embedding_model: str
    embedding_dim: int
    degraded: bool
    degrade_reason: str | None
    fallback_validated: bool
    vector_count_scanned: int
    latency_ms: int

    def to_dict(self) -> dict[str, Any]:
        eff_degraded = bool(self.degraded or self.effective_backend != self.configured_backend)
        return {
            "configuredBackend": self.configured_backend,
            "effectiveBackend": self.effective_backend,
            "indexType": self.index_type,
            "embeddingModel": self.embedding_model,
            "embeddingDim": max(1, int(self.embedding_dim)),
            "degraded": eff_degraded,
            "degradeReason": self.degrade_reason if eff_degraded else None,
            "fallbackValidated": bool(self.fallback_validated and eff_degraded),
            "vectorCountScanned": max(0, int(self.vector_count_scanned)),
            "latencyMs": max(0, int(self.latency_ms)),
        }


@dataclass(frozen=True)
class VectorSearchHit:
    id: str
    score: float
    rank: int
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class VectorFilterSpec:
    """Exact 与 Milvus 100% 共用的过滤规约：可同时编译为 Exact 谓词掩码与 Milvus 原生标量表达式。"""

    scope: str = "product"
    merchant_ids: tuple[str, ...] = ()
    category_codes: tuple[str, ...] = ()
    attributes: dict[str, Any] = field(default_factory=dict)
    excluded_attributes: dict[str, tuple[str, ...]] = field(default_factory=dict)
    min_price_cent: int | None = None
    max_price_cent: int | None = None
    allowed_document_ids: tuple[str, ...] = ()
    external_document_ids: tuple[str, ...] = ()
    visibilities: tuple[str, ...] = ()
    base_ids: tuple[str, ...] = ()
    only_active: bool = True

    _ALLOWED_KEYS = frozenset(
        {
            "merchantIds",
            "categoryCodes",
            "attributes",
            "excludedAttributes",
            "minPriceCent",
            "maxPriceCent",
            "allowedDocumentIds",
            "externalDocumentIds",
            "visibilities",
            "baseIds",
            "onlyActive",
        }
    )

    @staticmethod
    def _clean_attr_key(raw_key: Any) -> str:
        ck = _validate_safe_token(raw_key, "属性名", max_len=64)
        if not _SAFE_ATTR_KEY_RE.fullmatch(ck) or "|" in ck or "=" in ck:
            raise VectorValidationError("属性名包含非法字符")
        return ck

    @staticmethod
    def _clean_attr_token(raw_tok: Any) -> str:
        cv = _validate_safe_token(str(raw_tok) if raw_tok is not None else "", "属性值", max_len=128)
        if "|" in cv:
            raise VectorValidationError("属性值包含非法字符")
        return cv

    @classmethod
    def from_dict(cls, raw: Mapping[str, Any] | None, *, scope: str = "product") -> VectorFilterSpec:
        if not raw:
            return cls(scope=scope)
        if not isinstance(raw, Mapping):
            raise VectorValidationError("filters 必须为对象")
        unknown = set(raw.keys()) - cls._ALLOWED_KEYS
        if unknown:
            raise VectorValidationError(f"不支持的过滤字段: {sorted(unknown)[0]}")

        def _clean_list(key: str, label: str) -> tuple[str, ...]:
            items = raw.get(key)
            if items is None:
                return ()
            if isinstance(items, (str, bytes)) or not isinstance(items, Sequence):
                raise VectorValidationError(f"{label} 必须为字符串数组")
            return tuple(dict.fromkeys(_validate_safe_token(x, label) for x in items if x is not None and str(x).strip()))

        raw_attrs = raw.get("attributes")
        clean_attrs: dict[str, Any] = {}
        if raw_attrs is not None:
            if not isinstance(raw_attrs, Mapping):
                raise VectorValidationError("attributes 必须为键值对象")
            for k, v in raw_attrs.items():
                ck = cls._clean_attr_key(k)
                if isinstance(v, (list, tuple, set, frozenset)):
                    toks = tuple(cls._clean_attr_token(tok) for tok in parse_attribute_tokens(v))
                    if not toks:
                        raise VectorValidationError("属性值不能为空")
                    clean_attrs[ck] = toks[0] if len(toks) == 1 else toks
                else:
                    cv = cls._clean_attr_token(v)
                    toks = tuple(cls._clean_attr_token(tok) for tok in parse_attribute_tokens(cv))
                    if not toks:
                        raise VectorValidationError("属性值不能为空")
                    clean_attrs[ck] = ",".join(toks)

        raw_excluded = raw.get("excludedAttributes")
        clean_excluded: dict[str, tuple[str, ...]] = {}
        if raw_excluded is not None:
            if not isinstance(raw_excluded, Mapping):
                raise VectorValidationError("excludedAttributes 必须为键值对象")
            for k, v in raw_excluded.items():
                ck = cls._clean_attr_key(k)
                toks = tuple(cls._clean_attr_token(tok) for tok in parse_attribute_tokens(v))
                if not toks:
                    raise VectorValidationError("排除属性值不能为空")
                clean_excluded[ck] = toks

        def _clean_price(key: str) -> int | None:
            val = raw.get(key)
            if val is None:
                return None
            if isinstance(val, bool) or not isinstance(val, int) or val < 0 or val > 100_000_000:
                raise VectorValidationError(f"{key} 必须为非负整数分")
            return int(val)

        only_active_raw = raw.get("onlyActive", True)
        if not isinstance(only_active_raw, bool):
            raise VectorValidationError("onlyActive 必须为布尔值")

        spec = cls(
            scope=scope,
            merchant_ids=_clean_list("merchantIds", "merchantIds"),
            category_codes=_clean_list("categoryCodes", "categoryCodes"),
            attributes=clean_attrs,
            excluded_attributes=clean_excluded,
            min_price_cent=_clean_price("minPriceCent"),
            max_price_cent=_clean_price("maxPriceCent"),
            allowed_document_ids=_clean_list("allowedDocumentIds", "allowedDocumentIds"),
            external_document_ids=_clean_list("externalDocumentIds", "externalDocumentIds"),
            visibilities=_clean_list("visibilities", "visibilities"),
            base_ids=_clean_list("baseIds", "baseIds"),
            only_active=only_active_raw,
        )
        spec.validate_supported()
        return spec

    def validate_supported(self) -> None:
        if self.scope not in ("product", "knowledge"):
            raise VectorValidationError("检索 scope 必须是 product 或 knowledge")
        for m in self.merchant_ids:
            _validate_safe_token(m, "merchantId")
        for c in self.category_codes:
            _validate_safe_token(c, "categoryCode", max_len=32)
        for k, v in self.attributes.items():
            self._clean_attr_key(k)
            toks = parse_attribute_tokens(v)
            if not toks:
                raise VectorValidationError("属性值不合法")
            for tok in toks:
                self._clean_attr_token(tok)
        for k, v in self.excluded_attributes.items():
            self._clean_attr_key(k)
            toks = parse_attribute_tokens(v)
            if not toks:
                raise VectorValidationError("排除属性值不合法")
            for tok in toks:
                self._clean_attr_token(tok)
        if self.min_price_cent is not None and (isinstance(self.min_price_cent, bool) or self.min_price_cent < 0):
            raise VectorValidationError("minPriceCent 不合法")
        if self.max_price_cent is not None and (isinstance(self.max_price_cent, bool) or self.max_price_cent < 0):
            raise VectorValidationError("maxPriceCent 不合法")
        if (
            self.min_price_cent is not None
            and self.max_price_cent is not None
            and self.min_price_cent > self.max_price_cent
        ):
            raise VectorValidationError("minPriceCent 不能大于 maxPriceCent")
        for d in self.allowed_document_ids:
            _validate_safe_token(d, "documentId")
        for d in self.external_document_ids:
            _validate_safe_token(d, "externalDocumentId")
        for vis in self.visibilities:
            _validate_safe_token(vis, "visibility", max_len=32)
        for bid in self.base_ids:
            _validate_safe_token(bid, "baseId")

    def cache_signature(self) -> str:
        norm_attrs = [
            (k, list(v) if isinstance(v, (list, tuple, set, frozenset)) else str(v))
            for k, v in sorted(self.attributes.items())
        ]
        norm_exc = [(k, list(parse_attribute_tokens(v))) for k, v in sorted(self.excluded_attributes.items())]
        payload: dict[str, Any] = {
            "s": self.scope,
            "m": list(self.merchant_ids),
            "c": list(self.category_codes),
            "a": norm_attrs,
            "minP": self.min_price_cent,
            "maxP": self.max_price_cent,
            "docs": list(self.allowed_document_ids),
            "ext": list(self.external_document_ids),
            "vis": list(self.visibilities),
            "base": list(self.base_ids),
            "act": self.only_active,
        }
        if norm_exc:
            payload["xa"] = norm_exc
        return json.dumps(payload, ensure_ascii=False, separators=(",", ":"))

    def matches_product(self, row: ProductVectorRow) -> bool:
        if self.only_active and not row.is_active:
            return False
        if self.merchant_ids and row.merchant_id not in self.merchant_ids:
            return False
        if self.category_codes and row.category_code not in self.category_codes:
            return False
        if self.min_price_cent is not None and row.min_price_cent < self.min_price_cent:
            return False
        if self.max_price_cent is not None and row.min_price_cent > self.max_price_cent:
            return False
        if self.attributes or self.excluded_attributes:
            if not matches_structured_attributes(
                row.attributes,
                required_attributes=self.attributes,
                excluded_attributes=self.excluded_attributes,
                category_code=row.category_code,
            ):
                return False
        return True

    def matches_knowledge(self, row: KnowledgeChunkRow) -> bool:
        if self.only_active and not row.is_active:
            return False
        if self.allowed_document_ids and row.document_id not in self.allowed_document_ids:
            return False
        if self.merchant_ids and (row.merchant_id is None or row.merchant_id not in self.merchant_ids):
            return False
        if self.visibilities and row.visibility not in self.visibilities:
            return False
        if self.base_ids and row.base_id not in self.base_ids:
            return False
        return True

    def compile_milvus_filter(
        self,
        *,
        model_tag: str,
        doc_id_batch: Sequence[str] | None = None,
        include_extended_scalars: bool = True,
    ) -> str:
        self.validate_supported()
        safe_model = _validate_safe_token(model_tag, "embeddingModel", max_len=128)
        clauses: list[str] = [f"model == {json.dumps(safe_model, ensure_ascii=False)}"]
        if not include_extended_scalars:
            return " and ".join(clauses)

        if self.scope == "product":
            if self.only_active:
                clauses.append("is_active == true")
            if self.merchant_ids:
                clauses.append(f"merchant_id in {json.dumps(list(self.merchant_ids), ensure_ascii=False)}")
            if self.category_codes:
                clauses.append(f"category_code in {json.dumps(list(self.category_codes), ensure_ascii=False)}")
            if self.min_price_cent is not None:
                clauses.append(f"min_price_cent >= {int(self.min_price_cent)}")
            if self.max_price_cent is not None:
                clauses.append(f"min_price_cent <= {int(self.max_price_cent)}")
            for k in sorted(self.attributes.keys()):
                raw_v = self.attributes[k]
                if k in ("categoryCode", "category"):
                    cat_vals = list(parse_attribute_tokens(raw_v))
                    if cat_vals:
                        clauses.append(f"category_code in {json.dumps(cat_vals, ensure_ascii=False)}")
                    continue
                if isinstance(raw_v, (list, tuple, set, frozenset)):
                    opts = parse_attribute_tokens(raw_v)
                    if len(opts) == 1:
                        token = _escape_milvus_like(f"|{k}={opts[0]}|")
                        clauses.append(f'tags_json like "%{token}%"')
                    elif len(opts) > 1:
                        or_parts = [f'tags_json like "%{_escape_milvus_like(f"|{k}={opt}|")}%"' for opt in opts]
                        clauses.append("(" + " or ".join(or_parts) + ")")
                else:
                    for tok in parse_attribute_tokens(raw_v):
                        token = _escape_milvus_like(f"|{k}={tok}|")
                        clauses.append(f'tags_json like "%{token}%"')
            for k in sorted(self.excluded_attributes.keys()):
                exc_vals = parse_attribute_tokens(self.excluded_attributes[k])
                if k in ("categoryCode", "category"):
                    if exc_vals:
                        clauses.append(f"not (category_code in {json.dumps(list(exc_vals), ensure_ascii=False)})")
                    continue
                for tok in exc_vals:
                    token = _escape_milvus_like(f"|{k}={tok}|")
                    clauses.append(f'not (tags_json like "%{token}%")')
        else:
            batch = list(doc_id_batch) if doc_id_batch is not None else list(self.allowed_document_ids)
            if batch:
                clauses.append(f"document_id in {json.dumps(batch, ensure_ascii=False)}")
            if self.base_ids:
                clauses.append(f"base_id in {json.dumps(list(self.base_ids), ensure_ascii=False)}")
            if self.visibilities:
                clauses.append(f"visibility in {json.dumps(list(self.visibilities), ensure_ascii=False)}")
            if self.merchant_ids:
                clauses.append(f"merchant_id in {json.dumps(list(self.merchant_ids), ensure_ascii=False)}")
        return " and ".join(clauses)


def _exact_cosine_top_k(
    query_unit_vec: Sequence[float],
    candidate_ids: Sequence[str],
    candidate_blobs: Sequence[bytes],
    dim: int,
    top_k: int,
    *,
    min_score: float | None = None,
) -> list[tuple[str, float]]:
    """基于 L2 单位化 float32 矩阵内积的精确余弦 Top-K 检索，同分按 ID 字典序确定性打破。"""
    n = len(candidate_ids)
    if n == 0 or top_k <= 0:
        return []
    if len(query_unit_vec) != dim:
        raise VectorValidationError("查询向量维度与索引矩阵维度不一致")

    if np is not None:
        q_arr = np.asarray(query_unit_vec, dtype="<f4")
        raw_joined = b"".join(candidate_blobs)
        mat = np.frombuffer(raw_joined, dtype="<f4").reshape(n, dim)
        scores_arr = mat @ q_arr
        if min_score is not None:
            valid_idx = np.flatnonzero(scores_arr > np.float32(min_score))
        else:
            valid_idx = np.arange(n, dtype=np.int64)
        m = int(valid_idx.size)
        if m == 0:
            return []
        if m > top_k:
            sub_scores = scores_arr[valid_idx]
            part_pos = int(np.argpartition(-sub_scores, top_k - 1)[top_k - 1])
            kth_val = float(sub_scores[part_pos])
            # 保留与第 K 名并列的全部边界候选以执行确定性字典序打破
            tie_mask = sub_scores >= np.float32(kth_val - 1e-7)
            valid_idx = valid_idx[tie_mask]
        pairs = [(candidate_ids[int(i)], float(scores_arr[int(i)])) for i in valid_idx]
    else:
        q_list = [float(x) for x in query_unit_vec]
        pairs = []
        for item_id, blob in zip(candidate_ids, candidate_blobs):
            row_vec = decode_f32_blob(blob, expected_dim=dim)
            sc = sum(a * b for a, b in zip(row_vec, q_list))
            if min_score is None or sc > min_score:
                pairs.append((item_id, float(sc)))

    pairs.sort(key=lambda item: (-round(item[1], 7), item[0]))
    return pairs[:top_k]


class ExactVectorBackend:
    """无状态内存精确余弦检索后端：支持从只读 MySQL 冷启动流式加载、2s 回看增量同步与 Copy-On-Write 无锁读。"""

    def __init__(self, settings: Settings, vector_source: MemoryVectorSource | MySqlReadOnlyVectorSource) -> None:
        self.settings = settings
        self.source = vector_source
        self._lock = threading.RLock()
        self._products_by_id: dict[str, ProductVectorRow] = {}
        self._chunks_by_id: dict[str, KnowledgeChunkRow] = {}
        self._product_loaded_key: tuple[str, int] | None = None
        self._knowledge_loaded = False
        self._product_watermark = 0.0
        self._knowledge_watermark = 0.0
        self._invalidation_lock = threading.Lock()
        self._invalidation_callbacks: list[Callable[[bool, bool], None]] = []
        self._stop_event = threading.Event()
        self._poller_thread: threading.Thread | None = None

        if isinstance(vector_source, MySqlReadOnlyVectorSource) and settings.exact_delta_poll_seconds > 0:
            self._poller_thread = threading.Thread(
                target=self._poll_loop,
                name="exact-vector-delta-poller",
                daemon=True,
            )
            self._poller_thread.start()

    def add_invalidation_callback(self, callback: Callable[[bool, bool], None]) -> None:
        """注册增量变更失效回调 `(products_changed, chunks_changed) -> None`。"""
        with self._invalidation_lock:
            if callback not in self._invalidation_callbacks:
                self._invalidation_callbacks.append(callback)

    def remove_invalidation_callback(self, callback: Callable[[bool, bool], None]) -> None:
        with self._invalidation_lock:
            if callback in self._invalidation_callbacks:
                self._invalidation_callbacks.remove(callback)

    def _notify_invalidated(self, products_changed: bool, chunks_changed: bool) -> None:
        if not products_changed and not chunks_changed:
            return
        with self._invalidation_lock:
            callbacks = list(self._invalidation_callbacks)
        for cb in callbacks:
            try:
                cb(products_changed, chunks_changed)
            except Exception as exc:
                failure("vector.exact.invalidate_cb", exc)

    def _poll_loop(self) -> None:
        interval = max(1.0, float(self.settings.exact_delta_poll_seconds))
        while not self._stop_event.wait(timeout=interval):
            try:
                self.refresh_delta()
            except Exception as exc:
                failure("vector.exact.poll_delta", exc)

    def close(self) -> None:
        self._stop_event.set()
        if self._poller_thread is not None and self._poller_thread.is_alive():
            self._poller_thread.join(timeout=1.0)
        self._poller_thread = None

    def ensure_products_loaded(self, *, active_model: str, active_dim: int) -> None:
        if isinstance(self.source, MemoryVectorSource):
            rows, wm = self.source.load_active_products(active_model=active_model, active_dim=active_dim)
            with self._lock:
                self._products_by_id = {r.product_id: r for r in rows}
                self._product_loaded_key = (active_model, active_dim)
                self._product_watermark = wm
            return

        target_key = (active_model, active_dim)
        with self._lock:
            if self._product_loaded_key == target_key:
                return
        try:
            rows, wm = self.source.load_active_products(active_model=active_model, active_dim=active_dim)
        except VectorSourceUnavailableError as exc:
            raise VectorBackendUnavailableError(
                "EXACT_INDEX_UNAVAILABLE",
                "精确向量索引数据源不可用",
                retryable=True,
            ) from exc
        with self._lock:
            self._products_by_id = {r.product_id: r for r in rows}
            self._product_loaded_key = target_key
            self._product_watermark = wm

    def ensure_knowledge_loaded(self) -> None:
        if isinstance(self.source, MemoryVectorSource):
            chunks = self.source.load_active_knowledge_chunks()
            with self._lock:
                self._chunks_by_id = {c.chunk_id: c for c in chunks}
                self._knowledge_loaded = True
            return

        with self._lock:
            if self._knowledge_loaded:
                return
        try:
            chunks = self.source.load_active_knowledge_chunks()
        except VectorSourceUnavailableError as exc:
            raise VectorBackendUnavailableError(
                "EXACT_INDEX_UNAVAILABLE",
                "精确知识向量数据源不可用",
                retryable=True,
            ) from exc
        max_wm = max((c.updated_at for c in chunks), default=time.time())
        with self._lock:
            self._chunks_by_id = {c.chunk_id: c for c in chunks}
            self._knowledge_loaded = True
            self._knowledge_watermark = max_wm

    def refresh_delta(self) -> dict[str, int]:
        """以 2 秒安全回看窗口从只读数据源增量拉取变更并按 `source_version` 幂等合并。"""
        merged_products = 0
        merged_chunks = 0
        with self._lock:
            prod_loaded = self._product_loaded_key
            prod_wm = self._product_watermark
            kb_loaded = self._knowledge_loaded
            kb_wm = self._knowledge_watermark

        if prod_loaded is not None:
            active_model, active_dim = prod_loaded
            delta_rows, next_wm = self.source.load_delta_products(since_epoch=prod_wm)
            if delta_rows:
                with self._lock:
                    next_map = dict(self._products_by_id)
                    for row in delta_rows:
                        cached = next_map.get(row.product_id)
                        if cached is not None and row.source_version < cached.source_version:
                            continue
                        if (
                            row.is_active
                            and row.sync_status in ("EMBEDDED", "SYNCED")
                            and row.vector_blob
                            and (not active_model or row.embedding_model == active_model)
                            and (active_dim <= 0 or row.embedding_dim == active_dim)
                        ):
                            next_map[row.product_id] = row
                        else:
                            next_map.pop(row.product_id, None)
                        merged_products += 1
                    self._products_by_id = next_map
                    self._product_watermark = max(self._product_watermark, next_wm)

        if kb_loaded:
            delta_chunks, next_kwm = self.source.load_delta_knowledge_chunks(since_epoch=kb_wm)
            if delta_chunks:
                with self._lock:
                    next_chunks = dict(self._chunks_by_id)
                    for ch in delta_chunks:
                        cached_c = next_chunks.get(ch.chunk_id)
                        if cached_c is not None and ch.source_version < cached_c.source_version:
                            continue
                        if ch.is_active and ch.sync_status in ("EMBEDDED", "SYNCED") and ch.vector_blob:
                            next_chunks[ch.chunk_id] = ch
                        else:
                            next_chunks.pop(ch.chunk_id, None)
                        merged_chunks += 1
                    self._chunks_by_id = next_chunks
                    self._knowledge_watermark = max(self._knowledge_watermark, next_kwm)
        if merged_products > 0 or merged_chunks > 0:
            self._notify_invalidated(merged_products > 0, merged_chunks > 0)
        return {"products": merged_products, "knowledgeChunks": merged_chunks}

    def upsert_products_hot(self, rows: Sequence[ProductVectorRow]) -> tuple[int, int]:
        """接收已计算向量的即时热刷新通知（同时在 MemoryVectorSource 模式下更新内存源）。"""
        upserted = 0
        skipped_stale = 0
        with self._lock:
            next_map = dict(self._products_by_id)
            for row in rows:
                if isinstance(self.source, MemoryVectorSource):
                    if not self.source.put_product(row):
                        skipped_stale += 1
                        continue
                cached = next_map.get(row.product_id)
                if cached is not None and row.source_version < cached.source_version:
                    skipped_stale += 1
                    continue
                if row.is_active and row.vector_blob:
                    next_map[row.product_id] = row
                else:
                    next_map.pop(row.product_id, None)
                upserted += 1
            self._products_by_id = next_map
        return upserted, skipped_stale

    def evict_products_hot(self, items: Sequence[tuple[str, int | None]]) -> int:
        """按 `(product_id, source_version)` 立即从 Exact 内存索引驱逐下架/删除商品。"""
        evicted = 0
        with self._lock:
            next_map = dict(self._products_by_id)
            for pid, ver in items:
                if isinstance(self.source, MemoryVectorSource):
                    self.source.deactivate_product(pid, source_version=ver, sync_status="DELETED")
                cached = next_map.get(pid)
                if cached is not None:
                    if ver is not None and ver < cached.source_version:
                        continue
                    next_map.pop(pid, None)
                    evicted += 1
            self._products_by_id = next_map
        return evicted

    def upsert_knowledge_hot(self, chunks: Sequence[KnowledgeChunkRow]) -> int:
        if isinstance(self.source, MemoryVectorSource):
            written = self.source.put_knowledge_chunks(chunks)
        else:
            written = len(chunks)
        with self._lock:
            next_chunks = dict(self._chunks_by_id)
            for ch in chunks:
                cached = next_chunks.get(ch.chunk_id)
                if cached is not None and ch.source_version < cached.source_version:
                    continue
                if ch.is_active and ch.vector_blob:
                    next_chunks[ch.chunk_id] = ch
                else:
                    next_chunks.pop(ch.chunk_id, None)
            self._chunks_by_id = next_chunks
        return written

    def evict_knowledge_doc_hot(self, document_id: str) -> int:
        removed_src = 0
        if isinstance(self.source, MemoryVectorSource):
            removed_src = self.source.delete_knowledge_document(document_id)
        with self._lock:
            stale = [cid for cid, ch in self._chunks_by_id.items() if ch.document_id == document_id]
            if stale:
                next_chunks = dict(self._chunks_by_id)
                for cid in stale:
                    next_chunks.pop(cid, None)
                self._chunks_by_id = next_chunks
        return max(removed_src, len(stale))

    def product_count(self, *, active_model: str = "", active_dim: int = 0) -> int:
        if isinstance(self.source, MemoryVectorSource):
            rows, _ = self.source.load_active_products(active_model=active_model, active_dim=active_dim)
            return len(rows)
        with self._lock:
            if not active_model and active_dim <= 0:
                return len(self._products_by_id)
            return sum(
                1
                for r in self._products_by_id.values()
                if r.is_active
                and (not active_model or r.embedding_model == active_model)
                and (active_dim <= 0 or r.embedding_dim == active_dim)
            )

    def knowledge_chunk_count(self) -> int:
        if isinstance(self.source, MemoryVectorSource):
            return len(self.source.load_active_knowledge_chunks())
        with self._lock:
            return len(self._chunks_by_id)

    def get_knowledge_chunks_for_docs(self, allowed_doc_ids: Sequence[str]) -> list[KnowledgeChunkRow]:
        if not allowed_doc_ids:
            return []
        if isinstance(self.source, MemoryVectorSource):
            return self.source.load_active_knowledge_chunks(allowed_doc_ids=allowed_doc_ids)
        self.ensure_knowledge_loaded()
        allowed_set = set(allowed_doc_ids)
        with self._lock:
            matched = [c for c in self._chunks_by_id.values() if c.is_active and c.document_id in allowed_set]
        matched.sort(key=lambda c: (c.document_id, c.ordinal))
        return matched

    def search_products(
        self,
        query_vector: Sequence[float],
        *,
        model_tag: str,
        filter_spec: VectorFilterSpec,
        top_k: int,
    ) -> tuple[list[VectorSearchHit], int]:
        filter_spec.validate_supported()
        _, _, _, q_unit = normalize_and_encode_f32(query_vector)
        dim = len(q_unit)
        self.ensure_products_loaded(active_model=model_tag, active_dim=dim)

        with self._lock:
            snapshot_rows = list(self._products_by_id.values())

        cand_ids: list[str] = []
        cand_blobs: list[bytes] = []
        cand_rows: dict[str, ProductVectorRow] = {}
        for row in snapshot_rows:
            if row.embedding_model != model_tag or row.embedding_dim != dim or len(row.vector_blob) != dim * 4:
                continue
            if not filter_spec.matches_product(row):
                continue
            cand_ids.append(row.product_id)
            cand_blobs.append(row.vector_blob)
            cand_rows[row.product_id] = row

        scanned = len(cand_ids)
        ranked = _exact_cosine_top_k(q_unit, cand_ids, cand_blobs, dim, top_k)
        hits = [
            VectorSearchHit(
                id=pid,
                score=round(score, 6),
                rank=idx + 1,
                metadata={
                    "merchantId": cand_rows[pid].merchant_id,
                    "categoryCode": cand_rows[pid].category_code,
                    "sourceVersion": cand_rows[pid].source_version,
                },
            )
            for idx, (pid, score) in enumerate(ranked)
        ]
        return hits, scanned

    def search_knowledge_chunks(
        self,
        query_vector: Sequence[float],
        *,
        rows: Sequence[KnowledgeChunkRow],
        model_tag: str,
        filter_spec: VectorFilterSpec,
        top_k: int = 30,
        min_score: float = 0.05,
    ) -> tuple[list[tuple[str, float]], int]:
        filter_spec.validate_supported()
        _, _, _, q_unit = normalize_and_encode_f32(query_vector)
        dim = len(q_unit)
        cand_ids: list[str] = []
        cand_blobs: list[bytes] = []
        for row in rows:
            if row.embedding_model != model_tag or row.embedding_dim != dim or len(row.vector_blob) != dim * 4:
                continue
            if not filter_spec.matches_knowledge(row):
                continue
            cand_ids.append(row.chunk_id)
            cand_blobs.append(row.vector_blob)
        ranked = _exact_cosine_top_k(q_unit, cand_ids, cand_blobs, dim, top_k, min_score=min_score)
        return ranked, len(cand_ids)


class MilvusVectorBackend:
    """原生 Milvus 向量检索后端：版本化集合隔离、HNSW / IVF_FLAT 索引与标量元数据下推过滤。"""

    def __init__(self, settings: Settings, *, client: Any = None) -> None:
        self.settings = settings
        self._client = client
        self._lock = threading.Lock()
        self._verified_collections: dict[tuple[int, str], int] = {}

    @property
    def index_type_label(self) -> str:
        return "MILVUS_IVF_FLAT" if self.settings.milvus_index_type == "IVF_FLAT" else "MILVUS_HNSW"

    def set_client(self, client: Any) -> None:
        with self._lock:
            self._client = client
            self._verified_collections.clear()

    def get_client(self) -> Any:
        return self._client

    def connect(self) -> Any:
        if self._client is None:
            with self._lock:
                if self._client is None:
                    if not (self.settings.milvus_uri and self.settings.milvus_token):
                        raise VectorBackendUnavailableError("MILVUS_UNAVAILABLE", "未配置 Milvus 连接参数", retryable=False)
                    transport = getattr(self.settings, "milvus_transport", "auto")
                    use_rest = transport == "rest" or (
                        transport == "auto" and self.settings.milvus_uri.startswith("https://")
                    )
                    if use_rest:
                        self._client = MilvusRestClient(
                            uri=self.settings.milvus_uri,
                            token=self.settings.milvus_token,
                            timeout=10,
                        )
                    else:
                        from pymilvus import MilvusClient

                        self._client = MilvusClient(
                            uri=self.settings.milvus_uri,
                            token=self.settings.milvus_token,
                            timeout=10,
                        )
        return self._client

    def close(self) -> None:
        with self._lock:
            client, self._client = self._client, None
            self._verified_collections.clear()
        if client is not None:
            close_fn = getattr(client, "close", None)
            if callable(close_fn):
                try:
                    close_fn()
                except Exception:
                    pass

    def invalidate_collection_cache(self, collection_name: str | None = None) -> None:
        with self._lock:
            if collection_name is None or self._client is None:
                self._verified_collections.clear()
            else:
                self._verified_collections.pop((id(self._client), collection_name), None)

    def _build_index_params(self) -> list[dict[str, Any]]:
        if self.settings.milvus_index_type == "IVF_FLAT":
            return [
                {
                    "fieldName": "vector",
                    "indexName": "idx_vector_ivf_flat",
                    "metricType": "COSINE",
                    "indexType": "IVF_FLAT",
                    "params": {"nlist": 1024},
                }
            ]
        return [
            {
                "fieldName": "vector",
                "indexName": "idx_vector_hnsw",
                "metricType": "COSINE",
                "indexType": "HNSW",
                "params": {"M": 16, "efConstruction": 200},
            }
        ]

    def _build_search_params(self, *, is_rest: bool) -> dict[str, Any]:
        if self.settings.milvus_index_type == "IVF_FLAT":
            inner = {"nprobe": 16}
        else:
            inner = {"ef": 64}
        if is_rest:
            return {"metricType": "COSINE", "params": inner}
        return {"metric_type": "COSINE", "params": inner}

    @staticmethod
    def _client_accepts_kwarg(fn: Any, kwarg_name: str) -> bool:
        try:
            sig = inspect.signature(fn)
        except (TypeError, ValueError):
            return False
        for p in sig.parameters.values():
            if p.kind == inspect.Parameter.VAR_KEYWORD:
                return True
            if p.name == kwarg_name and p.kind in (
                inspect.Parameter.POSITIONAL_OR_KEYWORD,
                inspect.Parameter.KEYWORD_ONLY,
            ):
                return True
        return False

    @classmethod
    def _method_accepts_kwarg(cls, client: Any, method_name: str, kwarg_name: str) -> bool:
        target = client
        seen: set[int] = set()
        while hasattr(target, "inner") and id(target) not in seen:
            seen.add(id(target))
            target = getattr(target, "inner")
        return cls._client_accepts_kwarg(getattr(target, method_name, None), kwarg_name)

    def _collection_known_or_exists(self, client: Any, collection_name: str, dim: int) -> bool:
        key = (id(client), collection_name)
        with self._lock:
            if key in self._verified_collections:
                return True
        if not bool(client.has_collection(collection_name=collection_name)):
            return False
        with self._lock:
            self._verified_collections[key] = dim
        return True

    def ensure_collection(self, collection_name: str, dimension: int, *, max_id_len: int = 64) -> str:
        if isinstance(dimension, bool) or not isinstance(dimension, int) or not 1 <= dimension <= 8192:
            raise VectorValidationError("集合向量维度无效")
        client = self.connect()
        key = (id(client), collection_name)
        with self._lock:
            if self._verified_collections.get(key) == dimension:
                return collection_name

        if not bool(client.has_collection(collection_name=collection_name)):
            create_kwargs: dict[str, Any] = {
                "collection_name": collection_name,
                "dimension": dimension,
                "id_type": "string",
                "max_length": max_id_len,
                "metric_type": "COSINE",
                "auto_id": False,
            }
            if isinstance(client, MilvusRestClient):
                create_kwargs["index_params"] = self._build_index_params()
            elif callable(getattr(client, "prepare_index_params", None)):
                idx_params = client.prepare_index_params()
                if hasattr(idx_params, "add_index"):
                    spec = self._build_index_params()[0]
                    idx_params.add_index(
                        field_name="vector",
                        index_name=spec["indexName"],
                        index_type=spec["indexType"],
                        metric_type=spec["metricType"],
                        params=spec["params"],
                    )
                    create_kwargs["index_params"] = idx_params
            client.create_collection(**create_kwargs)
            with self._lock:
                self._verified_collections[key] = dimension
            return collection_name

        desc = client.describe_collection(collection_name=collection_name)
        fields = desc.get("fields", []) if isinstance(desc, dict) else []
        vec_field = next((f for f in fields if isinstance(f, dict) and f.get("name") == "vector"), None)
        params = (vec_field or {}).get("params") or {}
        declared = params.get("dim") or params.get("dimension")
        if declared and int(declared) != dimension:
            raise VectorValidationError("集合维度与当前 embedding 模型不一致，请新建版本化集合")
        with self._lock:
            self._verified_collections[key] = dimension
        return collection_name

    def upsert_products(
        self,
        rows: Sequence[ProductVectorRow],
        *,
        base_collection: str,
        model_tag: str,
        dim: int,
    ) -> tuple[int, int, str]:
        physical_col = versioned_collection_name(base_collection, model_tag, dim)
        if not rows:
            return 0, 0, physical_col
        try:
            client = self.connect()
            self.ensure_collection(physical_col, dim, max_id_len=64)
            upserted = 0
            skipped_stale = 0
            to_delete: list[str] = []

            for start in range(0, len(rows), _MILVUS_UPSERT_BATCH):
                batch = rows[start : start + _MILVUS_UPSERT_BATCH]
                batch_ids = [r.product_id for r in batch]
                existing_versions: dict[str, int] = {}
                if hasattr(client, "query"):
                    queried = client.query(
                        collection_name=physical_col,
                        filter="id in " + json.dumps(batch_ids, ensure_ascii=False),
                        output_fields=["id", "source_version"],
                        limit=max(1, len(batch_ids)),
                    )
                    for item in queried or ():
                        if isinstance(item, dict) and isinstance(item.get("id"), str):
                            raw_sv = item.get("source_version")
                            if isinstance(raw_sv, int) and not isinstance(raw_sv, bool):
                                existing_versions[item["id"]] = raw_sv

                records: list[dict[str, Any]] = []
                for row in batch:
                    prev_ver = existing_versions.get(row.product_id)
                    if prev_ver is not None and row.source_version < prev_ver:
                        skipped_stale += 1
                        continue
                    if not row.is_active:
                        to_delete.append(row.product_id)
                        upserted += 1
                        continue
                    vec = decode_f32_blob(row.vector_blob, expected_dim=dim)
                    records.append(
                        {
                            "id": row.product_id,
                            "vector": vec,
                            "merchant_id": row.merchant_id,
                            "category_code": row.category_code,
                            "is_active": True,
                            "source_version": int(row.source_version),
                            "model": model_tag,
                            "min_price_cent": int(row.min_price_cent),
                            "tags_json": canonical_tags_str(row.attributes),
                            "fingerprint": row.content_hash,
                        }
                    )
                if records:
                    client.upsert(collection_name=physical_col, data=records)
                    upserted += len(records)

            if to_delete:
                self.delete_products(to_delete, base_collection=base_collection, model_tag=model_tag, dim=dim)
            return upserted, skipped_stale, physical_col
        except VectorValidationError:
            self.invalidate_collection_cache(physical_col)
            raise
        except Exception as exc:
            self.invalidate_collection_cache(physical_col)
            code = classify_milvus_error(exc)
            raise VectorBackendUnavailableError(code, "Milvus 商品向量写入不可用", retryable=True) from None

    def delete_products(
        self,
        product_ids: Sequence[str],
        *,
        base_collection: str,
        model_tag: str,
        dim: int,
        batch_size: int = _MILVUS_UPSERT_BATCH,
    ) -> tuple[int, str]:
        physical_col = versioned_collection_name(base_collection, model_tag, dim)
        unique_ids = list(dict.fromkeys(product_ids))
        if not unique_ids:
            return 0, physical_col
        eff_batch = max(1, int(batch_size))
        try:
            client = self.connect()
            if not bool(client.has_collection(collection_name=physical_col)):
                return 0, physical_col
            for start in range(0, len(unique_ids), eff_batch):
                chunk = unique_ids[start : start + eff_batch]
                if self._method_accepts_kwarg(client, "delete", "ids"):
                    client.delete(collection_name=physical_col, ids=chunk)
                else:
                    client.delete(
                        collection_name=physical_col,
                        filter="id in " + json.dumps(chunk, ensure_ascii=False),
                    )
            return len(unique_ids), physical_col
        except VectorValidationError:
            raise
        except Exception as exc:
            self.invalidate_collection_cache(physical_col)
            code = classify_milvus_error(exc)
            raise VectorBackendUnavailableError(code, "Milvus 商品向量删除不可用", retryable=True) from None

    def search_products(
        self,
        query_vector: Sequence[float],
        *,
        base_collection: str,
        model_tag: str,
        filter_spec: VectorFilterSpec,
        top_k: int,
    ) -> tuple[list[VectorSearchHit], int, str]:
        filter_spec.validate_supported()
        _, _, _, q_unit = normalize_and_encode_f32(query_vector)
        dim = len(q_unit)
        physical_col = versioned_collection_name(base_collection, model_tag, dim)
        try:
            client = self.connect()
            if not self._collection_known_or_exists(client, physical_col, dim):
                return [], 0, physical_col

            expr = filter_spec.compile_milvus_filter(model_tag=model_tag)
            search_kwargs: dict[str, Any] = {
                "collection_name": physical_col,
                "data": [q_unit],
                "filter": expr,
                "limit": top_k,
                "output_fields": [],
            }
            if self._method_accepts_kwarg(client, "search", "consistency_level"):
                search_kwargs["consistency_level"] = "Strong"
            if self._method_accepts_kwarg(client, "search", "search_params"):
                raw_target = getattr(client, "inner", client)
                search_kwargs["search_params"] = self._build_search_params(
                    is_rest=isinstance(raw_target, MilvusRestClient)
                )
            raw_hits = client.search(**search_kwargs)
            first_hits = (
                raw_hits[0]
                if isinstance(raw_hits, list) and raw_hits and isinstance(raw_hits[0], list)
                else (raw_hits if isinstance(raw_hits, list) else [])
            )
            hits: list[VectorSearchHit] = []
            seen: set[str] = set()
            for item in first_hits:
                if not isinstance(item, dict):
                    continue
                pid = item.get("id")
                if not isinstance(pid, str) or not pid or pid in seen:
                    continue
                raw_sc = item.get("distance", item.get("score", 0.0))
                score = (
                    float(raw_sc)
                    if not isinstance(raw_sc, bool) and isinstance(raw_sc, (int, float)) and math.isfinite(raw_sc)
                    else 0.0
                )
                seen.add(pid)
                hits.append(VectorSearchHit(id=pid, score=round(score, 6), rank=len(hits) + 1))
                if len(hits) >= top_k:
                    break
            return hits, len(hits), physical_col
        except VectorValidationError:
            raise
        except Exception as exc:
            self.invalidate_collection_cache(physical_col)
            code = classify_milvus_error(exc)
            raise VectorBackendUnavailableError(code, "Milvus 商品向量检索不可用", retryable=True) from None

    def upsert_knowledge(
        self,
        chunks: Sequence[KnowledgeChunkRow],
        *,
        base_collection: str,
        model_tag: str,
        dim: int,
    ) -> tuple[int, str]:
        # 内部知识零外发双重拦截第 2 道物理闸门：任何 external_allowed=False 或本地字符向量严禁触碰 Milvus。
        for ch in chunks:
            if not ch.external_allowed or ch.embedding_model == LOCAL_INTERNAL_MODEL:
                raise VectorValidationError("内部知识切片严禁外发或写入 Milvus")
        physical_col = versioned_collection_name(base_collection, model_tag, dim)
        if not chunks:
            return 0, physical_col
        try:
            client = self.connect()
            self.ensure_collection(physical_col, dim, max_id_len=64)
            records: list[dict[str, Any]] = []
            for ch in chunks:
                if not ch.is_active:
                    continue
                vec = decode_f32_blob(ch.vector_blob, expected_dim=dim)
                records.append(
                    {
                        "id": ch.chunk_id,
                        "vector": vec,
                        "document_id": _validate_safe_token(ch.document_id, "documentId"),
                        "base_id": ch.base_id or ch.document_id,
                        "document_version": int(ch.document_version),
                        "ordinal": int(ch.ordinal),
                        "visibility": ch.visibility or "PUBLIC",
                        "merchant_id": ch.merchant_id or "",
                        "model": model_tag,
                    }
                )
            for start in range(0, len(records), _MILVUS_UPSERT_BATCH):
                client.upsert(collection_name=physical_col, data=records[start : start + _MILVUS_UPSERT_BATCH])
            return len(records), physical_col
        except VectorValidationError:
            self.invalidate_collection_cache(physical_col)
            raise
        except Exception as exc:
            self.invalidate_collection_cache(physical_col)
            code = classify_milvus_error(exc)
            raise VectorBackendUnavailableError(code, "Milvus 知识向量写入不可用", retryable=True) from None

    def delete_knowledge_document(
        self,
        document_id: str,
        *,
        base_collection: str,
        model_tag: str,
        dim: int,
    ) -> tuple[bool, str]:
        safe_doc = _validate_safe_token(document_id, "documentId")
        physical_col = versioned_collection_name(base_collection, model_tag, dim)
        try:
            client = self.connect()
            if not bool(client.has_collection(collection_name=physical_col)):
                return False, physical_col
            client.delete(
                collection_name=physical_col,
                filter="document_id == " + json.dumps(safe_doc, ensure_ascii=False),
            )
            return True, physical_col
        except VectorValidationError:
            raise
        except Exception as exc:
            self.invalidate_collection_cache(physical_col)
            code = classify_milvus_error(exc)
            raise VectorBackendUnavailableError(code, "Milvus 知识向量删除不可用", retryable=True) from None

    def search_knowledge(
        self,
        query_vector: Sequence[float],
        *,
        base_collection: str,
        model_tag: str,
        remote_doc_ids: Sequence[str],
        filter_spec: VectorFilterSpec | None = None,
        top_k: int = 30,
        min_score: float = 0.05,
    ) -> tuple[list[tuple[str, float, str | None]], str]:
        _, _, _, q_unit = normalize_and_encode_f32(query_vector)
        dim = len(q_unit)
        physical_col = versioned_collection_name(base_collection, model_tag, dim)
        safe_ids = [_validate_safe_token(did, "documentId") for did in dict.fromkeys(remote_doc_ids) if did]
        if not safe_ids:
            return [], physical_col
        spec = filter_spec or VectorFilterSpec(scope="knowledge", allowed_document_ids=tuple(safe_ids))
        spec.validate_supported()
        try:
            client = self.connect()
            if not self._collection_known_or_exists(client, physical_col, dim):
                return [], physical_col
            best_by_chunk: dict[str, tuple[float, str | None]] = {}
            for start in range(0, len(safe_ids), _MILVUS_DOC_BATCH):
                batch_ids = safe_ids[start : start + _MILVUS_DOC_BATCH]
                expr = spec.compile_milvus_filter(model_tag=model_tag, doc_id_batch=batch_ids)
                search_kwargs: dict[str, Any] = {
                    "collection_name": physical_col,
                    "data": [q_unit],
                    "filter": expr,
                    "limit": top_k,
                    "output_fields": ["document_id", "model"],
                }
                if self._method_accepts_kwarg(client, "search", "metric_type"):
                    search_kwargs["metric_type"] = "COSINE"
                if self._method_accepts_kwarg(client, "search", "search_params"):
                    raw_target = getattr(client, "inner", client)
                    search_kwargs["search_params"] = self._build_search_params(
                        is_rest=isinstance(raw_target, MilvusRestClient)
                    )
                raw = client.search(**search_kwargs)
                hits = (
                    raw[0]
                    if raw and isinstance(raw, list) and isinstance(raw[0], list)
                    else (raw if isinstance(raw, list) else [])
                )
                for hit in hits:
                    if not isinstance(hit, dict):
                        continue
                    cid = str(hit.get("id") or "")
                    if not cid:
                        continue
                    entity = hit.get("entity") if isinstance(hit.get("entity"), dict) else hit
                    hit_doc_id = entity.get("document_id")
                    raw_score = hit.get("distance", hit.get("score"))
                    if isinstance(raw_score, bool) or not isinstance(raw_score, (int, float)) or not math.isfinite(raw_score):
                        continue
                    sc = float(raw_score)
                    if sc > min_score:
                        prev = best_by_chunk.get(cid)
                        if prev is None or sc > prev[0]:
                            best_by_chunk[cid] = (sc, str(hit_doc_id) if hit_doc_id is not None else None)
            ordered = sorted(
                ((cid, sc, doc_id) for cid, (sc, doc_id) in best_by_chunk.items()),
                key=lambda item: (-round(item[1], 7), item[0]),
            )[:top_k]
            return ordered, physical_col
        except VectorValidationError:
            raise
        except Exception as exc:
            self.invalidate_collection_cache(physical_col)
            code = classify_milvus_error(exc)
            raise VectorBackendUnavailableError(code, "Milvus 知识向量检索不可用", retryable=True) from None


class DualModeVectorRuntime:
    """统一编排 Exact 与 Milvus 双模式执行、显式故障门禁与前置校验降级。"""

    def __init__(
        self,
        settings: Settings,
        *,
        vector_source: MemoryVectorSource | MySqlReadOnlyVectorSource | None = None,
        product_milvus_client: Any = None,
        knowledge_milvus_client: Any = None,
    ) -> None:
        self.settings = settings
        self.source = vector_source if vector_source is not None else create_vector_source(settings)
        self.exact = ExactVectorBackend(settings, self.source)
        self.product_milvus = MilvusVectorBackend(settings, client=product_milvus_client)
        self.knowledge_milvus = MilvusVectorBackend(settings, client=knowledge_milvus_client)
        self._observed_dim_lock = threading.Lock()
        self._observed_remote_dim: int = int(settings.embedding_dimensions or 0)

    def effective_product_backend(self) -> str:
        if self.settings.vector_backend == "milvus":
            return "milvus"
        if self.settings.resolved_product_collection.startswith("eval_") and bool(self.settings.milvus_uri):
            return "milvus"
        return "exact"

    def record_observed_dim(self, model_tag: str, dim: int) -> None:
        if model_tag != LOCAL_INTERNAL_MODEL and isinstance(dim, int) and not isinstance(dim, bool) and dim >= 1:
            with self._observed_dim_lock:
                self._observed_remote_dim = dim

    def resolve_active_dim(self, *, embedding_configured: bool, model_tag: str) -> int:
        if not embedding_configured or model_tag == LOCAL_INTERNAL_MODEL:
            return LOCAL_INTERNAL_DIM
        if self.settings.embedding_dimensions > 0:
            return int(self.settings.embedding_dimensions)
        with self._observed_dim_lock:
            if self._observed_remote_dim > 0:
                return self._observed_remote_dim
        try:
            meta = self.source.get_index_meta("PRODUCT")
            if meta.active_dim > 0 and (not meta.active_model or meta.active_model == model_tag):
                return meta.active_dim
        except Exception as exc:
            _logger.warning("resolve_active_dim_meta_failed error_type=%s", type(exc).__name__)
        low = model_tag.lower()
        if "text-embedding-3-large" in low:
            return 3072
        if "text-embedding-3-small" in low or "ada-002" in low:
            return 1536
        return 1024

    def search_products(
        self,
        query_vector: Sequence[float],
        *,
        model_tag: str,
        filter_spec: VectorFilterSpec,
        top_k: int,
    ) -> tuple[list[VectorSearchHit], str, VectorMeta]:
        started = time.perf_counter()
        configured = self.effective_product_backend()
        dim = len(query_vector)
        self.record_observed_dim(model_tag, dim)
        exact_idx_type = "LOCAL_CHAR_NGRAM" if model_tag == LOCAL_INTERNAL_MODEL else "EXACT_COSINE"

        if configured == "exact":
            try:
                hits, scanned = self.exact.search_products(
                    query_vector, model_tag=model_tag, filter_spec=filter_spec, top_k=top_k
                )
            except VectorBackendUnavailableError:
                record_vector_search(
                    scope="product",
                    configured_backend="exact",
                    effective_backend="exact",
                    degraded=False,
                    status="error",
                )
                raise
            elapsed_ms = round((time.perf_counter() - started) * 1000.0)
            record_vector_search(
                scope="product",
                configured_backend="exact",
                effective_backend="exact",
                degraded=False,
                status="ok",
            )
            meta = VectorMeta(
                configured_backend="exact",
                effective_backend="exact",
                index_type=exact_idx_type,
                embedding_model=model_tag,
                embedding_dim=dim,
                degraded=False,
                degrade_reason=None,
                fallback_validated=False,
                vector_count_scanned=scanned,
                latency_ms=elapsed_ms,
            )
            return hits, "EXACT", meta

        # configured == "milvus"
        try:
            hits, scanned, _ = self.product_milvus.search_products(
                query_vector,
                base_collection=self.settings.resolved_product_collection,
                model_tag=model_tag,
                filter_spec=filter_spec,
                top_k=top_k,
            )
            elapsed_ms = round((time.perf_counter() - started) * 1000.0)
            record_vector_search(
                scope="product",
                configured_backend="milvus",
                effective_backend="milvus",
                degraded=False,
                status="ok",
            )
            meta = VectorMeta(
                configured_backend="milvus",
                effective_backend="milvus",
                index_type=self.product_milvus.index_type_label,
                embedding_model=model_tag,
                embedding_dim=dim,
                degraded=False,
                degrade_reason=None,
                fallback_validated=False,
                vector_count_scanned=scanned,
                latency_ms=elapsed_ms,
            )
            return hits, "MILVUS", meta
        except VectorBackendUnavailableError as milvus_err:
            degrade_reason = milvus_err.error_code
            policy = self.settings.vector_milvus_failure_policy
            if policy != "fallback_to_exact":
                record_vector_fallback(scope="product", reason=degrade_reason)
                record_vector_search(
                    scope="product",
                    configured_backend="milvus",
                    effective_backend="milvus",
                    degraded=True,
                    status="error",
                )
                _logger.warning(
                    format_structured_log(
                        "vector_milvus_fail_fast",
                        scope="product",
                        reason=degrade_reason,
                        policy=policy,
                    )
                )
                raise

            # fallback_to_exact: 强制执行 4 项前置完整性/维度/内存/过滤校验
            try:
                filter_spec.validate_supported()
                readiness = self.source.check_fallback_readiness(
                    scope="product",
                    expected_model=model_tag,
                    expected_dim=dim,
                    max_memory_mb=self.settings.exact_max_memory_mb,
                )
            except VectorValidationError as val_err:
                readiness = FallbackReadiness(False, f"UNSUPPORTED_FILTER:{val_err}", 0, 0)
            except Exception:
                readiness = FallbackReadiness(False, "EXACT_SOURCE_UNAVAILABLE", 0, 0)

            if not readiness.ok:
                record_vector_fallback(scope="product", reason="FALLBACK_PRECHECK_FAILED")
                record_vector_search(
                    scope="product",
                    configured_backend="milvus",
                    effective_backend="milvus",
                    degraded=True,
                    status="error",
                )
                _logger.warning(
                    format_structured_log(
                        "vector_fallback_precheck_failed",
                        scope="product",
                        milvus_reason=degrade_reason,
                        precheck_reason=readiness.reason,
                    )
                )
                raise VectorBackendUnavailableError(
                    "FALLBACK_PRECHECK_FAILED",
                    f"向量降级预检未通过: {readiness.reason}",
                    retryable=False,
                    reason=readiness.reason,
                ) from None

            hits, scanned = self.exact.search_products(
                query_vector, model_tag=model_tag, filter_spec=filter_spec, top_k=top_k
            )
            elapsed_ms = round((time.perf_counter() - started) * 1000.0)
            record_vector_fallback(scope="product", reason=degrade_reason)
            record_vector_search(
                scope="product",
                configured_backend="milvus",
                effective_backend="exact",
                degraded=True,
                status="ok",
            )
            _logger.warning(
                format_structured_log(
                    "vector_fallback_to_exact",
                    scope="product",
                    configured_backend="milvus",
                    effective_backend="exact",
                    degrade_reason=degrade_reason,
                    scanned=scanned,
                )
            )
            meta = VectorMeta(
                configured_backend="milvus",
                effective_backend="exact",
                index_type=exact_idx_type,
                embedding_model=model_tag,
                embedding_dim=dim,
                degraded=True,
                degrade_reason=degrade_reason,
                fallback_validated=True,
                vector_count_scanned=scanned,
                latency_ms=elapsed_ms,
            )
            return hits, "MILVUS_FALLBACK_EXACT", meta

    def close(self) -> None:
        self.exact.close()
        self.product_milvus.close()
        if self.knowledge_milvus is not self.product_milvus:
            self.knowledge_milvus.close()
        self.source.close()
