"""Wave 2 (ADR-026) 双运行模式向量检索（Exact + Milvus）、无状态只读 MySQL 加载、显式故障/降级策略与单 Redis 75% 水位缓存熔断全面验收测试。"""
from __future__ import annotations

import json
import math
from pathlib import Path
import re
from typing import Any

from fastapi.testclient import TestClient
import httpx
import pytest

from app.config import Settings
from app.main import create_app
from app.milvus_rest import MilvusCircuitOpenError, MilvusRestClient
from app.mysql_vector_source import (
    IndexMetaRow,
    KnowledgeChunkRow,
    MemoryVectorSource,
    MySqlReadOnlyVectorSource,
    ProductVectorRow,
    ReadOnlyConnectionWrapper,
    ReadOnlyViolationError,
    assert_readonly_sql,
    decode_f32_base64,
    normalize_and_encode_f32,
)
from app.observability import counts, lock
from app.redis_cache import RedisCache
from app.vector_backend import (
    LOCAL_INTERNAL_DIM,
    LOCAL_INTERNAL_MODEL,
    VectorFilterSpec,
    canonical_tags_str,
    versioned_collection_name,
)

SERVICE_KEY = "wave2-dual-mode-vector-service-key-2026"


def _parse_sse(raw: str) -> list[tuple[str, dict[str, Any]]]:
    events: list[tuple[str, dict[str, Any]]] = []
    cur_event = "message"
    for line in raw.splitlines():
        if line.startswith("event:"):
            cur_event = line.split(":", 1)[1].strip()
        elif line.startswith("data:"):
            events.append((cur_event, json.loads(line.split(":", 1)[1].strip())))
    return events


def _theme_embed(texts: list[str], input_type: str = "passage") -> list[list[float]]:
    del input_type
    axes = (
        ("无糖", "0糖", "乌龙", "茶", "提神"),
        ("燕麦", "牛奶", "早餐", "吐司"),
        ("签字笔", "文具", "笔记本", "考试"),
        ("退款", "售后", "自提", "取餐", "规则"),
    )
    out: list[list[float]] = []
    for text in texts:
        vec = [float(sum(text.count(w) for w in group)) + 0.05 for group in axes]
        norm = math.sqrt(sum(v * v for v in vec)) or 1.0
        out.append([v / norm for v in vec])
    return out


class _ProtocolMilvusStub:
    """支持版本化集合、HNSW/IVF_FLAT 参数捕获、标量 filter 表达式执行与故障注入的协议级 Milvus 替身。"""

    def __init__(self) -> None:
        self.collections: dict[str, dict[str, Any]] = {}
        self.rows: dict[str, dict[str, dict[str, Any]]] = {}
        self.search_calls: list[dict[str, Any]] = []
        self.upsert_calls: list[dict[str, Any]] = []
        self.delete_calls: list[dict[str, Any]] = []
        self.fail_with: BaseException | None = None

    def has_collection(self, collection_name: str) -> bool:
        if self.fail_with is not None:
            raise self.fail_with
        return collection_name in self.collections

    def create_collection(self, collection_name: str, dimension: int, **kwargs: Any) -> None:
        if self.fail_with is not None:
            raise self.fail_with
        self.collections[collection_name] = {
            "dimension": dimension,
            "fields": [{"name": "vector", "params": {"dim": dimension}}],
            **kwargs,
        }
        self.rows.setdefault(collection_name, {})

    def describe_collection(self, collection_name: str) -> dict[str, Any]:
        return self.collections[collection_name]

    def query(self, collection_name: str, filter: str = "", output_fields: list[str] | None = None, limit: int = 100) -> list[dict[str, Any]]:
        if self.fail_with is not None:
            raise self.fail_with
        m_ids = re.search(r"id in (\[[^\]]*\])", filter)
        wanted = set(json.loads(m_ids.group(1))) if m_ids else None
        out: list[dict[str, Any]] = []
        for rid, row in self.rows.get(collection_name, {}).items():
            if wanted is not None and rid not in wanted:
                continue
            out.append({k: row.get(k) for k in (output_fields or list(row.keys()))})
            if len(out) >= limit:
                break
        return out

    def upsert(self, collection_name: str, data: list[dict[str, Any]], **kwargs: Any) -> None:
        if self.fail_with is not None:
            raise self.fail_with
        self.upsert_calls.append({"collection": collection_name, "data": list(data)})
        bucket = self.rows.setdefault(collection_name, {})
        for row in data:
            bucket[str(row["id"])] = dict(row)

    def delete(self, collection_name: str, ids: list[str] | None = None, filter: str = "", **kwargs: Any) -> None:
        if self.fail_with is not None:
            raise self.fail_with
        self.delete_calls.append({"collection": collection_name, "ids": ids, "filter": filter})
        bucket = self.rows.get(collection_name, {})
        if ids is not None:
            for pid in ids:
                bucket.pop(pid, None)
            return
        m_doc = re.fullmatch(r'document_id == "([^"]+)"', filter)
        if m_doc:
            target = m_doc.group(1)
            for cid in [k for k, v in bucket.items() if v.get("document_id") == target]:
                bucket.pop(cid, None)

    @staticmethod
    def _matches_expr(row: dict[str, Any], expr: str) -> bool:
        m_mod = re.search(r'model == ("[^"]+")', expr)
        if m_mod and row.get("model") != json.loads(m_mod.group(1)):
            return False
        if "is_active == true" in expr and not bool(row.get("is_active", True)):
            return False
        m_mer = re.search(r"merchant_id in (\[[^\]]*\])", expr)
        if m_mer and row.get("merchant_id") not in set(json.loads(m_mer.group(1))):
            return False
        m_cat = re.search(r"category_code in (\[[^\]]*\])", expr)
        if m_cat and row.get("category_code") not in set(json.loads(m_cat.group(1))):
            return False
        m_doc = re.search(r"document_id in (\[[^\]]*\])", expr)
        if m_doc and row.get("document_id") not in set(json.loads(m_doc.group(1))):
            return False
        m_min = re.search(r"min_price_cent >= (\d+)", expr)
        if m_min and int(row.get("min_price_cent", 0)) < int(m_min.group(1)):
            return False
        m_max = re.search(r"min_price_cent <= (\d+)", expr)
        if m_max and int(row.get("min_price_cent", 0)) > int(m_max.group(1)):
            return False
        for token in re.findall(r'tags_json like "%([^"]+)%"', expr):
            unescaped = token.replace("\\%", "%").replace("\\_", "_").replace("\\\\", "\\")
            if unescaped not in str(row.get("tags_json", "")):
                return False
        return True

    def search(
        self,
        collection_name: str,
        data: list[list[float]],
        filter: str = "",
        limit: int = 10,
        output_fields: list[str] | None = None,
        consistency_level: str | None = None,
        search_params: dict[str, Any] | None = None,
        **kwargs: Any,
    ) -> list[list[dict[str, Any]]]:
        del kwargs
        if self.fail_with is not None:
            raise self.fail_with
        self.search_calls.append(
            {
                "collection": collection_name,
                "filter": filter,
                "limit": limit,
                "consistency_level": consistency_level,
                "search_params": search_params,
            }
        )
        q = data[0]
        hits: list[dict[str, Any]] = []
        for rid, row in self.rows.get(collection_name, {}).items():
            if not self._matches_expr(row, filter):
                continue
            score = sum(a * b for a, b in zip(q, row["vector"]))
            entry: dict[str, Any] = {"id": rid, "distance": score}
            for f_name in output_fields or ():
                entry[f_name] = row.get(f_name)
            hits.append(entry)
        hits.sort(key=lambda h: (-round(h["distance"], 7), h["id"]))
        return [hits[:limit]]


def test_zero_sqlite_residue_in_production_app():
    app_dir = Path(__file__).resolve().parents[1] / "app"
    assert not (app_dir / "sqlite_migration.py").exists()
    for py_file in app_dir.rglob("*.py"):
        src = py_file.read_text(encoding="utf-8")
        assert "import sqlite3" not in src, f"{py_file.name} must not import sqlite3"
        assert "AI_DB_PATH" not in src, f"{py_file.name} must not reference AI_DB_PATH"
        assert "knowledge.sqlite3" not in src, f"{py_file.name} must not reference knowledge.sqlite3"
        assert "LOCAL_SQLITE" not in src, f"{py_file.name} must not expose LOCAL_SQLITE"


def test_mysql_readonly_vector_source_enforces_session_readonly_and_table_whitelist():
    executed_sql: list[tuple[str, Any]] = []
    blob_tea, _, norm_tea, _ = normalize_and_encode_f32([1.0, 0.0, 0.0, 0.0])

    class _FakeDbCursor:
        def __init__(self) -> None:
            self._rows: list[Any] = []
            self._pos = 0

        def execute(self, sql: str, params: Any = None) -> None:
            executed_sql.append((sql, params))
            if "FROM ai_product_vector" in sql:
                self._rows = [
                    {
                        "product_id": "prod-ro-1",
                        "merchant_id": "mer-1",
                        "category_code": "drink",
                        "is_active": 1,
                        "source_version": 2,
                        "content_hash": "h" * 64,
                        "embedding_model": "test-embed@4d",
                        "embedding_dim": 4,
                        "vector_blob": blob_tea,
                        "vector_norm": norm_tea,
                        "sync_status": "SYNCED",
                        "filter_meta_json": json.dumps({"minPriceCent": 450, "attributes": {"sugar": "0糖"}}),
                        "index_text": "商品 无糖乌龙茶",
                        "updated_at": "2026-12-16T10:00:00Z",
                    }
                ]
            elif "FROM ai_vector_index_meta" in sql:
                self._rows = [
                    {
                        "index_scope": "PRODUCT",
                        "active_model": "test-embed@4d",
                        "active_dim": 4,
                        "milvus_collection": "campus_products__abcd1234_4d",
                        "rebuild_status": "IDLE",
                        "rebuild_generation": 1,
                    }
                ]
            elif sql.strip() == "SELECT 1":
                self._rows = [(1,)]
            else:
                self._rows = []
            self._pos = 0

        def fetchone(self) -> Any:
            if self._pos >= len(self._rows):
                return None
            row = self._rows[self._pos]
            self._pos += 1
            return row

        def fetchmany(self, size: int = 256) -> list[Any]:
            chunk = self._rows[self._pos : self._pos + size]
            self._pos += len(chunk)
            return chunk

        def fetchall(self) -> list[Any]:
            rest = self._rows[self._pos :]
            self._pos = len(self._rows)
            return rest

        def close(self) -> None:
            pass

    class _FakeDbConn:
        def cursor(self, _cls: Any = None) -> _FakeDbCursor:
            return _FakeDbCursor()

        def close(self) -> None:
            pass

    settings = Settings(
        api_key=SERVICE_KEY,
        mysql_ro_host="127.0.0.1",
        mysql_ro_port=3306,
        mysql_ro_db="campus_shopping",
        mysql_ro_user="campus_ai_ro",
        mysql_ro_password="ro-password",
    )
    settings.validate()
    ro_source = MySqlReadOnlyVectorSource(settings, connect_factory=_FakeDbConn)
    assert ro_source.storage_kind == "MYSQL_RO"
    assert ro_source.ping() is True
    assert executed_sql[0][0] == "SET SESSION TRANSACTION READ ONLY"

    products, wm = ro_source.load_active_products(active_model="test-embed@4d", active_dim=4)
    assert len(products) == 1 and products[0].product_id == "prod-ro-1"
    assert products[0].attributes == {"sugar": "0糖"} and products[0].min_price_cent == 450
    assert wm > 0

    # 严格拦截任何写 SQL、多语句或越权访问交易表/非白名单表
    for forbidden_sql in (
        "INSERT INTO ai_product_vector(product_id) VALUES ('x')",
        "UPDATE ai_product_vector SET is_active = 0",
        "DELETE FROM ai_knowledge_chunk WHERE document_id = 'd1'",
        "DROP TABLE ai_product_vector",
        "SELECT * FROM trd_order",
        "SELECT * FROM iam_user",
        "SELECT * FROM cat_product",
        "SELECT * FROM ai_document",
        "SELECT 1 FROM ai_product_vector; DELETE FROM ai_product_vector",
    ):
        with pytest.raises(ReadOnlyViolationError):
            assert_readonly_sql(forbidden_sql)
        with ReadOnlyConnectionWrapper(_FakeDbConn()) as conn:
            with conn.cursor() as cur:
                with pytest.raises(ReadOnlyViolationError):
                    cur.execute(forbidden_sql)
                with pytest.raises(ReadOnlyViolationError):
                    cur.executemany("SELECT 1 FROM ai_product_vector", [()])


def test_exact_mode_endpoints_filters_version_guard_and_zero_milvus_dependency(monkeypatch):
    settings = Settings(
        api_key=SERVICE_KEY,
        vector_backend="exact",
        embedding_url="https://embed.example.test/v1",
        embedding_key="emb-key",
        embedding_model="test-embed-v2",
        embedding_dimensions=0,
    )
    app = create_app(settings)
    monkeypatch.setattr(app.state.store.provider, "embed", _theme_embed)

    with TestClient(app) as client:
        health = client.get("/health").json()
        assert health["status"] == "UP"
        assert health["vectorBackend"] == "exact"
        assert health["vectorStore"] == "EXACT"
        assert health["productIndex"] == "EXACT"
        assert health["storage"] == "MEMORY"
        assert health["milvusStatus"] == "DISABLED"
        assert "LOCAL_SQLITE" not in json.dumps(health)

        # 同时支持 X-AI-Service-Key（Wave 2 规范）与 X-Service-Key（兼容头）
        assert client.get("/v1/vectors/runtime").status_code == 401
        rt_resp = client.get("/v1/vectors/runtime", headers={"X-AI-Service-Key": SERVICE_KEY})
        assert rt_resp.status_code == 200
        rt_body = rt_resp.json()
        assert rt_body["configuredBackend"] == "exact"
        assert rt_body["embeddingDim"] == 1024
        assert rt_body["milvusHealthy"] is None

        client.headers.update({"X-AI-Service-Key": SERVICE_KEY, "X-AI-Deadline-Ms": "15000"})
        ready = client.get("/ready").json()
        assert ready["vectorBackend"] == "exact"
        assert ready["storage"] == "MEMORY"
        assert ready["milvusStatus"] == "DISABLED"

        # 1) /v1/vectors/embed 生成 L2 归一化 float32 base64 向量
        emb_resp = client.post(
            "/v1/vectors/embed",
            json={
                "inputType": "passage",
                "items": [
                    {"id": "p-tea-1", "sourceVersion": 2, "contentHash": "hash-tea-1", "text": "无糖 0糖 乌龙茶 提神"},
                    {"id": "p-tea-2", "sourceVersion": 1, "contentHash": "hash-tea-2", "text": "无糖 乌龙茶 大瓶"},
                    {"id": "p-pen-1", "sourceVersion": 1, "contentHash": "hash-pen-1", "text": "考试 黑色 签字笔 文具"},
                ],
            },
        )
        assert emb_resp.status_code == 200
        emb_data = emb_resp.json()
        assert emb_data["encoding"] == "float32_le_l2norm_base64"
        assert emb_data["embeddingDim"] == 4
        vec_by_id = {v["id"]: v for v in emb_data["vectors"]}
        _, decoded_tea = decode_f32_base64(vec_by_id["p-tea-1"]["vectorBase64"], expected_dim=4)
        assert math.isclose(math.sqrt(sum(x * x for x in decoded_tea)), 1.0, rel_tol=1e-5)

        # 2) /v1/vectors/products/upsert 零重调 Embedding 写入 Exact 索引，并校验 sourceVersion 防旧覆盖
        embed_spy_calls = 0
        orig_embed = app.state.store.provider.embed

        def counted_embed(texts: list[str], input_type: str = "passage") -> list[list[float]]:
            nonlocal embed_spy_calls
            embed_spy_calls += 1
            return orig_embed(texts, input_type=input_type)

        monkeypatch.setattr(app.state.store.provider, "embed", counted_embed)

        up_resp = client.post(
            "/v1/vectors/products/upsert",
            json={
                "embeddingModel": emb_data["embeddingModel"],
                "embeddingDim": 4,
                "items": [
                    {
                        "productId": "p-tea-1",
                        "merchantId": "mer-a",
                        "categoryCode": "drink",
                        "isActive": True,
                        "sourceVersion": 2,
                        "contentHash": "hash-tea-1",
                        "filterMeta": {"minPriceCent": 350, "attributes": {"sugar": "0糖"}},
                        "vectorBase64": vec_by_id["p-tea-1"]["vectorBase64"],
                    },
                    {
                        "productId": "p-tea-2",
                        "merchantId": "mer-b",
                        "categoryCode": "drink",
                        "isActive": True,
                        "sourceVersion": 1,
                        "contentHash": "hash-tea-2",
                        "filterMeta": {"minPriceCent": 1200, "attributes": {"sugar": "低糖"}},
                        "vectorBase64": vec_by_id["p-tea-2"]["vectorBase64"],
                    },
                    {
                        "productId": "p-pen-1",
                        "merchantId": "mer-a",
                        "categoryCode": "stationery",
                        "isActive": True,
                        "sourceVersion": 1,
                        "contentHash": "hash-pen-1",
                        "filterMeta": {"minPriceCent": 200, "attributes": {"color": "黑"}},
                        "vectorBase64": vec_by_id["p-pen-1"]["vectorBase64"],
                    },
                ],
            },
        )
        assert up_resp.status_code == 200
        assert up_resp.json()["upserted"] == 3 and up_resp.json()["backend"] == "exact"
        assert embed_spy_calls == 0, "/v1/vectors/products/upsert 必须直接复用预计算向量，零重调 Embedding"

        # 旧版本 v=1 写入必须被 skippedStale 拒绝
        stale_resp = client.post(
            "/v1/vectors/products/upsert",
            json={
                "embeddingModel": emb_data["embeddingModel"],
                "embeddingDim": 4,
                "items": [
                    {
                        "productId": "p-tea-1",
                        "merchantId": "mer-a",
                        "categoryCode": "drink",
                        "isActive": True,
                        "sourceVersion": 1,
                        "contentHash": "old-hash",
                        "vectorBase64": vec_by_id["p-pen-1"]["vectorBase64"],
                    }
                ],
            },
        )
        assert stale_resp.status_code == 200 and stale_resp.json()["skippedStale"] == 1

        # 3) 多维过滤检索（类目 + 结构化属性 + 最高价）
        s_resp = client.post(
            "/v1/products/search",
            json={
                "query": "无糖提神乌龙茶",
                "limit": 10,
                "filters": {
                    "categoryCodes": ["drink"],
                    "attributes": {"sugar": "0糖"},
                    "maxPriceCent": 500,
                },
            },
        )
        assert s_resp.status_code == 200
        s_body = s_resp.json()
        assert s_body["productIds"] == ["p-tea-1"]
        assert s_body["mode"] == "EXACT"
        assert s_body["vectorMeta"]["configuredBackend"] == "exact"
        assert s_body["vectorMeta"]["effectiveBackend"] == "exact"
        assert s_body["vectorMeta"]["degraded"] is False
        assert s_body["vectorMeta"]["vectorCountScanned"] == 1

        # 4) /v1/vectors/products/embed-upsert 一站式嵌入+入库与 /v1/vectors/search 统一检索
        eu_resp = client.post(
            "/v1/vectors/products/embed-upsert",
            json={
                "items": [
                    {
                        "productId": "p-oat-1",
                        "merchantId": "mer-a",
                        "categoryCode": "breakfast",
                        "sourceVersion": 1,
                        "text": "燕麦 牛奶 早餐 吐司",
                        "filterMeta": {"minPriceCent": 600, "attributes": {"scene": "早八"}},
                    }
                ]
            },
        )
        assert eu_resp.status_code == 200 and eu_resp.json()["upserted"] == 1

        uni_resp = client.post(
            "/v1/vectors/search",
            json={"scope": "product", "query": "早八燕麦牛奶早餐", "limit": 5, "filters": {"categoryCodes": ["breakfast"]}},
        )
        assert uni_resp.status_code == 200 and uni_resp.json()["productIds"] == ["p-oat-1"]

        # 5) 即时驱逐：旧版本驱逐（v=1 < v=2）不误删，新版本（v=3）立即从内存剔除
        client.post("/v1/vectors/products/evict", json={"items": [{"productId": "p-tea-1", "sourceVersion": 1}]})
        still_here = client.post("/v1/products/search", json={"query": "无糖乌龙茶", "limit": 10}).json()
        assert "p-tea-1" in still_here["productIds"]

        ev_resp = client.post("/v1/vectors/products/invalidate", json={"items": [{"productId": "p-tea-1", "sourceVersion": 3}]})
        assert ev_resp.status_code == 200 and ev_resp.json()["evicted"] == 1
        gone = client.post("/v1/products/search", json={"query": "无糖乌龙茶", "limit": 10}).json()
        assert "p-tea-1" not in gone["productIds"]


def test_exact_and_milvus_contract_filter_and_rag_parity_with_versioned_collections(monkeypatch):
    exact_settings = Settings(
        api_key=SERVICE_KEY,
        vector_backend="exact",
        embedding_url="https://embed.example.test/v1",
        embedding_key="emb-key",
        embedding_model="parity-embed",
        embedding_dimensions=0,
    )
    milvus_settings = Settings(
        api_key=SERVICE_KEY,
        vector_backend="milvus",
        milvus_index_type="IVF_FLAT",
        milvus_uri="https://milvus.example.test",
        milvus_token="milvus-tok",
        embedding_url="https://embed.example.test/v1",
        embedding_key="emb-key",
        embedding_model="parity-embed",
        embedding_dimensions=0,
    )
    exact_app = create_app(exact_settings)
    milvus_app = create_app(milvus_settings)
    prod_milvus = _ProtocolMilvusStub()
    kb_milvus = _ProtocolMilvusStub()
    milvus_app.state.products._client = prod_milvus
    milvus_app.state.store._milvus_client = kb_milvus
    monkeypatch.setattr(exact_app.state.store.provider, "embed", _theme_embed)
    monkeypatch.setattr(milvus_app.state.store.provider, "embed", _theme_embed)

    products_seed = [
        {
            "productId": "prod-1",
            "merchantId": "m-1",
            "categoryCode": "drink",
            "sourceVersion": 1,
            "text": "无糖 0糖 乌龙茶 提神饮料",
            "filterMeta": {"minPriceCent": 400, "attributes": {"sugar": "0糖", "temp": "冰"}},
        },
        {
            "productId": "prod-2",
            "merchantId": "m-2",
            "categoryCode": "drink",
            "sourceVersion": 1,
            "text": "无糖 乌龙茶 常温",
            "filterMeta": {"minPriceCent": 450, "attributes": {"sugar": "0糖", "temp": "常温"}},
        },
        {
            "productId": "prod-3",
            "merchantId": "m-1",
            "categoryCode": "breakfast",
            "sourceVersion": 1,
            "text": "燕麦 牛奶 早餐 吐司",
            "filterMeta": {"minPriceCent": 700, "attributes": {"sugar": "低糖"}},
        },
    ]

    with (
        TestClient(exact_app, headers={"X-AI-Service-Key": SERVICE_KEY}) as c_exact,
        TestClient(milvus_app, headers={"X-AI-Service-Key": SERVICE_KEY}) as c_milvus,
    ):
        assert c_exact.post("/v1/vectors/products/embed-upsert", json={"items": products_seed}).status_code == 200
        m_up = c_milvus.post("/v1/vectors/products/embed-upsert", json={"items": products_seed})
        assert m_up.status_code == 200
        expected_p_col = versioned_collection_name("campus_products", "parity-embed", 4)
        assert m_up.json()["collection"] == expected_p_col
        assert expected_p_col in prod_milvus.collections

        # 模型变更生成全新版本化物理集合名，绝不与旧维度集合混用
        drifted_col = versioned_collection_name("campus_products", "parity-embed-v3@8d", 8)
        assert drifted_col != expected_p_col and drifted_col.endswith("_8d")

        query_payload = {
            "query": "无糖提神茶饮",
            "limit": 5,
            "filters": {
                "merchantIds": ["m-1"],
                "categoryCodes": ["drink"],
                "attributes": {"sugar": "0糖", "temp": "冰"},
                "maxPriceCent": 500,
            },
        }
        r_e = c_exact.post("/v1/products/search", json=query_payload).json()
        r_m = c_milvus.post("/v1/products/search", json=query_payload).json()
        assert r_e["productIds"] == r_m["productIds"] == ["prod-1"]
        assert r_e["productRanks"] == r_m["productRanks"] == {"prod-1": 1}
        assert math.isclose(r_e["scores"]["prod-1"], r_m["scores"]["prod-1"], rel_tol=1e-5)
        assert r_e["vectorMeta"]["indexType"] == "EXACT_COSINE"
        assert r_m["vectorMeta"]["indexType"] == "MILVUS_IVF_FLAT"
        assert prod_milvus.search_calls[-1]["search_params"] == {"metric_type": "COSINE", "params": {"nprobe": 16}}

        # 知识库 chunk-embed + upsert + /v1/query & /v1/query/stream RAG 上下文对齐
        ce_req = {
            "documentId": "doc-pickup-1",
            "documentVersion": 2,
            "title": "自提点取餐规则",
            "content": "自提点每日 08:00 至 22:00 开放取餐，未核销订单支持在线申请退款与售后。",
            "externalAllowed": True,
        }
        ce_data = c_exact.post("/v1/vectors/knowledge/chunk-embed", json=ce_req).json()
        kb_up_req = {
            "embeddingModel": ce_data["embeddingModel"],
            "embeddingDim": ce_data["embeddingDim"],
            "items": [
                {
                    **ch,
                    "documentId": "doc-pickup-1",
                    "documentVersion": 2,
                    "externalAllowed": True,
                    "visibility": "PUBLIC",
                }
                for ch in ce_data["chunks"]
            ],
        }
        assert c_exact.post("/v1/vectors/knowledge/upsert", json=kb_up_req).status_code == 200
        assert c_milvus.post("/v1/vectors/knowledge/upsert", json=kb_up_req).status_code == 200

        q_req = {
            "question": "请问自提点取餐和退款规则怎么规定？",
            "allowedDocumentIds": ["doc-pickup-1"],
            "externalDocumentIds": ["doc-pickup-1"],
            "offers": [],
        }
        ans_e = c_exact.post("/v1/query", json=q_req).json()
        ans_m = c_milvus.post("/v1/query", json=q_req).json()
        assert [c["chunkId"] for c in ans_e["citations"]] == [c["chunkId"] for c in ans_m["citations"]]
        assert ans_e["vectorMeta"]["effectiveBackend"] == "exact" and ans_e["vectorMeta"]["degraded"] is False
        assert ans_m["vectorMeta"]["effectiveBackend"] == "milvus" and ans_m["vectorMeta"]["degraded"] is False

        sse_m = c_milvus.post("/v1/query/stream", json=q_req)
        assert sse_m.status_code == 200
        sse_events = _parse_sse(sse_m.text)
        assert sse_events[-1][0] == "completed"
        assert sse_events[-1][1]["vectorMeta"]["effectiveBackend"] == "milvus"

        # 统一检索端点 /v1/vectors/search 在 knowledge scope 下同样严格执行 VectorFilterSpec（Exact 与 Milvus 一致）
        kb_uni_hit = c_exact.post(
            "/v1/vectors/search",
            json={
                "scope": "knowledge",
                "query": "自提点取餐退款规则",
                "limit": 5,
                "allowedDocumentIds": ["doc-pickup-1"],
                "externalDocumentIds": ["doc-pickup-1"],
                "filters": {"visibilities": ["PUBLIC"]},
            },
        ).json()
        assert len(kb_uni_hit["citations"]) == 1
        kb_uni_miss = c_exact.post(
            "/v1/vectors/search",
            json={
                "scope": "knowledge",
                "query": "自提点取餐退款规则",
                "limit": 5,
                "allowedDocumentIds": ["doc-pickup-1"],
                "externalDocumentIds": ["doc-pickup-1"],
                "filters": {"visibilities": ["PLATFORM_INTERNAL"]},
            },
        ).json()
        assert kb_uni_miss["citations"] == []


def test_internal_knowledge_double_zero_egress_guardrail(monkeypatch):
    settings = Settings(
        api_key=SERVICE_KEY,
        vector_backend="milvus",
        milvus_uri="https://milvus.example.test",
        milvus_token="milvus-tok",
        embedding_url="https://embed.example.test/v1",
        embedding_key="emb-key",
        embedding_model="remote-embed-v1",
        embedding_dimensions=0,
    )
    app = create_app(settings)
    kb_milvus = _ProtocolMilvusStub()
    app.state.store._milvus_client = kb_milvus

    def forbidden_remote_embed(*_args: Any, **_kwargs: Any) -> list[list[float]]:
        raise AssertionError("externalAllowed=False 严禁触发任何外部 Embedding 调用")

    monkeypatch.setattr(app.state.store.provider, "embed", forbidden_remote_embed)

    with TestClient(app, headers={"X-AI-Service-Key": SERVICE_KEY}) as client:
        # 第 1 道闸门：chunk-embed 在 externalAllowed=False 时强制使用 local-char-ngram-v1，零外部调用
        ce_resp = client.post(
            "/v1/vectors/knowledge/chunk-embed",
            json={
                "documentId": "doc-internal-secret",
                "documentVersion": 1,
                "title": "商户内部结算规范",
                "content": "内部底价与供应链核销规则 SECRET_TOKEN_7788",
                "externalAllowed": False,
            },
        )
        assert ce_resp.status_code == 200
        ce_body = ce_resp.json()
        assert ce_body["embeddingModel"] == LOCAL_INTERNAL_MODEL
        assert ce_body["embeddingDim"] == LOCAL_INTERNAL_DIM

        # 第 2 道闸门：尝试把 externalAllowed=False 或 local-char-ngram-v1 推向 /v1/vectors/knowledge/upsert 必须被 400 拦截，零 Milvus 写入
        reject_flag = client.post(
            "/v1/vectors/knowledge/upsert",
            json={
                "embeddingModel": "remote-embed-v1@4d",
                "embeddingDim": LOCAL_INTERNAL_DIM,
                "items": [
                    {
                        **ce_body["chunks"][0],
                        "documentId": "doc-internal-secret",
                        "externalAllowed": False,
                    }
                ],
            },
        )
        assert reject_flag.status_code == 400
        assert kb_milvus.upsert_calls == []

        reject_local_model = client.post(
            "/v1/vectors/knowledge/upsert",
            json={
                "embeddingModel": LOCAL_INTERNAL_MODEL,
                "embeddingDim": LOCAL_INTERNAL_DIM,
                "items": [
                    {
                        **ce_body["chunks"][0],
                        "documentId": "doc-internal-secret",
                        "externalAllowed": True,
                    }
                ],
            },
        )
        assert reject_local_model.status_code == 400
        assert kb_milvus.upsert_calls == []


def test_milvus_failure_policies_fail_fast_and_validated_fallback_to_exact(monkeypatch, caplog):
    # 1) fail_fast（默认）：Milvus 异常显式返回 HTTP 503 + errorCode，严禁静默返回 200 空列表
    ff_settings = Settings(
        api_key=SERVICE_KEY,
        vector_backend="milvus",
        vector_milvus_failure_policy="fail_fast",
        milvus_uri="https://milvus.example.test",
        milvus_token="milvus-tok",
        embedding_url="https://embed.example.test/v1",
        embedding_key="emb-key",
        embedding_model="policy-embed",
        embedding_dimensions=0,
    )
    ff_app = create_app(ff_settings)
    ff_milvus = _ProtocolMilvusStub()
    ff_app.state.products._client = ff_milvus
    ff_app.state.store._milvus_client = ff_milvus
    monkeypatch.setattr(ff_app.state.store.provider, "embed", _theme_embed)

    with TestClient(ff_app, headers={"X-AI-Service-Key": SERVICE_KEY}) as client:
        client.post(
            "/v1/vectors/products/embed-upsert",
            json={"items": [{"productId": "p1", "merchantId": "m1", "categoryCode": "drink", "text": "无糖乌龙茶"}]},
        )
        ff_app.state.store.index("doc-pub-1", "自提规则", "西门自提点九点营业", version=1, external_allowed=True)

        for err_obj, expected_code in (
            (RuntimeError("connection refused"), "MILVUS_UNAVAILABLE"),
            (httpx.ReadTimeout("milvus timed out"), "MILVUS_TIMEOUT"),
            (MilvusCircuitOpenError("milvus circuit open"), "MILVUS_CIRCUIT_OPEN"),
        ):
            ff_milvus.fail_with = err_obj
            resp = client.post("/v1/products/search", json={"query": "无糖乌龙茶", "limit": 5})
            assert resp.status_code == 503
            assert resp.json()["errorCode"] == expected_code
            assert resp.json()["retryable"] is True

            q_resp = client.post(
                "/v1/query",
                json={
                    "question": "请问西门自提点几点营业？",
                    "allowedDocumentIds": ["doc-pub-1"],
                    "externalDocumentIds": ["doc-pub-1"],
                    "offers": [],
                },
            )
            assert q_resp.status_code == 503
            assert q_resp.json()["errorCode"] == expected_code

    # 2) fallback_to_exact：校验通过时显式降级并标注 vectorMeta + 日志 + Prometheus 指标；预检失败时拒绝伪降级返回 503
    fb_settings = Settings(
        api_key=SERVICE_KEY,
        vector_backend="milvus",
        vector_milvus_failure_policy="fallback_to_exact",
        exact_max_memory_mb=64,
        milvus_uri="https://milvus.example.test",
        milvus_token="milvus-tok",
        embedding_url="https://embed.example.test/v1",
        embedding_key="emb-key",
        embedding_model="policy-embed",
        embedding_dimensions=0,
    )
    fb_app = create_app(fb_settings)
    fb_milvus = _ProtocolMilvusStub()
    fb_app.state.products._client = fb_milvus
    monkeypatch.setattr(fb_app.state.store.provider, "embed", _theme_embed)

    with TestClient(fb_app, headers={"X-AI-Service-Key": SERVICE_KEY}) as client:
        # (a) Exact 投影为空时预检失败 -> 503 FALLBACK_PRECHECK_FAILED（绝不返回伪空结果）
        fb_milvus.fail_with = RuntimeError("milvus offline")
        empty_precheck = client.post("/v1/products/search", json={"query": "无糖乌龙茶", "limit": 5})
        assert empty_precheck.status_code == 503
        assert empty_precheck.json()["errorCode"] == "FALLBACK_PRECHECK_FAILED"
        assert "EMPTY_EXACT_PRODUCT_INDEX" in empty_precheck.json().get("reason", "")

        # 恢复写入完整向量后再次断开 Milvus -> 预检通过，降级至 Exact
        fb_milvus.fail_with = None
        client.post(
            "/v1/vectors/products/embed-upsert",
            json={"items": [{"productId": "p-fb-1", "merchantId": "m1", "categoryCode": "drink", "text": "无糖 0糖 乌龙茶"}]},
        )
        fb_milvus.fail_with = RuntimeError("milvus offline")
        with caplog.at_level("WARNING", logger="uvicorn.error"):
            ok_fb = client.post("/v1/products/search", json={"query": "无糖乌龙茶", "limit": 5})
        assert ok_fb.status_code == 200
        body = ok_fb.json()
        assert body["productIds"] == ["p-fb-1"]
        assert body["mode"] == "MILVUS_FALLBACK_EXACT"
        assert body["vectorMeta"]["configuredBackend"] == "milvus"
        assert body["vectorMeta"]["effectiveBackend"] == "exact"
        assert body["vectorMeta"]["degraded"] is True
        assert body["vectorMeta"]["degradeReason"] == "MILVUS_UNAVAILABLE"
        assert body["vectorMeta"]["fallbackValidated"] is True
        assert "vector_fallback_to_exact" in caplog.text

        metrics_txt = client.get("/metrics").text
        assert 'campus_vector_fallback_total{reason="MILVUS_UNAVAILABLE",scope="product"}' in metrics_txt or (
            'campus_vector_fallback_total{scope="product",reason="MILVUS_UNAVAILABLE"}' in metrics_txt
        )
        assert 'degraded="true"' in metrics_txt

        # (b) 注入未同步 PENDING 行（不完整向量）-> 拒绝伪降级，且 backlog 指标如实暴露 PENDING
        src: MemoryVectorSource = fb_app.state.store.vector_source
        src.put_product(
            ProductVectorRow(
                product_id="p-pending-2",
                merchant_id="m1",
                category_code="drink",
                is_active=True,
                source_version=1,
                content_hash="h",
                embedding_model="policy-embed",
                embedding_dim=4,
                vector_blob=b"",
                sync_status="PENDING",
            )
        )
        inc_resp = client.post("/v1/products/search", json={"query": "无糖乌龙茶", "limit": 5})
        assert inc_resp.status_code == 503
        assert inc_resp.json()["errorCode"] == "FALLBACK_PRECHECK_FAILED"
        assert "INCOMPLETE_PRODUCT_VECTORS" in inc_resp.json().get("reason", "")
        backlog_metrics = client.get("/metrics").text
        assert 'sync_status="PENDING"' in backlog_metrics

        # (c) 注入维度不匹配行 -> 拒绝伪降级
        blob_2d, _, _, _ = normalize_and_encode_f32([1.0, 0.0])
        src.put_product(
            ProductVectorRow(
                product_id="p-pending-2",
                merchant_id="m1",
                category_code="drink",
                is_active=True,
                source_version=2,
                content_hash="h2",
                embedding_model="policy-embed",
                embedding_dim=2,
                vector_blob=blob_2d,
                sync_status="SYNCED",
            )
        )
        dim_resp = client.post("/v1/products/search", json={"query": "无糖乌龙茶", "limit": 5})
        assert dim_resp.status_code == 503
        assert dim_resp.json()["errorCode"] == "FALLBACK_PRECHECK_FAILED"
        assert "DIM_MISMATCH" in dim_resp.json().get("reason", "")

        # (d) 恢复维度一致后，若正在 REBUILDING 或超出内存预算 -> 同样拒绝伪降级
        blob_4d, _, _, _ = normalize_and_encode_f32([1.0, 0.0, 0.0, 0.0])
        src.put_product(
            ProductVectorRow(
                product_id="p-pending-2",
                merchant_id="m1",
                category_code="drink",
                is_active=True,
                source_version=3,
                content_hash="h3",
                embedding_model="policy-embed",
                embedding_dim=4,
                vector_blob=blob_4d,
                sync_status="SYNCED",
            )
        )
        src.set_index_meta(IndexMetaRow(index_scope="PRODUCT", rebuild_status="REBUILDING"))
        reb_resp = client.post("/v1/products/search", json={"query": "无糖乌龙茶", "limit": 5})
        assert reb_resp.status_code == 503 and "REBUILD_IN_PROGRESS" in reb_resp.json().get("reason", "")

        src.set_index_meta(IndexMetaRow(index_scope="PRODUCT", rebuild_status="IDLE"))
        monkeypatch.setattr(src, "estimate_total_memory_bytes", lambda: 128 * 1024 * 1024)
        mem_resp = client.post("/v1/products/search", json={"query": "无糖乌龙茶", "limit": 5})
        assert mem_resp.status_code == 503 and mem_resp.json().get("reason") == "EXACT_MAX_MEMORY_EXCEEDED"


def test_single_redis_float32_base64_ttl_and_75_percent_memory_watermark_shedding():
    fake_now = [100.0]
    cache = RedisCache(
        "redis://127.0.0.1:6379",
        username="default",
        password="unit-password",
        namespace="cs:test:w2",
        watermark_ratio=0.75,
        watermark_sample_seconds=10.0,
        clock=lambda: fake_now[0],
    )

    class _FakeRedisClient:
        def __init__(self) -> None:
            self.used_memory = 100 * 1024 * 1024
            self.maxmemory = 256 * 1024 * 1024
            self.set_calls: list[tuple[str, str, int | None]] = []
            self.data: dict[str, bytes] = {}

        def execute_command(self, *args: Any) -> str:
            assert args == ("INFO", "memory")
            return f"used_memory:{self.used_memory}\r\nmaxmemory:{self.maxmemory}\r\n"

        def pipeline(self, transaction: bool = False):
            del transaction
            parent = self
            ops: list[tuple[str, tuple[Any, ...], dict[str, Any]]] = []

            class _Pipe:
                def set(self, key: str, val: str, ex: int | None = None) -> None:
                    ops.append(("set", (key, val), {"ex": ex}))

                def get(self, key: str) -> None:
                    ops.append(("get", (key,), {}))

                def execute(self) -> list[Any]:
                    out: list[Any] = []
                    for kind, p_args, p_kw in ops:
                        if kind == "set":
                            k, v = p_args
                            parent.set_calls.append((k, v, p_kw.get("ex")))
                            parent.data[k] = v.encode("utf-8")
                            out.append(True)
                        else:
                            out.append(parent.data.get(p_args[0]))
                    return out

            return _Pipe()

        def close(self) -> None:
            pass

        @property
        def connection_pool(self):
            class _Pool:
                @staticmethod
                def disconnect() -> None:
                    pass

            return _Pool()

    fake_redis = _FakeRedisClient()
    cache._client = fake_redis

    with lock:
        saved = dict(counts)
        counts.clear()
    try:
        # 1) 水位 < 75%（100MB / 256MB = 39%）：正常写入 float32 base64，默认 TTL = 7200s (2h)
        assert cache.set_embedding("ai:emb:v1:k1", [0.6, 0.8, -0.5, 0.25]) is True
        assert len(fake_redis.set_calls) == 1
        sk, encoded_val, ttl_ex = fake_redis.set_calls[0]
        assert sk == "cs:test:w2:ai:emb:v1:k1"
        assert encoded_val.startswith("f32:")
        assert len(encoded_val.encode("ascii")) <= 64 * 1024
        assert ttl_ex == 7200

        # 清空本地 LRU 验证从远端解码 float32 base64 精确还原
        cache._lru.clear()
        loaded = cache.get_embedding("ai:emb:v1:k1")
        assert loaded == pytest.approx([0.6, 0.8, -0.5, 0.25], abs=1e-6)

        # 2) 推进时钟 > 10s 并将内存升至 >= 75%（196MB / 256MB = 76.5%）：立即触发缓存写熔断，跳过远端写入并计数
        fake_now[0] += 11.0
        fake_redis.used_memory = 196 * 1024 * 1024
        assert cache.set_embedding("ai:emb:v1:k2", [0.1, 0.2, 0.3, 0.4]) is False
        assert cache.set_json("display:v1:p1", {"ok": True}, ttl_seconds=60) is False
        assert len(fake_redis.set_calls) == 1, "75% 水位熔断期间严禁再向单 Redis 写入可驱逐缓存"
        assert counts["redis.cache_shed"] == 2

        # 3) 内存回落至 < 75%（120MB / 256MB = 46.8%）且超过采样窗口后自动恢复写入
        fake_now[0] += 11.0
        fake_redis.used_memory = 120 * 1024 * 1024
        assert cache.set_embedding("ai:emb:v1:k3", [0.5, 0.5, 0.5, 0.5]) is True
        assert len(fake_redis.set_calls) == 2

        # 4) 本地 LRU 过期时钟与注入 clock 一致（推进 > 7200s 后自动淘汰本地缓存并回源）
        fake_redis.data.clear()
        fake_now[0] += 7201.0
        assert cache.get_embedding("ai:emb:v1:k3") is None
    finally:
        cache.close()
        with lock:
            counts.clear()
            counts.update(saved)
