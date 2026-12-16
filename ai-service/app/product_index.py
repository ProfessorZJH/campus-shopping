"""Isolated semantic product index. Only Java supplies public catalog facts; Milvus is not the source of price/stock truth."""
from __future__ import annotations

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


UPSERT_BATCH_SIZE = 32
DELETE_BATCH_SIZE = 32
_MAX_DELETE_IDS = 100
_MAX_PRODUCT_ID_LEN = 64
_MAX_SEARCH_LIMIT = 100
_MAX_QUERY_LEN = 2000

_CONTROL_OR_SURROGATE_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ud800-\udfff\ufeff\u200b\u200c\u200d\u202a-\u202e\u2066-\u2069]")
_ID_FORBIDDEN_RE = re.compile(r'[\x00-\x1f\x7f\ud800-\udfff\s"\'\\;]|--|/\*|\*/')
_WHITESPACE_RE = re.compile(r"\s+")


class _ProductValidationError(ValueError):
    """内部受控输入校验或维度不匹配错误，文案静态安全，不含下游正文或凭据。"""


class ProductIndexError(RuntimeError):
    """脱敏后的商品向量索引运行错误，绝不暴露 Milvus 凭据、URL 或下游异常正文。"""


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
        client=None,
        *,
        upsert_batch_size: int = UPSERT_BATCH_SIZE,
        delete_batch_size: int = DELETE_BATCH_SIZE,
        search_cache_ttl: float = 120.0,
    ):
        self.settings = settings
        self.provider = provider
        self._client = client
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
        # 仅缓存已确认存在且维度已核验的 (client_id, collection)，异常或切换 client 自动失效。
        self._verified_collections: dict[tuple[int, str], int | None] = {}
        # 有界只读语义召回缓存（TTL 120s，任何 upsert/delete/error 自动全量失效，不替代 Java/MySQL 实时核验；评测可传 0 关闭缓存以独立采集每实验来源证据）。
        self._search_cache: dict[tuple[str, str, int, str], tuple[float, dict[str, Any]]] = {}
        self._search_cache_ttl = (
            0.0
            if isinstance(search_cache_ttl, bool) or not isinstance(search_cache_ttl, (int, float))
            else max(0.0, float(search_cache_ttl))
        )
        self._search_cache_max = 256

    @property
    def enabled(self) -> bool:
        provider_emb = getattr(self.provider, "is_embedding_configured", None)
        has_emb = bool(provider_emb) if provider_emb is not None else bool(self.settings.embedding_key)
        return bool(self.settings.milvus_uri and has_emb)

    def _connect(self):
        if self._client is None:
            with self._meta_lock:
                if self._client is None:
                    transport = getattr(self.settings, "milvus_transport", "auto")
                    use_rest = transport == "rest" or (transport == "auto" and self.settings.milvus_uri.startswith("https://"))
                    if use_rest:
                        from .milvus_rest import MilvusRestClient
                        self._client = MilvusRestClient(
                            uri=self.settings.milvus_uri,
                            token=self.settings.milvus_token,
                            timeout=10,
                        )
                    else:
                        from pymilvus import MilvusClient  # imported only for Milvus deployments
                        self._client = MilvusClient(uri=self.settings.milvus_uri, token=self.settings.milvus_token, timeout=10)
        return self._client

    def _has_collection_cached(self, client, name: str) -> bool:
        key = (id(client), name)
        with self._meta_lock:
            if key in self._verified_collections:
                return True
        exists = bool(client.has_collection(collection_name=name))
        if exists:
            with self._meta_lock:
                if len(self._verified_collections) >= 32 and key not in self._verified_collections:
                    self._verified_collections.clear()
                self._verified_collections.setdefault(key, None)
        return exists

    def _invalidate_collection_cache(self, client, name: str) -> None:
        if client is None:
            return
        with self._meta_lock:
            self._verified_collections.pop((id(client), name), None)

    def _collection(self, dimension: int) -> None:
        if isinstance(dimension, bool) or not isinstance(dimension, int) or dimension < 1:
            raise _ProductValidationError("商品集合向量维度无效")
        client = self._connect()
        name = self.settings.product_collection
        key = (id(client), name)
        with self._meta_lock:
            if self._verified_collections.get(key) == dimension:
                return
        if not self._has_collection_cached(client, name):
            client.create_collection(
                collection_name=name,
                dimension=dimension,
                id_type="string",
                max_length=_MAX_PRODUCT_ID_LEN,
                metric_type="COSINE",
                auto_id=False,
            )
            with self._meta_lock:
                self._verified_collections[key] = dimension
        else:
            desc = client.describe_collection(collection_name=name)
            fields = desc.get("fields", []) if isinstance(desc, dict) else []
            vector = next((f for f in fields if isinstance(f, dict) and f.get("name") == "vector"), None)
            params = (vector or {}).get("params") or {}
            declared = params.get("dim") or params.get("dimension")
            if declared and int(declared) != dimension:
                raise _ProductValidationError("商品集合维度与当前 embedding 模型不一致，请新建版本化集合")
            with self._meta_lock:
                self._verified_collections[key] = dimension

    @staticmethod
    def _doc(product: dict[str, Any]) -> str:
        raw_specs = product.get("specs")
        norm_specs: list[str] = []
        if isinstance(raw_specs, (list, tuple)):
            for spec in raw_specs:
                cleaned_spec = _normalize_text(spec, max_len=120)
                if cleaned_spec:
                    norm_specs.append(cleaned_spec)
        # 规格去重并排序，保证相同语义商品在不同规格顺序下生成完全一致的索引文本与指纹。
        specs = " ".join(sorted(set(norm_specs)))
        title = _normalize_text(product.get("title"), max_len=200)
        category = _normalize_text(product.get("categoryCode"), max_len=64)
        description = _normalize_text(product.get("description"), max_len=800)
        parts = [f"商品 {title}", f"类目 {category}", f"规格 {specs}"]
        if description:
            parts.append(description)
        return " ".join(parts).strip()[:1800]

    def upsert(self, products: list[dict[str, Any]]) -> dict[str, Any]:
        if not isinstance(products, list):
            raise _ProductValidationError("商品列表无效")
        if not products:
            if not self.enabled:
                return {"indexed": 0, "unchanged": 0, "mode": "DISABLED"}
            return {"indexed": 0, "unchanged": 0, "mode": "MILVUS"}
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
        if not self.enabled:
            return {"indexed": 0, "unchanged": 0, "mode": "DISABLED"}
        return self._upsert_observed(products, ids)

    @observed("product.index")
    def _upsert_observed(self, products: list[dict[str, Any]], ids: list[str]) -> dict[str, Any]:
        client = None
        collection = self.settings.product_collection
        indexed_total = 0
        unchanged_total = 0
        try:
            client = self._connect()
            model_tag = _normalize_text(getattr(self.provider, "model_tag", ""), max_len=128) or "unknown-model"
            for start in range(0, len(products), self._upsert_batch_size):
                batch_products = products[start:start + self._upsert_batch_size]
                batch_ids = ids[start:start + self._upsert_batch_size]
                docs = {
                    pid: self._doc(product)
                    for pid, product in zip(batch_ids, batch_products)
                }
                fingerprints = {
                    pid: hashlib.sha256((model_tag + "\0" + docs[pid]).encode("utf-8")).hexdigest()
                    for pid in batch_ids
                }
                existing: dict[str, dict[str, Any]] = {}
                if self._has_collection_cached(client, collection):
                    rows = client.query(
                        collection_name=collection,
                        filter="id in " + json.dumps(batch_ids),
                        output_fields=["id", "fingerprint", "model"],
                        limit=max(1, len(batch_ids)),
                    )
                    for item in rows or ():
                        if isinstance(item, dict) and isinstance(item.get("id"), str):
                            existing[item["id"]] = item
                changed = [
                    (pid, docs[pid])
                    for pid in batch_ids
                    if not (
                        existing.get(pid, {}).get("fingerprint") == fingerprints[pid]
                        and existing.get(pid, {}).get("model") == model_tag
                    )
                ]
                unchanged_total += len(batch_ids) - len(changed)
                if not changed:
                    continue
                vectors = _validate_vectors(
                    self.provider.embed([doc for _, doc in changed], input_type="passage"),
                    len(changed),
                )
                self._collection(len(vectors[0]))
                data = [
                    {
                        "id": pid,
                        "vector": vector,
                        "model": model_tag,
                        "fingerprint": fingerprints[pid],
                    }
                    for (pid, _), vector in zip(changed, vectors)
                ]
                client.upsert(collection_name=collection, data=data)
                indexed_total += len(changed)
            if indexed_total > 0:
                self._clear_search_cache()
            return {"indexed": indexed_total, "unchanged": unchanged_total, "mode": "MILVUS"}
        except _ProductValidationError:
            self._invalidate_collection_cache(client, collection)
            raise
        except ProductIndexError:
            self._invalidate_collection_cache(client, collection)
            raise
        except Exception as error:
            self._invalidate_collection_cache(client, collection)
            raise ProductIndexError(f"商品向量索引调用失败: upsert ({type(error).__name__})") from None

    def search(self, query: str, limit: int = 80) -> dict[str, Any]:
        if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= _MAX_SEARCH_LIMIT:
            raise _ProductValidationError("商品向量检索数量无效")
        if not self.enabled:
            return {"productIds": [], "mode": "DISABLED"}
        norm_query = _normalize_text(query, max_len=_MAX_QUERY_LEN)
        if not norm_query:
            return {"productIds": [], "mode": "EMPTY_INDEX"}
        return self._search_observed(norm_query, limit)

    def _clear_search_cache(self) -> None:
        with self._meta_lock:
            self._search_cache.clear()

    @observed("product.search")
    def _search_observed(self, query: str, limit: int) -> dict[str, Any]:
        client = None
        collection = self.settings.product_collection
        model_tag = _normalize_text(getattr(self.provider, "model_tag", ""), max_len=128) or "unknown-model"
        cache_key = (collection, model_tag, int(limit), query)
        now = time.monotonic()
        if self._search_cache_ttl > 0:
            with self._meta_lock:
                cached = self._search_cache.get(cache_key)
                if cached is not None and now - cached[0] < self._search_cache_ttl:
                    payload = cached[1]
                    return {
                        "productIds": list(payload["productIds"]),
                        "productRanks": dict(payload["productRanks"]),
                        "mode": payload["mode"],
                    }
        try:
            client = self._connect()
            if not self._has_collection_cached(client, collection):
                return {"productIds": [], "mode": "EMPTY_INDEX"}
            vectors = _validate_vectors(self.provider.embed([query], input_type="query"), 1)
            hits = client.search(
                collection_name=collection,
                data=[vectors[0]],
                filter="model == " + json.dumps(model_tag),
                limit=limit,
                output_fields=[],
                consistency_level="Strong",
            )
            first_hits = hits[0] if isinstance(hits, list) and hits and isinstance(hits[0], list) else []
            ids: list[str] = []
            seen: set[str] = set()
            for hit in first_hits:
                raw_id = hit.get("id") if isinstance(hit, dict) else None
                if not isinstance(raw_id, str) or not raw_id or raw_id in seen:
                    continue
                seen.add(raw_id)
                ids.append(raw_id)
                if len(ids) >= limit:
                    break
            result = {
                "productIds": ids,
                "productRanks": {value: index + 1 for index, value in enumerate(ids)},
                "mode": "MILVUS",
            }
            if ids and self._search_cache_ttl > 0:
                with self._meta_lock:
                    if len(self._search_cache) >= self._search_cache_max:
                        self._search_cache.clear()
                    self._search_cache[cache_key] = (
                        now,
                        {
                            "productIds": list(ids),
                            "productRanks": dict(result["productRanks"]),
                            "mode": "MILVUS",
                        },
                    )
            return result
        except _ProductValidationError:
            self._invalidate_collection_cache(client, collection)
            self._clear_search_cache()
            raise
        except ProductIndexError:
            self._invalidate_collection_cache(client, collection)
            self._clear_search_cache()
            raise
        except Exception as error:
            self._invalidate_collection_cache(client, collection)
            self._clear_search_cache()
            raise ProductIndexError(f"商品向量索引调用失败: search ({type(error).__name__})") from None

    def delete(self, product_ids: list[str]) -> dict[str, Any]:
        """删除 Java 从实时目录中确认不再公开的 ID，不接受客户端商品事实。"""
        if not isinstance(product_ids, list) or not 1 <= len(product_ids) <= _MAX_DELETE_IDS:
            raise _ProductValidationError("商品 ID 列表无效")
        try:
            validated_ids = [_validate_product_id(value) for value in product_ids]
        except _ProductValidationError:
            raise _ProductValidationError("商品 ID 列表无效") from None
        if not self.enabled:
            return {"deleted": 0, "mode": "DISABLED"}
        return self._delete_observed(validated_ids)

    @observed("product.delete")
    def _delete_observed(self, product_ids: list[str]) -> dict[str, Any]:
        client = None
        collection = self.settings.product_collection
        try:
            client = self._connect()
            if not self._has_collection_cached(client, collection):
                return {"deleted": 0, "mode": "EMPTY_INDEX"}
            unique_ids = list(dict.fromkeys(product_ids))
            for start in range(0, len(unique_ids), self._delete_batch_size):
                chunk = unique_ids[start:start + self._delete_batch_size]
                client.delete(collection_name=collection, ids=chunk)
            if unique_ids:
                self._clear_search_cache()
            return {"deleted": len(unique_ids), "mode": "MILVUS"}
        except _ProductValidationError:
            self._invalidate_collection_cache(client, collection)
            raise
        except ProductIndexError:
            self._invalidate_collection_cache(client, collection)
            raise
        except Exception as error:
            self._invalidate_collection_cache(client, collection)
            raise ProductIndexError(f"商品向量索引调用失败: delete ({type(error).__name__})") from None
