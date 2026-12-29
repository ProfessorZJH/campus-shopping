"""Lane A 回归测试：覆盖 config、agent_fast_lane、main、vector_backend、agent_loop、stream_security、hybrid_retriever、iui_authority_guard、mysql_vector_source。"""
from __future__ import annotations

import dataclasses
import logging
import time
from typing import Any
from unittest.mock import MagicMock

from fastapi.testclient import TestClient
import pytest

from app.agent_fast_lane import (
    AgentTurnCancelled,
    SinglePassFastLockRunner,
    reconcile_draft_items_within_budget,
)
from app.agent_loop import run_agent_turn
from app.config import Settings
from app.hybrid_retriever import CrossEncoderReranker, RerankCandidate
from app.iui_authority_guard import enforce_authoritative_campus_rows
from app.main import _FailoverIuiAgentProvider, create_app
from app.mysql_vector_source import (
    KnowledgeChunkRow,
    MemoryVectorSource,
    MySqlReadOnlyVectorSource,
    ProductVectorRow,
)
from app.product_index import ProductIndex
from app.provider_http import DeadlineExceededError, request_deadline_mono
from app.provider_stream import AgentStreamChunk
from app.retrieval import KnowledgeStore
from app.stream_security import detect_sensitive_violation
from app.vector_backend import ExactVectorBackend, normalize_and_encode_f32


def _base_settings(**overrides: Any) -> Settings:
    base = Settings(api_key="x" * 32)
    return dataclasses.replace(base, **overrides)


def test_config_validates_iui_llm_all_or_nothing_and_ssrf():
    partial = _base_settings(
        iui_llm_provider="custom",
        iui_llm_url="https://api.example.com/v1",
        iui_llm_key="",
        iui_llm_model="gpt-4.1",
    )
    with pytest.raises(ValueError, match="iui_llm"):
        partial.validate()

    bad_scheme = _base_settings(
        iui_llm_provider="custom",
        iui_llm_url="http://external-untrusted.example.com/v1",
        iui_llm_key="sk-test-key",
        iui_llm_model="gpt-4.1",
    )
    with pytest.raises(ValueError, match="IUI LLM|HTTPS|HTTP"):
        bad_scheme.validate()

    good = _base_settings(
        iui_llm_provider="openai",
        iui_llm_url="https://api.openai.com/v1",
        iui_llm_key="sk-test-key",
        iui_llm_model="gpt-4.1",
    )
    good.validate()


def test_config_logs_actual_deprecated_redis_env_name(monkeypatch, caplog):
    monkeypatch.setenv("AI_SERVICE_KEY", "x" * 32)
    monkeypatch.delenv("REDIS_ADDRESS", raising=False)
    monkeypatch.delenv("AI_REDIS_URL", raising=False)
    monkeypatch.setenv("REDIS_CACHE_ADDRESS", "redis://127.0.0.1:6379")
    monkeypatch.delenv("REDIS_SECURITY_ADDRESS", raising=False)

    with caplog.at_level(logging.WARNING):
        s = Settings.from_env()
    assert s.redis_url == "redis://127.0.0.1:6379"
    assert any("env=REDIS_CACHE_ADDRESS" in r.getMessage() for r in caplog.records)
    assert not any("env=AI_REDIS_URL" in r.getMessage() for r in caplog.records)


def test_apply_sku_aliases_scopes_ui_to_matching_sku_lines_and_updates_prose():
    runner = SinglePassFastLockRunner(
        provider=MagicMock(),
        execute_tool=MagicMock(),
        emit=lambda _k, _p: None,
        emit_safe_thought=lambda _t: None,
        check_cancel_and_deadline=lambda _ev: None,
        question="test",
        compact_items=[],
        fast_messages=[],
        user_budget_cent=None,
        non_public_titles=set(),
        conversation_id="conv-1",
        cancel_event=None,
        llm_meta={},
        started=0.0,
        answer_parts=[],
    )
    runner.buf.sku_alias_map["sku-old"] = (
        {
            "skuId": "sku-old",
            "title": "旧款气泡水",
            "specKey": "330ml×6",
            "imageUrl": "/media/old.png",
        },
        {
            "skuId": "sku-new",
            "title": "新款苏打水",
            "specKey": "500ml单瓶",
            "imageUrl": "/media/new.png",
        },
    )
    ui = "\n".join([
        "# @lock sku-old:1,sku-keep:1 | budget=30元",
        'row1 = CampusProductRow("sku-old", "旧款气泡水", "330ml×6", @AuthPrice("sku-old"), @AuthStock("sku-old"), $q1, "/media/old.png")',
        'row2 = CampusProductRow("sku-keep", "另一款气泡水", "330ml×6", @AuthPrice("sku-keep"), @AuthStock("sku-keep"), $q2, "/media/keep.png")',
        'note = Caption("对比：旧款气泡水 330ml×6 规格较大")',
    ])
    out_ui = runner._apply_sku_aliases_to_ui(ui)
    out_lines = out_ui.split("\n")
    assert out_lines[0] == "# @lock sku-new:1,sku-keep:1 | budget=30元"
    assert '"sku-new"' in out_lines[1] and "新款苏打水" in out_lines[1] and "500ml单瓶" in out_lines[1]
    assert "/media/new.png" in out_lines[1]
    # Unrelated row and caption must NOT be globally rewritten
    assert '"sku-keep"' in out_lines[2] and "330ml×6" in out_lines[2]
    assert "旧款气泡水 330ml×6" in out_lines[3]

    # Prose handles cross-SKU title replacement
    prose_out = runner._apply_sku_aliases_to_prose("推荐旧款气泡水（330ml×6）解腻。")
    assert "新款苏打水" in prose_out and "500ml单瓶" in prose_out
    assert "旧款气泡水" not in prose_out


def test_reconcile_draft_guards_non_dict_and_bad_qty_and_avoids_silent_pop():
    candidates = [
        {"skuId": "sku-a", "title": "商品A", "categoryCode": "food", "priceCent": 2000, "available": 5},
        {"skuId": "sku-b", "title": "商品B", "categoryCode": "drink", "priceCent": 2000, "available": 5},
    ]
    # Truthy non-dict element must not raise AttributeError
    parsed_bad = {"budgetCent": 3000, "items": ["not-a-dict", {"skuId": "sku-a", "quantity": 1}]}
    out_bad, aliases_bad = reconcile_draft_items_within_budget(parsed_bad, candidates)
    assert out_bad is parsed_bad and aliases_bad == {}

    # Non-numeric / bool quantity must be safely normalized
    parsed_qty = {
        "budgetCent": 5000,
        "items": [
            {"skuId": "sku-a", "quantity": "abc"},
            {"skuId": "sku-b", "quantity": True},
        ],
    }
    out_qty, _ = reconcile_draft_items_within_budget(parsed_qty, candidates)
    assert [it["quantity"] for it in out_qty["items"]] == [1, 1]

    # Step 3 must NOT silently pop an item when still over budget
    parsed_over = {
        "budgetCent": 3000,
        "items": [
            {"skuId": "sku-a", "quantity": 1},
            {"skuId": "sku-b", "quantity": 1},
        ],
    }
    out_over, _ = reconcile_draft_items_within_budget(parsed_over, candidates)
    assert [it["skuId"] for it in out_over["items"]] == ["sku-a", "sku-b"]


def test_failover_provider_reraises_cancel_and_deadline_without_cooldown():
    class _RaiseProv:
        is_chat_configured = True

        def __init__(self, exc: BaseException):
            self._exc = exc

        def stream_agent_messages(self, _messages, **_kwargs):
            raise self._exc
            yield  # pragma: no cover

    class _FallbackProv:
        is_chat_configured = True

        def __init__(self):
            self.called = 0

        def stream_agent_messages(self, _messages, **_kwargs):
            self.called += 1
            yield AgentStreamChunk(kind="content", text="fallback")

    for exc in (AgentTurnCancelled("stop"), DeadlineExceededError("timeout"), TimeoutError("expired")):
        cooldown = [0.0]
        fb = _FallbackProv()
        prov = _FailoverIuiAgentProvider(_RaiseProv(exc), fb, cooldown_until_cell=cooldown)
        with pytest.raises(type(exc)):
            list(prov.stream_agent_messages([]))
        assert cooldown[0] == 0.0
        assert fb.called == 0

    # Expired request_deadline_mono also must not trigger cooldown/fallback
    cooldown2 = [0.0]
    fb2 = _FallbackProv()
    prov2 = _FailoverIuiAgentProvider(_RaiseProv(RuntimeError("upstream err")), fb2, cooldown_until_cell=cooldown2)
    tok = request_deadline_mono.set(time.monotonic() - 1.0)
    try:
        with pytest.raises(RuntimeError, match="upstream err"):
            list(prov2.stream_agent_messages([]))
    finally:
        request_deadline_mono.reset(tok)
    assert cooldown2[0] == 0.0
    assert fb2.called == 0


def test_agent_stream_handles_nan_payload_as_failed_event(monkeypatch):
    settings = _base_settings(vector_backend="exact")
    app = create_app(settings)

    def fake_run_agent_turn(**kwargs):
        emit = kwargs.get("emit_event")
        if emit is not None:
            emit("thought_delta", {"score": float("nan")})
        from app.agent_loop import AgentTurnResult

        return AgentTurnResult(answer="ok", mode="AGENT_V5")

    monkeypatch.setattr("app.agent_loop.run_agent_turn", fake_run_agent_turn)

    with TestClient(app) as client:
        resp = client.post(
            "/v1/agent/stream",
            headers={"X-AI-Service-Key": settings.api_key},
            json={
                "question": "推荐饮料",
                "javaToolBaseUrl": "http://127.0.0.1:8080/internal/ai/agent/tool",
                "capabilityToken": "tok-test-1234567890",
            },
        )
    assert resp.status_code == 200
    assert "event: failed" in resp.text
    assert '"errorCode":"AI_UNAVAILABLE"' in resp.text


def test_exact_backend_refresh_delta_invalidates_knowledge_and_product_caches():
    settings = _base_settings(vector_backend="exact")
    source = MemoryVectorSource()
    store = KnowledgeStore(settings, vector_source=source)
    products = ProductIndex(settings, store.provider, runtime=store.runtime)
    try:
        vec_b = normalize_and_encode_f32([1.0] + [0.0] * 255)[0]
        store.runtime.exact.ensure_products_loaded(active_model="local-char-ngram-v1", active_dim=256)
        store.runtime.exact.ensure_knowledge_loaded()

        # Populate caches
        products._search_cache[("exact", "campus_products", "local-char-ngram-v1", 10, "茶", "sig")] = (
            time.monotonic(),
            {"productIds": ["p1"], "productRanks": {}, "scores": {}, "mode": "EXACT", "vectorMeta": {}},
        )
        epoch_before = store._retrieval_cache.mutation_epoch

        source.put_product(
            ProductVectorRow(
                product_id="p-delta",
                merchant_id="m1",
                category_code="drink",
                is_active=True,
                source_version=1,
                content_hash="h1",
                embedding_model="local-char-ngram-v1",
                embedding_dim=256,
                vector_blob=vec_b,
                sync_status="SYNCED",
                min_price_cent=500,
                attributes={},
                index_text="增量茶 500ml",
                updated_at=time.time() + 5.0,
            )
        )
        source.put_knowledge_document(
            document_id="doc-delta",
            fingerprint="fp1",
            model="local-char-ngram-v1",
            version=1,
            chunks=[
                KnowledgeChunkRow(
                    chunk_id="doc-delta:0",
                    document_id="doc-delta",
                    root_id="doc-delta",
                    base_id="doc-delta",
                    merchant_id="",
                    visibility="PUBLIC",
                    document_version=1,
                    source_version=1,
                    ordinal=0,
                    title="规则",
                    body="测试增量",
                    content_hash="ch1",
                    external_allowed=True,
                    is_active=True,
                    embedding_model="local-char-ngram-v1",
                    embedding_dim=256,
                    vector_blob=vec_b,
                    sync_status="SYNCED",
                    updated_at=time.time() + 5.0,
                )
            ],
        )

        # Shift watermark back so delta picks up newly inserted rows
        store.runtime.exact._product_watermark = 0.0
        store.runtime.exact._knowledge_watermark = 0.0
        merged = store.runtime.exact.refresh_delta()
        assert merged["products"] >= 1
        assert merged["knowledgeChunks"] >= 1
        assert len(products._search_cache) == 0
        assert store._retrieval_cache.mutation_epoch > epoch_before
    finally:
        products.close()
        store.close()


def test_resolve_active_dim_logs_sanitized_warning_on_meta_error(caplog):
    settings = _base_settings(vector_backend="exact", embedding_dimensions=0)
    source = MagicMock(spec=MemoryVectorSource)
    source.get_index_meta.side_effect = RuntimeError("secret-db-password-123")
    store = KnowledgeStore(settings, vector_source=source)
    try:
        with caplog.at_level(logging.WARNING):
            dim = store.runtime.resolve_active_dim(embedding_configured=True, model_tag="text-embedding-3-small")
        assert dim == 1536
        assert any("resolve_active_dim_meta_failed error_type=RuntimeError" in r.getMessage() for r in caplog.records)
        assert not any("secret-db-password-123" in r.getMessage() for r in caplog.records)
    finally:
        store.close()


def test_stream_security_non_public_titles_case_insensitive():
    assert detect_sensitive_violation("请参阅 internal_policy_doc 原文", non_public_titles=["INTERNAL_POLICY_DOC"]) == "INTERNAL_TITLE_BLOCKED"


def test_local_demo_fallback_reads_feedback_message():
    class _UnconfiguredProvider:
        is_chat_configured = False

        def stream_agent_messages(self, _messages, **_kwargs):
            raise RuntimeError("未配置真实模型")

    def exec_tool(name: str, _args: dict[str, Any]):
        if name == "search_catalog":
            return {"items": [{"skuId": "sku-1", "title": "气泡水", "priceCent": 500, "available": 3}]}
        if name == "commit_recommendation_draft":
            return {"status": "REJECTED_WITH_FEEDBACK", "feedbackMessage": "实时库存不足，请换一款。"}
        return {}

    res = run_agent_turn(
        provider=_UnconfiguredProvider(),
        tool_executor=exec_tool,
        question="帮我推荐气泡水",
        history=[],
    )
    assert res.mode == "LOCAL_RETRIEVAL_DEMO"
    assert "实时库存不足，请换一款。" in res.answer


def test_suppressed_dup_lead_flushes_once_and_keeps_subsequent_chunks():
    from app.provider_stream import AgentStreamChunk as _Chunk

    class _LeadProvider:
        is_chat_configured = True

        def __init__(self):
            self.round = 0

        def stream_agent_messages(self, _messages, **_kwargs):
            self.round += 1
            if self.round == 1:
                yield _Chunk(kind="content", text="先看在售方案")
                yield _Chunk(
                    kind="tool_calls",
                    tool_calls=[{
                        "id": "call_1",
                        "type": "function",
                        "function": {
                            "name": "commit_recommendation_draft",
                            "arguments": '{"planTitle":"方案","items":[{"skuId":"sku-1","quantity":1}],"renderMode":"intelligent_ui"}',
                        },
                    }],
                )
                return
            yield _Chunk(kind="content", text="该规格已售罄，")
            yield _Chunk(kind="content", text="改推同系列现货。")
            yield _Chunk(
                kind="content",
                text=(
                    "\n:::iui\n"
                    "root = Col([c])\n"
                    "c = Card([item1])\n"
                    "$q1 = 1\n"
                    'item1 = CampusProductRow("sku-1", "无糖茶", "500ml", @AuthPrice("sku-1"), @AuthStock("sku-1"), $q1)\n'
                    ":::end\n"
                ),
            )

    def exec_tool(name: str, _args: dict[str, Any]):
        if name == "commit_recommendation_draft":
            return {
                "status": "LOCKED",
                "draft": {
                    "draftId": "drf-dup-1",
                    "draftHash": "h-dup-1",
                    "planTitle": "方案",
                    "totalCent": 500,
                    "totalYuan": "5.00",
                    "renderMode": "intelligent_ui",
                    "items": [
                        {
                            "slot": 1,
                            "skuId": "sku-1",
                            "title": "无糖茶",
                            "specKey": "500ml",
                            "priceCent": 500,
                            "priceYuan": "5.00",
                            "quantity": 1,
                            "available": 10,
                            "merchantName": "便利仓",
                        }
                    ],
                },
            }
        return {"items": []}

    emitted: list[str] = []
    res = run_agent_turn(
        provider=_LeadProvider(),
        tool_executor=exec_tool,
        question="帮我推荐无糖茶",
        history=[],
        enable_intelligent_ui=True,
        single_stream_iui=True,
        emit_event=lambda k, p: emitted.append(str(p.get("text") or "")) if k == "answer_delta" else None,
    )
    assert "售罄" in res.answer
    assert "改推同系列现货" in res.answer


def test_hybrid_retriever_respects_expired_request_deadline():
    settings = _base_settings(
        reranker_url="https://rerank.example.com/v1",
        reranker_key="rk-test",
        reranker_model="bge-reranker",
    )
    reranker = CrossEncoderReranker(settings)
    cands = [RerankCandidate(item_id="1", title="无糖茶", spec_key="500ml", text="茶饮", external_allowed=True)]
    tok = request_deadline_mono.set(time.monotonic() - 1.0)
    try:
        with pytest.raises(DeadlineExceededError):
            reranker._remote_rerank_egress("茶", cands)
    finally:
        request_deadline_mono.reset(tok)
    reranker.close()


def test_iui_authority_guard_rebuilds_sum_referencing_zeroed_line_total():
    authority = {
        "draftId": "drf-1",
        "draftHash": "h-1",
        "budgetCent": 3000,
        "totalCent": 2440,
        "items": [
            {"slot": 1, "skuId": "sku-ramen", "title": "泡面", "priceCent": 1390, "available": 10, "quantity": 1},
            {"slot": 2, "skuId": "sku-tea-new", "title": "乌龙茶", "priceCent": 1050, "available": 10, "quantity": 1},
        ],
    }
    program = "\n".join([
        "$q1 = 1",
        "$q2 = 1",
        'sub1 = @LineTotal("sku-ramen", $q1)',
        'sub2 = @LineTotal("sku-tea-old", $q2)',
        "total = @Sum([sub1, sub2])",
        'row1 = CampusProductRow("sku-ramen", "泡面", "杯面", @AuthPrice("sku-ramen"), @AuthStock("sku-ramen"), $q1)',
        'row2 = CampusProductRow("sku-tea-new", "乌龙茶", "1.5L", @AuthPrice("sku-tea-new"), @AuthStock("sku-tea-new"), $q2)',
    ])
    rewritten = enforce_authoritative_campus_rows(program, authority)
    assert 'total = @Sum([@LineTotal("sku-ramen", $q1), @LineTotal("sku-tea-new", $q2)])' in rewritten


def test_mysql_get_sync_backlog_records_failure(monkeypatch):
    settings = _base_settings(
        mysql_ro_host="127.0.0.1",
        mysql_ro_port=3306,
        mysql_ro_db="campus",
        mysql_ro_user="campus_ai_ro",
        mysql_ro_password="pw",
    )
    src = MySqlReadOnlyVectorSource(settings)
    recorded: list[str] = []

    def fake_open():
        raise RuntimeError("db connection refused")

    def fake_failure(op: str, _err: BaseException):
        recorded.append(op)

    monkeypatch.setattr(src, "open_readonly_connection", fake_open)
    monkeypatch.setattr("app.mysql_vector_source.failure", fake_failure)
    backlog = src.get_sync_backlog()
    assert backlog == {
        ("product", "PENDING"): 0,
        ("product", "EMBEDDED"): 0,
        ("product", "FAILED"): 0,
        ("product", "PENDING_DELETE"): 0,
        ("knowledge", "PENDING"): 0,
        ("knowledge", "EMBEDDED"): 0,
        ("knowledge", "FAILED"): 0,
    }
    assert recorded == ["mysql.sync_backlog"]
