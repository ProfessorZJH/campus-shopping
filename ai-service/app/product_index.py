"""双模式商品语义向量检索与索引适配层（Exact 内存精确余弦 + Milvus 版本化集合）。

价格、库存、经营资格与上架状态始终由 Java/MySQL 实时复验；向量索引仅提供候选排序投影。
"""
from __future__ import annotations

from collections.abc import Mapping
import hashlib
import json
import math
import re
import threading
import time
from typing import Any
import unicodedata

from .config import Settings
from .observability import observed
from .retrieval import Provider
from .vector_backend import (
    LOCAL_INTERNAL_DIM,
    LOCAL_INTERNAL_MODEL,
    DualModeVectorRuntime,
    MemoryVectorSource,
    MySqlReadOnlyVectorSource,
    ProductVectorRow,
    VectorBackendUnavailableError,
    VectorFilterSpec,
    VectorMeta,
    VectorValidationError,
    classify_embedding_error,
    decode_f32_base64,
    normalize_and_encode_f32,
    versioned_collection_name,
)

UPSERT_BATCH_SIZE = 32
DELETE_BATCH_SIZE = 32
_MAX_DELETE_IDS = 100
_MAX_PRODUCT_ID_LEN = 64
_MAX_SEARCH_LIMIT = 100
_MAX_QUERY_LEN = 2000

_CONTROL_OR_SURROGATE_RE = re.compile(
    r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ud800-\udfff\ufeff\u200b\u200c\u200d\u202a-\u202e\u2066-\u2069]"
)
_ID_FORBIDDEN_RE = re.compile(r'[\x00-\x1f\x7f\ud800-\udfff\s"\'\\;]|--|/\*|\*/')
_WHITESPACE_RE = re.compile(r"\s+")


class _ProductValidationError(VectorValidationError):
    """内部受控输入校验或维度不匹配错误，文案静态安全，不含下游正文或凭据。"""


class ProductIndexError(VectorBackendUnavailableError):
    """脱敏后的商品向量索引运行错误，绝不暴露凭据、URL 或下游异常正文。"""

    def __init__(
        self,
        message: str,
        *,
        error_code: str = "PRODUCT_INDEX_ERROR",
        retryable: bool = True,
        reason: str | None = None,
        status_code: int = 503,
    ) -> None:
        super().__init__(error_code, message, retryable=retryable, reason=reason, status_code=status_code)


def _as_product_index_error(err: VectorBackendUnavailableError) -> ProductIndexError:
    if isinstance(err, ProductIndexError):
        return err
    return ProductIndexError(
        str(err),
        error_code=err.error_code,
        retryable=err.retryable,
        reason=err.reason,
        status_code=err.status_code,
    )


def _normalize_text(value: Any, *, max_len: int | None = None) -> str:
    """确定性清洗控制字符、孤立代理项与空白，并执行 NFKC 归一化。"""
    if not isinstance(value, str):
        return ""
    cleaned = _CONTROL_OR_SURROGATE_RE.sub("", value)
    cleaned = unicodedata.normalize("NFKC", cleaned)
    cleaned = _WHITESPACE_RE.sub(" ", cleaned).strip()
    if max_len is not None and len(cleaned) > max_len:
        return cleaned[:max_len].strip()
    return cleaned


def _validate_product_id(value: Any) -> str:
    """严格校验商品/SKU ID，拒绝空值、超长、空白、控制字符、孤立代理项与过滤表达式注入字符。"""
    if not isinstance(value, str) or not 1 <= len(value) <= _MAX_PRODUCT_ID_LEN:
        raise _ProductValidationError("商品 ID 无效")
    if value != value.strip() or _ID_FORBIDDEN_RE.search(value):
        raise _ProductValidationError("商品 ID 包含非法字符")
    return value


def _validate_vectors(vectors: Any, expected_count: int) -> list[list[float]]:
    """校验嵌入向量批次数量、维度一致性与有限浮点值。"""
    if not isinstance(vectors, list) or len(vectors) != expected_count:
        raise ProductIndexError("商品向量索引调用失败: embedding_count_mismatch")
    dim: int | None = None
    validated: list[list[float]] = []
    for vec in vectors:
        if not isinstance(vec, (list, tuple)) or not vec:
            raise ProductIndexError("商品向量索引调用失败: invalid_vector")
        if dim is None:
            dim = len(vec)
        elif len(vec) != dim:
            raise ProductIndexError("商品向量索引调用失败: inconsistent_vector_dim")
        floats: list[float] = []
        for component in vec:
            if isinstance(component, bool) or not isinstance(component, (int, float)):
                raise ProductIndexError("商品向量索引调用失败: invalid_vector_component")
            fval = float(component)
            if not math.isfinite(fval):
                raise ProductIndexError("商品向量索引调用失败: non_finite_vector")
            floats.append(fval)
        validated.append(floats)
    return validated


class ProductIndex:
    def __init__(
        self,
        settings: Settings,
        provider: Provider,
        client: Any = None,
        *,
        runtime: DualModeVectorRuntime | None = None,
        vector_source: MemoryVectorSource | MySqlReadOnlyVectorSource | None = None,
        upsert_batch_size: int = UPSERT_BATCH_SIZE,
        delete_batch_size: int = DELETE_BATCH_SIZE,
        search_cache_ttl: float = 120.0,
    ):
        self._settings = settings
        self.provider = provider
        self._owns_runtime = runtime is None
        self.runtime = runtime or DualModeVectorRuntime(
            settings,
            vector_source=vector_source,
            product_milvus_client=client,
        )
        if client is not None and runtime is not None:
            self.runtime.product_milvus.set_client(client)
        self._upsert_batch_size = (
            UPSERT_BATCH_SIZE
            if isinstance(upsert_batch_size, bool) or not isinstance(upsert_batch_size, int)
            else max(1, min(100, upsert_batch_size))
        )
        self._delete_batch_size = (
            DELETE_BATCH_SIZE
            if isinstance(delete_batch_size, bool) or not isinstance(delete_batch_size, int)
            else max(1, min(100, delete_batch_size))
        )
        self._meta_lock = threading.Lock()
        self._search_cache: dict[tuple[str, str, str, int, str, str], tuple[float, dict[str, Any]]] = {}
        self._search_cache_ttl = (
            0.0
            if isinstance(search_cache_ttl, bool) or not isinstance(search_cache_ttl, (int, float))
            else max(0.0, float(search_cache_ttl))
        )
        self._search_cache_max = 256
        self._exact_invalidation_cb = self._on_exact_delta_invalidated
        self.runtime.exact.add_invalidation_callback(self._exact_invalidation_cb)

    def _on_exact_delta_invalidated(self, products_changed: bool, _chunks_changed: bool) -> None:
        if products_changed:
            self._clear_search_cache()

    @property
    def settings(self) -> Settings:
        return self._settings

    @settings.setter
    def settings(self, value: Settings) -> None:
        self._settings = value
        self.runtime.settings = value
        self.runtime.exact.settings = value
        self.runtime.product_milvus.settings = value

    @property
    def _client(self) -> Any:
        return self.runtime.product_milvus.get_client()

    @_client.setter
    def _client(self, value: Any) -> None:
        self.runtime.product_milvus.set_client(value)
        self._clear_search_cache()

    def _effective_backend(self) -> str:
        return self.runtime.effective_product_backend()

    @property
    def enabled(self) -> bool:
        if self._effective_backend() == "exact":
            return True
        return bool(self.settings.milvus_uri or self._client is not None)

    def close(self) -> None:
        self.runtime.exact.remove_invalidation_callback(self._exact_invalidation_cb)
        self._clear_search_cache()
        if self._owns_runtime:
            self.runtime.close()
        else:
            self.runtime.product_milvus.close()

    def _active_model_tag(self) -> str:
        tag = _normalize_text(getattr(self.provider, "model_tag", ""), max_len=128)
        return tag or LOCAL_INTERNAL_MODEL

    def _embedding_configured(self) -> bool:
        provider_emb = getattr(self.provider, "is_embedding_configured", None)
        if provider_emb is not None:
            return bool(provider_emb)
        if bool(self.settings.embedding_key):
            return True
        return self._active_model_tag() != LOCAL_INTERNAL_MODEL

    def resolved_physical_product_collection(self) -> str:
        model_tag = self._active_model_tag()
        dim = self.runtime.resolve_active_dim(
            embedding_configured=self._embedding_configured(),
            model_tag=model_tag,
        )
        return versioned_collection_name(self.settings.resolved_product_collection, model_tag, dim)

    def _connect(self) -> Any:
        return self.runtime.product_milvus.connect()

    def _collection(self, dimension: int) -> str:
        if isinstance(dimension, bool) or not isinstance(dimension, int) or dimension < 1:
            raise _ProductValidationError("商品集合向量维度无效")
        model_tag = self._active_model_tag()
        col_name = versioned_collection_name(self.settings.resolved_product_collection, model_tag, dimension)
        try:
            return self.runtime.product_milvus.ensure_collection(
                col_name,
                dimension,
                max_id_len=_MAX_PRODUCT_ID_LEN,
            )
        except VectorValidationError as exc:
            raise _ProductValidationError(str(exc)) from None

    @staticmethod
    def _doc(product: Mapping[str, Any]) -> str:
        raw_specs = product.get("specs")
        norm_specs: list[str] = []
        if isinstance(raw_specs, (list, tuple)):
            for spec in raw_specs:
                cleaned_spec = _normalize_text(spec, max_len=120)
                if cleaned_spec:
                    norm_specs.append(cleaned_spec)
        specs = " ".join(sorted(set(norm_specs)))
        title = _normalize_text(product.get("title"), max_len=200)
        category = _normalize_text(product.get("categoryCode"), max_len=64)
        description = _normalize_text(product.get("description"), max_len=800)
        parts = [f"商品 {title}", f"类目 {category}", f"规格 {specs}"]
        if description:
            parts.append(description)
        return " ".join(parts).strip()[:1800]

    def _clear_search_cache(self) -> None:
        with self._meta_lock:
            self._search_cache.clear()

    @observed("vector.product.upsert")
    def upsert_vectors(
        self,
        *,
        embedding_model: str,
        embedding_dim: int,
        items: list[dict[str, Any]],
    ) -> dict[str, Any]:
        """接收 Java 从 MySQL 读取的预计算 `vectorBase64` 同步至 Milvus / 刷新 Exact 热缓存（零重调 Embedding）。"""
        clean_model = _normalize_text(embedding_model, max_len=128)
        if not clean_model:
            raise _ProductValidationError("embeddingModel 无效")
        if isinstance(embedding_dim, bool) or not isinstance(embedding_dim, int) or not 1 <= embedding_dim <= 8192:
            raise _ProductValidationError("embeddingDim 无效")

        rows: list[ProductVectorRow] = []
        seen_ids: set[str] = set()
        for raw in items:
            if not isinstance(raw, dict):
                raise _ProductValidationError("商品向量条目无效")
            pid = _validate_product_id(raw.get("productId"))
            if pid in seen_ids:
                raise _ProductValidationError("商品 ID 重复")
            seen_ids.add(pid)
            merchant_id = _validate_product_id(str(raw.get("merchantId") or "unknown"))
            category_code = _normalize_text(raw.get("categoryCode") or "", max_len=32)
            is_active = bool(raw.get("isActive", True))
            source_version = int(raw.get("sourceVersion", 1))
            if source_version < 1:
                raise _ProductValidationError("sourceVersion 必须 >= 1")
            content_hash = _normalize_text(raw.get("contentHash") or "", max_len=64)
            filter_meta = raw.get("filterMeta") if isinstance(raw.get("filterMeta"), Mapping) else {}
            min_price_raw = filter_meta.get("minPriceCent", 0)
            min_price = (
                int(min_price_raw)
                if isinstance(min_price_raw, int) and not isinstance(min_price_raw, bool) and min_price_raw >= 0
                else 0
            )
            raw_attrs = filter_meta.get("attributes") if isinstance(filter_meta.get("attributes"), Mapping) else {}
            from .vector_backend import normalize_attribute_value

            clean_attrs = {
                str(k).strip()[:64]: norm_v[:128]
                for k, v in raw_attrs.items()
                if isinstance(k, str) and k.strip() and v is not None and (norm_v := normalize_attribute_value(v))
            }
            blob, _ = decode_f32_base64(str(raw.get("vectorBase64") or ""), expected_dim=embedding_dim)
            rows.append(
                ProductVectorRow(
                    product_id=pid,
                    merchant_id=merchant_id,
                    category_code=category_code,
                    is_active=is_active,
                    source_version=source_version,
                    content_hash=content_hash,
                    embedding_model=clean_model,
                    embedding_dim=embedding_dim,
                    vector_blob=blob,
                    vector_norm=float(raw.get("vectorNorm") or 1.0),
                    sync_status="SYNCED",
                    min_price_cent=min_price,
                    attributes=clean_attrs,
                    index_text=_normalize_text(raw.get("indexText") or "", max_len=2000),
                    updated_at=time.time(),
                )
            )

        self.runtime.record_observed_dim(clean_model, embedding_dim)
        upserted_exact, skipped_exact = self.runtime.exact.upsert_products_hot(rows)
        self._clear_search_cache()
        physical_col = versioned_collection_name(
            self.settings.resolved_product_collection, clean_model, embedding_dim
        )

        if self._effective_backend() == "milvus":
            try:
                upserted_m, skipped_m, physical_col = self.runtime.product_milvus.upsert_products(
                    rows,
                    base_collection=self.settings.resolved_product_collection,
                    model_tag=clean_model,
                    dim=embedding_dim,
                )
            except VectorBackendUnavailableError as vb_err:
                raise _as_product_index_error(vb_err) from None
            return {
                "upserted": upserted_m,
                "skippedStale": skipped_m,
                "backend": "milvus",
                "collection": physical_col,
            }

        return {
            "upserted": upserted_exact,
            "skippedStale": skipped_exact,
            "backend": "exact",
            "collection": physical_col,
        }

    def embed_and_upsert(self, items: list[dict[str, Any]]) -> dict[str, Any]:
        """一站式商品文本向量化并写入当前向量后端（返回编码向量与同步统计）。"""
        if not isinstance(items, list) or not items:
            raise _ProductValidationError("items 不能为空")
        texts: list[str] = []
        for item in items:
            if not isinstance(item, dict):
                raise _ProductValidationError("商品条目无效")
            _validate_product_id(item.get("productId"))
            raw_text = _normalize_text(item.get("text") or "", max_len=2000)
            if not raw_text:
                raw_text = self._doc(item)
            if not raw_text:
                raise _ProductValidationError("商品嵌入文本不能为空")
            texts.append(raw_text)

        model_tag = self._active_model_tag()
        try:
            raw_vecs = _validate_vectors(self.provider.embed(texts, input_type="passage"), len(texts))
        except ProductIndexError:
            raise
        except Exception as err:
            raise VectorBackendUnavailableError(
                classify_embedding_error(err),
                "商品向量嵌入不可用",
                retryable=True,
            ) from None

        dim = len(raw_vecs[0])
        upsert_items: list[dict[str, Any]] = []
        encoded_out: list[dict[str, Any]] = []
        for item, vec, text_val in zip(items, raw_vecs, texts):
            _, b64, raw_norm, _ = normalize_and_encode_f32(vec)
            c_hash = _normalize_text(item.get("contentHash") or "", max_len=64) or hashlib.sha256(
                text_val.encode("utf-8")
            ).hexdigest()
            src_ver = int(item.get("sourceVersion", 1))
            pid = str(item["productId"])
            upsert_items.append(
                {
                    "productId": pid,
                    "merchantId": item.get("merchantId") or "unknown",
                    "categoryCode": item.get("categoryCode") or "",
                    "isActive": bool(item.get("isActive", True)),
                    "sourceVersion": src_ver,
                    "contentHash": c_hash,
                    "filterMeta": item.get("filterMeta") or {},
                    "vectorBase64": b64,
                    "vectorNorm": raw_norm,
                    "indexText": text_val,
                }
            )
            encoded_out.append(
                {
                    "id": pid,
                    "sourceVersion": src_ver,
                    "contentHash": c_hash,
                    "vectorBase64": b64,
                    "vectorNorm": raw_norm,
                }
            )

        sync_res = self.upsert_vectors(
            embedding_model=model_tag,
            embedding_dim=dim,
            items=upsert_items,
        )
        return {
            **sync_res,
            "embeddingModel": model_tag,
            "embeddingDim": dim,
            "encoding": "float32_le_l2norm_base64",
            "vectors": encoded_out,
        }

    @observed("vector.product.delete")
    def invalidate_or_delete(
        self,
        items: list[tuple[str, int | None]],
        *,
        require_milvus_confirm: bool,
    ) -> dict[str, Any]:
        if not items or len(items) > _MAX_DELETE_IDS:
            raise _ProductValidationError("商品 ID 列表无效")
        validated: list[tuple[str, int | None]] = []
        for pid, ver in items:
            clean_pid = _validate_product_id(pid)
            if ver is not None and (isinstance(ver, bool) or not isinstance(ver, int) or ver < 0):
                raise _ProductValidationError("sourceVersion 无效")
            validated.append((clean_pid, ver))

        evicted = self.runtime.exact.evict_products_hot(validated)
        self._clear_search_cache()
        model_tag = self._active_model_tag()
        dim = self.runtime.resolve_active_dim(
            embedding_configured=self._embedding_configured(),
            model_tag=model_tag,
        )
        unique_ids = list(dict.fromkeys(pid for pid, _ in validated))

        if self._effective_backend() == "milvus":
            try:
                deleted_m, col = self.runtime.product_milvus.delete_products(
                    unique_ids,
                    base_collection=self.settings.resolved_product_collection,
                    model_tag=model_tag,
                    dim=dim,
                    batch_size=self._delete_batch_size,
                )
                return {
                    "deleted": deleted_m,
                    "evicted": evicted,
                    "backend": "milvus",
                    "collection": col,
                }
            except VectorBackendUnavailableError as vb_err:
                if require_milvus_confirm:
                    raise _as_product_index_error(vb_err) from None
                return {
                    "deleted": 0,
                    "evicted": evicted,
                    "backend": "milvus",
                    "degraded": True,
                }

        return {
            "deleted": len(unique_ids),
            "evicted": evicted,
            "backend": "exact",
            "collection": versioned_collection_name(self.settings.resolved_product_collection, model_tag, dim),
        }

    def upsert(self, products: list[dict[str, Any]]) -> dict[str, Any]:
        """兼容 `/v1/products/index` 与评测框架 `OwnedIndex`：按双模式执行指纹去重与向量写入。"""
        if not isinstance(products, list):
            raise _ProductValidationError("商品列表无效")
        mode_label = "MILVUS" if self._effective_backend() == "milvus" else "EXACT"
        if not products:
            return {"indexed": 0, "unchanged": 0, "mode": mode_label}
        ids: list[str] = []
        seen: set[str] = set()
        for product in products:
            if not isinstance(product, dict):
                raise _ProductValidationError("商品记录无效")
            pid = _validate_product_id(product.get("productId"))
            if pid in seen:
                raise _ProductValidationError("商品 ID 重复")
            seen.add(pid)
            ids.append(pid)
        return self._upsert_observed(products, ids)

    @observed("product.index")
    def _upsert_observed(self, products: list[dict[str, Any]], ids: list[str]) -> dict[str, Any]:
        model_tag = self._active_model_tag()
        indexed_total = 0
        unchanged_total = 0

        if self._effective_backend() == "exact":
            existing_map = dict(self.runtime.exact._products_by_id)
            if isinstance(self.runtime.source, MemoryVectorSource):
                loaded_rows, _ = self.runtime.source.load_active_products(active_model=model_tag, active_dim=0)
                for r in loaded_rows:
                    existing_map[r.product_id] = r

            for start in range(0, len(products), self._upsert_batch_size):
                batch_products = products[start : start + self._upsert_batch_size]
                batch_ids = ids[start : start + self._upsert_batch_size]
                docs = {pid: self._doc(prod) for pid, prod in zip(batch_ids, batch_products)}
                fps = {
                    pid: hashlib.sha256((model_tag + "\0" + docs[pid]).encode("utf-8")).hexdigest()
                    for pid in batch_ids
                }
                changed = [
                    (pid, prod, docs[pid], fps[pid])
                    for pid, prod in zip(batch_ids, batch_products)
                    if not (
                        existing_map.get(pid) is not None
                        and existing_map[pid].content_hash == fps[pid]
                        and existing_map[pid].embedding_model == model_tag
                    )
                ]
                unchanged_total += len(batch_ids) - len(changed)
                if not changed:
                    continue
                vectors = _validate_vectors(
                    self.provider.embed([item[2] for item in changed], input_type="passage"),
                    len(changed),
                )
                dim = len(vectors[0])
                self.runtime.record_observed_dim(model_tag, dim)
                rows_to_put: list[ProductVectorRow] = []
                for (pid, prod, doc_text, fp), vec in zip(changed, vectors):
                    blob, _, raw_norm, _ = normalize_and_encode_f32(vec)
                    prev = existing_map.get(pid)
                    next_ver = (prev.source_version + 1) if prev is not None else 1
                    rows_to_put.append(
                        ProductVectorRow(
                            product_id=pid,
                            merchant_id=str(prod.get("merchantId") or "unknown"),
                            category_code=_normalize_text(prod.get("categoryCode") or "", max_len=32),
                            is_active=True,
                            source_version=next_ver,
                            content_hash=fp,
                            embedding_model=model_tag,
                            embedding_dim=dim,
                            vector_blob=blob,
                            vector_norm=raw_norm,
                            sync_status="SYNCED",
                            min_price_cent=int(prod.get("minPriceCent") or 0),
                            attributes=dict(prod.get("attributes") or {}),
                            index_text=doc_text,
                            updated_at=time.time(),
                        )
                    )
                self.runtime.exact.upsert_products_hot(rows_to_put)
                indexed_total += len(rows_to_put)
            if indexed_total > 0:
                self._clear_search_cache()
            return {"indexed": indexed_total, "unchanged": unchanged_total, "mode": "EXACT"}

        # Milvus 模式
        try:
            client = self._connect()
            dim_hint = self.runtime.resolve_active_dim(
                embedding_configured=self._embedding_configured(),
                model_tag=model_tag,
            )
            col_candidate = versioned_collection_name(
                self.settings.resolved_product_collection, model_tag, dim_hint
            )
            for start in range(0, len(products), self._upsert_batch_size):
                batch_products = products[start : start + self._upsert_batch_size]
                batch_ids = ids[start : start + self._upsert_batch_size]
                docs = {pid: self._doc(product) for pid, product in zip(batch_ids, batch_products)}
                fingerprints = {
                    pid: hashlib.sha256((model_tag + "\0" + docs[pid]).encode("utf-8")).hexdigest()
                    for pid in batch_ids
                }
                existing: dict[str, dict[str, Any]] = {}
                if bool(client.has_collection(collection_name=col_candidate)):
                    rows = client.query(
                        collection_name=col_candidate,
                        filter="id in " + json.dumps(batch_ids),
                        output_fields=["id", "fingerprint", "model"],
                        limit=max(1, len(batch_ids)),
                    )
                    for item in rows or ():
                        if isinstance(item, dict) and isinstance(item.get("id"), str):
                            existing[item["id"]] = item
                changed_pairs = [
                    (pid, prod, docs[pid])
                    for pid, prod in zip(batch_ids, batch_products)
                    if not (
                        existing.get(pid, {}).get("fingerprint") == fingerprints[pid]
                        and existing.get(pid, {}).get("model") == model_tag
                    )
                ]
                unchanged_total += len(batch_ids) - len(changed_pairs)
                if not changed_pairs:
                    continue
                vectors = _validate_vectors(
                    self.provider.embed([doc for _, _, doc in changed_pairs], input_type="passage"),
                    len(changed_pairs),
                )
                actual_dim = len(vectors[0])
                self.runtime.record_observed_dim(model_tag, actual_dim)
                physical_col = self._collection(actual_dim)
                col_candidate = physical_col
                data = []
                hot_rows: list[ProductVectorRow] = []
                for (pid, prod, doc_text), vector in zip(changed_pairs, vectors):
                    blob, _, raw_norm, unit_vec = normalize_and_encode_f32(vector)
                    cat = _normalize_text(prod.get("categoryCode") or "", max_len=32)
                    mer = str(prod.get("merchantId") or "unknown")
                    from .vector_backend import canonical_tags_str, normalize_attribute_value

                    attrs = {
                        str(k).strip()[:64]: norm_v[:128]
                        for k, v in (prod.get("attributes") or {}).items()
                        if isinstance(k, str) and k.strip() and v is not None and (norm_v := normalize_attribute_value(v))
                    }
                    min_p = int(prod.get("minPriceCent") or 0)

                    data.append(
                        {
                            "id": pid,
                            "vector": unit_vec,
                            "merchant_id": mer,
                            "category_code": cat,
                            "is_active": True,
                            "source_version": 1,
                            "model": model_tag,
                            "min_price_cent": min_p,
                            "tags_json": canonical_tags_str(attrs),
                            "fingerprint": fingerprints[pid],
                        }
                    )
                    hot_rows.append(
                        ProductVectorRow(
                            product_id=pid,
                            merchant_id=mer,
                            category_code=cat,
                            is_active=True,
                            source_version=1,
                            content_hash=fingerprints[pid],
                            embedding_model=model_tag,
                            embedding_dim=actual_dim,
                            vector_blob=blob,
                            vector_norm=raw_norm,
                            sync_status="SYNCED",
                            min_price_cent=min_p,
                            attributes=attrs,
                            index_text=doc_text,
                            updated_at=time.time(),
                        )
                    )
                client.upsert(collection_name=physical_col, data=data)
                self.runtime.exact.upsert_products_hot(hot_rows)
                indexed_total += len(changed_pairs)
            if indexed_total > 0:
                self._clear_search_cache()
            return {"indexed": indexed_total, "unchanged": unchanged_total, "mode": "MILVUS"}
        except (_ProductValidationError, ProductIndexError):
            self.runtime.product_milvus.invalidate_collection_cache()
            raise
        except VectorBackendUnavailableError as vb_err:
            self.runtime.product_milvus.invalidate_collection_cache()
            raise _as_product_index_error(vb_err) from None
        except Exception as error:
            self.runtime.product_milvus.invalidate_collection_cache()
            raise ProductIndexError(f"商品向量索引调用失败: upsert ({type(error).__name__})") from None

    def search(
        self,
        query: str,
        limit: int = 80,
        filters: Mapping[str, Any] | VectorFilterSpec | None = None,
    ) -> dict[str, Any]:
        if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= _MAX_SEARCH_LIMIT:
            raise _ProductValidationError("商品向量检索数量无效")
        try:
            filter_spec = (
                filters
                if isinstance(filters, VectorFilterSpec)
                else VectorFilterSpec.from_dict(filters, scope="product")
            )
        except VectorValidationError as exc:
            raise _ProductValidationError(str(exc)) from None

        norm_query = _normalize_text(query, max_len=_MAX_QUERY_LEN)
        if not norm_query:
            cfg = self._effective_backend()
            model_tag = self._active_model_tag()
            dim = self.runtime.resolve_active_dim(
                embedding_configured=self._embedding_configured(),
                model_tag=model_tag,
            )
            empty_meta = VectorMeta(
                configured_backend=cfg,
                effective_backend=cfg,
                index_type="NONE",
                embedding_model=model_tag,
                embedding_dim=dim,
                degraded=False,
                degrade_reason=None,
                fallback_validated=False,
                vector_count_scanned=0,
                latency_ms=0,
            ).to_dict()
            return {
                "productIds": [],
                "productRanks": {},
                "scores": {},
                "mode": "EXACT" if cfg == "exact" else "MILVUS",
                "vectorMeta": empty_meta,
            }
        return self._search_observed(norm_query, limit, filter_spec)

    @observed("product.search")
    def _search_observed(self, query: str, limit: int, filter_spec: VectorFilterSpec) -> dict[str, Any]:
        cfg = self._effective_backend()
        base_col = self.settings.resolved_product_collection
        model_tag = self._active_model_tag()
        filter_sig = filter_spec.cache_signature()
        cache_key = (cfg, base_col, model_tag, int(limit), query, filter_sig)
        now = time.monotonic()
        if self._search_cache_ttl > 0:
            with self._meta_lock:
                cached = self._search_cache.get(cache_key)
                if cached is not None and now - cached[0] < self._search_cache_ttl:
                    payload = cached[1]
                    return {
                        "productIds": list(payload["productIds"]),
                        "productRanks": dict(payload["productRanks"]),
                        "scores": dict(payload["scores"]),
                        "mode": payload["mode"],
                        "vectorMeta": dict(payload["vectorMeta"]),
                    }
        try:
            vectors = _validate_vectors(self.provider.embed([query], input_type="query"), 1)
        except ProductIndexError:
            self._clear_search_cache()
            raise
        except Exception as emb_err:
            self._clear_search_cache()
            raise VectorBackendUnavailableError(
                classify_embedding_error(emb_err),
                "商品检索查询向量化失败",
                retryable=True,
            ) from None

        try:
            hits, mode, meta = self.runtime.search_products(
                vectors[0],
                model_tag=model_tag,
                filter_spec=filter_spec,
                top_k=limit,
            )
            ids = [h.id for h in hits]
            ranks = {h.id: h.rank for h in hits}
            scores = {h.id: h.score for h in hits}
            meta_dict = meta.to_dict()
            result = {
                "productIds": ids,
                "productRanks": ranks,
                "scores": scores,
                "mode": mode,
                "vectorMeta": meta_dict,
            }
            if ids and not meta.degraded and self._search_cache_ttl > 0:
                with self._meta_lock:
                    if len(self._search_cache) >= self._search_cache_max:
                        self._search_cache.clear()
                    self._search_cache[cache_key] = (
                        now,
                        {
                            "productIds": list(ids),
                            "productRanks": dict(ranks),
                            "scores": dict(scores),
                            "mode": mode,
                            "vectorMeta": dict(meta_dict),
                        },
                    )
            return result
        except (_ProductValidationError, ProductIndexError):
            self._clear_search_cache()
            raise
        except VectorBackendUnavailableError as vb_err:
            self._clear_search_cache()
            raise _as_product_index_error(vb_err) from None
        except VectorValidationError as val_err:
            self._clear_search_cache()
            raise _ProductValidationError(str(val_err)) from None
        except Exception as error:
            self._clear_search_cache()
            raise ProductIndexError(f"商品向量索引调用失败: search ({type(error).__name__})") from None

    def delete(self, product_ids: list[str]) -> dict[str, Any]:
        """删除 Java 从实时目录中确认不再公开的商品 ID。"""
        if not isinstance(product_ids, list) or not 1 <= len(product_ids) <= _MAX_DELETE_IDS:
            raise _ProductValidationError("商品 ID 列表无效")
        try:
            validated_ids = [_validate_product_id(value) for value in product_ids]
        except _ProductValidationError:
            raise _ProductValidationError("商品 ID 列表无效") from None
        return self._delete_observed(validated_ids)

    @observed("product.delete")
    def _delete_observed(self, product_ids: list[str]) -> dict[str, Any]:
        res = self.invalidate_or_delete([(pid, None) for pid in product_ids], require_milvus_confirm=True)
        mode_label = "MILVUS" if self._effective_backend() == "milvus" else "EXACT"
        return {"deleted": int(res.get("deleted", 0)), "mode": mode_label}
