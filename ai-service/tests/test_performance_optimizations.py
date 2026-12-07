"""性能优化回归测试：覆盖 RESP2 管线批量读写、离线冷却、分片缓存失效、批量嵌入去重与 Milvus 元数据缓存失效。"""
from __future__ import annotations

import json
import time

from app.config import Settings
from app.product_index import ProductIndex
from app.provider import Provider
from app.redis_cache import RedisCache
from app.retrieval import KnowledgeStore
from evaluation.stubs import FakeEmbedding, FakeMilvus
from tests.test_production_ai_redis import _TinyResp2Server, _start_mock_embedding_http_server


def test_redis_cache_pipeline_many_and_offline_cooldown():
    srv = _TinyResp2Server()
    try:
        c1 = RedisCache(f"redis://127.0.0.1:{srv.port}", namespace="cs:perf")
        c2 = RedisCache(f"redis://127.0.0.1:{srv.port}", namespace="cs:perf")
        try:
            items = [(f"cs:perf:k:{i}", [float(i), 0.5]) for i in range(16)]
            assert c1.set_json_many(items, ttl_seconds=120) == 16
            got = c2.get_json_many([k for k, _ in items] + ["cs:perf:missing"])
            assert len(got) == 16
            assert got["cs:perf:k:15"] == [15.0, 0.5]
            assert "cs:perf:missing" not in got
        finally:
            c1.close()
            c2.close()
    finally:
        srv.close()

    offline = RedisCache("redis://127.0.0.1:1", timeout=0.05, max_items=128)
    try:
        assert offline.ping() is False
        started = time.perf_counter()
        for i in range(100):
            assert offline.set_json(f"k:{i}", [float(i)], ttl_seconds=60) is False
        elapsed = time.perf_counter() - started
        assert elapsed < 0.5
        assert offline.get_json("k:99") == [99.0]
    finally:
        offline.close()


def test_knowledge_store_chunk_cache_preserves_results_and_invalidates_on_delete(tmp_path):
    settings = Settings(api_key="perf-unit-test-key-at-least-24", db_path=str(tmp_path / "cache.db"))
    store = KnowledgeStore(settings)
    try:
        store.index("doc-1", "自提指南", "学一食堂自提柜每天 8 点到 22 点开放取货。", version=1, external_allowed=True)
        store.index("doc-2", "退货规则", "未拆封商品支持七天无理由退款。", version=1, external_allowed=True)

        first, mode1 = store.search("自提柜几点开放", ["doc-1", "doc-2"], external_document_ids=["doc-1", "doc-2"])
        second, mode2 = store.search("自提柜几点开放", ["doc-1", "doc-2"], external_document_ids=["doc-1", "doc-2"])
        assert mode1 == mode2 == "LOCAL_CHAR_NGRAM_DEMO"
        assert first == second
        assert first and first[0]["documentId"] == "doc-1"

        store.delete("doc-1")
        after_delete, _ = store.search("自提柜几点开放", ["doc-1", "doc-2"], external_document_ids=["doc-1", "doc-2"])
        assert all(c["documentId"] != "doc-1" for c in after_delete)
    finally:
        store.close()


def test_provider_embed_deduplicates_identical_texts_in_single_batch(tmp_path):
    http_inputs = []

    def handler(path, body):
        http_inputs.append(list(body["input"]))
        return 200, {"data": [{"index": i, "embedding": [float(i + 1), 0.25]} for i, _ in enumerate(body["input"])]}

    srv, port = _start_mock_embedding_http_server(handler)
    try:
        settings = Settings(
            api_key="perf-unit-test-key-at-least-24",
            db_path=str(tmp_path / "dedup.db"),
            embedding_url=f"http://127.0.0.1:{port}/v1",
            embedding_key="test-key",
            embedding_model="test-embed-v1",
        )
        provider = Provider(settings)
        try:
            vectors = provider.embed(["无糖乌龙茶", "无糖乌龙茶", "纯牛奶", "无糖乌龙茶"], input_type="passage")
            assert len(http_inputs) == 1
            assert http_inputs[0] == ["无糖乌龙茶", "纯牛奶"]
            assert vectors == [[1.0, 0.25], [1.0, 0.25], [2.0, 0.25], [1.0, 0.25]]
        finally:
            provider.close()
    finally:
        srv.shutdown()


def test_product_index_caches_collection_check_and_invalidates_on_client_swap_or_error(tmp_path):
    emb = FakeEmbedding()
    db = FakeMilvus()
    has_calls = {"n": 0}
    orig_has = db.has_collection

    def counted_has(**kw):
        has_calls["n"] += 1
        return orig_has(**kw)

    db.has_collection = counted_has
    s = Settings(
        api_key="perf-unit-test-key-at-least-24",
        db_path=str(tmp_path / "prod.db"),
        milvus_uri="http://milvus:19530",
        milvus_token="test:fake",
        embedding_url="https://integrate.api.nvidia.com/v1",
        embedding_key="test-key",
        embedding_model=emb.model_tag,
    )
    items = [{"productId": "p1", "merchantId": "m1", "title": "无糖乌龙茶", "description": "无糖茶饮", "categoryCode": "drink", "specs": ["500ml"]}]
    index = ProductIndex(s, emb, db)
    index.upsert(items)
    after_upsert = has_calls["n"]
    index.search("无糖乌龙茶", 2)
    index.search("乌龙茶", 2)
    # 集合已确认存在后，连续检索不再重复触发远端 has_collection RPC。
    assert has_calls["n"] == after_upsert

    class FailingClient:
        def has_collection(self, **_):
            raise RuntimeError("boom")

    index._client = FailingClient()
    try:
        index.search("茶", 2)
        assert False, "should raise on replaced failing client"
    except RuntimeError:
        pass
