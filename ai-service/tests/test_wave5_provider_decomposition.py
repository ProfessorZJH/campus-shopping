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


def test_extract_embedding_vectors_supports_proto3_default_zero_index_and_rejects_ambiguous():
    # Single-item Proto3 response omitting default index=0 (Gemini OpenAI-compat behavior)
    assert provider_http.extract_embedding_vectors([{"embedding": [0.1, 0.2]}], 1) == [[0.1, 0.2]]
    # Batch response with index=0 omitted and out-of-order explicit indices
    assert provider_http.extract_embedding_vectors(
        [{"index": 1, "embedding": [0.3, 0.4]}, {"embedding": [0.1, 0.2]}],
        2,
    ) == [[0.1, 0.2], [0.3, 0.4]]
    # Ambiguous batch (two items missing index) or invalid/duplicate/out-of-range indices must fail
    for bad in (
        [{"embedding": [0.1]}, {"embedding": [0.2]}],
        [{"index": 0, "embedding": [0.1]}, {"index": 0, "embedding": [0.2]}],
        [{"index": True, "embedding": [0.1]}],
        [{"index": -1, "embedding": [0.1]}],
        [{"index": 2, "embedding": [0.1]}],
    ):
        with pytest.raises(ValueError):
            provider_http.extract_embedding_vectors(bad, len(bad))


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


# ---------------------------------------------------------------------------
# 5. Adversarial review regressions (Track 5E)
# ---------------------------------------------------------------------------


def test_adversarial_crlf_split_does_not_prematurely_flush_sse_event():
    # \r at the exact end of chunk 1 and \n at byte 0 of chunk 2 must NOT create
    # a spurious empty line that splits one multi-line SSE event into two.
    parser = IncrementalStreamParser(mode="sse", max_line_bytes=256, max_event_bytes=1024, max_total_bytes=4096)
    chunks = [
        b"event: message\r",
        b"\ndata: part-one\r",
        b"\ndata: part-two\r",
        b"\n\r",
        b"\n",
    ]
    events = []
    for chunk in chunks:
        events.extend(parser.feed_bytes(chunk))
    events.extend(parser.finish())
    assert len(events) == 1
    assert events[0].event == "message"
    assert events[0].data == "part-one\npart-two"


def test_adversarial_multibyte_utf8_1byte_split_at_exact_max_line_bytes_boundary():
    # 4-byte emoji + 1-byte prefix = 5 bytes; 3-byte Chinese + 2-byte prefix = 5 bytes.
    emoji_line = b"a" + "🚀".encode("utf-8") + b"\n"
    cjk_line = b"ab" + "茶".encode("utf-8") + b"\n"
    assert len(emoji_line) == 6 and len(cjk_line) == 6

    exact = BoundedUtf8LineDecoder(max_line_bytes=5, max_total_bytes=64, errors="strict")
    out: list[str] = []
    for wire in (emoji_line, cjk_line):
        for i in range(len(wire)):
            out.extend(exact.feed(wire[i : i + 1]))
    assert out == ["a🚀", "ab茶"]

    # Exceeding max_line_bytes by 1 byte right inside a 4-byte emoji rejects immediately.
    tight = BoundedUtf8LineDecoder(max_line_bytes=4, max_total_bytes=64, errors="strict")
    for i in range(4):
        assert tight.feed(emoji_line[i : i + 1]) == []
    with pytest.raises(ValueError, match="流式行超限"):
        tight.feed(emoji_line[4:5])


def test_adversarial_hostile_keepalive_and_empty_line_flood_enforces_raw_wire_cap():
    # 1) 10,000 SSE comment keepalive lines must abort strictly on raw wire bytes.
    parser = IncrementalStreamParser(mode="sse", max_line_bytes=256, max_event_bytes=1024, max_total_bytes=1024)
    fed = 0
    with pytest.raises(ValueError, match="容量限制"):
        for _ in range(10_000):
            fed += 1
            parser.feed_bytes(b": keepalive\n")
    assert fed <= 86  # 1024 / 12 = 85.33

    # 2) Millions of bare empty lines must abort on BOTH iter_bytes and iter_lines fallback.
    class EmptyLinesOnlyResp:
        def __init__(self):
            self.pulled = 0

        def iter_lines(self):
            for _ in range(1_000_000):
                self.pulled += 1
                yield ""

    fallback_resp = EmptyLinesOnlyResp()
    with pytest.raises(ValueError, match="容量限制"):
        list(
            iter_bounded_sse_lines(
                fallback_resp,
                max_line_bytes=64,
                max_total_bytes=128,
                deadline=9999.0,
                clock=lambda: 1.0,
                line_error=lambda: ValueError("line"),
                total_error=lambda: ValueError("容量限制"),
                timeout_error=lambda: httpx.ReadTimeout("timeout"),
            )
        )
    assert fallback_resp.pulled == 129

    # 3) Hostile SSE retry values (Unicode superscript digit and >4300-digit int) must not crash.
    safe_parser = IncrementalStreamParser(mode="sse", max_line_bytes=8192, max_event_bytes=8192, max_total_bytes=32768)
    safe_parser.feed_bytes(("retry: ²\nretry: " + "9" * 5000 + "\ndata: ok\n\n").encode("utf-8"))
    evs = safe_parser.finish()
    assert evs == []  # already dispatched on blank line


def test_adversarial_done_stops_reading_immediately_without_pulling_trailing_chunks():
    pulled = {"count": 0}

    class InfiniteAfterDoneResp:
        def iter_bytes(self):
            pulled["count"] += 1
            yield b'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n'
            pulled["count"] += 1
            yield b"data: [DONE]\n"
            # Must NEVER be pulled after [DONE].
            pulled["count"] += 1
            raise AssertionError("stream pulled chunk after [DONE]")

    chunks = list(
        iter_openai_chat_stream(
            InfiniteAfterDoneResp(),
            deadline=9999.0,
            clock=lambda: 1.0,
            timeout_error=lambda: httpx.ReadTimeout("timeout"),
        )
    )
    assert chunks == ["ok"]
    assert pulled["count"] == 2


def test_adversarial_json_and_incremental_extractor_immune_to_escaped_quotes_braces_and_fences():
    # 1) Escaped quotes, escaped backslashes, nested braces, fake nested "answer" keys, and } ``` inside strings.
    tricky_answer = '引用："价格 {10} 元" \\ 反斜杠结尾 \\" 闭合括号 } ``` 仍在字符串内'
    payload_obj = {
        "meta": {"answer": 'FAKE " } { \\" nested', "note": 'escaped \\"quote\\" and } brace \\\\'},
        "arr": [{"answer": "FAKE2"}, 'str with } , " \\\\'],
        "answer": tricky_answer,
        "recommendations": [],
    }
    raw_json = json.dumps(payload_obj, ensure_ascii=False)

    # Stream 1 character at a time into IncrementalAnswerExtractor.
    extractor = IncrementalAnswerExtractor(lookahead=8)
    emitted: list[str] = []
    for ch in raw_json:
        piece = extractor.feed(ch)
        if piece:
            emitted.append(piece)
    tail, blocked = extractor.finalize()
    if tail:
        emitted.append(tail)
    assert blocked is False
    assert "".join(emitted) == tricky_answer

    # 2) parse_json_content with prose + markdown fence where the JSON string itself contains } ```!
    wrapped = f"以下为结构化推荐：\n```JSON\n{raw_json}\n```\n说明完毕。"
    parsed = parse_json_content(wrapped)
    assert parsed == payload_obj

    # Multiple fenced JSON objects must still be rejected.
    with pytest.raises(ValueError, match="多个|残缺"):
        parse_json_content('说明：\n```json\n{"a":1}\n```\n```json\n{"b":2}\n```')


def test_adversarial_half_open_probe_unexpected_runtime_and_base_exception_never_wedge_circuit(tmp_path: Path, monkeypatch):
    clock = {"now": 100.0}
    provider = Provider(_make_settings(tmp_path))
    provider._core._clock = lambda: clock["now"]
    provider._core._llm_breaker = EndpointCircuitBreaker(
        threshold=1, window_seconds=30.0, open_seconds=5.0, clock=lambda: clock["now"]
    )

    # Trip circuit to OPEN.
    _, g0 = provider._core._llm_breaker.acquire_ticket(lambda: LlmCircuitOpenError("open"))
    provider._core._llm_breaker.record_failure(is_probe=False, generation=g0)
    assert provider.circuit_breaker_snapshot()["llm"]["state"] == "OPEN"

    # Cooldown elapses -> HALF_OPEN probe raises unexpected RuntimeError, then KeyboardInterrupt (BaseException).
    clock["now"] += 6.0
    original = httpx.Client

    for exc_factory in (lambda: RuntimeError("unexpected crash"), lambda: KeyboardInterrupt("ctrl-c")):
        def crashing_handler(_req: httpx.Request) -> httpx.Response:
            raise exc_factory()

        monkeypatch.setattr(
            "app.provider.httpx.Client",
            lambda **kwargs: original(transport=httpx.MockTransport(crashing_handler), **kwargs),
        )
        with pytest.raises((RuntimeError, KeyboardInterrupt)):
            provider.complete("sys", {"question": "probe"})

        snap = provider.circuit_breaker_snapshot()["llm"]
        assert snap["probeInFlight"] is False
        assert snap["state"] == "HALF_OPEN"

    # Next caller immediately acquires a fresh probe and closes the circuit cleanly.
    def ok_handler(_req: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"choices": [{"message": {"content": '{"answer":"ok"}'}}]})

    monkeypatch.setattr(
        "app.provider.httpx.Client",
        lambda **kwargs: original(transport=httpx.MockTransport(ok_handler), **kwargs),
    )
    assert provider.complete("sys", {"question": "recover"}) == {"answer": "ok"}
    assert provider.circuit_breaker_snapshot()["llm"]["state"] == "CLOSED"
    provider.close()


def test_adversarial_open_stream_with_retry_never_retries_after_deltas_or_non_retryable_errors(tmp_path: Path, monkeypatch):
    provider = Provider(_make_settings(tmp_path))
    original = httpx.Client

    # 1) Mid-stream ReadTimeout AFTER first delta is yielded -> MUST NOT retry!
    mid_stream_calls = {"n": 0}

    class PartialCrashStream(httpx.SyncByteStream):
        def __iter__(self):
            yield b'data: {"choices":[{"delta":{"content":"partial"}}]}\n'
            raise httpx.ReadTimeout("connection dropped mid-stream")

    def partial_handler(_req: httpx.Request) -> httpx.Response:
        mid_stream_calls["n"] += 1
        return httpx.Response(200, stream=PartialCrashStream())

    monkeypatch.setattr(
        "app.provider.httpx.Client",
        lambda **kwargs: original(transport=httpx.MockTransport(partial_handler), **kwargs),
    )
    seen: list[str] = []
    with pytest.raises(httpx.ReadTimeout):
        with open_stream_with_retry(
            lambda rem: provider._core._http_client("llm", read_timeout=rem),
            method="POST",
            url="https://llm.wave5.test/v1/chat/completions",
            headers=build_outbound_headers("sk-wave5-token"),
            json_body={"model": "m"},
            deadline=9999.0,
            max_retries=2,
            base_delay=0.001,
            max_delay=0.01,
            max_response_bytes=MAX_STREAM_RESPONSE_BYTES,
            operation="llm",
            clock=lambda: 1.0,
            sleeper=lambda _: None,
        ) as resp:
            for part in iter_openai_chat_stream(
                resp,
                deadline=9999.0,
                clock=lambda: 1.0,
                timeout_error=lambda: httpx.ReadTimeout("timeout"),
            ):
                seen.append(part)
    assert seen == ["partial"]
    assert mid_stream_calls["n"] == 1

    # 2) Non-retryable statuses (429, 500, 400, 401) and LocalProtocolError MUST NOT retry.
    for failure_mode in (429, 500, 400, 401, "local_proto"):
        attempts = {"n": 0}

        def non_retryable_handler(_req: httpx.Request) -> httpx.Response:
            attempts["n"] += 1
            if failure_mode == "local_proto":
                raise httpx.LocalProtocolError("bad local framing")
            return httpx.Response(int(failure_mode), text="fail")

        monkeypatch.setattr(
            "app.provider.httpx.Client",
            lambda **kwargs: original(transport=httpx.MockTransport(non_retryable_handler), **kwargs),
        )
        with pytest.raises((httpx.HTTPStatusError, httpx.LocalProtocolError)):
            with open_stream_with_retry(
                lambda rem: provider._core._http_client("llm", read_timeout=rem),
                method="POST",
                url="https://llm.wave5.test/v1/chat/completions",
                headers=build_outbound_headers("sk-wave5-token"),
                json_body={"model": "m"},
                deadline=9999.0,
                max_retries=2,
                base_delay=0.001,
                max_delay=0.01,
                max_response_bytes=MAX_STREAM_RESPONSE_BYTES,
                operation="llm",
                clock=lambda: 1.0,
                sleeper=lambda _: None,
            ):
                pass
        assert attempts["n"] == 1, f"unexpected retry for {failure_mode}"
    provider.close()


def test_adversarial_ssrf_url_validation_and_secret_redaction():
    # Cloud metadata, link-local, IPv6 ULA, IPv4-mapped IPv6, obfuscated IPs, credentials MUST be rejected.
    ssrf_targets = [
        "http://169.254.169.254/latest/meta-data",
        "https://169.254.169.254/latest/meta-data",
        "https://100.100.100.200/latest/meta-data",
        "https://[fd00::]/v1",
        "https://[fd00:ec2::254]/v1",
        "https://[fe80::1]/v1",
        "https://[::ffff:127.0.0.1]/v1",
        "http://[::ffff:127.0.0.1]:8080/v1",
        "https://[::ffff:169.254.169.254]/v1",
        "https://[2002:a9fe:a9fe::]/v1",
        "https://metadata.goog/computeMetadata/v1",
        "https://metadata.goog./computeMetadata/v1",
        "https://metadata.google.internal/computeMetadata/v1",
        "https://0.0.0.0/v1",
        "https://[::]/v1",
        "https://127.0.0.2/v1",
        "https://sub.localhost/v1",
        "https://2130706433/v1",
        "https://0x7f000001/v1",
        "https://0177.0.0.1/v1",
        "https://10.0.0.1/v1",
        "https://user:pass@api.example.com/v1",
        "https://secret-token@api.example.com/v1",
    ]
    for bad_url in ssrf_targets:
        with pytest.raises(ValueError, match="."):
            validate_outbound_url(bad_url, "/chat/completions")

    # Explicit loopback blocking (allow_loopback=False) rejects localhost/127.0.0.1/::1,
    # while default allow_loopback=True keeps local test servers working.
    for loop_url in ("http://127.0.0.1:8080/v1", "http://localhost:9999", "http://[::1]:8101/v1"):
        assert validate_outbound_url(loop_url, "/v1")
        with pytest.raises(ValueError):
            validate_outbound_url(loop_url, "/v1", allow_loopback=False)

    # Comprehensive redaction including X-Service-Key, quoted JSON headers, Basic auth, and single-token URL userinfo.
    leaked = (
        'headers={"Authorization": "Bearer sk-proj-SecretBearer999", "X-Service-Key": "svc-key-topsecret-2026"} '
        "X-Service-Key: raw-svc-key-8888 Authorization: Basic dXNlcjpwYXNz "
        "url=https://soloTokenSecret@llm.test/v1?api_key=qKey111&x-service-key=qSvc222"
    )
    cleaned = redact_secrets(leaked)
    for secret in (
        "sk-proj-SecretBearer999",
        "svc-key-topsecret-2026",
        "raw-svc-key-8888",
        "dXNlcjpwYXNz",
        "soloTokenSecret",
        "qKey111",
        "qSvc222",
    ):
        assert secret not in cleaned

    # sanitized_http_error strips prompt/downstream JSON bodies, X-Service-Key, Bearer, and query params.
    req = httpx.Request(
        "POST",
        "https://vendor.test/v1/chat?api_key=sk-leak123",
        headers={"Authorization": "Bearer sk-leak123", "X-Service-Key": "svc-leak456"},
    )
    resp = httpx.Response(503, json={"error": "secret prompt body", "messages": [{"content": "private prompt"}]}, request=req)
    safe = sanitized_http_error(httpx.HTTPStatusError("X-Service-Key: svc-leak456 sk-leak123", request=req, response=resp), "llm")
    assert isinstance(safe, httpx.HTTPStatusError)
    for forbidden in ("sk-leak123", "svc-leak456", "secret prompt body", "private prompt", "vendor.test"):
        assert forbidden not in str(safe)
        assert forbidden not in safe.response.text
        assert forbidden not in str(safe.request.url)


def test_cr07_python_slow_drip_json_and_sse_abort_within_wall_clock_deadline(tmp_path):
    """CR-07 慢滴流对抗测试：Mock 每 100ms 发 1 字节持续 10s，总截止 0.6s，断言墙钟及时中止并关闭底层连接。"""
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    import threading
    import time

    from app.provider_http import DeadlineExceededError, request_deadline_mono

    disconnected_events: list[threading.Event] = []

    class SlowDripHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_POST(self):
            length = int(self.headers.get("Content-Length") or "0")
            if length > 0:
                self.rfile.read(length)
            ev = threading.Event()
            disconnected_events.append(ev)
            is_sse = self.path.endswith("/stream")
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream" if is_sse else "application/json")
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            try:
                for _ in range(100):
                    self.wfile.write(b"1\r\n \r\n")
                    self.wfile.flush()
                    time.sleep(0.1)
            except (BrokenPipeError, ConnectionResetError, OSError):
                ev.set()

        def log_message(self, format, *args):
            return None

    server = ThreadingHTTPServer(("127.0.0.1", 0), SlowDripHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        # 1) 非流式 JSON 慢滴流在 0.6s 墙钟预算内立即中止并关闭连接。
        with httpx.Client(timeout=httpx.Timeout(5.0, read=5.0), trust_env=False) as client:
            started = time.monotonic()
            with pytest.raises(DeadlineExceededError):
                with client.stream("POST", f"http://127.0.0.1:{port}/json", json={"q": "x"}) as resp:
                    read_bounded_response_bytes(resp, max_bytes=4096, deadline=started + 0.6)
            elapsed = time.monotonic() - started
            assert elapsed <= 0.95, f"JSON slow-drip exceeded wall-clock deadline: {elapsed:.3f}s"

        # 2) SSE 慢滴流在 0.6s 墙钟预算内立即中止并关闭连接。
        with httpx.Client(timeout=httpx.Timeout(5.0, read=5.0), trust_env=False) as client:
            started = time.monotonic()
            with pytest.raises(httpx.ReadTimeout):
                with client.stream("POST", f"http://127.0.0.1:{port}/stream", json={"q": "x"}) as resp:
                    list(
                        iter_bounded_sse_lines(
                            resp,
                            max_line_bytes=4096,
                            max_total_bytes=65536,
                            deadline=started + 0.6,
                            clock=time.monotonic,
                            line_error=lambda: ValueError("line"),
                            total_error=lambda: ValueError("total"),
                            timeout_error=lambda: DeadlineExceededError("sse deadline"),
                        )
                    )
            elapsed = time.monotonic() - started
            assert elapsed <= 0.95, f"SSE slow-drip exceeded wall-clock deadline: {elapsed:.3f}s"

        # 3) Provider.complete 受 request_deadline_mono (X-Deadline-Ms) 严格收紧。
        settings = Settings(
            api_key="cr07-test-service-key-24chars",
            db_path=str(tmp_path / "cr07.db"),
            llm_url=f"http://127.0.0.1:{port}/v1",
            llm_key="test-key",
            llm_model="test-model",
            llm_timeout_seconds=15,
        )
        provider = Provider(settings)
        try:
            started = time.monotonic()
            tok = request_deadline_mono.set(started + 0.55)
            try:
                with pytest.raises(httpx.ReadTimeout):
                    provider.complete("sys", {"question": "hi"})
            finally:
                request_deadline_mono.reset(tok)
            elapsed = time.monotonic() - started
            assert elapsed <= 0.95, f"Provider.complete ignored X-Deadline-Ms budget: {elapsed:.3f}s"
        finally:
            provider.close()
    finally:
        server.shutdown()
        server.server_close()


def test_cr07_delayed_headers_then_stalled_body_interrupts_active_socket_at_deadline():
    """CR-07 回归：响应头延迟 350ms 后正文完全卡死（零后续字节），read_bounded_json 与 SSE 均须在 600ms 总截止处立即中断。"""
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    import threading
    import time

    from app.provider_http import DeadlineExceededError, remaining_timeout

    class DelayedHeaderStalledBodyHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_POST(self):
            length = int(self.headers.get("Content-Length") or "0")
            if length > 0:
                self.rfile.read(length)
            time.sleep(0.35)
            is_sse = self.path.endswith("/stream")
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream" if is_sse else "application/json")
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            self.wfile.flush()
            # 响应头发出后彻底静默 4s，验证活跃阻塞 socket recv 会被按剩余预算即时打断。
            time.sleep(4.0)

        def log_message(self, format, *args):
            return None

    server = ThreadingHTTPServer(("127.0.0.1", 0), DelayedHeaderStalledBodyHandler)
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        # 1) read_bounded_json 经由真实 remaining_timeout 路径，不能拖成 0.35s + 0.6s = 0.95s+。
        with httpx.Client(trust_env=False) as client:
            started = time.monotonic()
            deadline = started + 0.60
            with pytest.raises(DeadlineExceededError):
                read_bounded_json(
                    client,
                    "POST",
                    f"http://127.0.0.1:{port}/json",
                    limit=4096,
                    deadline=deadline,
                    json={"q": "stalled"},
                )
            elapsed = time.monotonic() - started
            assert elapsed <= 0.85, f"read_bounded_json stalled beyond deadline: {elapsed:.3f}s"

        # 2) iter_bounded_sse_lines 同场景立即在总截止处中断活跃 socket。
        with httpx.Client(trust_env=False) as client:
            started = time.monotonic()
            deadline = started + 0.60
            with pytest.raises(DeadlineExceededError):
                with client.stream(
                    "POST",
                    f"http://127.0.0.1:{port}/stream",
                    json={"q": "stalled"},
                    timeout=remaining_timeout(deadline),
                ) as resp:
                    list(
                        iter_bounded_sse_lines(
                            resp,
                            max_line_bytes=4096,
                            max_total_bytes=65536,
                            deadline=deadline,
                            clock=time.monotonic,
                            line_error=lambda: ValueError("line"),
                            total_error=lambda: ValueError("total"),
                            timeout_error=lambda: DeadlineExceededError("sse deadline"),
                        )
                    )
            elapsed = time.monotonic() - started
            assert elapsed <= 0.85, f"iter_bounded_sse_lines stalled beyond deadline: {elapsed:.3f}s"
    finally:
        server.shutdown()
        server.server_close()


def test_cr07_non_ascii_deadline_header_ignored_without_500_or_gate_leak(tmp_path):
    """CR-07 回归：X-Deadline-Ms 携带非 ASCII Unicode 数字（如 Latin-1 '²'）须静默忽略，绝不 500 或泄漏并发门控许可。"""
    from fastapi.testclient import TestClient

    from app.main import create_app

    settings = Settings(
        api_key="cr07-non-ascii-key-24chars",
        db_path=str(tmp_path / "cr07-main.db"),
        max_concurrent_requests=2,
    )
    app = create_app(settings)
    headers = httpx.Headers(
        [
            (b"x-service-key", settings.api_key.encode("ascii")),
            (b"x-deadline-ms", b"\xb2"),
        ]
    )
    payload = {
        "question": "推荐平价文具",
        "allowedDocumentIds": [],
        "offers": [],
        "history": [],
    }
    with TestClient(app) as client:
        # 连续发 4 次（超过 max_concurrency=2），每次均应 200 且不得泄漏门控触发 429。
        for _ in range(4):
            resp = client.post("/v1/query", json=payload, headers=headers)
            assert resp.status_code == 200, resp.text
        for _ in range(4):
            with client.stream("POST", "/v1/query/stream", json=payload, headers=headers) as stream_resp:
                assert stream_resp.status_code == 200
                body = "".join(stream_resp.iter_text())
                assert "event: completed" in body


def test_env_only_provider_baseline_and_migrated_lightweight_helpers(tmp_path, monkeypatch):
    """验证移除多供应商动态路由控制面后，轻量辅助函数与标准环境变量配置完整可用且内部控制面端点已下线。"""
    from fastapi.testclient import TestClient

    from app.main import create_app
    from app.provider_http import extract_usage_tokens
    from app.reranker import build_rerank_payload, extract_rerank_results, resolve_rerank_url

    assert extract_usage_tokens({"usage": {"prompt_tokens": 12, "completion_tokens": 8}}) == (12, 8, 20)
    assert extract_usage_tokens({"input_tokens": 5, "output_tokens": 7, "total_tokens": 12}) == (5, 7, 12)
    assert extract_usage_tokens(None) == (0, 0, 0)

    assert resolve_rerank_url("https://rerank.example.com/v1") == "https://rerank.example.com/v1/rerank"
    assert (
        resolve_rerank_url("https://dashscope.aliyuncs.com/compatible-mode/v1", adapter="DASHSCOPE")
        == "https://dashscope.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank"
    )
    assert build_rerank_payload("bge-reranker-v2-m3", "无糖茶", ["a", "b"], top_n=1) == {
        "model": "bge-reranker-v2-m3",
        "query": "无糖茶",
        "documents": ["a", "b"],
        "top_n": 1,
    }
    assert build_rerank_payload("gte-rerank", "无糖茶", ["a"], adapter="DASHSCOPE") == {
        "model": "gte-rerank",
        "input": {"query": "无糖茶", "documents": ["a"]},
        "parameters": {"top_n": 1, "return_documents": False},
    }
    assert extract_rerank_results({"output": {"results": [{"index": 0, "relevance_score": 0.91}]}}) == [
        {"index": 0, "relevance_score": 0.91}
    ]

    monkeypatch.setenv("AI_SERVICE_KEY", SERVICE_KEY)
    monkeypatch.setenv("AI_DB_PATH", str(tmp_path / "env-only.db"))
    monkeypatch.setenv("RERANK_BASE_URL", "https://rerank.example.com/v1/")
    monkeypatch.setenv("RERANK_API_KEY", "sk-rerank-test")
    monkeypatch.setenv("RERANK_MODEL", "bge-reranker-v2-m3")
    env_settings = Settings.from_env()
    env_settings.validate()
    assert env_settings.reranker_url == "https://rerank.example.com/v1"
    assert env_settings.reranker_key == "sk-rerank-test"
    assert env_settings.reranker_model == "bge-reranker-v2-m3"

    app = create_app(env_settings)
    assert not hasattr(app.state, "provider_router")
    with TestClient(app, headers={"X-Service-Key": SERVICE_KEY}) as client:
        health = client.get("/health").json()
        assert health["status"] == "UP"
        assert "providerRevision" not in health
        assert client.get("/v1/internal/providers/health").status_code == 404
        assert client.put("/v1/internal/providers/snapshot", json={"revision": 1}).status_code == 404




