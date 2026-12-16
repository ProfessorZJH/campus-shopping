"""Phase 3.3 统一 Milvus 公开知识向量后端回归测试：Collection 隔离、内部文档物理零外发、ACL/模型双过滤、检索对齐与故障降级。"""
from __future__ import annotations

import json
import math
import re
from typing import Any

import httpx
import pytest

from app.config import Settings
from app.milvus_rest import MilvusCircuitOpenError, MilvusRestClient, MilvusRestError
from app.retrieval import INTERNAL_SNIPPET, INTERNAL_TITLE, KnowledgeStore
from app.vector_backend import VectorBackendUnavailableError, versioned_collection_name


def _cosine(a: list[float], b: list[float]) -> float:
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(x * x for x in b))
    return sum(x * y for x, y in zip(a, b)) / ((na * nb) or 1.0)


class InMemoryMilvusDouble:
    """实现与 MilvusRestClient 相同接口的确定性内存向量替身，验证独立 Collection、过滤表达式与幂等写入。"""

    def __init__(self) -> None:
        self.collections: dict[str, dict[str, Any]] = {}
        self.rows: dict[str, dict[str, dict[str, Any]]] = {}
        self.upsert_calls: list[dict[str, Any]] = []
        self.search_calls: list[dict[str, Any]] = []
        self.delete_calls: list[dict[str, Any]] = []
        self.closed = False
        self.fail_search: Exception | None = None
        self.inject_unauthorized_hit: dict[str, Any] | None = None

    def has_collection(self, collection_name: str) -> bool:
        return collection_name in self.collections

    def create_collection(self, collection_name: str, dimension: int, **kwargs: Any) -> None:
        self.collections[collection_name] = {
            "collectionName": collection_name,
            "fields": [{"name": "vector", "params": {"dim": dimension}}],
            **kwargs,
        }
        self.rows.setdefault(collection_name, {})

    def describe_collection(self, collection_name: str) -> dict[str, Any]:
        return self.collections[collection_name]

    def upsert(self, collection_name: str, data: list[dict[str, Any]], **kwargs: Any) -> None:
        self.upsert_calls.append({"collection": collection_name, "count": len(data), "ids": [d["id"] for d in data]})
        bucket = self.rows.setdefault(collection_name, {})
        for row in data:
            bucket[str(row["id"])] = dict(row)

    def delete(self, collection_name: str, filter: str = "", **kwargs: Any) -> None:
        self.delete_calls.append({"collection": collection_name, "filter": filter})
        m = re.fullmatch(r'document_id == "([^"]+)"', filter)
        if m and collection_name in self.rows:
            target = m.group(1)
            self.rows[collection_name] = {
                cid: r for cid, r in self.rows[collection_name].items() if r.get("document_id") != target
            }

    def search(
        self,
        collection_name: str,
        data: list[list[float]],
        filter: str = "",
        limit: int = 10,
        output_fields: list[str] | None = None,
        metric_type: str = "COSINE",
        **kwargs: Any,
    ) -> list[list[dict[str, Any]]]:
        self.search_calls.append({"collection": collection_name, "filter": filter, "limit": limit})
        if self.fail_search is not None:
            raise self.fail_search
        allowed_docs: set[str] | None = None
        model_eq: str | None = None
        m_in = re.search(r"document_id in (\[[^\]]*\])", filter)
        if m_in:
            allowed_docs = set(json.loads(m_in.group(1)))
        m_mod = re.search(r'model == ("[^"]+")', filter)
        if m_mod:
            model_eq = json.loads(m_mod.group(1))
        q = data[0]
        scored: list[dict[str, Any]] = []
        for cid, row in self.rows.get(collection_name, {}).items():
            if allowed_docs is not None and row.get("document_id") not in allowed_docs:
                continue
            if model_eq is not None and row.get("model") != model_eq:
                continue
            scored.append(
                {
                    "id": cid,
                    "distance": _cosine(q, row["vector"]),
                    "document_id": row.get("document_id"),
                    "model": row.get("model"),
                }
            )
        if self.inject_unauthorized_hit is not None:
            scored.append(dict(self.inject_unauthorized_hit))
        scored.sort(key=lambda h: -h["distance"])
        return [scored[:limit]]

    def close(self) -> None:
        self.closed = True


def _deterministic_embed(texts: list[str], input_type: str = "passage") -> list[list[float]]:
    """4 维主题语义向量：退款/售后、自提/营业、配料/无糖、校园卡/补贴。"""
    axes = (
        ("退款", "退货", "售后", "申诉"),
        ("自提", "取货", "西门", "营业"),
        ("无糖", "燕麦", "吐司", "低脂"),
        ("校园卡", "补贴", "发票", "凭证"),
    )
    out: list[list[float]] = []
    for text in texts:
        vec = [float(sum(text.count(k) for k in words)) + 0.05 for words in axes]
        norm = math.sqrt(sum(v * v for v in vec)) or 1.0
        out.append([v / norm for v in vec])
    return out


def _milvus_settings(tmp_path=None, **overrides: Any) -> Settings:
    del tmp_path
    base: dict[str, Any] = dict(
        api_key="milvus-knowledge-test-key-0123456789",
        milvus_uri="https://milvus.example.test",
        milvus_token="milvus-test-token",
        embedding_url="https://embed.example.test/v1",
        embedding_key="embed-test-key",
        embedding_model="test-embed-v1",
        product_collection="campus_products_v1",
        knowledge_collection="campus_knowledge_v1",
    )
    if "vector_backend" not in overrides and "knowledge_vector_backend" not in overrides:
        base["vector_backend"] = "milvus"
    base.update(overrides)
    s = Settings(**base)
    s.validate()
    return s


def test_settings_backend_resolution_and_collection_isolation(tmp_path):
    # 1) 默认 VECTOR_BACKEND=exact 零 Milvus 依赖；显式 VECTOR_BACKEND=milvus 切换至 Milvus。
    s_default_exact = Settings(api_key="milvus-knowledge-test-key-0123456789")
    s_default_exact.validate()
    assert s_default_exact.vector_backend == "exact"

    s_milvus = _milvus_settings(tmp_path)
    assert s_milvus.resolved_knowledge_backend == "milvus"
    assert s_milvus.resolved_knowledge_collection == "campus_knowledge_v1"

    # 2) 兼容过渡期旧参数映射（local -> exact, milvus -> milvus）与自定义集合名前缀。
    s_local = _milvus_settings(tmp_path, knowledge_vector_backend="local")
    assert s_local.resolved_knowledge_backend == "exact"
    s_custom = _milvus_settings(
        tmp_path,
        vector_backend="milvus",
        knowledge_collection="campus_knowledge_v2",
    )
    assert s_custom.resolved_knowledge_backend == "milvus"
    assert s_custom.resolved_knowledge_collection == "campus_knowledge_v2"

    # 3) 知识集合与商品集合严禁共用同一 Collection。
    with pytest.raises(ValueError, match="独立的 Milvus Collection"):
        _milvus_settings(tmp_path, knowledge_collection="campus_products_v1")

    # 4) 显式要求 milvus 后端但缺少 MILVUS_URI 时 fail-closed。
    with pytest.raises(ValueError, match="VECTOR_BACKEND=milvus"):
        Settings(
            api_key="milvus-knowledge-test-key-0123456789",
            vector_backend="milvus",
        ).validate()


def test_milvus_public_knowledge_lifecycle_and_physical_zero_egress_for_internal_docs(tmp_path, monkeypatch):
    double = InMemoryMilvusDouble()
    store = KnowledgeStore(_milvus_settings(tmp_path), milvus_client=double)
    embed_calls: list[list[str]] = []

    def spy_embed(texts: list[str], input_type: str = "passage") -> list[list[float]]:
        embed_calls.append(list(texts))
        return _deterministic_embed(texts, input_type=input_type)

    monkeypatch.setattr(store.provider, "embed", spy_embed)
    try:
        # 1) 内部文档（external_allowed=False）：绝不调用远端 Embedding，绝不写入 Milvus。
        secret_body = "商户内部采购底价与供应链核销口令 TOP_SECRET_INTERNAL_9981"
        n_int = store.index("doc-internal-1", "内部采购规则", secret_body, version=1, external_allowed=False)
        assert n_int == 1
        assert embed_calls == [], "内部文档严禁发送至远端 Embedding 服务"
        assert double.upsert_calls == [], "内部文档严禁写入 Milvus 远端向量库"
        assert double.collections == {}

        # 2) 公开文档（external_allowed=True）：写入版本化物理 Collection（<prefix>__<model8>_<dim>d），幂等重索引不产生重复分片。
        n_pub1 = store.index("doc-pub-refund", "校园退款售后说明", "订单未核销前可在订单详情页提交退款与售后申诉。", version=1, external_allowed=True)
        n_pub2 = store.index("doc-pub-pickup", "西门自提点营业时间", "西门三楼文具店每日九点至二十一点支持到店自提取货。", version=1, external_allowed=True)
        assert n_pub1 == 1 and n_pub2 == 1
        phys_col = versioned_collection_name("campus_knowledge_v1", store.provider.model_tag, 4)
        assert phys_col in double.collections and phys_col.endswith("_4d")
        assert len(double.rows[phys_col]) == 2
        assert not any(c.startswith("campus_products_v1") for c in double.collections)
        # 相同不可变版本重复索引幂等覆盖同一稳定 UUIDv5 chunk ID。
        store.index("doc-pub-refund", "校园退款售后说明", "订单未核销前可在订单详情页提交退款与售后申诉。", version=1, external_allowed=True)
        assert len(double.rows[phys_col]) == 2

        # 3) 仅搜索内部文档范围：仍不触发 Milvus 查询或远端 Embedding，且标题/正文脱敏为内部摘要。
        prev_embed_len = len(embed_calls)
        hits_int, mode_int = store.search(
            "内部采购规则",
            allowed=["doc-internal-1"],
            external_document_ids=[],
        )
        assert mode_int == "LOCAL_CHAR_NGRAM_DEMO"
        assert len(embed_calls) == prev_embed_len
        assert double.search_calls == []
        assert hits_int and hits_int[0]["documentId"] == "doc-internal-1"
        assert hits_int[0]["title"] == INTERNAL_TITLE
        assert hits_int[0]["snippet"] == INTERNAL_SNIPPET
        assert "TOP_SECRET_INTERNAL_9981" not in hits_int[0]["snippet"]

        # 4) 混合权限范围（PUBLIC + MERCHANT_INTERNAL）：Milvus 仅检索 PUBLIC 文档，内部文档留在本地且绝不泄密。
        hits_mix, mode_mix = store.search(
            "怎么申请退款售后？",
            allowed=["doc-pub-refund", "doc-pub-pickup", "doc-internal-1"],
            external_document_ids=["doc-pub-refund", "doc-pub-pickup"],
        )
        assert mode_mix == "REMOTE_EMBEDDING"
        assert hits_mix[0]["documentId"] == "doc-pub-refund"
        assert len(double.search_calls) == 1
        assert "doc-internal-1" not in double.search_calls[0]["filter"]
        for h in hits_mix:
            if h["documentId"] == "doc-internal-1":
                assert h["title"] == INTERNAL_TITLE and "TOP_SECRET_INTERNAL_9981" not in h["snippet"]

        # 5) 删除公开文档同步删除版本化 Milvus 投影。
        store.delete("doc-pub-refund")
        assert len(double.rows[phys_col]) == 1
        assert all(r["document_id"] != "doc-pub-refund" for r in double.rows[phys_col].values())
    finally:
        store.close()
    assert double.closed is True


def test_milvus_acl_post_verification_degradation_and_parity_with_local_cosine(tmp_path, monkeypatch):
    corpus = [
        ("doc-1", "退款与售后指南", "支持七天无理由退款与在线售后申诉处理。"),
        ("doc-2", "西门自提营业规则", "西门三楼自提点九点至二十一点营业，凭取餐号核销取货。"),
        ("doc-3", "无糖燕麦早餐推荐", "低脂无糖燕麦奶搭配全麦吐司，适合早八教室早餐。"),
        ("doc-4", "校园卡发票凭证说明", "校内消费支持校园卡电子凭证与教学报销发票开具。"),
    ]
    double = InMemoryMilvusDouble()
    milvus_store = KnowledgeStore(_milvus_settings(tmp_path / "m"), milvus_client=double)
    fallback_double = InMemoryMilvusDouble()
    fallback_store = KnowledgeStore(
        _milvus_settings(tmp_path / "fb", vector_milvus_failure_policy="fallback_to_exact"),
        milvus_client=fallback_double,
    )
    local_settings = Settings(
        api_key="milvus-knowledge-test-key-0123456789",
        embedding_url="https://embed.example.test/v1",
        embedding_key="embed-test-key",
        embedding_model="test-embed-v1",
        vector_backend="exact",
    )
    local_settings.validate()
    local_store = KnowledgeStore(local_settings)
    monkeypatch.setattr(milvus_store.provider, "embed", _deterministic_embed)
    monkeypatch.setattr(fallback_store.provider, "embed", _deterministic_embed)
    monkeypatch.setattr(local_store.provider, "embed", _deterministic_embed)
    try:
        for doc_id, title, body in corpus:
            milvus_store.index(doc_id, title, body, version=1, external_allowed=True)
            fallback_store.index(doc_id, title, body, version=1, external_allowed=True)
            local_store.index(doc_id, title, body, version=1, external_allowed=True)

        allowed = [d[0] for d in corpus]
        # 1) 检索对齐（Parity）：相同公开语料与相同 Embedding 下，Milvus 后端与 Exact 余弦检索返回完全一致的排序。
        for q in ("如何申请退款售后？", "西门自提几点营业？", "有没有无糖燕麦早餐？", "校园卡怎么开发票？"):
            m_hits, m_mode = milvus_store.search(q, allowed, top_k=4, external_document_ids=allowed)
            l_hits, l_mode = local_store.search(q, allowed, top_k=4, external_document_ids=allowed)
            assert m_mode == "REMOTE_EMBEDDING" and l_mode == "REMOTE_EMBEDDING"
            assert [h["documentId"] for h in m_hits] == [h["documentId"] for h in l_hits]

        # 2) 防穿透：即便远端 Milvus 返回未授权文档 ID，Python by_id 二次校验仍严格剥离。
        double.inject_unauthorized_hit = {"id": "forged-chunk-id", "distance": 0.9999, "document_id": "doc-4", "model": milvus_store.provider.model_tag}
        scoped = ["doc-1", "doc-2"]
        acl_hits, _ = milvus_store.search("校园卡发票", scoped, top_k=4, external_document_ids=scoped)
        assert all(h["documentId"] in set(scoped) for h in acl_hits)
        double.inject_unauthorized_hit = None

        # 3) ADR-026 显式故障策略：默认 fail_fast 显式抛出受控 503 异常（绝不静默掩盖），fallback_to_exact 经前置校验后显式降级至 Exact。
        for exc, expected_code in (
            (MilvusRestError("milvus unavailable"), "MILVUS_UNAVAILABLE"),
            (MilvusCircuitOpenError("circuit open"), "MILVUS_CIRCUIT_OPEN"),
        ):
            double.fail_search = exc
            with pytest.raises(VectorBackendUnavailableError) as caught:
                milvus_store.search("西门自提营业时间", allowed, top_k=3, _trace={}, external_document_ids=allowed)
            assert caught.value.error_code == expected_code

            fallback_double.fail_search = exc
            deg_hits, deg_mode, deg_meta = fallback_store.search_with_meta(
                "西门自提营业时间", allowed, top_k=3, _trace={}, external_document_ids=allowed
            )
            assert deg_mode == "REMOTE_EMBEDDING"
            assert deg_hits and deg_hits[0]["documentId"] == "doc-2"
            assert deg_meta["configuredBackend"] == "milvus"
            assert deg_meta["effectiveBackend"] == "exact"
            assert deg_meta["degraded"] is True
            assert deg_meta["degradeReason"] == expected_code
            assert deg_meta["fallbackValidated"] is True
        double.fail_search = None
        fallback_double.fail_search = None
    finally:
        milvus_store.close()
        fallback_store.close()
        local_store.close()


def test_milvus_rest_client_real_http_wire_protocol_and_large_acl_batching(tmp_path, monkeypatch):
    """通过真实 MilvusRestClient + httpx.MockTransport 验证 HTTP REST v2 建表/upsert/过滤检索/删除全链路及 >64 文档分批过滤。"""
    seen_paths: list[str] = []
    search_filter_batches: list[int] = []
    collections: set[str] = set()
    stored: dict[str, dict[str, Any]] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        seen_paths.append(path)
        body = json.loads(request.content.decode("utf-8"))
        if path.endswith("/collections/has"):
            return httpx.Response(200, json={"code": 0, "data": {"has": body["collectionName"] in collections}})
        if path.endswith("/collections/create"):
            collections.add(body["collectionName"])
            return httpx.Response(200, json={"code": 0, "data": {}})
        if path.endswith("/collections/describe"):
            return httpx.Response(200, json={"code": 0, "data": {"fields": [{"name": "vector", "params": {"dim": 4}}]}})
        if path.endswith("/entities/upsert"):
            for row in body["data"]:
                stored[row["id"]] = row
            return httpx.Response(200, json={"code": 0, "data": {"upsertCount": len(body["data"])}})
        if path.endswith("/entities/search"):
            expr = body.get("filter", "")
            m = re.search(r"document_id in (\[[^\]]*\])", expr)
            batch = json.loads(m.group(1)) if m else []
            search_filter_batches.append(len(batch))
            batch_set = set(batch)
            q = body["data"][0]
            hits = [
                {"id": cid, "distance": _cosine(q, row["vector"]), "document_id": row["document_id"], "model": row["model"]}
                for cid, row in stored.items()
                if row["document_id"] in batch_set
            ]
            hits.sort(key=lambda h: -h["distance"])
            return httpx.Response(200, json={"code": 0, "data": hits[: body["limit"]]})
        if path.endswith("/entities/delete"):
            m = re.fullmatch(r'document_id == "([^"]+)"', body.get("filter", ""))
            if m:
                for cid in [k for k, v in stored.items() if v["document_id"] == m.group(1)]:
                    stored.pop(cid, None)
            return httpx.Response(200, json={"code": 0, "data": {}})
        return httpx.Response(404, json={"code": 404, "message": "not found"})

    rest_client = MilvusRestClient(
        uri="https://milvus.example.test",
        token="milvus-test-token",
        client=httpx.Client(base_url="https://milvus.example.test", transport=httpx.MockTransport(handler)),
    )
    store = KnowledgeStore(_milvus_settings(tmp_path), milvus_client=rest_client)
    monkeypatch.setattr(store.provider, "embed", _deterministic_embed)
    try:
        doc_ids = [f"doc-batch-{i:03d}" for i in range(70)]
        for idx, doc_id in enumerate(doc_ids):
            body = "支持退款与售后申诉处理" if idx == 68 else f"校园公告编号{idx}"
            store.index(doc_id, f"公告{idx}", body, version=1, external_allowed=True)
        hits, mode = store.search("怎么申请退款售后", doc_ids, top_k=3, external_document_ids=doc_ids)
        assert mode == "REMOTE_EMBEDDING"
        assert hits and hits[0]["documentId"] == "doc-batch-068"
        # 70 个公开文档必须自动拆分为 64 + 6 两批查询，绝不突破 MAX_MILVUS_FILTER_LENGTH。
        assert search_filter_batches == [64, 6]
        store.delete("doc-batch-068")
        assert all(v["document_id"] != "doc-batch-068" for v in stored.values())
        assert any(p.endswith("/collections/create") for p in seen_paths)
        assert any(p.endswith("/entities/upsert") for p in seen_paths)
        assert any(p.endswith("/entities/search") for p in seen_paths)
        assert any(p.endswith("/entities/delete") for p in seen_paths)
    finally:
        store.close()
