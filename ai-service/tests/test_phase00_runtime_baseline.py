"""Project GenUI Ω Phase 00 回归测试：同店求解、代理/熔断隔离、流式用量与六态可观测性。"""
from __future__ import annotations

import json
import threading
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from app.config import Settings
from app.engine import answer
from app.genui_stream import GenUiBlockStreamParser
from app.main import create_app
from app.provider import Provider
from app.provider_http import EndpointHttpPool, build_chat_request_payload
from app.provider_stream import iter_openai_chat_stream
from app.retrieval import KnowledgeStore
from app.vector_backend import MemoryVectorSource

KEY = "phase00-test-service-key-32chars-ok"

OFFERS = [
    {
        "skuId": "sku-tea-1",
        "merchantId": "m-east",
        "title": "东方树叶 无糖乌龙茶",
        "specKey": "500ml",
        "description": "0糖无糖乌龙茶饮",
        "priceCent": 550,
        "available": 20,
        "attributes": {"sugar_level": "无糖"},
    },
    {
        "skuId": "sku-tea-2",
        "merchantId": "m-east",
        "title": "三得利 无糖乌龙茶",
        "specKey": "500ml",
        "description": "经典无糖乌龙茶",
        "priceCent": 500,
        "available": 15,
        "attributes": {"sugar_level": "无糖"},
    },
    {
        "skuId": "sku-cookie-1",
        "merchantId": "m-east",
        "title": "海盐苏打饼干",
        "specKey": "180g",
        "description": "低糖宿舍夜宵饼干",
        "priceCent": 800,
        "available": 12,
    },
    {
        "skuId": "sku-coffee-1",
        "merchantId": "m-west",
        "title": "美式黑咖啡",
        "specKey": "268ml",
        "description": "无糖提神黑咖啡",
        "priceCent": 650,
        "available": 18,
    },
]


def test_same_store_only_ranked_and_bundle_no_unbound_rk(tmp_path: Path):
    """回归：symbolic_verifier.py 在 same_store_only=True 时不得抛出 UnboundLocalError: rk。"""
    settings = Settings(api_key=KEY)
    store = KnowledgeStore(settings, vector_source=MemoryVectorSource())
    try:
        res_ranked = answer(store, "帮我推荐15元以内同店自提的无糖乌龙茶", [], OFFERS, [])
        assert res_ranked["recommendations"], res_ranked
        assert all(
            next(o["merchantId"] for o in OFFERS if o["skuId"] == r["skuId"]) == "m-east"
            for r in res_ranked["recommendations"]
        )

        res_bundle = answer(store, "帮我推荐15元以内同店自提的无糖饮料和饼干组合", [], OFFERS, [])
        assert len(res_bundle["recommendations"]) >= 1
    finally:
        store.close()


def test_llm_proxy_validation_and_pool_wiring():
    """验证 LLM_PROXY 与 EMBEDDING_PROXY 对称校验，并正确透传到 llm_client。"""
    good = Settings(api_key=KEY, llm_proxy="http://127.0.0.1:7890")
    good.validate()

    bad_plain = Settings(api_key=KEY, llm_proxy="http://proxy.example.com:7890")
    with pytest.raises(ValueError, match="LLM_PROXY"):
        bad_plain.validate()

    bad_cred = Settings(api_key=KEY, llm_proxy="https://user:pass@proxy.example.com:7890")
    with pytest.raises(ValueError, match="LLM_PROXY"):
        bad_cred.validate()

    pool = EndpointHttpPool(llm_timeout_seconds=30.0, embed_proxy="http://127.0.0.1:7890", llm_proxy="http://127.0.0.1:7891")
    assert pool._llm_proxy == "http://127.0.0.1:7891"
    pool.close()


def test_deepseek_payload_compat_and_reasoning_token_budget():
    """DeepSeek 跳过 strict json_schema；reasoning 模型默认 4096 token 上限且不传 response_format。"""
    ds_chat = build_chat_request_payload(
        "deepseek-chat",
        "sys",
        {"q": "hi"},
        stream=False,
        json_mode=True,
        response_schema={"name": "s", "strict": True, "schema": {"type": "object"}},
    )
    assert ds_chat["response_format"] == {"type": "json_object"}
    assert ds_chat["max_tokens"] == 2048

    ds_reason = build_chat_request_payload(
        "deepseek-reasoner",
        "sys",
        {"q": "hi"},
        stream=True,
        json_mode=True,
        supports_stream_usage=True,
    )
    assert "response_format" not in ds_reason
    assert ds_reason["max_tokens"] == 4096
    assert ds_reason["stream_options"] == {"include_usage": True}


def test_aux_complete_does_not_poison_main_llm_circuit_breaker(monkeypatch):
    """辅助短超时调用（affect_circuit_breaker=False）连续失败时不得熔断主 LLM 熔断器。"""
    settings = Settings(
        api_key=KEY,
        llm_url="https://llm.example.test/v1",
        llm_key="sk-test-valid-key-123456",
        llm_model="deepseek-chat",
    )
    provider = Provider(settings)

    class _FailClient:
        def __init__(self, *args, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def stream(self, *args, **kwargs):
            raise httpx.ReadTimeout("aux timeout")

        def post(self, *args, **kwargs):
            raise httpx.ReadTimeout("aux timeout")

    monkeypatch.setattr(httpx, "Client", _FailClient)
    for _ in range(5):
        with pytest.raises(httpx.ReadTimeout):
            provider.complete("sys", {"q": "test"}, timeout_seconds=1.0, max_retries=0, affect_circuit_breaker=False)
    snap = provider.circuit_breaker_snapshot()["llm"]
    assert snap["state"] == "CLOSED"
    assert snap["failuresInWindow"] == 0


def test_reasoning_stream_supports_heartbeat_and_cancellation():
    """reasoning_content 思考期间可触发心跳并响应取消，提取 model 与 usage。"""
    cancelled = threading.Event()
    heartbeats: list[int] = []
    usage_sink: dict[str, Any] = {}
    meta_sink: dict[str, Any] = {}

    class _FakeResp:
        headers = {"content-encoding": "identity"}

        def __init__(self):
            self.closed = False

        def iter_bytes(self):
            yield b'data: {"model":"deepseek-reasoner","choices":[{"delta":{"reasoning_content":"step1"}}]}\n\n'
            yield b'data: {"model":"deepseek-reasoner","choices":[{"delta":{"reasoning_content":"step2"}}]}\n\n'
            yield b'data: {"model":"deepseek-reasoner","choices":[{"delta":{"content":"final"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n'
            yield b"data: [DONE]\n\n"

        def close(self):
            self.closed = True

    # 1) Normal full stream captures model & usage + reasoning heartbeats
    chunks = list(
        iter_openai_chat_stream(
            _FakeResp(),
            deadline=1e12,
            clock=lambda: 0.0,
            timeout_error=lambda: TimeoutError(),
            usage_sink=usage_sink,
            meta_sink=meta_sink,
            on_reasoning_activity=heartbeats.append,
        )
    )
    assert chunks == ["final"]
    assert len(heartbeats) == 2
    assert meta_sink["model"] == "deepseek-reasoner"
    assert usage_sink["total_tokens"] == 15

    # 2) Cancel during reasoning aborts before emitting content
    def _cancel_on_first(_n: int) -> None:
        cancelled.set()

    resp2 = _FakeResp()
    chunks2 = list(
        iter_openai_chat_stream(
            resp2,
            deadline=1e12,
            clock=lambda: 0.0,
            timeout_error=lambda: TimeoutError(),
            on_reasoning_activity=_cancel_on_first,
            cancel_check=cancelled.is_set,
        )
    )
    assert chunks2 == []
    assert resp2.closed is True


def test_genui_parser_recovers_after_malformed_header_and_tracks_dropped_blocks():
    """畸形单行指令头不得永久吞噬后续自然语言正文，且精确记录 dropped_block_count 与 parse_errors。"""
    parser = GenUiBlockStreamParser(valid_sku_ids={"sku-tea-1"})
    text = (
        "开篇导语。\n"
        ":::ui[proposal_cards] broken trailing words\n"
        "\n"
        "后续正常推荐正文依然完整保留。\n"
        ":::ui[proposal_cards]\n"
        "{bad json\n"
        ":::\n"
    )
    parser.feed(text)
    parser.finalize()
    assert "开篇导语。" in parser.plain_text
    assert "后续正常推荐正文依然完整保留。" in parser.plain_text
    assert parser.dropped_block_count == 2
    assert any("MALFORMED_DIRECTIVE_HEADER" in e for e in parser.parse_errors)
    assert any("INVALID_JSON:proposal_cards" in e for e in parser.parse_errors)


def test_six_state_diagnostics_distinguish_llm_parse_failure_provider_error_and_negated_disclaimer():
    """验证 /v1/query/stream 精确区分：真实成功、解析失败兜底、上游故障降级、否定措辞免误杀。"""
    app = create_app(
        Settings(
            api_key=KEY,
            llm_url="https://api.deepseek.com/v1",
            llm_key="sk-test-phase00-valid-key",
            llm_model="deepseek-chat",
        )
    )

    def _parse_completed(resp_text: str) -> dict[str, Any]:
        for block in resp_text.split("\n\n"):
            lines = [ln for ln in block.splitlines() if ln]
            if any(ln == "event: completed" for ln in lines):
                data_line = next(ln[6:] for ln in lines if ln.startswith("data: "))
                return json.loads(data_line)
        raise AssertionError("missing completed event")

    req = {
        "question": "帮我推荐10元以内的无糖乌龙茶",
        "allowedDocumentIds": [],
        "externalDocumentIds": [],
        "offers": OFFERS,
        "streamText": True,
        "streamBlocks": True,
    }

    # State 1: Real LLM success with negated disclaimer ("不会自动完成下单") -> NOT overwritten!
    def _ok_stream(system, payload, *, json_mode=True, meta_sink=None, **_kw):
        if meta_sink is not None:
            meta_sink.update(providerHost="api.deepseek.com", model="deepseek-chat", promptTokens=120, completionTokens=45, totalTokens=165)
        yield '推荐 [[sku:sku-tea-2|三得利无糖乌龙茶]]，5元现货；确认后不会自动完成下单。\n'
        yield ':::ui[proposal_cards]\n{"title":"无糖茶推荐","skuIds":["sku-tea-2"]}\n:::\n'

    app.state.store.provider._core.stream_complete = _ok_stream
    with TestClient(app, headers={"X-Service-Key": KEY}) as client:
        c1 = _parse_completed(client.post("/v1/query/stream", json=req).text)
    assert c1["mode"] == "LLM", (c1.get("warning"), c1.get("diagnostics"))
    assert c1["diagnostics"]["answerSource"] == "REAL_LLM"
    assert c1["diagnostics"]["genUiParseStatus"] == "OK"
    assert c1["diagnostics"]["totalTokens"] == 165
    assert c1["diagnostics"]["llmCalls"] == 1
    assert "不会自动完成下单" in c1["answer"]

    # State 2: Real LLM success + GenUI parse failure -> REAL_LLM_PARSE_FALLBACK (NOT LOCAL_FALLBACK!)
    def _bad_genui_stream(system, payload, *, json_mode=True, meta_sink=None, **_kw):
        if meta_sink is not None:
            meta_sink.update(providerHost="api.deepseek.com", model="deepseek-chat", promptTokens=100, completionTokens=30, totalTokens=130)
        yield '推荐三得利无糖乌龙茶，单瓶5元。\n'
        yield ':::ui[proposal_cards]\n{not valid json\n:::\n'

    app.state.store.provider._core.stream_complete = _bad_genui_stream
    with TestClient(app, headers={"X-Service-Key": KEY}) as client:
        c2 = _parse_completed(client.post("/v1/query/stream", json=req).text)
    assert c2["mode"] == "LLM"
    assert c2["diagnostics"]["answerSource"] == "REAL_LLM_PARSE_FALLBACK"
    assert c2["diagnostics"]["fallbackReason"] == "GENUI_PARSE_FAILED"
    assert c2["diagnostics"]["genUiParseStatus"] == "FALLBACK_BLOCKS"
    assert c2["diagnostics"]["droppedBlockCount"] == 1

    # State 2b: Real LLM outputs ONLY valid UI block (empty prose) -> stays REAL_LLM, NOT LOCAL_FALLBACK!
    def _ui_only_stream(system, payload, *, json_mode=True, meta_sink=None, **_kw):
        if meta_sink is not None:
            meta_sink.update(providerHost="api.deepseek.com", model="deepseek-chat", promptTokens=90, completionTokens=25, totalTokens=115)
        yield ':::ui[proposal_cards]\n{"title":"无糖乌龙茶精选","skuIds":["sku-tea-2"]}\n:::\n'

    app.state.store.provider._core.stream_complete = _ui_only_stream
    with TestClient(app, headers={"X-Service-Key": KEY}) as client:
        c2b = _parse_completed(client.post("/v1/query/stream", json=req).text)
    assert c2b["mode"] == "LLM"
    assert c2b["diagnostics"]["answerSource"] == "REAL_LLM"
    assert c2b["diagnostics"]["genUiParseStatus"] == "OK"

    # State 3/4: Provider HTTP 429 failure -> LOCAL_FALLBACK with explicit UPSTREAM_HTTP_429
    def _rate_limited_stream(system, payload, *, json_mode=True, meta_sink=None, **_kw):
        if meta_sink is not None:
            meta_sink.update(providerHost="api.deepseek.com", model="deepseek-chat", upstreamHttpStatus=429)
        req_obj = httpx.Request("POST", "https://api.deepseek.com/v1/chat/completions")
        resp_obj = httpx.Response(429, request=req_obj)
        raise httpx.HTTPStatusError("rate limited", request=req_obj, response=resp_obj)
        yield ""  # pragma: no cover

    app.state.store.provider._core.stream_complete = _rate_limited_stream
    with TestClient(app, headers={"X-Service-Key": KEY}) as client:
        c3 = _parse_completed(client.post("/v1/query/stream", json=req).text)
    assert c3["mode"] == "LOCAL_FALLBACK"
    assert c3["diagnostics"]["answerSource"] == "LOCAL_FALLBACK"
    assert c3["diagnostics"]["fallbackReason"] == "UPSTREAM_HTTP_429"
    assert c3["diagnostics"]["upstreamHttpStatus"] == 429
    assert "UPSTREAM_HTTP_429" in c3["warning"]


def test_p104_usage_ledger_tracks_primary_aux_retries_reasoning_and_unknown_usage():
    """P1-04：完整区分主/辅助调用、HTTP 重试、推理 Token 及 usage 缺失标记（严禁按 0 统计）。"""
    from app.provider_http import (
        finalize_llm_call_ledger,
        new_llm_call_ledger,
        record_llm_call_result,
        record_llm_http_attempt,
    )

    # Case 1: Primary (1 retry + reasoning tokens) + Aux (missing usage) -> PARTIAL
    ledger = new_llm_call_ledger(provider_host="api.deepseek.com", model="deepseek-reasoner")
    record_llm_http_attempt(ledger, is_retry=False)
    record_llm_call_result(ledger, call_role="aux", succeeded=True, body_or_usage={}, model="deepseek-reasoner", provider_host="api.deepseek.com")
    record_llm_http_attempt(ledger, is_retry=False)
    record_llm_http_attempt(ledger, is_retry=True)
    record_llm_call_result(
        ledger,
        call_role="primary",
        succeeded=True,
        body_or_usage={
            "usage": {
                "prompt_tokens": 200,
                "completion_tokens": 120,
                "total_tokens": 320,
                "completion_tokens_details": {"reasoning_tokens": 45},
            }
        },
        model="deepseek-reasoner",
        provider_host="api.deepseek.com",
    )
    out = finalize_llm_call_ledger(ledger)
    assert out["primaryLlmCalls"] == 1
    assert out["auxLlmCalls"] == 1
    assert out["llmCalls"] == 2
    assert out["upstreamHttpRequests"] == 3
    assert out["retryCount"] == 1
    assert out["succeededCalls"] == 2
    assert out["failedCalls"] == 0
    assert out["promptTokens"] == 200
    assert out["completionTokens"] == 120
    assert out["reasoningTokens"] == 45
    assert out["totalTokens"] == 320
    assert out["usageMissingCalls"] == 1
    assert out["usageStatus"] == "PARTIAL"
    assert out["usageSource"] == "PROVIDER_USAGE"

    # Case 2: Succeeded call with NO usage -> usageStatus=UNKNOWN, tokens=None (NOT 0!)
    missing_ledger = new_llm_call_ledger(provider_host="llm.example.test", model="custom-model")
    record_llm_http_attempt(missing_ledger, is_retry=False)
    record_llm_call_result(missing_ledger, call_role="primary", succeeded=True, body_or_usage=None)
    missing_out = finalize_llm_call_ledger(missing_ledger)
    assert missing_out["succeededCalls"] == 1
    assert missing_out["usageMissingCalls"] == 1
    assert missing_out["usageStatus"] == "UNKNOWN"
    assert missing_out["usageSource"] == "UNKNOWN"
    assert missing_out["promptTokens"] is None
    assert missing_out["completionTokens"] is None
    assert missing_out["totalTokens"] is None


def test_p201_genui_parser_blocks_sensitive_payload_leak_and_counts_forbidden_quota_unclosed():
    """P2-01：畸形头后的敏感键值不得泄漏为 Markdown；禁止/未知/超限/未闭合组件均准确计入失败统计。"""
    parser = GenUiBlockStreamParser(valid_sku_ids={"sku-tea-1"}, max_ui_blocks=1)
    stream = (
        "推荐说明如下：\n"
        ":::ui[proposal_cards] malformed header\n"
        "priceCent: 99999\n"
        "skuId: sku-fake-999\n"
        "apiKey: sk-must-never-leak\n"
        "\n"
        "安全正文段。\n"
        ":::ui[order_status] {\"orders\":[]}:::\n"
        ":::ui[unknown_widget]\n"
        "{\"a\":1}\n"
        ":::\n"
        ":::ui[proposal_cards]\n"
        "{\"title\":\"合法卡\",\"skuIds\":[\"sku-tea-1\"]}\n"
        ":::\n"
        ":::ui[budget_meter]\n"
        "{\"title\":\"超配额块\"}\n"
        ":::\n"
    )
    parser.feed(stream)
    parser.finalize()

    assert "安全正文段。" in parser.plain_text
    assert "priceCent" not in parser.plain_text
    assert "sku-fake-999" not in parser.plain_text
    assert "sk-must-never-leak" not in parser.plain_text
    assert parser.dropped_block_count == 4
    assert "MALFORMED_DIRECTIVE_HEADER" in parser.parse_errors
    assert "FORBIDDEN_COMPONENT:order_status" in parser.parse_errors
    assert "FORBIDDEN_COMPONENT:unknown_widget" in parser.parse_errors
    assert "QUOTA_EXCEEDED:budget_meter" in parser.parse_errors


def test_p201_llm_proxy_preserves_ssrf_and_outbound_security():
    """P2-01：启用 LLM_PROXY 后仍严格执行出站 TLS 与 SSRF 元数据地址拦截，不绕过原有安全边界。"""
    plain_http = Settings(
        api_key=KEY,
        llm_url="http://169.254.169.254/v1",
        llm_key="sk-test-proxy-ssrf-check",
        llm_model="deepseek-chat",
        llm_proxy="http://127.0.0.1:7890",
    )
    with pytest.raises(ValueError, match="TLS|内网 HTTP"):
        plain_http.validate()

    https_metadata = Settings(
        api_key=KEY,
        llm_url="https://169.254.169.254/v1",
        llm_key="sk-test-proxy-ssrf-check",
        llm_model="deepseek-chat",
        llm_proxy="http://127.0.0.1:7890",
    )
    https_metadata.validate()
    provider = Provider(https_metadata)
    try:
        with pytest.raises(ValueError, match="不允许|私网|保留|SSRF|环回|链路"):
            provider.complete("sys", {"q": "test"})
    finally:
        provider.close()

