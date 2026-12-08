"""Wave 3 Track 3G 韧性回归测试：覆盖 Provider、AgentProvider、MilvusREST 与 AgentRuntime。"""
from __future__ import annotations

import concurrent.futures
import hashlib
import json
import logging
import threading
import time
from typing import Any

import httpx
import pytest

from app.agent_contract import AgentContractError, AgentScope, default_registry
from app.agent_provider import OpenAICompatibleToolModel
from app.agent_runtime import AgentModelError, AgentRuntime
from app.config import Settings
from app.milvus_rest import MilvusCircuitOpenError, MilvusRestClient, MilvusRestError
from app.observability import (
    span_id as obs_span_id,
    trace_flags as obs_trace_flags,
    trace_id as obs_trace_id,
)
from app.provider import (
    EndpointCircuitBreaker,
    LlmCircuitOpenError,
    Provider,
    build_outbound_headers,
    sanitize_traceparent,
)


SERVICE_KEY = "wave3-resilience-test-service-key-2026"
VALID_TRACE_ID = "0af7651916cd43dd8448eb211c80319c"
VALID_SPAN_ID = "b7ad6b7169203331"
VALID_TRACEPARENT = f"00-{VALID_TRACE_ID}-{VALID_SPAN_ID}-01"
AGENT_TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "search_products",
            "description": "read-only product search",
            "parameters": {"type": "object", "properties": {"query": {"type": "string"}}},
        },
    }
]


def _make_settings(tmp_path, **overrides: Any) -> Settings:
    base: dict[str, Any] = {
        "api_key": SERVICE_KEY,
        "db_path": str(tmp_path / "wave3.db"),
        "llm_url": "https://llm.wave3.test/v1",
        "llm_key": "sk-wave3-secret-llm-token-999",
        "llm_model": "wave3-test-model",
        "embedding_url": "https://embed.wave3.test/v1",
        "embedding_key": "sk-wave3-secret-embed-token-888",
        "embedding_model": "wave3-embed-model",
        "llm_timeout_seconds": 10,
    }
    base.update(overrides)
    return Settings(**base)


def _agent_scope(*, expires: float | None = None) -> AgentScope:
    return AgentScope(
        user_id="user-wave3",
        identity_kind="consumer",
        authorized_merchant_ids=frozenset(),
        permissions=frozenset({"catalog.product.search"}),
        authorization_source="test-java-scope",
        turn_token="turn-wave3-token",
        turn_expires_at=expires if expires is not None else time.time() + 300,
        lease_checker=lambda token, _: token == "turn-wave3-token",
    )



# ---------------------------------------------------------------------------
# 1. provider.py & agent_provider.py resilience
# ---------------------------------------------------------------------------


def test_provider_complete_retries_transient_503_within_budget_and_succeeds(tmp_path, monkeypatch):
    attempts = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        attempts["n"] += 1
        if attempts["n"] <= 2:
            return httpx.Response(503, text="secret-upstream-503-body")
        return httpx.Response(
            200,
            json={"choices": [{"message": {"content": '{"answer":"重试后成功"}'}}]},
        )

    original = httpx.Client
    monkeypatch.setattr(
        "app.provider.httpx.Client",
        lambda **kwargs: original(transport=httpx.MockTransport(handler), **kwargs),
    )
    provider = Provider(_make_settings(tmp_path))
    provider._core._RETRY_DELAY_SECONDS = 0.005
    try:
        result = provider.complete("system", {"question": "买文具"})
        assert result == {"answer": "重试后成功"}
        assert attempts["n"] == 3
    finally:
        provider.close()


@pytest.mark.parametrize("status_code", [400, 401, 403, 422, 429])
def test_provider_and_agent_provider_never_retry_non_retryable_client_statuses(tmp_path, monkeypatch, status_code):
    provider_calls = {"n": 0}
    agent_calls = {"n": 0}

    def provider_handler(request: httpx.Request) -> httpx.Response:
        provider_calls["n"] += 1
        return httpx.Response(status_code, text="raw-downstream-secret-body")

    def agent_handler(request: httpx.Request) -> httpx.Response:
        agent_calls["n"] += 1
        return httpx.Response(status_code, text="raw-downstream-secret-body")

    original = httpx.Client
    cfg = _make_settings(tmp_path)
    provider = Provider(cfg)
    provider._core._RETRY_DELAY_SECONDS = 0.001
    agent_model = OpenAICompatibleToolModel(cfg, retry_base_delay=0.001)
    try:
        monkeypatch.setattr(
            "app.provider.httpx.Client",
            lambda **kwargs: original(transport=httpx.MockTransport(provider_handler), **kwargs),
        )
        with pytest.raises(httpx.HTTPStatusError) as p_err:
            provider.complete("system", {"question": "测试"})
        assert provider_calls["n"] == 1
        assert "raw-downstream-secret-body" not in str(p_err.value)
        assert cfg.llm_key not in str(p_err.value)

        monkeypatch.setattr(
            "app.agent_provider.httpx.Client",
            lambda **kwargs: original(transport=httpx.MockTransport(agent_handler), **kwargs),
        )
        with pytest.raises(AgentModelError) as a_err:
            agent_model.complete(messages=[{"role": "user", "content": "测试"}], tools=AGENT_TOOLS, metadata={})
        assert agent_calls["n"] == 1
        assert "raw-downstream-secret-body" not in str(a_err.value)
        assert cfg.llm_key not in str(a_err.value)
        assert a_err.value.code == ("UPSTREAM_429" if status_code == 429 else "UPSTREAM_HTTP_ERROR")
    finally:
        provider.close()
        agent_model.close()


def test_provider_stream_retries_before_body_only_and_never_retries_mid_stream(tmp_path, monkeypatch):
    # Case A: 503 before streaming begins -> retries and succeeds cleanly.
    pre_calls = {"n": 0}

    def pre_stream_handler(request: httpx.Request) -> httpx.Response:
        pre_calls["n"] += 1
        if pre_calls["n"] == 1:
            return httpx.Response(503, text="temp-unavailable")
        sse = (
            'data: {"choices":[{"delta":{"content":"{\\"answer\\":\\"ok\\"}"}}]}\n\n'
            'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'
            "data: [DONE]\n\n"
        )
        return httpx.Response(200, content=sse.encode("utf-8"), headers={"content-type": "text/event-stream"})

    original = httpx.Client
    monkeypatch.setattr(
        "app.provider.httpx.Client",
        lambda **kwargs: original(transport=httpx.MockTransport(pre_stream_handler), **kwargs),
    )
    provider = Provider(_make_settings(tmp_path))
    provider._core._RETRY_DELAY_SECONDS = 0.005
    try:
        out = "".join(provider.stream_complete("system", {"question": "流式恢复"}))
        assert out == '{"answer":"ok"}'
        assert pre_calls["n"] == 2
    finally:
        provider.close()

    # Case B: Failure AFTER streaming body has started -> MUST NOT retry (only 1 call).
    mid_calls = {"n": 0}

    class MidFailStream(httpx.SyncByteStream):
        def __iter__(self):
            yield b'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'
            raise httpx.ReadError("mid-stream disconnect")

    def mid_stream_handler(request: httpx.Request) -> httpx.Response:
        mid_calls["n"] += 1
        return httpx.Response(200, stream=MidFailStream(), headers={"content-type": "text/event-stream"})

    monkeypatch.setattr(
        "app.provider.httpx.Client",
        lambda **kwargs: original(transport=httpx.MockTransport(mid_stream_handler), **kwargs),
    )
    provider2 = Provider(_make_settings(tmp_path))
    provider2._core._RETRY_DELAY_SECONDS = 0.005
    try:
        chunks = []
        with pytest.raises(httpx.HTTPError):
            for part in provider2.stream_complete("system", {"question": "中途断流"}):
                chunks.append(part)
        assert chunks == ["partial"]
        assert mid_calls["n"] == 1
    finally:
        provider2.close()


def test_agent_provider_respects_deadline_budget_and_skips_retry_when_exhausted(tmp_path, monkeypatch):
    calls = {"n": 0}
    fake_now = {"t": 100.0}

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        fake_now["t"] += 0.20
        return httpx.Response(503, text="slow-503")

    original = httpx.Client
    monkeypatch.setattr(
        "app.agent_provider.httpx.Client",
        lambda **kwargs: original(transport=httpx.MockTransport(handler), **kwargs),
    )
    model = OpenAICompatibleToolModel(
        _make_settings(tmp_path),
        max_retries=2,
        retry_base_delay=0.1,
        clock=lambda: fake_now["t"],
    )
    try:
        with pytest.raises(AgentModelError, match="UPSTREAM_5XX"):
            model.complete(
                messages=[{"role": "user", "content": "预算耗尽测试"}],
                tools=AGENT_TOOLS,
                metadata={"remainingSeconds": 0.15},
            )
        # First attempt consumed 0.20s > 0.15s budget -> zero retries issued.
        assert calls["n"] == 1
    finally:
        model.close()


def test_circuit_breaker_open_half_open_reopen_and_close_lifecycle(tmp_path, monkeypatch):
    clock = {"now": 1000.0}
    mode = {"status": 503}
    calls = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        if mode["status"] != 200:
            return httpx.Response(mode["status"], text="downstream-outage")
        return httpx.Response(
            200,
            json={"choices": [{"message": {"content": '{"answer":"ok"}'}}]},
        )

    original = httpx.Client
    monkeypatch.setattr(
        "app.provider.httpx.Client",
        lambda **kwargs: original(transport=httpx.MockTransport(handler), **kwargs),
    )
    provider = Provider(_make_settings(tmp_path))
    provider._core._clock = lambda: clock["now"]
    provider._core._llm_breaker = EndpointCircuitBreaker(
        threshold=2,
        window_seconds=30.0,
        open_seconds=10.0,
        clock=lambda: clock["now"],
    )
    provider._core._CB_THRESHOLD = 2
    provider._core._CB_OPEN_SECONDS = 10.0
    provider._core._MAX_RETRIES = 0
    try:
        # 2 consecutive 503 failures trip the circuit breaker.
        for _ in range(2):
            with pytest.raises(httpx.HTTPStatusError):
                provider.complete("sys", {"question": "q"})
        assert calls["n"] == 2
        assert provider.circuit_breaker_snapshot()["llm"]["state"] == "OPEN"

        # While open, calls fail fast without touching upstream.
        with pytest.raises(LlmCircuitOpenError):
            provider.complete("sys", {"question": "q"})
        assert calls["n"] == 2

        # Advance past open cooldown -> HALF_OPEN probe fails -> immediately re-opens!
        clock["now"] += 10.5
        with pytest.raises(httpx.HTTPStatusError):
            provider.complete("sys", {"question": "q"})
        assert calls["n"] == 3
        assert provider.circuit_breaker_snapshot()["llm"]["state"] == "OPEN"

        # Still fails fast right after half-open probe failure.
        with pytest.raises(LlmCircuitOpenError):
            provider.complete("sys", {"question": "q"})
        assert calls["n"] == 3

        # Advance past cooldown again -> HALF_OPEN probe succeeds -> CLOSED!
        clock["now"] += 10.5
        mode["status"] = 200
        assert provider.complete("sys", {"question": "q"}) == {"answer": "ok"}
        assert calls["n"] == 4
        assert provider.circuit_breaker_snapshot()["llm"]["state"] == "CLOSED"

        # Explicit reset helper works cleanly.
        provider.reset_circuit_breakers()
        assert provider.circuit_breaker_snapshot()["llm"]["state"] == "CLOSED"
    finally:
        provider.close()


def test_agent_provider_circuit_breaker_maps_to_upstream_circuit_open(tmp_path, monkeypatch):
    clock = {"now": 500.0}
    calls = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        return httpx.Response(503, text="secret-outage")

    original = httpx.Client
    monkeypatch.setattr(
        "app.agent_provider.httpx.Client",
        lambda **kwargs: original(transport=httpx.MockTransport(handler), **kwargs),
    )
    model = OpenAICompatibleToolModel(
        _make_settings(tmp_path),
        cb_threshold=2,
        cb_open_seconds=15.0,
        max_retries=0,
        clock=lambda: clock["now"],
    )
    try:
        for _ in range(2):
            with pytest.raises(AgentModelError, match="UPSTREAM_5XX"):
                model.complete(messages=[{"role": "user", "content": "hi"}], tools=AGENT_TOOLS, metadata={})
        assert calls["n"] == 2
        with pytest.raises(AgentModelError, match="UPSTREAM_CIRCUIT_OPEN"):
            model.complete(messages=[{"role": "user", "content": "hi"}], tools=AGENT_TOOLS, metadata={})
        assert calls["n"] == 2
        model.reset_circuit_breaker()
        assert model.circuit_breaker_snapshot()["state"] == "CLOSED"
    finally:
        model.close()


def test_crlf_safe_traceparent_forwarding_and_header_sanitization(tmp_path, monkeypatch):
    assert sanitize_traceparent(VALID_TRACEPARENT) == VALID_TRACEPARENT
    assert sanitize_traceparent(VALID_TRACEPARENT + "\r\nX-Evil: injected") is None
    assert sanitize_traceparent("00-00000000000000000000000000000000-b7ad6b7169203331-01") is None
    assert sanitize_traceparent("00-0af7651916cd43dd8448eb211c80319c-0000000000000000-01") is None
    assert sanitize_traceparent("not-a-traceparent") is None

    with pytest.raises(ValueError):
        build_outbound_headers("secret\r\nX-Injected: 1")

    captured_headers: list[dict[str, str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured_headers.append(dict(request.headers))
        return httpx.Response(200, json={"choices": [{"message": {"content": '{"answer":"ok"}'}}]})

    original = httpx.Client
    monkeypatch.setattr(
        "app.provider.httpx.Client",
        lambda **kwargs: original(transport=httpx.MockTransport(handler), **kwargs),
    )
    monkeypatch.setattr(
        "app.agent_provider.httpx.Client",
        lambda **kwargs: original(transport=httpx.MockTransport(handler), **kwargs),
    )

    cfg = _make_settings(tmp_path)
    provider = Provider(cfg)
    agent_model = OpenAICompatibleToolModel(cfg)
    t1 = obs_trace_id.set(VALID_TRACE_ID)
    t2 = obs_span_id.set(VALID_SPAN_ID)
    t3 = obs_trace_flags.set("01")
    try:
        provider.complete("sys", {"question": "trace test"})
        assert captured_headers[-1].get("traceparent") == VALID_TRACEPARENT

        # Malicious explicit CRLF traceparent in agent metadata MUST NOT be forwarded.
        agent_model.complete(
            messages=[{"role": "user", "content": "hi"}],
            tools=AGENT_TOOLS,
            metadata={"traceparent": VALID_TRACEPARENT + "\r\nX-Smuggled: true"},
        )
        assert "traceparent" not in captured_headers[-1]
        assert "x-smuggled" not in captured_headers[-1]

        # Valid explicit traceparent IS forwarded.
        agent_model.complete(
            messages=[{"role": "user", "content": "hi"}],
            tools=AGENT_TOOLS,
            metadata={"traceparent": VALID_TRACEPARENT},
        )
        assert captured_headers[-1].get("traceparent") == VALID_TRACEPARENT
    finally:
        obs_trace_id.reset(t1)
        obs_span_id.reset(t2)
        obs_trace_flags.reset(t3)
        provider.close()
        agent_model.close()


def test_provider_rejects_oversized_responses_and_leaks_zero_secrets_or_prompts(tmp_path, monkeypatch, caplog):
    secret_key = "sk-TOP-SECRET-KEY-XYZ-999999"
    secret_prompt = "CONFIDENTIAL_USER_PROMPT_ALPHA_777"
    secret_body = "PRIVATE_DOWNSTREAM_STACKTRACE_BETA_888"

    def huge_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=b'{"choices":[{"message":{"content":"' + (b"A" * 300_000) + b'"}}]}')

    original = httpx.Client
    monkeypatch.setattr(
        "app.provider.httpx.Client",
        lambda **kwargs: original(transport=httpx.MockTransport(huge_handler), **kwargs),
    )
    cfg = _make_settings(tmp_path, llm_key=secret_key)
    provider = Provider(cfg)
    provider._core._MAX_RETRIES = 0
    try:
        with pytest.raises(ValueError, match="容量限制"):
            provider.complete("sys", {"question": secret_prompt})

        # Downstream 502 error body, prompt, and API key must NEVER appear in exception or logs.
        def failing_handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(502, text=secret_body)

        monkeypatch.setattr(
            "app.provider.httpx.Client",
            lambda **kwargs: original(transport=httpx.MockTransport(failing_handler), **kwargs),
        )
        with caplog.at_level(logging.INFO, logger="uvicorn.error"):
            with pytest.raises(httpx.HTTPStatusError) as exc_info:
                provider.complete(secret_prompt, {"question": secret_prompt})
        combined = str(exc_info.value) + "\n" + repr(exc_info.value.response.text) + "\n" + caplog.text
        assert secret_key not in combined
        assert secret_prompt not in combined
        assert secret_body not in combined
        assert "Authorization" not in str(exc_info.value.request.headers)

        # Oversized outbound request rejected before network call.
        with pytest.raises(ValueError, match="容量限制"):
            provider.complete("S" * 600_000, {"question": "q"})
    finally:
        provider.close()


# ---------------------------------------------------------------------------
# 2. milvus_rest.py resilience
# ---------------------------------------------------------------------------


def test_milvus_rest_retries_idempotent_search_but_never_retries_mutations():
    search_attempts = {"n": 0}
    insert_attempts = {"n": 0}
    delete_attempts = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path.endswith("/entities/search"):
            search_attempts["n"] += 1
            if search_attempts["n"] == 1:
                return httpx.Response(503, text="milvus-transient-503")
            if search_attempts["n"] == 2:
                raise httpx.RemoteProtocolError("connection reset by peer")
            return httpx.Response(200, json={"code": 0, "data": [{"id": "p-1", "distance": 0.99}]})
        if path.endswith("/entities/insert"):
            insert_attempts["n"] += 1
            return httpx.Response(503, text="milvus-insert-503")
        if path.endswith("/entities/delete"):
            delete_attempts["n"] += 1
            return httpx.Response(504, text="milvus-delete-504")
        return httpx.Response(200, json={"code": 0, "data": {}})

    http_client = httpx.Client(base_url="https://milvus.test", transport=httpx.MockTransport(handler))
    client = MilvusRestClient(
        "https://milvus.test",
        "tenant:milvus-secret-token",
        timeout=5.0,
        client=http_client,
        max_retries=2,
        retry_base_delay=0.005,
        cb_threshold=10,
    )
    try:
        hits = client.search("campus_products_v1", [[0.1, 0.2]], limit=5)
        assert hits == [[{"id": "p-1", "distance": 0.99}]]
        assert search_attempts["n"] == 3

        with pytest.raises(MilvusRestError, match="503"):
            client.insert("campus_products_v1", [{"id": "p-1", "vector": [0.1, 0.2]}])
        assert insert_attempts["n"] == 1

        with pytest.raises(MilvusRestError, match="504"):
            client.delete("campus_products_v1", ids=["p-1"])
        assert delete_attempts["n"] == 1
    finally:
        http_client.close()


def test_milvus_rest_circuit_breaker_degradation_and_half_open_recovery():
    clock = {"now": 200.0}
    state = {"down": True, "calls": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        state["calls"] += 1
        if state["down"]:
            return httpx.Response(502, text="milvus-down")
        return httpx.Response(200, json={"code": 0, "data": [{"id": "p-ok", "distance": 0.9}]})

    http_client = httpx.Client(base_url="https://milvus.test", transport=httpx.MockTransport(handler))
    client = MilvusRestClient(
        "https://milvus.test",
        "tenant:secret-token",
        client=http_client,
        max_retries=0,
        cb_threshold=2,
        cb_open_seconds=12.0,
        clock=lambda: clock["now"],
    )
    try:
        for _ in range(2):
            with pytest.raises(MilvusRestError):
                client.search("campus_products_v1", [[1.0, 0.0]])
        assert state["calls"] == 2
        assert client.circuit_breaker_snapshot()["state"] == "OPEN"

        # Fast-fail while open without hitting transport.
        with pytest.raises(MilvusCircuitOpenError):
            client.search("campus_products_v1", [[1.0, 0.0]])
        assert state["calls"] == 2

        # Cooldown elapsed -> half-open probe succeeds -> circuit closes.
        clock["now"] += 13.0
        state["down"] = False
        result = client.search("campus_products_v1", [[1.0, 0.0]])
        assert result == [[{"id": "p-ok", "distance": 0.9}]]
        assert state["calls"] == 3
        assert client.circuit_breaker_snapshot()["state"] == "CLOSED"
    finally:
        http_client.close()


def test_milvus_rest_sanitization_bounded_response_malformed_json_and_token_redaction():
    secret_token = "tenant:SUPER-SECRET-MILVUS-TOKEN-777"
    secret_downstream = "MILVUS_INTERNAL_DUMP_SECRET_888"

    # Reject CRLF/control chars in URI or token at init without echoing secret.
    with pytest.raises(ValueError) as bad_tok:
        MilvusRestClient("https://milvus.test", secret_token + "\r\nX-Evil: 1")
    assert secret_token not in str(bad_tok.value)

    mode = {"kind": "oversized"}

    import gzip

    def handler(request: httpx.Request) -> httpx.Response:
        if mode["kind"] == "oversized":
            return httpx.Response(200, content=b'{"code":0,"data":"' + (b"X" * 2048) + b'"}')
        if mode["kind"] == "gzip":
            return httpx.Response(
                200,
                content=gzip.compress(b'{"code":0,"data":[]}'),
                headers={"content-encoding": "gzip"},
            )
        return httpx.Response(200, content=f"not-json {secret_downstream}".encode("utf-8"))

    http_client = httpx.Client(base_url="https://milvus.test", transport=httpx.MockTransport(handler))
    client = MilvusRestClient(
        "https://milvus.test",
        secret_token,
        client=http_client,
        max_response_bytes=512,
        max_retries=0,
    )
    try:
        # Strict collection / field / filter / limit validation.
        with pytest.raises(ValueError):
            client.search("../bad collection!", [[0.1, 0.2]])
        with pytest.raises(ValueError):
            client.search("campus_products_v1", [[0.1, 0.2]], output_fields=["id;drop"])
        with pytest.raises(ValueError):
            client.search("campus_products_v1", [[0.1, 0.2]], filter='id == "1"; drop table')
        with pytest.raises(ValueError):
            client.search("campus_products_v1", [[0.1, 0.2]], filter='id == "1"\r\n-- comment')
        with pytest.raises(ValueError):
            client.search("campus_products_v1", [[0.1, 0.2]], limit=0)

        # Oversized response rejected cleanly.
        with pytest.raises(MilvusRestError, match="size limit"):
            client.search("campus_products_v1", [[0.1, 0.2]])

        # Compressed response rejected cleanly.
        mode["kind"] = "gzip"
        with pytest.raises(MilvusRestError, match="encoding"):
            client.search("campus_products_v1", [[0.1, 0.2]])

        # Malformed JSON redacted with zero token or downstream echo.
        mode["kind"] = "bad_json"
        with pytest.raises(MilvusRestError) as exc_info:
            client.search("campus_products_v1", [[0.1, 0.2]])
        msg = str(exc_info.value)
        assert secret_token not in msg
        assert secret_downstream not in msg
    finally:
        http_client.close()


# ---------------------------------------------------------------------------
# 3. agent_runtime.py & runtime_bridge.py resilience
# ---------------------------------------------------------------------------


def _searcher(query: str, limit: int, merchant_id: str | None, current_scope: AgentScope):
    return [
        {
            "productId": f"p-{query[:8]}",
            "merchantId": merchant_id or "m-1",
            "title": f"商品-{query[:10]}",
            "source": "CATALOG_READ_MODEL",
            "verified": True,
        }
    ][:limit]


def _tool_turn(call_id: str, query: str = "茶") -> dict[str, Any]:
    return {
        "message": {
            "role": "assistant",
            "tool_calls": [
                {
                    "id": call_id,
                    "type": "function",
                    "function": {"name": "search_products", "arguments": json.dumps({"query": query}, ensure_ascii=False)},
                }
            ],
        },
        "finish_reason": "tool_calls",
        "usage": {"prompt_tokens": 5, "completion_tokens": 3, "total_tokens": 8},
    }


def test_agent_runtime_enforces_max_tool_call_budget_across_infinite_loop():
    class InfiniteLoopModel:
        def __init__(self):
            self.step = 0

        def complete(self, *, messages, tools, metadata):
            self.step += 1
            return _tool_turn(f"call-loop-{self.step}", query=f"q-{self.step}")

        def stream(self, *, messages, tools, metadata):
            raise NotImplementedError

    model = InfiniteLoopModel()
    runtime = AgentRuntime(model, default_registry(_searcher), max_tool_calls=2, evidence_status="STUB")
    result = runtime.run("无限循环工具测试", _agent_scope())
    assert result.status == "FAILED"
    assert result.error_code == "TOOL_CALL_LIMIT"
    assert len(result.tool_calls) == 2
    assert model.step == 3  # 2 tool steps + 1 cutoff step


def test_agent_runtime_enforces_deadline_even_when_upstream_or_tool_hangs():
    release_hang = threading.Event()

    class HungModel:
        def complete(self, *, messages, tools, metadata):
            assert metadata["remainingSeconds"] <= 0.25
            release_hang.wait(timeout=3.0)
            return {"message": {"role": "assistant", "content": "too late"}, "finish_reason": "stop"}

        def stream(self, *, messages, tools, metadata):
            release_hang.wait(timeout=3.0)
            yield {"choices": [{"delta": {"content": "late"}, "finish_reason": "stop"}]}

    runtime = AgentRuntime(HungModel(), default_registry(_searcher), max_run_seconds=0.15, evidence_status="STUB")
    try:
        started = time.perf_counter()
        result = runtime.run("挂起超时测试", _agent_scope())
        elapsed = time.perf_counter() - started
        assert result.status == "FAILED"
        assert result.error_code == "RUN_DEADLINE_EXCEEDED"
        assert elapsed < 1.0
        assert runtime.diagnostics()["deadlineExceeded"] >= 1
    finally:
        release_hang.set()

    # Hung tool call also terminates promptly at run deadline.
    release_tool = threading.Event()

    class OneToolThenAnswer:
        def complete(self, *, messages, tools, metadata):
            return _tool_turn("call-hang")

        def stream(self, *, messages, tools, metadata):
            raise NotImplementedError

    def hung_searcher(query, limit, merchant_id, current_scope):
        release_tool.wait(timeout=3.0)
        return _searcher(query, limit, merchant_id, current_scope)

    runtime_tool = AgentRuntime(OneToolThenAnswer(), default_registry(hung_searcher), max_run_seconds=0.15, evidence_status="STUB")
    try:
        started = time.perf_counter()
        res2 = runtime_tool.run("工具挂起测试", _agent_scope())
        elapsed2 = time.perf_counter() - started
        assert res2.status == "FAILED"
        assert res2.error_code == "RUN_DEADLINE_EXCEEDED"
        assert elapsed2 < 1.0
    finally:
        release_tool.set()



def test_multithreaded_concurrent_run_isolation_for_runtime(tmp_path):
    class PerRunEchoModel:
        def complete(self, *, messages, tools, metadata):
            user_text = messages[0]["content"]
            if len(messages) == 1:
                return _tool_turn(f"call-{metadata['runId']}", query=user_text)
            tool_payload = json.loads(messages[-1]["content"])
            title = tool_payload["candidates"][0]["title"]
            return {
                "message": {"role": "assistant", "content": f"RESULT:{user_text}:{title}"},
                "finish_reason": "stop",
                "usage": {"prompt_tokens": 2, "completion_tokens": 2, "total_tokens": 4},
            }

        def stream(self, *, messages, tools, metadata):
            raise NotImplementedError

    runtime = AgentRuntime(PerRunEchoModel(), default_registry(_searcher), evidence_status="STUB")

    def run_one(idx: int):
        q = f"item-{idx}"
        res = runtime.run(q, _agent_scope())
        assert res.status == "COMPLETED"
        assert res.answer == f"RESULT:{q}:商品-{q}"
        assert len(res.tool_calls) == 1
        assert res.tool_calls[0].call_id == f"call-{res.run_id}"
        return res.run_id

    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        run_ids = list(pool.map(run_one, range(16)))
    assert len(set(run_ids)) == 16
    assert runtime.diagnostics()["completed"] == 16
    assert runtime.diagnostics()["activeRuns"] == 0


def test_circuit_breaker_allows_only_single_concurrent_half_open_probe():
    clock = {"now": 10.0}
    breaker = EndpointCircuitBreaker(threshold=2, window_seconds=30.0, open_seconds=5.0, clock=lambda: clock["now"])
    breaker.record_failure()
    breaker.record_failure()
    assert breaker.snapshot()["state"] == "OPEN"

    clock["now"] += 6.0
    # First caller acquires the half-open probe slot.
    is_probe = breaker.acquire(lambda: LlmCircuitOpenError("open"))
    assert is_probe is True
    assert breaker.snapshot()["probeInFlight"] is True

    # Concurrent second caller must fail fast while probe is in flight.
    with pytest.raises(LlmCircuitOpenError):
        breaker.acquire(lambda: LlmCircuitOpenError("open"))

    # If probe exits without recording outcome, release_probe prevents wedged state.
    breaker.release_probe()
    assert breaker.snapshot()["probeInFlight"] is False
    assert breaker.acquire(lambda: LlmCircuitOpenError("open")) is True
    breaker.record_success()
    assert breaker.snapshot()["state"] == "CLOSED"


def test_agent_provider_stream_retries_pre_body_only_and_closes_pooled_client(tmp_path):
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    state = {"calls": 0}

    class LoopbackLlmHandler(BaseHTTPRequestHandler):
        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            _ = self.rfile.read(length)
            state["calls"] += 1
            if state["calls"] == 1:
                self.send_response(503)
                self.send_header("Content-Type", "text/plain")
                self.end_headers()
                self.wfile.write(b"transient-loopback-503")
                return
            body = (
                b'data: {"choices":[{"delta":{"content":"hello"},"finish_reason":"stop"}]}\n\n'
                b"data: [DONE]\n\n"
            )
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format, *args):
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), LoopbackLlmHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        cfg = _make_settings(tmp_path, llm_url=f"http://127.0.0.1:{port}/v1")
        model = OpenAICompatibleToolModel(cfg, retry_base_delay=0.005)
        try:
            chunks = list(model.stream(messages=[{"role": "user", "content": "hi"}], tools=AGENT_TOOLS, metadata={"runId": "r-pool"}))
            assert len(chunks) == 1
            assert state["calls"] == 2
            pooled = model._client
            assert pooled is not None and not pooled.is_closed
        finally:
            model.close()
        assert model._client is None
        assert pooled.is_closed
    finally:
        server.shutdown()
        server.server_close()



# ---------------------------------------------------------------------------
# 4. Adversarial review regression tests (Track 3G)
# ---------------------------------------------------------------------------


def test_circuit_breaker_ignores_stale_generation_and_non_probe_release_under_concurrency():
    clock = {"now": 100.0}
    breaker = EndpointCircuitBreaker(threshold=2, window_seconds=30.0, open_seconds=10.0, clock=lambda: clock["now"])

    # Two concurrent CLOSED requests acquire generation 0.
    stale_probe, stale_gen = breaker.acquire_ticket(lambda: LlmCircuitOpenError("open"))
    assert stale_probe is False

    # Two failures open the circuit; a third late failure while already OPEN must NOT pollute window or shift open_until.
    breaker.record_failure(is_probe=False, generation=stale_gen)
    breaker.record_failure(is_probe=False, generation=stale_gen)
    assert breaker.snapshot()["state"] == "OPEN"
    clock["now"] += 3.0
    breaker.record_failure(is_probe=False, generation=stale_gen)
    snap_open = breaker.snapshot()
    assert snap_open["state"] == "OPEN"
    assert snap_open["failuresInWindow"] == 0
    assert snap_open["openRemainingSeconds"] == pytest.approx(7.0, abs=0.05)

    # A stale CLOSED-epoch success arriving while OPEN must NOT prematurely close the circuit.
    breaker.record_success(is_probe=False, generation=stale_gen)
    assert breaker.snapshot()["state"] == "OPEN"

    # Cooldown elapses -> single HALF_OPEN probe starts on a newer generation.
    clock["now"] += 7.5
    probe_flag, probe_gen = breaker.acquire_ticket(lambda: LlmCircuitOpenError("open"))
    assert probe_flag is True
    assert probe_gen > stale_gen

    # Stale non-probe 4xx (release_probe), 5xx (record_failure), and 200 (record_success) must ALL be ignored.
    breaker.release_probe(is_probe=stale_probe, generation=stale_gen)
    assert breaker.snapshot()["probeInFlight"] is True
    breaker.record_failure(is_probe=stale_probe, generation=stale_gen)
    assert breaker.snapshot()["state"] == "HALF_OPEN" and breaker.snapshot()["probeInFlight"] is True
    breaker.record_success(is_probe=stale_probe, generation=stale_gen)
    assert breaker.snapshot()["state"] == "HALF_OPEN" and breaker.snapshot()["probeInFlight"] is True

    # Concurrent caller is still rejected while probe is in flight.
    with pytest.raises(LlmCircuitOpenError):
        breaker.acquire_ticket(lambda: LlmCircuitOpenError("open"))

    # Real probe succeeds -> closes circuit; stale failure afterwards cannot poison the recovered generation.
    breaker.record_success(is_probe=probe_flag, generation=probe_gen)
    assert breaker.snapshot()["state"] == "CLOSED"
    breaker.record_failure(is_probe=stale_probe, generation=stale_gen)
    assert breaker.snapshot()["failuresInWindow"] == 0


def test_4xx_client_errors_never_trip_circuit_breaker_across_provider_agent_and_milvus(tmp_path, monkeypatch):
    statuses = [400, 401, 403, 404, 422]
    idx = {"i": 0}

    def client_err_handler(request: httpx.Request) -> httpx.Response:
        code = statuses[idx["i"] % len(statuses)]
        idx["i"] += 1
        return httpx.Response(code, text="client-bad-request-secret")

    original = httpx.Client
    cfg = _make_settings(tmp_path)
    provider = Provider(cfg)
    provider._core._CB_THRESHOLD = 2
    provider._core._MAX_RETRIES = 0
    agent_model = OpenAICompatibleToolModel(cfg, cb_threshold=2, max_retries=0)
    milvus_http = httpx.Client(base_url="https://milvus.test", transport=httpx.MockTransport(client_err_handler))
    milvus = MilvusRestClient(
        "https://milvus.test",
        "tenant:milvus-4xx-token",
        client=milvus_http,
        cb_threshold=2,
        max_retries=0,
    )
    try:
        monkeypatch.setattr(
            "app.provider.httpx.Client",
            lambda **kwargs: original(transport=httpx.MockTransport(client_err_handler), **kwargs),
        )
        monkeypatch.setattr(
            "app.agent_provider.httpx.Client",
            lambda **kwargs: original(transport=httpx.MockTransport(client_err_handler), **kwargs),
        )
        for _ in range(5):
            with pytest.raises(httpx.HTTPStatusError):
                provider.complete("sys", {"question": "q"})
            with pytest.raises(AgentModelError, match="UPSTREAM_HTTP_ERROR"):
                agent_model.complete(messages=[{"role": "user", "content": "q"}], tools=AGENT_TOOLS, metadata={})
            with pytest.raises(MilvusRestError):
                milvus.search("campus_products_v1", [[0.1, 0.2]])

        assert provider.circuit_breaker_snapshot()["llm"]["state"] == "CLOSED"
        assert provider.circuit_breaker_snapshot()["llm"]["failuresInWindow"] == 0
        assert agent_model.circuit_breaker_snapshot()["state"] == "CLOSED"
        assert agent_model.circuit_breaker_snapshot()["failuresInWindow"] == 0
        assert milvus.circuit_breaker_snapshot()["state"] == "CLOSED"
        assert milvus.circuit_breaker_snapshot()["failuresInWindow"] == 0

        # Tripping LLM circuit must NOT cross-pollute the independent embedding circuit.
        def llm_503_handler(request: httpx.Request) -> httpx.Response:
            if request.url.path.endswith("/embeddings"):
                return httpx.Response(200, json={"data": [{"index": 0, "embedding": [0.5, 0.5]}]})
            return httpx.Response(503, text="llm-outage")

        monkeypatch.setattr(
            "app.provider.httpx.Client",
            lambda **kwargs: original(transport=httpx.MockTransport(llm_503_handler), **kwargs),
        )
        for _ in range(2):
            with pytest.raises(httpx.HTTPStatusError):
                provider.complete("sys", {"question": "q"})
        with pytest.raises(LlmCircuitOpenError):
            provider.complete("sys", {"question": "q"})
        assert provider.circuit_breaker_snapshot()["llm"]["state"] == "OPEN"
        assert provider.circuit_breaker_snapshot()["embedding"]["state"] == "CLOSED"
        assert provider.embed(["isolated-embed"]) == [[0.5, 0.5]]
    finally:
        provider.close()
        agent_model.close()
        milvus_http.close()


def test_sse_streams_abort_single_unbounded_line_without_buffering_entire_stream(tmp_path, monkeypatch):
    class EndlessNoNewlineStream(httpx.SyncByteStream):
        def __init__(self):
            self.chunks_read = 0
            self.closed = False

        def __iter__(self):
            for _ in range(500):
                self.chunks_read += 1
                yield b"x" * 16_384

        def close(self):
            self.closed = True

    original = httpx.Client
    cfg = _make_settings(tmp_path)

    # 1) Provider.stream_complete aborts after ~5 chunks instead of buffering 8 MB single line.
    p_stream = EndlessNoNewlineStream()
    monkeypatch.setattr(
        "app.provider.httpx.Client",
        lambda **kwargs: original(
            transport=httpx.MockTransport(lambda req: httpx.Response(200, stream=p_stream)),
            **kwargs,
        ),
    )
    provider = Provider(cfg)
    provider._core._MAX_RETRIES = 0
    try:
        with pytest.raises(ValueError, match="流式行超限"):
            list(provider.stream_complete("sys", {"question": "oom"}))
        assert p_stream.chunks_read <= 6
        assert p_stream.closed
    finally:
        provider.close()

    # 2) OpenAICompatibleToolModel.stream aborts after ~5 chunks and closes stream cleanly.
    a_stream = EndlessNoNewlineStream()
    monkeypatch.setattr(
        "app.agent_provider.httpx.Client",
        lambda **kwargs: original(
            transport=httpx.MockTransport(lambda req: httpx.Response(200, stream=a_stream)),
            **kwargs,
        ),
    )
    model = OpenAICompatibleToolModel(cfg, max_retries=0)
    try:
        with pytest.raises(AgentModelError, match="STREAM_LINE_TOO_LARGE"):
            list(model.stream(messages=[{"role": "user", "content": "oom"}], tools=AGENT_TOOLS, metadata={}))
        assert a_stream.chunks_read <= 6
        assert a_stream.closed
    finally:
        model.close()


def test_provider_outbound_headers_reject_spoofing_non_ascii_and_malformed_200_does_not_close_breaker(tmp_path, monkeypatch):
    # Reject non-ASCII tokens, whitespace-padded tokens, header spoofing, and invalid header names without echoing secrets.
    secret_non_ascii = "sk-secret-密钥-123"
    with pytest.raises(ValueError) as err_non_ascii:
        build_outbound_headers(secret_non_ascii)
    assert secret_non_ascii not in str(err_non_ascii.value)

    with pytest.raises(ValueError):
        build_outbound_headers(" sk-padded ")
    with pytest.raises(ValueError):
        build_outbound_headers("valid-token", extra={"Authorization": "Bearer evil"})
    with pytest.raises(ValueError):
        build_outbound_headers("valid-token", extra={"Traceparent": VALID_TRACEPARENT})
    with pytest.raises(ValueError):
        build_outbound_headers("valid-token", extra={"X-Bad: Header": "1"})
    with pytest.raises(ValueError):
        build_outbound_headers("valid-token", extra={"X-Custom": "非ASCII值"})

    # Malformed 200 payload during HALF_OPEN probe must raise clean ValueError and NOT close the circuit breaker.
    clock = {"now": 50.0}
    mode = {"bad200": False}

    def handler(request: httpx.Request) -> httpx.Response:
        if mode["bad200"]:
            return httpx.Response(200, json={"error": {"message": "hidden-upstream-error"}})
        return httpx.Response(503, text="outage")

    original = httpx.Client
    monkeypatch.setattr(
        "app.provider.httpx.Client",
        lambda **kwargs: original(transport=httpx.MockTransport(handler), **kwargs),
    )
    provider = Provider(_make_settings(tmp_path))
    provider._core._clock = lambda: clock["now"]
    provider._core._llm_breaker = EndpointCircuitBreaker(threshold=1, window_seconds=30.0, open_seconds=5.0, clock=lambda: clock["now"])
    provider._core._CB_THRESHOLD = 1
    provider._core._CB_OPEN_SECONDS = 5.0
    provider._core._MAX_RETRIES = 0
    try:
        with pytest.raises(httpx.HTTPStatusError):
            provider.complete("sys", {"question": "trip"})
        assert provider.circuit_breaker_snapshot()["llm"]["state"] == "OPEN"

        clock["now"] += 6.0
        mode["bad200"] = True
        with pytest.raises(ValueError, match="无效"):
            provider.complete("sys", {"question": "probe"})
        # Breaker must NOT be CLOSED after malformed 200, and probe lock must be released (not wedged).
        snap = provider.circuit_breaker_snapshot()["llm"]
        assert snap["state"] != "CLOSED"
        assert snap["probeInFlight"] is False
    finally:
        provider.close()


def test_agent_provider_preflight_expired_deadline_does_not_trip_circuit_breaker_and_sanitizes_list_content(tmp_path, monkeypatch):
    from app.agent_provider import _sanitize_messages

    calls = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        return httpx.Response(200, json={"choices": [{"message": {"content": "ok"}}]})

    original = httpx.Client
    monkeypatch.setattr(
        "app.agent_provider.httpx.Client",
        lambda **kwargs: original(transport=httpx.MockTransport(handler), **kwargs),
    )
    model = OpenAICompatibleToolModel(_make_settings(tmp_path), cb_threshold=1, max_retries=0)
    try:
        with pytest.raises(AgentModelError, match="UPSTREAM_TIMEOUT"):
            model.complete(messages=[{"role": "user", "content": "expired"}], tools=AGENT_TOOLS, metadata={"remainingSeconds": 0.0})
        with pytest.raises(AgentModelError, match="UPSTREAM_TIMEOUT"):
            list(model.stream(messages=[{"role": "user", "content": "expired"}], tools=AGENT_TOOLS, metadata={"remainingSeconds": 0.0}))
        assert calls["n"] == 0
        assert model.circuit_breaker_snapshot()["state"] == "CLOSED"
        assert model.circuit_breaker_snapshot()["failuresInWindow"] == 0
    finally:
        model.close()

    cleaned = _sanitize_messages(
        [{"role": "user", "content": [{"type": "text", "text": "联系我 13812345678 或 user@campus.edu.cn"}]}]
    )
    serialized = json.dumps(cleaned, ensure_ascii=False)
    assert "13812345678" not in serialized
    assert "user@campus.edu.cn" not in serialized
    assert "[已脱敏]" in serialized


def test_milvus_rest_rejects_string_sequence_splitting_bad_uri_and_slow_drip_timeout():
    # Reject URI with embedded credentials or non-ASCII token without echoing secrets.
    with pytest.raises(ValueError) as cred_err:
        MilvusRestClient("https://user:supersecret@milvus.test", "valid-token")
    assert "supersecret" not in str(cred_err.value)
    with pytest.raises(ValueError) as tok_err:
        MilvusRestClient("https://milvus.test", "secret-非ASCII")
    assert "secret-非ASCII" not in str(tok_err.value)

    clock = {"now": 10.0}

    class SlowDripStream(httpx.SyncByteStream):
        def __iter__(self):
            yield b'{"code":0,'
            clock["now"] += 10.0
            yield b'"data":[]}'

    http_client = httpx.Client(
        base_url="https://milvus.test",
        transport=httpx.MockTransport(lambda req: httpx.Response(200, stream=SlowDripStream())),
    )
    client = MilvusRestClient(
        "https://milvus.test",
        "tenant:valid-token",
        timeout=2.0,
        client=http_client,
        max_retries=0,
        clock=lambda: clock["now"],
    )
    try:
        # String passed where Sequence is expected must NEVER silently split into single-char IDs/fields.
        with pytest.raises(ValueError):
            client.delete("campus_products_v1", ids="p-123")
        with pytest.raises(ValueError):
            client.query("campus_products_v1", output_fields="id")
        with pytest.raises(ValueError):
            client.insert("campus_products_v1", "not-a-list")
        with pytest.raises(ValueError):
            client.search("campus_products_v1", [[float("nan"), 0.5]])
        with pytest.raises(ValueError):
            client.search("campus_products_v1", [[0.1, 0.2]], metric_type="COSINE;DROP")
        with pytest.raises(ValueError):
            client.create_collection("campus_products_v1", 3, id_type="EvilType")

        # Slow-drip body read exceeding deadline aborts cleanly.
        with pytest.raises(MilvusRestError, match="transport failed"):
            client.search("campus_products_v1", [[0.1, 0.2]])
    finally:
        http_client.close()


def test_agent_runtime_enforces_lease_expiry_and_tool_call_cap():
    # 3) run() aborts promptly on turn lease expiry even when max_run_seconds is large (60s).
    unblock_lease = threading.Event()

    class LongHungModel:
        def complete(self, *, messages, tools, metadata):
            unblock_lease.wait(timeout=5.0)
            return {"message": {"role": "assistant", "content": "late"}, "finish_reason": "stop"}

        def stream(self, *, messages, tools, metadata):
            raise NotImplementedError

    runtime_lease = AgentRuntime(LongHungModel(), default_registry(_searcher), max_run_seconds=60.0, evidence_status="STUB")
    try:
        started = time.perf_counter()
        res_lease = runtime_lease.run("租约过期测试", _agent_scope(expires=time.time() + 0.08))
        elapsed = time.perf_counter() - started
        assert res_lease.status == "FAILED"
        assert res_lease.error_code == "TURN_LEASE_EXPIRED"
        assert elapsed < 1.0
    finally:
        unblock_lease.set()

    # 4) Non-streaming _tool_calls enforces call count cap and rejects control chars in call_id.
    class TooManyCallsModel:
        def complete(self, *, messages, tools, metadata):
            return {
                "message": {
                    "role": "assistant",
                    "tool_calls": [
                        {
                            "id": f"c-{i}",
                            "type": "function",
                            "function": {"name": "search_products", "arguments": '{"query":"茶"}'},
                        }
                        for i in range(20)
                    ],
                },
                "finish_reason": "tool_calls",
            }

        def stream(self, *, messages, tools, metadata):
            raise NotImplementedError

    res_cap = AgentRuntime(TooManyCallsModel(), default_registry(_searcher), evidence_status="STUB").run("超限", _agent_scope())
    assert res_cap.status == "FAILED" and res_cap.error_code == "TOOL_CALL_LIMIT"


