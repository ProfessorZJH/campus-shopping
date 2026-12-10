"""Wave 3 Track 3G 韧性回归测试：覆盖 Provider 与 MilvusREST 熔断、重试、追踪透传与脱敏。"""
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
def test_provider_never_retry_non_retryable_client_statuses(tmp_path, monkeypatch, status_code):
    provider_calls = {"n": 0}

    def provider_handler(request: httpx.Request) -> httpx.Response:
        provider_calls["n"] += 1
        return httpx.Response(status_code, text="raw-downstream-secret-body")

    original = httpx.Client
    cfg = _make_settings(tmp_path)
    provider = Provider(cfg)
    provider._core._RETRY_DELAY_SECONDS = 0.001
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
    finally:
        provider.close()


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

    cfg = _make_settings(tmp_path)
    provider = Provider(cfg)
    t1 = obs_trace_id.set(VALID_TRACE_ID)
    t2 = obs_span_id.set(VALID_SPAN_ID)
    t3 = obs_trace_flags.set("01")
    try:
        provider.complete("sys", {"question": "trace test"})
        assert captured_headers[-1].get("traceparent") == VALID_TRACEPARENT
    finally:
        obs_trace_id.reset(t1)
        obs_span_id.reset(t2)
        obs_trace_flags.reset(t3)
        provider.close()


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


def test_4xx_client_errors_never_trip_circuit_breaker_across_provider_and_milvus(tmp_path, monkeypatch):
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
        for _ in range(5):
            with pytest.raises(httpx.HTTPStatusError):
                provider.complete("sys", {"question": "q"})
            with pytest.raises(MilvusRestError):
                milvus.search("campus_products_v1", [[0.1, 0.2]])

        assert provider.circuit_breaker_snapshot()["llm"]["state"] == "CLOSED"
        assert provider.circuit_breaker_snapshot()["llm"]["failuresInWindow"] == 0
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

