"""Wave 5 Track 5E 回归测试：覆盖 provider_http、provider_stream 与 provider.py 兼容外观。"""
from __future__ import annotations

import concurrent.futures
import json
from pathlib import Path
import threading
from typing import Any

import httpx
import pytest

import app.provider as provider_mod
import app.provider_http as provider_http
import app.provider_stream as provider_stream
from app.config import Settings
from app.provider import (
    BoundedUtf8LineDecoder,
    ChatProvider,
    EmbeddingCircuitOpenError,
    EmbeddingProvider,
    EndpointCircuitBreaker,
    IncrementalAnswerExtractor,
    IncrementalStreamParser,
    LlmCircuitOpenError,
    MAX_EMBED_REQUEST_BYTES,
    MAX_EMBED_RESPONSE_BYTES,
    MAX_LLM_REQUEST_BYTES,
    MAX_LLM_RESPONSE_BYTES,
    MAX_STREAM_CONTENT_BYTES,
    MAX_STREAM_EVENT_BYTES,
    MAX_STREAM_LINE_BYTES,
    MAX_STREAM_RESPONSE_BYTES,
    Provider,
    RETRYABLE_HTTP_STATUSES,
    RetryBudgetPolicy,
    assert_payload_size,
    backoff_if_budget_allows,
    build_outbound_headers,
    current_traceparent,
    extract_openai_chat_delta,
    has_control_chars,
    is_circuit_failure,
    is_retryable_status,
    iter_bounded_sse_lines,
    iter_openai_chat_stream,
    open_stream_with_retry,
    parse_json_content,
    read_bounded_json,
    read_bounded_response_bytes,
    redact_secrets,
    redact_url_for_log,
    run_with_retry,
    sanitize_traceparent,
    sanitized_http_error,
    validate_outbound_url,
)


SERVICE_KEY = "wave5-provider-decomp-test-key-2026"


def _make_settings(tmp_path: Path, **overrides: Any) -> Settings:
    cfg: dict[str, Any] = {
        "api_key": SERVICE_KEY,
        "db_path": str(tmp_path / "wave5.db"),
        "llm_url": "https://llm.wave5.test/v1",
        "llm_key": "sk-wave5-secret-llm-key-0001",
        "llm_model": "wave5-chat-model",
        "embedding_url": "https://embed.wave5.test/v1",
        "embedding_key": "sk-wave5-secret-embed-key-0002",
        "embedding_model": "wave5-embed-model",
        "llm_timeout_seconds": 10,
    }
    cfg.update(overrides)
    return Settings(**cfg)


# ---------------------------------------------------------------------------
# 1. provider_http: circuit breaker concurrency & generation fencing
# ---------------------------------------------------------------------------


def test_circuit_breaker_half_open_allows_exactly_one_probe_under_32_thread_storm():
    clock = {"now": 100.0}
    breaker = EndpointCircuitBreaker(threshold=2, window_seconds=30.0, open_seconds=10.0, clock=lambda: clock["now"])

    _, g0 = breaker.acquire_ticket(lambda: LlmCircuitOpenError("open"))
    breaker.record_failure(is_probe=False, generation=g0)
    breaker.record_failure(is_probe=False, generation=g0)
    assert breaker.snapshot()["state"] == "OPEN"

    # Cooldown elapses -> 32 concurrent callers race to become HALF_OPEN probe.
    clock["now"] += 10.5
    workers = 32
    barrier = threading.Barrier(workers)

    def attempt() -> tuple[str, int | None]:
        barrier.wait(timeout=5.0)
        try:
            is_probe, gen = breaker.acquire_ticket(lambda: LlmCircuitOpenError("open"))
            return ("probe" if is_probe else "normal"), gen
        except LlmCircuitOpenError:
            return ("rejected", None)

    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
        results = list(pool.map(lambda _: attempt(), range(workers)))

    probes = [r for r in results if r[0] == "probe"]
    rejected = [r for r in results if r[0] == "rejected"]
    assert len(probes) == 1
    assert len(rejected) == workers - 1
    active_gen = probes[0][1]
    assert active_gen is not None and active_gen > g0

    # Stale generation and explicit non-probe calls cannot flip or unlock the active probe.
    breaker.record_success(is_probe=False, generation=g0)
    breaker.record_success(is_probe=False, generation=None)
    breaker.record_failure(is_probe=False, generation=g0)
    breaker.record_failure(is_probe=False, generation=None)
    breaker.release_probe(is_probe=True, generation=g0)
    breaker.release_probe(is_probe=False, generation=active_gen)
    snap = breaker.snapshot()
    assert snap["state"] == "HALF_OPEN"
    assert snap["probeInFlight"] is True

    # Active probe failure re-opens circuit on a newer generation; a second cooldown grants a fresh probe.
    breaker.record_failure(is_probe=True, generation=active_gen)
    assert breaker.snapshot()["state"] == "OPEN"
    clock["now"] += 10.5
    is_probe2, gen2 = breaker.acquire_ticket(lambda: LlmCircuitOpenError("open"))
    assert is_probe2 is True and gen2 > active_gen

    # Stale probe #1 success arriving during probe #2 is ignored!
    breaker.record_success(is_probe=True, generation=active_gen)
    assert breaker.snapshot()["state"] == "HALF_OPEN"
    assert breaker.snapshot()["probeInFlight"] is True

    # Real probe #2 succeeds -> closes circuit.
    breaker.record_success(is_probe=True, generation=gen2)
    assert breaker.snapshot()["state"] == "CLOSED"


def test_http_error_classification_4xx_vs_429_vs_5xx_and_transport():
    req = httpx.Request("POST", "https://upstream.test/v1")

    for code in (400, 401, 403, 404, 422):
        err = httpx.HTTPStatusError("client err", request=req, response=httpx.Response(code, request=req))
        assert is_retryable_status(code) is False
        assert is_circuit_failure(err) is False

    err_429 = httpx.HTTPStatusError("rate limited", request=req, response=httpx.Response(429, request=req))
    assert is_retryable_status(429) is False
    assert is_circuit_failure(err_429) is True

    err_500 = httpx.HTTPStatusError("internal", request=req, response=httpx.Response(500, request=req))
    assert is_retryable_status(500) is False
    assert is_circuit_failure(err_500) is True

    for code in (502, 503, 504):
        err = httpx.HTTPStatusError("transient", request=req, response=httpx.Response(code, request=req))
        assert is_retryable_status(code) is True
        assert is_circuit_failure(err) is True

    assert is_circuit_failure(httpx.ReadTimeout("timeout")) is True
    assert is_circuit_failure(httpx.ConnectError("connect")) is True
    assert is_circuit_failure(TimeoutError("os timeout")) is True
    assert is_circuit_failure(ValueError("bad json")) is False
    assert is_retryable_status(True) is False
    assert is_retryable_status("503") is False


# ---------------------------------------------------------------------------
# 2. provider_http: deadline budget capping, bounded reader, URL & redaction
# ---------------------------------------------------------------------------


def test_retry_budget_policy_never_sleeps_past_deadline():
    clock = {"now": 500.0}
    sleeps: list[float] = []

    def fake_sleep(seconds: float) -> None:
        sleeps.append(seconds)
        clock["now"] += seconds

    policy = RetryBudgetPolicy(max_retries=4, base_delay=0.25, max_delay=1.0)
    deadline = 500.60  # Only enough room for attempt 0 (0.25s), NOT attempt 1 (0.50s)!

    assert policy.wait_if_budget_allows(0, deadline, clock=lambda: clock["now"], sleeper=fake_sleep) is True
    assert sleeps == [pytest.approx(0.25)]
    assert clock["now"] == pytest.approx(500.25)

    # Remaining is 0.35s, next backoff is 0.50s -> MUST NOT sleep at all!
    assert policy.wait_if_budget_allows(1, deadline, clock=lambda: clock["now"], sleeper=fake_sleep) is False
    assert len(sleeps) == 1
    assert clock["now"] == pytest.approx(500.25)

    # Sleep jitter consuming all remaining budget aborts post-sleep without retrying.
    clock2 = {"now": 10.0}

    def slow_sleep(seconds: float) -> None:
        clock2["now"] += seconds + 0.30

    assert backoff_if_budget_allows(0, 2, 10.50, base_delay=0.20, clock=lambda: clock2["now"], sleeper=slow_sleep) is False

    # Preflight already-expired deadline in run_with_retry never calls fn or on_attempt.
    attempted = {"n": 0}
    with pytest.raises(httpx.ReadTimeout):
        run_with_retry(
            lambda rem: attempted.__setitem__("n", attempted["n"] + 1),
            deadline=10.0,
            max_retries=2,
            base_delay=0.05,
            max_delay=0.2,
            operation="llm",
            clock=lambda: 10.01,
            on_attempt=lambda: attempted.__setitem__("n", attempted["n"] + 10),
        )
    assert attempted["n"] == 0


def test_bounded_response_reader_enforces_size_encoding_and_deadline():
    class ChunkedResp:
        def __init__(self, chunks: list[bytes], headers: dict[str, str] | None = None):
            self._chunks = chunks
            self.headers = headers or {}
            self.chunks_consumed = 0

        def iter_bytes(self, chunk_size: int = 65536):
            for c in self._chunks:
                self.chunks_consumed += 1
                yield c

    # Valid bounded payload succeeds.
    ok_resp = ChunkedResp([b'{"ok":', b"true}"], headers={"content-length": "11"})
    assert read_bounded_response_bytes(ok_resp, max_bytes=16) == b'{"ok":true}'

    # Compressed response rejected immediately.
    gzip_resp = ChunkedResp([b"abc"], headers={"content-encoding": "gzip"})
    with pytest.raises(ValueError, match="编码"):
        read_bounded_response_bytes(gzip_resp, max_bytes=1024)
    assert gzip_resp.chunks_consumed == 0

    # Oversized Content-Length rejected before reading a single byte.
    cl_resp = ChunkedResp([b"a" * 10], headers={"content-length": "999999"})
    with pytest.raises(ValueError, match="容量限制"):
        read_bounded_response_bytes(cl_resp, max_bytes=128)
    assert cl_resp.chunks_consumed == 0

    # Streaming body exceeding max_bytes stops immediately without consuming tail chunks.
    stream_resp = ChunkedResp([b"a" * 50, b"b" * 50, b"c" * 50, b"d" * 50])
    with pytest.raises(ValueError, match="容量限制"):
        read_bounded_response_bytes(stream_resp, max_bytes=80)
    assert stream_resp.chunks_consumed == 2

    # Deadline expiry mid-read aborts cleanly.
    ticks = iter([1.0, 2.5])
    slow_resp = ChunkedResp([b"a" * 10, b"b" * 10])
    with pytest.raises(httpx.ReadTimeout):
        read_bounded_response_bytes(slow_resp, max_bytes=100, deadline=2.0, clock=lambda: next(ticks))

    # read_bounded_json works end-to-end with MockTransport.
    with httpx.Client(transport=httpx.MockTransport(lambda req: httpx.Response(200, json={"k": 1}))) as client:
        assert read_bounded_json(client, "POST", "https://api.test/v1", limit=128) == {"k": 1}


def test_outbound_url_hygiene_and_comprehensive_secret_redaction():
    assert validate_outbound_url("https://api.example.com/v1/", "/chat/completions") == "https://api.example.com/v1/chat/completions"
    assert validate_outbound_url("http://127.0.0.1:8080/v1", "/embeddings") == "http://127.0.0.1:8080/v1/embeddings"
    assert validate_outbound_url("http://internal-llm:8000", "/v1/chat", trusted_http_hosts=("internal-llm",)) == "http://internal-llm:8000/v1/chat"

    for bad_base, bad_path in (
        ("", "/v1"),
        ("http://8.8.8.8/v1", "/embeddings"),
        ("https://user:pass@api.example.com/v1", "/embeddings"),
        ("https://api.example.com/v1?api_key=leak", "/embeddings"),
        ("https://api.example.com/v1", "/../admin"),
        ("https://api.example.com/v1", "/chat?token=1"),
        ("https://api.example.com/v1", "/chat\r\nX-Injected: 1"),
        ("https://api.example.com/v1", "@evil.test/steal"),
    ):
        with pytest.raises(ValueError):
            validate_outbound_url(bad_base, bad_path)

    raw_log = (
        "Failed calling https://alice:s3cr3tPass@llm.vendor.test/v1/chat?api_key=queryKey999&token=tok_abc&q=tea "
        "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig "
        "key=sk-proj-UltraSecretKey_123456- nvapi-HiddenNvidiaKey987654 custom=MY_RAW_CUSTOM_TOKEN"
    )
    scrubbed = redact_secrets(raw_log, extra_secrets=["MY_RAW_CUSTOM_TOKEN"])
    for forbidden in (
        "s3cr3tPass",
        "queryKey999",
        "tok_abc",
        "eyJhbGciOiJIUzI1NiJ9.payload.sig",
        "sk-proj-UltraSecretKey_123456-",
        "nvapi-HiddenNvidiaKey987654",
        "MY_RAW_CUSTOM_TOKEN",
    ):
        assert forbidden not in scrubbed
    assert "q=tea" in scrubbed
    assert redact_url_for_log("https://user:pw@llm.vendor.test/v1/chat?token=abc#frag") == "https://llm.vendor.test"

    req = httpx.Request("POST", "https://llm.vendor.test/v1?api_key=sk-secret999", headers={"Authorization": "Bearer sk-secret999"})
    resp = httpx.Response(502, text="raw-prompt-and-stacktrace-secret", request=req)
    safe = sanitized_http_error(httpx.HTTPStatusError("boom sk-secret999", request=req, response=resp), "llm")
    assert isinstance(safe, httpx.HTTPStatusError)
    assert safe.response.status_code == 502
    assert "sk-secret999" not in str(safe)
    assert "raw-prompt-and-stacktrace-secret" not in safe.response.text
    assert "llm.vendor.test" not in str(safe.request.url)


# ---------------------------------------------------------------------------
# 3. provider_stream: UTF-8 chunk splitting, CRLF/CR/LF, bounds, NDJSON, [DONE]
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("chunk_size", [1, 2, 3, 5, 7])
def test_bounded_utf8_line_decoder_handles_arbitrary_multibyte_cjk_and_emoji_splits(chunk_size: int):
    # Includes UTF-8 BOM, 3-byte CJK chars, 4-byte emoji, and mixed \r\n, \r, \n line endings.
    text = (
        "\ufeff"
        "data: {\"choices\":[{\"delta\":{\"content\":\"无糖乌龙茶与护眼台灯🎓🚀\"}}]}\r\n"
        "\r\n"
        "data: {\"choices\":[{\"delta\":{\"content\":\"学一食堂自提码\"},\"finish_reason\":\"stop\"}]}\r"
        "data: [DONE]\n"
        "trailing-no-newline-中文"
    )
    raw = text.encode("utf-8")
    decoder = BoundedUtf8LineDecoder(max_line_bytes=4096, max_total_bytes=16_384, errors="strict")
    lines: list[str] = []
    for i in range(0, len(raw), chunk_size):
        lines.extend(decoder.feed(raw[i : i + chunk_size]))
    lines.extend(decoder.finish())

    assert lines == [
        'data: {"choices":[{"delta":{"content":"无糖乌龙茶与护眼台灯🎓🚀"}}]}',
        "",
        'data: {"choices":[{"delta":{"content":"学一食堂自提码"},"finish_reason":"stop"}]}',
        "data: [DONE]",
        "trailing-no-newline-中文",
    ]
    assert all("\ufffd" not in line for line in lines)


def test_line_decoder_crlf_split_across_chunks_and_exact_limits():
    # Split \r and \n across separate chunks must produce ONE line ending, not two; \r\r produces an empty line.
    decoder = BoundedUtf8LineDecoder(max_line_bytes=16, max_total_bytes=128)
    out = []
    for part in (b"alpha\r", b"\nbeta\r", b"\rgamma\r\n", b"\r\ndelta"):
        out.extend(decoder.feed(part))
    out.extend(decoder.finish())
    assert out == ["alpha", "beta", "", "gamma", "", "delta"]

    # Exact max_line_bytes succeeds; max_line_bytes + 1 fails immediately without buffering.
    exact = BoundedUtf8LineDecoder(max_line_bytes=8, max_total_bytes=64)
    assert exact.feed(b"12345678\r\n") == ["12345678"]

    over_line = BoundedUtf8LineDecoder(max_line_bytes=8, max_total_bytes=1024)
    assert over_line.feed(b"1234") == []
    with pytest.raises(ValueError, match="流式行超限"):
        over_line.feed(b"56789")

    # Hostile megabyte newline-less stream aborts immediately on chunk 5.
    hostile = BoundedUtf8LineDecoder(max_line_bytes=65_536, max_total_bytes=10 * 1024 * 1024)
    chunks_fed = 0
    with pytest.raises(ValueError, match="流式行超限"):
        for _ in range(500):
            chunks_fed += 1
            hostile.feed(b"Z" * 16_384)
    assert chunks_fed == 5

    # Total stream limit enforced across many valid short lines.
    bounded_total = BoundedUtf8LineDecoder(max_line_bytes=64, max_total_bytes=25)
    assert bounded_total.feed(b"123456789\n") == ["123456789"]
    assert bounded_total.feed(b"123456789\n") == ["123456789"]
    with pytest.raises(ValueError, match="容量限制"):
        bounded_total.feed(b"123456789\n")


def test_incremental_stream_parser_sse_ndjson_event_limits_and_done_termination():
    # 1) Multi-line SSE with comments, event metadata, CJK 2-byte chunks, and clean [DONE] stop.
    sse_wire = (
        ": keep-alive comment\r\n"
        "event: message\r\n"
        "id: ev-42\r\n"
        "retry: 1500\r\n"
        "data: 第一行\r\n"
        "data: 第二行\r\n"
        "\r\n"
        "data: {\"choices\":[{\"delta\":{\"content\":\"你好\"}}]}\r\n"
        "data: [DONE]\r\n"
        "data: {\"should\":\"never-be-emitted\"}\r\n\r\n"
    ).encode("utf-8")
    parser = IncrementalStreamParser(mode="auto", max_line_bytes=1024, max_event_bytes=4096, max_total_bytes=16_384)
    events = []
    for i in range(0, len(sse_wire), 2):
        events.extend(parser.feed_bytes(sse_wire[i : i + 2]))
    events.extend(parser.finish())

    assert parser.done is True
    assert len(events) == 3
    assert events[0].event == "message"
    assert events[0].event_id == "ev-42"
    assert events[0].retry_ms == 1500
    assert events[0].data == "第一行\n第二行"
    assert events[1].data == '{"choices":[{"delta":{"content":"你好"}}]}'
    assert events[2].data == "[DONE]"

    # 2) Single-event byte limit blocks multi-line SSE amplification OOM.
    event_cap_parser = IncrementalStreamParser(mode="sse", max_line_bytes=128, max_event_bytes=60, max_total_bytes=4096)
    event_cap_parser.feed_bytes(b"data: " + b"a" * 35 + b"\n")
    with pytest.raises(ValueError, match="流式事件超限"):
        event_cap_parser.feed_bytes(b"data: " + b"b" * 35 + b"\n")

    # 3) NDJSON streaming mode with 1-byte Chinese splits.
    ndjson_wire = (
        '{"choices":[{"delta":{"content":"校园"}}]}\n'
        '{"choices":[{"delta":{"content":"导购"},"finish_reason":"stop"}]}\r\n'
        '{"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":8,"total_tokens":20}}\n'
        "[DONE]\n"
        '{"choices":[{"delta":{"content":"ignored"}}]}\n'
    ).encode("utf-8")
    nd_parser = IncrementalStreamParser(mode="ndjson", max_line_bytes=1024, max_event_bytes=2048, max_total_bytes=8192)
    nd_events = []
    for i in range(len(ndjson_wire)):
        nd_events.extend(nd_parser.feed_bytes(ndjson_wire[i : i + 1]))
    nd_events.extend(nd_parser.finish())
    assert [e.format for e in nd_events] == ["ndjson", "ndjson", "ndjson", "ndjson"]
    deltas = [extract_openai_chat_delta(e.data) for e in nd_events]
    assert "".join(d.content for d in deltas) == "校园导购"
    assert deltas[2].usage == {"prompt_tokens": 12, "completion_tokens": 8, "total_tokens": 20}
    assert deltas[3].done is True


def test_delta_extraction_malformed_json_resilience_and_stream_usage_capture():
    # Strict mode rejects malformed JSON, non-object JSON, and non-string content.
    with pytest.raises(ValueError, match="流式数据无效"):
        extract_openai_chat_delta("{broken-json", strict=True)
    with pytest.raises(ValueError, match="流式数据无效"):
        extract_openai_chat_delta("[1,2,3]", strict=True)
    with pytest.raises(ValueError, match="流式内容无效"):
        extract_openai_chat_delta('{"choices":[{"delta":{"content":123}}]}', strict=True)

    # Resilient mode tolerates malformed payloads cleanly without raising.
    resilient = extract_openai_chat_delta("{broken-json", strict=False)
    assert resilient.content == "" and resilient.done is False and resilient.finish_reason is None
    assert extract_openai_chat_delta("[1,2,3]", strict=False).content == ""
    assert extract_openai_chat_delta('{"choices":[{"delta":{"content":123}}]}', strict=False).content == ""

    # End-to-end iter_openai_chat_stream with 1-byte chunked Chinese SSE + usage chunk.
    sse = (
        'data: {"choices":[{"delta":{"content":"{\\"answer\\":\\"无糖"}}]}\r\n\r\n'
        'data: {"choices":[{"delta":{"content":"乌龙茶\\"}"},"finish_reason":"stop"}]}\r'
        'data: {"choices":[],"usage":{"prompt_tokens":15,"completion_tokens":6,"total_tokens":21}}\n'
        "data: [DONE]\n"
    ).encode("utf-8")

    class OneByteResp:
        def iter_bytes(self):
            for i in range(len(sse)):
                yield sse[i : i + 1]

    usage_sink: dict[str, Any] = {}
    parts = list(
        iter_openai_chat_stream(
            OneByteResp(),
            deadline=9999.0,
            clock=lambda: 1.0,
            timeout_error=lambda: httpx.ReadTimeout("timeout"),
            usage_sink=usage_sink,
        )
    )
    assert "".join(parts) == '{"answer":"无糖乌龙茶"}'
    assert usage_sink == {"prompt_tokens": 15, "completion_tokens": 6, "total_tokens": 21}


# ---------------------------------------------------------------------------
# 4. provider.py backward compatibility, monkeypatching & decomposition size
# ---------------------------------------------------------------------------


def test_provider_facade_reexports_all_legacy_and_caller_symbols_and_stays_compact():
    # Verify exact facade line budget (<= 580 lines).
    provider_file = Path(provider_mod.__file__)
    line_count = len(provider_file.read_text(encoding="utf-8").splitlines())
    assert line_count <= 580, f"provider.py facade exceeded 580 lines: {line_count}"

    # Verify every symbol imported by agent_provider, milvus_rest, engine, runtime_bridge, retrieval, and tests.
    expected_from_http = {
        "EmbeddingCircuitOpenError": provider_http.EmbeddingCircuitOpenError,
        "LlmCircuitOpenError": provider_http.LlmCircuitOpenError,
        "EndpointCircuitBreaker": provider_http.EndpointCircuitBreaker,
        "RetryBudgetPolicy": provider_http.RetryBudgetPolicy,
        "RETRYABLE_HTTP_STATUSES": provider_http.RETRYABLE_HTTP_STATUSES,
        "MAX_EMBED_REQUEST_BYTES": provider_http.MAX_EMBED_REQUEST_BYTES,
        "MAX_LLM_REQUEST_BYTES": provider_http.MAX_LLM_REQUEST_BYTES,
        "MAX_LLM_RESPONSE_BYTES": provider_http.MAX_LLM_RESPONSE_BYTES,
        "MAX_EMBED_RESPONSE_BYTES": provider_http.MAX_EMBED_RESPONSE_BYTES,
        "_CONTENT_LENGTH_RE": provider_http._CONTENT_LENGTH_RE,
        "has_control_chars": provider_http.has_control_chars,
        "sanitize_traceparent": provider_http.sanitize_traceparent,
        "current_traceparent": provider_http.current_traceparent,
        "build_outbound_headers": provider_http.build_outbound_headers,
        "validate_outbound_url": provider_http.validate_outbound_url,
        "assert_payload_size": provider_http.assert_payload_size,
        "sanitized_http_error": provider_http.sanitized_http_error,
        "_is_circuit_failure": provider_http._is_circuit_failure,
        "redact_secrets": provider_http.redact_secrets,
    }
    for name, target in expected_from_http.items():
        assert getattr(provider_mod, name) is target

    expected_from_stream = {
        "MAX_STREAM_LINE_BYTES": provider_stream.MAX_STREAM_LINE_BYTES,
        "MAX_STREAM_EVENT_BYTES": provider_stream.MAX_STREAM_EVENT_BYTES,
        "MAX_STREAM_RESPONSE_BYTES": provider_stream.MAX_STREAM_RESPONSE_BYTES,
        "MAX_STREAM_CONTENT_BYTES": provider_stream.MAX_STREAM_CONTENT_BYTES,
        "BoundedUtf8LineDecoder": provider_stream.BoundedUtf8LineDecoder,
        "IncrementalStreamParser": provider_stream.IncrementalStreamParser,
        "IncrementalAnswerExtractor": provider_stream.IncrementalAnswerExtractor,
        "iter_bounded_sse_lines": provider_stream.iter_bounded_sse_lines,
        "iter_openai_chat_stream": provider_stream.iter_openai_chat_stream,
        "extract_openai_chat_delta": provider_stream.extract_openai_chat_delta,
        "parse_json_content": provider_stream.parse_json_content,
        "_contains_surrogate": provider_stream._contains_surrogate,
    }
    for name, target in expected_from_stream.items():
        assert getattr(provider_mod, name) is target

    # Facade classes remain intact.
    assert Provider is provider_mod.Provider
    assert ChatProvider is provider_mod.ChatProvider
    assert EmbeddingProvider is provider_mod.EmbeddingProvider
    assert parse_json_content('{"answer":"ok"}') == {"answer": "ok"}


def test_provider_stream_complete_end_to_end_with_1byte_chinese_chunks_and_monkeypatch(tmp_path: Path, monkeypatch):
    sse_payload = (
        'data: {"choices":[{"delta":{"content":"{\\"answer\\":\\"推荐无糖乌龙茶与护眼台灯\\""}}]}\r\n'
        'data: {"choices":[{"delta":{"content":",\\"recommendations\\":[]}"},"finish_reason":"stop"}]}\r'
        "data: [DONE]\n"
    ).encode("utf-8")

    class OneByteSyncStream(httpx.SyncByteStream):
        def __iter__(self):
            for i in range(len(sse_payload)):
                yield sse_payload[i : i + 1]

    original = httpx.Client
    monkeypatch.setattr(
        "app.provider.httpx.Client",
        lambda **kwargs: original(
            transport=httpx.MockTransport(lambda req: httpx.Response(200, stream=OneByteSyncStream())),
            **kwargs,
        ),
    )

    provider = Provider(_make_settings(tmp_path))
    try:
        raw_json = "".join(provider.stream_complete("system", {"question": "买茶和台灯"}))
        parsed = provider.parse_json_content(raw_json)
        assert parsed == {"answer": "推荐无糖乌龙茶与护眼台灯", "recommendations": []}
        assert provider.circuit_breaker_snapshot()["llm"]["state"] == "CLOSED"

        # Also verify open_stream_with_retry pre-body 503 recovery vs mid-stream non-retry directly.
        calls = {"n": 0}

        def flaky_handler(request: httpx.Request) -> httpx.Response:
            calls["n"] += 1
            if calls["n"] == 1:
                return httpx.Response(503, text="secret-503")
            return httpx.Response(200, stream=OneByteSyncStream())

        monkeypatch.setattr(
            "app.provider.httpx.Client",
            lambda **kwargs: original(transport=httpx.MockTransport(flaky_handler), **kwargs),
        )
        with open_stream_with_retry(
            lambda rem: provider._core._http_client("llm", read_timeout=rem),
            method="POST",
            url="https://llm.wave5.test/v1/chat/completions",
            headers=build_outbound_headers("sk-wave5-token"),
            json_body={"model": "m"},
            deadline=9999.0,
            max_retries=1,
            base_delay=0.001,
            max_delay=0.01,
            max_response_bytes=MAX_STREAM_RESPONSE_BYTES,
            operation="llm",
            clock=lambda: 1.0,
            sleeper=lambda _: None,
        ) as resp:
            collected = "".join(
                iter_openai_chat_stream(
                    resp,
                    deadline=9999.0,
                    clock=lambda: 1.0,
                    timeout_error=lambda: httpx.ReadTimeout("timeout"),
                )
            )
        assert calls["n"] == 2
        assert json.loads(collected)["answer"] == "推荐无糖乌龙茶与护眼台灯"
    finally:
        provider.close()
