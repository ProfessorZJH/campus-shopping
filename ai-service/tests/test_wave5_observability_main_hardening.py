"""Wave 5 Track 5F: observability.py 拆分（observability_prometheus.py）与 main.py FastAPI 边界加固测试。"""
from __future__ import annotations

import asyncio
from collections import deque
import json
import logging
import math
import re
from typing import Any

from fastapi.testclient import TestClient
import pytest

from app.config import Settings
import app.main as main_mod
from app.main import RequestBodyLimit, _verify_service_key, create_app
import app.observability as obs
import app.observability_prometheus as prom_mod

KEY = "wave5-obs-main-hardening-service-key-2026"
VALID_TID = "4bf92f3577b34da6a3ce929d0e0e4736"
VALID_TP = f"00-{VALID_TID}-00f067aa0ba902b7-01"


@pytest.fixture()
def isolated_observability():
    with obs.lock:
        saved_counts = dict(obs.counts)
        saved_lat = {k: deque(v, maxlen=obs._LATENCY_WINDOW_SIZE) for k, v in obs._latency_samples.items()}
        saved_ops = set(obs._tracked_non_core_ops)
        saved_route_counts = dict(obs._route_counts)
        saved_route_lat = {k: deque(v, maxlen=obs._LATENCY_WINDOW_SIZE) for k, v in obs._route_latencies.items()}
        saved_routes = set(obs._tracked_routes)
        saved_err_reasons = dict(obs._error_reason_counts)
        saved_stages = set(obs._tracked_stage_labels)
        saved_hist_buckets = {k: dict(v) for k, v in obs._stage_hist_buckets.items()}
        saved_hist_count = dict(obs._stage_hist_count)
        saved_hist_sum = dict(obs._stage_hist_sum)
        saved_traces = deque(obs._recent_stage_traces, maxlen=obs._STAGE_TRACE_WINDOW_SIZE)

        obs.counts.clear()
        obs._latency_samples.clear()
        obs._tracked_non_core_ops.clear()
        obs._route_counts.clear()
        obs._route_latencies.clear()
        obs._tracked_routes.clear()
        obs._error_reason_counts.clear()
        obs._tracked_stage_labels.clear()
        for stage in obs._STAGE_NAMES:
            for le in obs._STAGE_HISTOGRAM_BUCKETS_MS:
                obs._stage_hist_buckets[stage][le] = 0
            obs._stage_hist_count[stage] = 0
            obs._stage_hist_sum[stage] = 0.0
        obs._recent_stage_traces.clear()
    try:
        yield
    finally:
        with obs.lock:
            obs.counts.clear()
            obs.counts.update(saved_counts)
            obs._latency_samples.clear()
            obs._latency_samples.update(saved_lat)
            obs._tracked_non_core_ops.clear()
            obs._tracked_non_core_ops.update(saved_ops)
            obs._route_counts.clear()
            obs._route_counts.update(saved_route_counts)
            obs._route_latencies.clear()
            obs._route_latencies.update(saved_route_lat)
            obs._tracked_routes.clear()
            obs._tracked_routes.update(saved_routes)
            obs._error_reason_counts.clear()
            obs._error_reason_counts.update(saved_err_reasons)
            obs._tracked_stage_labels.clear()
            obs._tracked_stage_labels.update(saved_stages)
            for stage in obs._STAGE_NAMES:
                obs._stage_hist_buckets[stage].clear()
                obs._stage_hist_buckets[stage].update(saved_hist_buckets[stage])
                obs._stage_hist_count[stage] = saved_hist_count[stage]
                obs._stage_hist_sum[stage] = saved_hist_sum[stage]
            obs._recent_stage_traces.clear()
            obs._recent_stage_traces.extend(saved_traces)


def _parse_sse(body: str) -> list[tuple[str, dict[str, Any]]]:
    rows: list[tuple[str, dict[str, Any]]] = []
    for block in body.split("\n\n"):
        lines = [line for line in block.splitlines() if line]
        if not lines:
            continue
        name = next(line[7:] for line in lines if line.startswith("event: "))
        data = json.loads(next(line[6:] for line in lines if line.startswith("data: ")))
        rows.append((name, data))
    return rows


# ---------------------------------------------------------------------------
# 1. observability_prometheus.py & observability.py Decomposition Tests
# ---------------------------------------------------------------------------


def test_prometheus_module_escaping_validation_nan_inf_negative_clamping_and_zero_cr():
    # Label escaping handles \, ", \n, \r, C0 control chars, DEL, line separators, unpaired surrogates.
    raw = 'back\\slash"quote\nline\rcarriage\x00nul\x1fctl\x7fdel\u2028ls\u2029ps\ud800sur'
    escaped = prom_mod._prom_escape(raw)
    assert "\r" not in escaped and "\n" not in escaped
    assert escaped.startswith('back\\\\slash\\"quote\\nline\\rcarriage\\x00nul\\x1fctl\\x7fdel\\u2028ls\\u2029ps')
    escaped.encode("utf-8")

    # Metric and label name validation enforces strict Prometheus 0.0.4 syntax.
    assert prom_mod.validate_metric_name("campus_ai_custom_total") == "campus_ai_custom_total"
    assert prom_mod.validate_label_name("operation_1") == "operation_1"
    for bad_metric in ("", "1starts_with_digit", "has-dash", "has space", "bad\nname", None):
        with pytest.raises(ValueError):
            prom_mod.validate_metric_name(bad_metric)
    for bad_label in ("", "__reserved__", "1bad", "bad-label", "bad\rlabel", None):
        with pytest.raises(ValueError):
            prom_mod.validate_label_name(bad_label)

    # NaN / +Inf / -Inf / negative / bool values are safely clamped to 0.
    for bad_val in (float("nan"), float("inf"), float("-inf"), -42.5, True, False, "invalid", None):
        sample_int = prom_mod.format_prometheus_sample("campus_ai_test_total", bad_val, {"op": 'a"\r\nb'}, integer=True)
        assert sample_int == 'campus_ai_test_total{op="a\\"\\r\\nb"} 0'
        sample_flt = prom_mod.format_prometheus_sample("campus_ai_test_ms", bad_val, {"op": "llm"}, precision=2)
        assert sample_flt == 'campus_ai_test_ms{op="llm"} 0.00'

    # Exposition rendering clamps poisoned raw state and preserves strict zero raw '\r' invariant.
    poisoned_hist_buckets = {
        stage: {le: (-1 if le == 1.0 else float("nan")) for le in prom_mod._STAGE_HISTOGRAM_BUCKETS_MS}
        for stage in prom_mod._STAGE_NAMES
    }
    rendered = prom_mod.render_prometheus_exposition(
        raw_counts={
            "llm.calls": -5,
            "llm.failures": float("nan"),
            "llm.duration_ms": float("inf"),
            "bad\r\nop.calls": 3,
            "embedding.cache_hits": -9,
            "retrieval.cache_misses": float("-inf"),
        },
        lat_copy={"llm": [float("nan"), -3.0, float("inf"), 12.5]},
        hist_buckets_copy=poisoned_hist_buckets,
        hist_count_copy={stage: -2 for stage in prom_mod._STAGE_NAMES},
        hist_sum_copy={stage: float("nan") for stage in prom_mod._STAGE_NAMES},
        route_counts_copy={("/v1/query", "2xx"): -4},
        route_lat_copy={"/v1/query": [float("inf"), 8.0]},
        err_reasons_copy={("llm", "Bad\r\nReason"): 2},
        gate_snapshot={"capacity": 4, "active": -1, "rejected": float("nan"), "distributed": True},
    )
    assert "\r" not in rendered
    assert rendered.endswith("\n")
    assert "nan" not in rendered.lower()
    assert " inf" not in rendered.lower()
    assert 'campus_ai_operation_calls_total{operation="llm"} 0' in rendered
    assert 'campus_ai_operation_duration_ms_total{operation="llm"} 0.00' in rendered
    assert 'campus_ai_operation_calls_total{operation="bad\\r\\nop"} 3' in rendered
    assert 'campus_ai_operation_latency_ms{operation="llm",quantile="0.5"} 12.5' in rendered
    assert "campus_ai_execution_gate_active 0" in rendered
    assert "campus_ai_execution_gate_rejected_total 0" in rendered
    assert "campus_ai_execution_gate_distributed 1" in rendered


def test_prometheus_high_cardinality_capping_and_reexports(isolated_observability):
    # High-cardinality flood collapses cleanly to "other" without starving core operations.
    for i in range(obs._MAX_TRACKED_OPERATIONS + 100):
        obs.record_latency(f"ephemeral_op_{i}", float(i + 1))
    for i in range(obs._MAX_TRACKED_ROUTES + 60):
        obs.record_route_metric(f"/dynamic_path_{i}/detail", 200, 5.0)
    for i in range(obs._MAX_TRACKED_STAGES + 30):
        obs.normalize_stage_label(f"dyn_stage_{i}")
    for i in range(obs._MAX_TRACKED_ERROR_REASONS + 80):
        obs.record_error_reason(f"dyn_err_op_{i}", f"DynError_{i}")

    obs.record_latency("llm", 42.0)
    rendered = obs.render_prometheus_metrics({"capacity": 2, "active": 0, "rejected": 0, "distributed": False})
    assert "\r" not in rendered
    assert 'campus_ai_operation_latency_ms{operation="llm",quantile="0.5"} 42.0' in rendered
    assert 'campus_ai_operation_latency_ms{operation="other",quantile="0.5"}' in rendered
    assert 'campus_ai_http_route_requests_total{route="other",status="2xx"}' in rendered

    with obs.lock:
        assert len(obs._tracked_non_core_ops) <= obs._MAX_TRACKED_OPERATIONS
        assert len(obs._tracked_routes) <= obs._MAX_TRACKED_ROUTES
        assert len(obs._tracked_stage_labels) <= obs._MAX_TRACKED_STAGES
        assert len(obs._error_reason_counts) <= obs._MAX_TRACKED_ERROR_REASONS + len(obs._CORE_OPERATIONS) + 2

    # Critical backward-compatibility re-exports on app.observability.
    for symbol in (
        "_prom_escape",
        "_sanitize_log_token",
        "safe_log_fields",
        "redact_sensitive_text",
        "normalize_route_label",
        "normalize_stage_label",
        "normalize_error_reason",
        "render_prometheus_metrics",
        "validate_metric_name",
        "validate_label_name",
        "format_structured_log",
    ):
        assert hasattr(obs, symbol), f"missing re-exported symbol {symbol}"


def test_secret_and_pii_redaction_strips_bearer_sk_service_key_query_creds_and_controls():
    sensitive = (
        "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret.sig "
        "openai=sk-proj-VerySecretKey123456 "
        "X-Service-Key: InternalSharedSecret999 "
        "https://admin:DbPass888@redis.internal:6379/0?api_key=QueryKey777&token=Tok666\r\n"
        "forged=1\x00\ud800"
    )
    redacted = prom_mod.redact_sensitive_text(sensitive)
    for leaked in (
        "eyJhbGciOiJIUzI1NiJ9",
        "sk-proj-VerySecretKey123456",
        "InternalSharedSecret999",
        "DbPass888",
        "QueryKey777",
        "Tok666",
        "\r",
        "\n",
        "\x00",
    ):
        assert leaked not in redacted
    redacted.encode("utf-8")

    # Structured JSON log formatting is single-line, valid JSON, and zero-leak.
    line = obs.format_structured_log(
        "auth_check\r\nforged",
        x_service_key="InternalSharedSecret999",
        prompt="用户真实问题不应落盘",
        detail="Bearer eyJsecret sk-live-987654321",
        status="rejected",
    )
    assert "\r" not in line and "\n" not in line
    parsed = json.loads(line)
    assert parsed["x_service_key"] == "[REDACTED]"
    assert parsed["prompt"] == "[REDACTED]"
    assert "eyJsecret" not in parsed["detail"]
    assert "sk-live-987654321" not in parsed["detail"]
    assert parsed["status"] == "rejected"


# ---------------------------------------------------------------------------
# 2. main.py FastAPI Edge Hardening Tests
# ---------------------------------------------------------------------------


def test_service_key_constant_time_verification_rejects_padding_controls_and_never_echoes(tmp_path, monkeypatch, caplog):
    # Verify hmac.compare_digest is explicitly invoked.
    calls: list[tuple[bytes, bytes]] = []
    real_compare = main_mod.hmac.compare_digest

    def spy_compare(a, b):
        calls.append((a, b))
        return real_compare(a, b)

    monkeypatch.setattr(main_mod.hmac, "compare_digest", spy_compare)
    assert _verify_service_key(KEY, KEY) is True
    assert len(calls) == 1

    # Whitespace-padded, control-char, non-ASCII, empty, or wrong keys are all rejected.
    bad_keys = [
        None,
        "",
        " " + KEY,
        KEY + " ",
        "\t" + KEY,
        KEY + "\r\n",
        KEY + "\x00",
        KEY + "é",
        "wrong-service-key",
    ]
    for bad in bad_keys:
        assert _verify_service_key(bad, KEY) is False

    app = create_app(Settings(KEY, str(tmp_path / "auth.db")))
    with TestClient(app) as client:
        with caplog.at_level(logging.DEBUG, logger="uvicorn.error"):
            for bad_hdr in ("wrong-secret-leak-probe", " " + KEY, KEY + " "):
                resp = client.get("/metrics", headers={"X-Service-Key": bad_hdr})
                assert resp.status_code == 401
                assert resp.headers.get("cache-control") == "no-store"
                assert bad_hdr.strip() not in resp.text
                assert KEY not in resp.text

            # Control char & duplicate X-Service-Key headers tested via raw ASGI (httpx rejects CRLF client-side).
            async def send_raw_auth(headers: list[tuple[bytes, bytes]]) -> int:
                statuses: list[int] = []

                async def _recv():
                    return {"type": "http.request", "body": b"", "more_body": False}

                async def _send(msg):
                    if msg["type"] == "http.response.start":
                        statuses.append(msg["status"])

                await app(
                    {
                        "type": "http",
                        "asgi": {"version": "3.0"},
                        "http_version": "1.1",
                        "method": "GET",
                        "scheme": "http",
                        "path": "/metrics",
                        "raw_path": b"/metrics",
                        "query_string": b"",
                        "headers": headers,
                        "client": ("127.0.0.1", 12345),
                        "server": ("testserver", 80),
                    },
                    _recv,
                    _send,
                )
                return statuses[0]

            assert asyncio.run(send_raw_auth([(b"x-service-key", (KEY + "\r\n").encode("ascii"))])) == 401
            assert asyncio.run(send_raw_auth([(b"x-service-key", KEY.encode("ascii")), (b"x-service-key", KEY.encode("ascii"))])) == 401
            assert asyncio.run(send_raw_auth([(b"x-service-key", (KEY + " ").encode("ascii"))])) == 401

        assert "wrong-secret-leak-probe" not in caplog.text
        assert KEY not in caplog.text


def test_request_body_limit_rejects_oversized_content_length_chunked_and_malformed_headers(tmp_path):
    # Direct ASGI test: oversized Content-Length fails fast (413) WITHOUT calling receive().
    called_receive = False

    async def ok_app(scope, receive, send):
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b"ok"})

    mw = RequestBodyLimit(ok_app, limit=1024)

    async def run_asgi(headers: list[tuple[bytes, bytes]], chunks: list[bytes] | None = None):
        nonlocal called_receive
        called_receive = False
        sent: list[dict[str, Any]] = []
        idx = 0
        payload_chunks = chunks or [b""]

        async def _recv():
            nonlocal called_receive, idx
            called_receive = True
            if idx < len(payload_chunks):
                body = payload_chunks[idx]
                idx += 1
                return {"type": "http.request", "body": body, "more_body": idx < len(payload_chunks)}
            return {"type": "http.disconnect"}

        async def _send(msg):
            sent.append(msg)

        await mw({"type": "http", "headers": headers}, _recv, _send)
        return sent

    # 1) Content-Length exceeds limit -> immediate 413 without reading body.
    sent_cl = asyncio.run(run_asgi([(b"content-length", b"9999999")]))
    assert sent_cl[0]["status"] == 413
    assert called_receive is False
    hdrs_cl = dict(sent_cl[0]["headers"])
    assert hdrs_cl[b"cache-control"] == b"no-store"

    # 2) Malformed / negative / conflicting Content-Length -> 400.
    assert asyncio.run(run_asgi([(b"content-length", b"-10")]))[0]["status"] == 400
    assert asyncio.run(run_asgi([(b"content-length", b"not-a-num")]))[0]["status"] == 400
    assert asyncio.run(run_asgi([(b"content-length", b"10"), (b"content-length", b"20")]))[0]["status"] == 400

    # 3) Chunked body exceeding limit -> 413.
    sent_chunked = asyncio.run(run_asgi([], chunks=[b"a" * 600, b"b" * 600]))
    assert sent_chunked[0]["status"] == 413

    # 4) End-to-end TestClient: oversized JSON fails with 413 + traceparent/X-Request-ID, legitimate payload succeeds.
    app = create_app(Settings(KEY, str(tmp_path / "body.db")))
    with TestClient(app, headers={"X-Service-Key": KEY}) as client:
        big = client.post(
            "/v1/query",
            content=b'{"question":"' + b"a" * 4_100_000 + b'"}',
            headers={"Content-Type": "application/json", "traceparent": VALID_TP},
        )
        assert big.status_code == 413
        assert big.headers["traceparent"].startswith(f"00-{VALID_TID}-")
        assert big.headers.get("cache-control") == "no-store"

        ok_idx = client.post(
            "/v1/index",
            json={"documentId": "doc-ok", "title": "校园饮品说明", "content": "无糖乌龙茶自提说明"},
        )
        assert ok_idx.status_code == 200
        ok_q = client.post(
            "/v1/query",
            json={"question": "无糖乌龙茶怎么自提", "allowedDocumentIds": ["doc-ok"], "offers": []},
        )
        assert ok_q.status_code == 200


def test_traceparent_and_request_id_propagation_on_json_and_sse_and_crlf_rejection(tmp_path):
    app = create_app(Settings(KEY, str(tmp_path / "trace.db")))
    with TestClient(app, headers={"X-Service-Key": KEY}) as client:
        # 1) Valid W3C traceparent propagates trace_id and mints child span_id on JSON endpoint.
        r_json = client.post(
            "/v1/query",
            json={"question": "推荐饮料", "allowedDocumentIds": [], "offers": []},
            headers={"traceparent": VALID_TP, "X-Request-ID": "req-json-trace-123456"},
        )
        assert r_json.status_code == 200
        assert r_json.headers["x-request-id"] == "req-json-trace-123456"
        tp_json = r_json.headers["traceparent"]
        assert tp_json.startswith(f"00-{VALID_TID}-") and tp_json != VALID_TP
        assert "\r" not in tp_json and "\n" not in tp_json

        # 2) Valid W3C traceparent propagates on SSE streaming endpoint with strict SSE headers.
        r_sse = client.post(
            "/v1/query/stream",
            json={"question": "推荐饮料", "allowedDocumentIds": [], "offers": []},
            headers={"traceparent": VALID_TP, "X-Request-ID": "req-sse-trace-1234567"},
        )
        assert r_sse.status_code == 200
        assert r_sse.headers["content-type"].startswith("text/event-stream")
        assert "no-store" in r_sse.headers["cache-control"]
        assert r_sse.headers["x-accel-buffering"] == "no"
        assert r_sse.headers["x-request-id"] == "req-sse-trace-1234567"
        tp_sse = r_sse.headers["traceparent"]
        assert tp_sse.startswith(f"00-{VALID_TID}-") and tp_sse != VALID_TP
        evts = _parse_sse(r_sse.text)
        assert evts[0][0] == "started" and evts[-1][0] == "completed"

        # 3) Malformed / all-zero traceparent and invalid X-Request-ID are replaced cleanly.
        r_bad = client.get(
            "/health",
            headers={
                "traceparent": "00-00000000000000000000000000000000-0000000000000000-01",
                "X-Request-ID": "short",
            },
        )
        assert r_bad.status_code == 200
        assert r_bad.headers.get("cache-control") == "no-store"
        assert re.fullmatch(r"00-[0-9a-f]{32}-[0-9a-f]{16}-01", r_bad.headers["traceparent"])
        assert not r_bad.headers["traceparent"].startswith("00-00000000000000000000000000000000-")
        assert re.fullmatch(r"[0-9a-f]{32}", r_bad.headers["x-request-id"])

    # 4) Raw ASGI CRLF header injection attempt on SSE endpoint is rejected and minted safely.
    async def send_crlf_sse():
        start_headers: list[tuple[bytes, bytes]] = []
        body_payload = json.dumps({"question": "茶", "allowedDocumentIds": [], "offers": []}).encode("utf-8")
        sent_body = False

        async def _recv():
            nonlocal sent_body
            if not sent_body:
                sent_body = True
                return {"type": "http.request", "body": body_payload, "more_body": False}
            return {"type": "http.disconnect"}

        async def _send(msg):
            if msg["type"] == "http.response.start":
                start_headers.extend(msg["headers"])

        await app(
            {
                "type": "http",
                "asgi": {"version": "3.0"},
                "http_version": "1.1",
                "method": "POST",
                "scheme": "http",
                "path": "/v1/query/stream",
                "raw_path": b"/v1/query/stream",
                "query_string": b"",
                "headers": [
                    (b"content-type", b"application/json"),
                    (b"x-service-key", KEY.encode("ascii")),
                    (b"traceparent", (VALID_TP + "\r\nX-Injected: evil").encode("ascii")),
                    (b"x-request-id", b"valid-req-12345678\r\nX-Evil: 1"),
                ],
                "client": ("127.0.0.1", 12345),
                "server": ("testserver", 80),
            },
            _recv,
            _send,
        )
        return dict(start_headers)

    raw_hdrs = asyncio.run(send_crlf_sse())
    out_tp = raw_hdrs[b"traceparent"].decode("ascii")
    out_rid = raw_hdrs[b"x-request-id"].decode("ascii")
    assert not out_tp.startswith(f"00-{VALID_TID}-")
    assert "\r" not in out_tp and "\n" not in out_tp
    assert "\r" not in out_rid and "\n" not in out_rid
    assert b"x-injected" not in raw_hdrs and b"x-evil" not in raw_hdrs


def test_sanitized_errors_422_400_500_503_and_sse_never_leak_secrets_prompts_or_tracebacks(
    tmp_path,
    monkeypatch,
    caplog,
):
    app = create_app(Settings(KEY, str(tmp_path / "errors.db")))
    secret_prompt = "PRIVATE_USER_PROMPT_9911"
    secret_tok = "sk-live-SUPERSECRET9922"
    internal_path = r"C:\internal\secret\service_module.py"

    with TestClient(app, headers={"X-Service-Key": KEY}, raise_server_exceptions=False) as client:
        # 1) 422 validation error strips raw input/prompt/secrets.
        r422 = client.post(
            "/v1/query",
            json={
                "question": f"{secret_prompt} {secret_tok}",
                "allowedDocumentIds": [],
                "offers": [],
                "unexpectedField": f"Bearer {secret_tok}",
            },
        )
        assert r422.status_code == 422
        assert r422.headers.get("cache-control") == "no-store"
        assert secret_prompt not in r422.text
        assert secret_tok not in r422.text
        details = r422.json()["detail"]
        assert details and all("input" not in item and "ctx" not in item and "url" not in item for item in details)

        # 2) 400 ValueError sanitizes leaked file paths & secrets.
        def bad_index(*args, **kwargs):
            raise ValueError(f"failed at {internal_path} with Bearer {secret_tok}")

        monkeypatch.setattr(app.state.store, "index", bad_index)
        r400 = client.post(
            "/v1/index",
            json={"documentId": "d1", "title": "t", "content": "c"},
        )
        assert r400.status_code == 400
        assert internal_path not in r400.text
        assert secret_tok not in r400.text

        # 3) 500 unhandled exception returns clean generic JSON with zero traceback/path/secret.
        def explode_diag():
            raise RuntimeError(f"Traceback (most recent call last): {internal_path} Bearer {secret_tok}")

        monkeypatch.setattr(main_mod, "diagnostics", explode_diag)
        with caplog.at_level(logging.WARNING, logger="uvicorn.error"):
            r500 = client.get("/v1/diagnostics")
        assert r500.status_code == 500
        assert r500.json() == {"detail": "服务内部错误"}
        assert r500.headers.get("cache-control") == "no-store"
        for forbidden in ("Traceback", internal_path, secret_tok, "RuntimeError"):
            assert forbidden not in r500.text
        assert secret_tok not in caplog.text and internal_path not in caplog.text

        # 4) SSE worker exception sanitizes error event, leaks zero secrets/paths, and releases gate.
        def explode_answer(*args, **kwargs):
            raise RuntimeError(f"Upstream {internal_path} {secret_prompt} Bearer {secret_tok}")

        monkeypatch.setattr(main_mod, "answer", explode_answer)
        with caplog.at_level(logging.WARNING, logger="uvicorn.error"):
            r_sse_err = client.post(
                "/v1/query/stream",
                json={"question": "测试流式异常脱敏", "allowedDocumentIds": [], "offers": []},
            )
        assert r_sse_err.status_code == 200
        evts = _parse_sse(r_sse_err.text)
        assert evts[0][0] == "started"
        assert evts[-1] == ("failed", {"errorCode": "AI_UNAVAILABLE"})
        for forbidden in ("Traceback", internal_path, secret_prompt, secret_tok, "RuntimeError"):
            assert forbidden not in r_sse_err.text
        assert secret_tok not in caplog.text and secret_prompt not in caplog.text
        assert app.state.gate.snapshot()["active"] == 0

        # 5) SSE non-serializable (NaN) result payload degrades cleanly to failed event without breaking framing.
        def nan_answer(*args, **kwargs):
            return {"answer": "ok", "score": float("nan")}

        monkeypatch.setattr(main_mod, "answer", nan_answer)
        r_sse_nan = client.post(
            "/v1/query/stream",
            json={"question": "测试NaN流式防护", "allowedDocumentIds": [], "offers": []},
        )
        assert r_sse_nan.status_code == 200
        evts_nan = _parse_sse(r_sse_nan.text)
        assert evts_nan[-1] == ("failed", {"errorCode": "AI_UNAVAILABLE"})
        assert "nan" not in r_sse_nan.text.lower()


def test_metrics_and_readiness_headers_and_lifespan_graceful_shutdown(tmp_path, caplog):
    app = create_app(Settings(KEY, str(tmp_path / "life.db")))
    closed: list[str] = []

    class FakeClient:
        def close(self):
            closed.append("products.client")

    class FakeExecutor:
        def shutdown(self, wait=True):
            closed.append(f"executor:wait={wait}")

    orig_bridge_close = app.state.runtime_bridge.close
    orig_store_close = app.state.store.close

    def failing_bridge_close():
        closed.append("runtime_bridge")
        orig_bridge_close()
        raise RuntimeError("close failure sk-live-SHUTDOWNSECRET")

    def tracked_store_close():
        closed.append("store")
        orig_store_close()

    app.state.runtime_bridge.close = failing_bridge_close
    app.state.products._client = FakeClient()
    app.state.executor = FakeExecutor()
    app.state.store.close = tracked_store_close

    with caplog.at_level(logging.WARNING, logger="uvicorn.error"):
        with TestClient(app, headers={"X-Service-Key": KEY}) as client:
            # /metrics enforces Prometheus 0.0.4 media type, no-store cache control, and zero CR.
            m = client.get("/metrics")
            assert m.status_code == 200
            assert m.headers["content-type"].startswith("text/plain; version=0.0.4")
            assert m.headers["cache-control"] == "no-store"
            assert m.headers["x-content-type-options"] == "nosniff"
            assert "\r" not in m.text
            assert KEY not in m.text

            # /ready enforces auth and returns no-store.
            rd = client.get("/ready")
            assert rd.status_code == 200
            assert rd.headers["cache-control"] == "no-store"
            assert rd.json()["storage"] == "UP"

    # Even though runtime_bridge.close raised, ALL remaining resources were still cleanly closed and zero secret logged.
    assert closed == ["runtime_bridge", "products.client", "executor:wait=False", "store"]
    assert "sk-live-SHUTDOWNSECRET" not in caplog.text


# ---------------------------------------------------------------------------
# 3. Adversarial Review Regression Tests (Track 5F)
# ---------------------------------------------------------------------------


def test_request_body_limit_blocks_cl_te_smuggling_crlf_huge_int_head_and_enforces_strict_asgi():
    """验证 CL+TE 走私拦截、畸形/超大 Content-Length 防护、分块流式提前截断与严格 ASGI 状态机协议。"""
    downstream_called = 0

    async def ok_app(scope, receive, send):
        nonlocal downstream_called
        downstream_called += 1
        msg = await receive()
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": msg.get("body", b""), "more_body": False})

    mw = RequestBodyLimit(ok_app, limit=1024)

    async def run_strict_asgi(
        headers: list[tuple[bytes, bytes]],
        chunks: list[bytes] | None = None,
        *,
        method: str = "POST",
    ) -> tuple[list[dict[str, Any]], int]:
        state = "init"
        sent: list[dict[str, Any]] = []
        recv_calls = 0
        payload_chunks = chunks if chunks is not None else [b""]

        async def _recv():
            nonlocal recv_calls
            idx = recv_calls
            recv_calls += 1
            if idx < len(payload_chunks):
                return {"type": "http.request", "body": payload_chunks[idx], "more_body": idx + 1 < len(payload_chunks)}
            return {"type": "http.disconnect"}

        async def _send(msg: dict[str, Any]):
            nonlocal state
            mtype = msg.get("type")
            if state == "init":
                if mtype != "http.response.start":
                    raise RuntimeError(f"Expected ASGI message 'http.response.start', but got {mtype!r}")
                state = "started"
            elif state == "started":
                if mtype != "http.response.body":
                    raise RuntimeError(f"Expected ASGI message 'http.response.body', but got {mtype!r}")
                if not msg.get("more_body", False):
                    state = "done"
            else:
                raise RuntimeError(f"Unexpected ASGI message after completion: {mtype!r}")
            sent.append(msg)

        await mw({"type": "http", "method": method, "headers": headers}, _recv, _send)
        assert state == "done", f"ASGI response incomplete: state={state}"
        return sent, recv_calls

    # 1) CL + TE request smuggling -> immediate 400 without reading body.
    sent_smuggle, reads_smuggle = asyncio.run(
        run_strict_asgi([(b"content-length", b"10"), (b"transfer-encoding", b"chunked")], chunks=[b"0123456789"])
    )
    assert sent_smuggle[0]["status"] == 400 and reads_smuggle == 0

    # 2) Malformed Content-Length (CRLF, VT, plus sign, duplicate identical) & malformed Transfer-Encoding -> 400.
    for bad_hdrs in (
        [(b"content-length", b"10\r\n")],
        [(b"content-length", b"\x0b10")],
        [(b"content-length", b"+10")],
        [(b"content-length", b"10"), (b"content-length", b"10")],
        [(b"transfer-encoding", b"chunked\r\n")],
        [(b"transfer-encoding", b"   ")],
        [(b"transfer-encoding", b"chunked\xff")],
    ):
        sent_bad, reads_bad = asyncio.run(run_strict_asgi(bad_hdrs))
        assert sent_bad[0]["status"] == 400 and reads_bad == 0

    # 3) Huge 5000-digit Content-Length -> clean 413 without Python 3.11 int() 4300-digit ValueError DoS.
    sent_huge, reads_huge = asyncio.run(run_strict_asgi([(b"content-length", b"9" * 5000)]))
    assert sent_huge[0]["status"] == 413 and reads_huge == 0

    # 4) Chunked Transfer-Encoding WITHOUT Content-Length stops reading BEFORE buffering the entire stream.
    sent_chunked, reads_chunked = asyncio.run(
        run_strict_asgi(
            [(b"transfer-encoding", b"chunked")],
            chunks=[b"a" * 600, b"b" * 600, b"c" * 600, b"d" * 600],
        )
    )
    assert sent_chunked[0]["status"] == 413
    assert reads_chunked == 2  # Stopped on 2nd chunk; chunks 3 & 4 never read or buffered.
    hdrs_chunked = dict(sent_chunked[0]["headers"])
    assert int(hdrs_chunked[b"content-length"]) == len(sent_chunked[1]["body"])
    assert sent_chunked[1]["more_body"] is False
    assert downstream_called == 0

    # 5) HEAD request rejection emits empty body with Content-Length header.
    sent_head, _ = asyncio.run(run_strict_asgi([(b"content-length", b"999999")], method="HEAD"))
    assert sent_head[0]["status"] == 413
    assert sent_head[1]["body"] == b"" and sent_head[1]["more_body"] is False

    # 6) Valid chunked request within limit succeeds and replays complete body.
    sent_ok, reads_ok = asyncio.run(
        run_strict_asgi([(b"transfer-encoding", b"chunked")], chunks=[b"hello ", b"world"])
    )
    assert sent_ok[0]["status"] == 200
    assert sent_ok[1]["body"] == b"hello world"
    assert reads_ok == 2 and downstream_called == 1


def test_verify_service_key_fail_closed_and_runtime_turn_header_hardening(tmp_path):
    """验证空/畸形服务端密钥 fail-closed，以及 /internal/v1/agent/runtime/turn 的重复头、no-store 与 traceparent 隔离。"""
    import hashlib
    from app.runtime_bridge import RuntimeBridgeRequest, RuntimeScope, RuntimeToolDefinition, capability_signature

    # Empty, whitespace-only, control-char, surrogate, or None configured secrets ALWAYS fail closed.
    for bad_expected in ("", "   ", KEY + "\r\n", KEY + "\ud800", None):
        assert _verify_service_key(bad_expected if isinstance(bad_expected, str) else "", bad_expected) is False  # type: ignore[arg-type]
        assert _verify_service_key(KEY, bad_expected) is False  # type: ignore[arg-type]

    class StubModel:
        def complete(self, **kwargs):
            return {"choices": [{"message": {"content": "导购回复正常"}}], "usage": {"total_tokens": 12}}

        def close(self):
            pass

    app = create_app(Settings(KEY, str(tmp_path / "rt.db")))
    app.state.runtime_bridge.model = StubModel()

    req = RuntimeBridgeRequest(
        runId="run-w5-adv-1",
        requestId="req-w5-adv-12345678",
        phase="START",
        question="推荐一款无糖茶饮",
        scope=RuntimeScope(
            userId="u1",
            identityKind="consumer",
            conversationId="c1",
            turnToken="tok-1",
            turnExpiresAt=4102444800.0,
        ),
        allowedTools=[RuntimeToolDefinition(name="search_products", readOnly=True)],
    )
    payload_bytes = json.dumps(req.model_dump(by_alias=True, exclude_none=True)).encode("utf-8")
    cap = "cap-w5-secret"
    sig = capability_signature(KEY, req.runId, req.requestId, req.scope.turnExpiresAt)
    dig = hashlib.sha256(cap.encode("utf-8")).hexdigest()

    async def send_runtime_raw(headers: list[tuple[bytes, bytes]]) -> tuple[int, dict[bytes, bytes], dict[str, Any]]:
        status = 0
        out_headers: dict[bytes, bytes] = {}
        chunks: list[bytes] = []
        sent_body = False

        async def _recv():
            nonlocal sent_body
            if not sent_body:
                sent_body = True
                return {"type": "http.request", "body": payload_bytes, "more_body": False}
            return {"type": "http.disconnect"}

        async def _send(msg):
            nonlocal status
            if msg["type"] == "http.response.start":
                status = msg["status"]
                out_headers.update(dict(msg["headers"]))
            elif msg["type"] == "http.response.body":
                chunks.append(msg.get("body", b""))

        await app(
            {
                "type": "http",
                "asgi": {"version": "3.0"},
                "http_version": "1.1",
                "method": "POST",
                "scheme": "http",
                "path": "/internal/v1/agent/runtime/turn",
                "raw_path": b"/internal/v1/agent/runtime/turn",
                "query_string": b"",
                "headers": headers,
                "client": ("127.0.0.1", 12345),
                "server": ("testserver", 80),
            },
            _recv,
            _send,
        )
        return status, out_headers, json.loads(b"".join(chunks).decode("utf-8"))

    base_headers = [
        (b"content-type", b"application/json"),
        (b"x-service-key", KEY.encode("ascii")),
        (b"x-agent-capability", cap.encode("ascii")),
        (b"x-agent-capability-signature", sig.encode("ascii")),
        (b"x-agent-capability-digest", dig.encode("ascii")),
        (b"x-request-id", req.requestId.encode("ascii")),
    ]

    # 1) Valid request propagates traceparent child span, X-Request-ID, and enforces no-store on 200.
    st_ok, hdrs_ok, body_ok = asyncio.run(send_runtime_raw(base_headers + [(b"traceparent", VALID_TP.encode("ascii"))]))
    assert st_ok == 200
    assert body_ok["status"] == "FINAL"
    assert body_ok["answer"] == "导购回复正常"
    assert hdrs_ok[b"cache-control"] == b"no-store"
    assert hdrs_ok[b"x-content-type-options"] == b"nosniff"
    assert hdrs_ok[b"x-request-id"].decode("ascii") == req.requestId
    tp_out = hdrs_ok[b"traceparent"].decode("ascii")
    assert tp_out.startswith(f"00-{VALID_TID}-") and tp_out != VALID_TP

    # 2) CRLF traceparent on runtime/turn is stripped & minted cleanly without injecting headers.
    st_crlf, hdrs_crlf, _ = asyncio.run(
        send_runtime_raw(base_headers + [(b"traceparent", (VALID_TP + "\r\nX-Evil: 1").encode("ascii"))])
    )
    assert st_crlf == 200
    assert not hdrs_crlf[b"traceparent"].decode("ascii").startswith(f"00-{VALID_TID}-")
    assert b"x-evil" not in hdrs_crlf

    # 3) Duplicate X-Request-ID -> 422 REQUEST_ID_INVALID; duplicate capability headers -> 401 AUTH_INVALID.
    st_dup_rid, _, body_dup_rid = asyncio.run(
        send_runtime_raw(base_headers + [(b"x-request-id", b"req-other-12345678")])
    )
    assert st_dup_rid == 422 and body_dup_rid == {"errorCode": "REQUEST_ID_INVALID"}

    st_dup_cap, _, body_dup_cap = asyncio.run(
        send_runtime_raw(base_headers + [(b"x-agent-capability", b"cap-other")])
    )
    assert st_dup_cap == 401 and body_dup_cap == {"errorCode": "AUTH_INVALID"}
    app.state.store.close()


def test_500_correlation_redaction_bypasses_and_sse_surrogates(tmp_path, monkeypatch, caplog):
    """验证 500 异常保留真实链路头与日志关联、JSON/Basic/Quoted 脱敏无绕过，以及 SSE 孤立代理项防护。"""
    # 1) JSON-encoded credentials, Basic auth, Cookie, and quoted multi-word prompts are fully redacted.
    tricky = (
        '{"x-service-key": "JsonSvcSecret111", "password": "JsonPass222", "prompt": "PRIVATE MULTI WORD PROMPT"} '
        "Authorization: Basic dXNlcjpzdXBlcnNlY3JldA== "
        "Cookie: session=CookieSecret333 "
        'prompt="QUOTED PRIVATE PROMPT 444"'
    )
    redacted = prom_mod.redact_sensitive_text(tricky)
    for leaked in (
        "JsonSvcSecret111",
        "JsonPass222",
        "PRIVATE MULTI WORD PROMPT",
        "dXNlcjpzdXBlcnNlY3JldA==",
        "CookieSecret333",
        "QUOTED PRIVATE PROMPT 444",
    ):
        assert leaked not in redacted

    # Forward-slash Windows paths, UNC paths, .py stack frames, and HTML upstream error bodies degrade to fallback.
    for leak_msg in (
        "Error in C:/Users/dev/secret_app/main.py:42",
        r"Read failed on \\internal-fs\secrets\prod.env",
        'File "app/engine.py", line 88, in answer',
        "<html><body>502 Bad Gateway downstream</body></html>",
        '{"x-service-key": "SecretKey999"}',
        "Authorization: Basic dXNlcjpwYXNz",
    ):
        assert main_mod._sanitize_client_message(leak_msg, fallback="SAFE_FALLBACK") == "SAFE_FALLBACK"

    app = create_app(Settings(KEY, str(tmp_path / "adv-err.db")))
    with TestClient(app, headers={"X-Service-Key": KEY}, raise_server_exceptions=False) as client:
        # 2) Unhandled 500 retains real X-Request-ID & child traceparent in BOTH HTTP response AND logs.
        def boom():
            raise RuntimeError("C:/internal/crash.py Authorization: Basic dXNlcjpwYXNz")

        monkeypatch.setattr(main_mod, "diagnostics", boom)
        req_id_500 = "req-500-trace-98765432"
        with caplog.at_level(logging.WARNING, logger="uvicorn.error"):
            r500 = client.get(
                "/v1/diagnostics",
                headers={"X-Request-ID": req_id_500, "traceparent": VALID_TP},
            )
        assert r500.status_code == 500
        assert r500.json() == {"detail": "服务内部错误"}
        assert r500.headers["x-request-id"] == req_id_500
        assert r500.headers["traceparent"].startswith(f"00-{VALID_TID}-")
        assert r500.headers["traceparent"] != VALID_TP
        assert f"request_id={req_id_500}" in caplog.text
        assert f"trace_id={VALID_TID}" in caplog.text
        assert "dXNlcjpwYXNz" not in caplog.text

        # 3) 422 validation error sanitizes attacker-supplied secret JSON keys inside loc.
        r422 = client.post(
            "/v1/query",
            json={
                "question": "正常问题",
                "allowedDocumentIds": [],
                "offers": [],
                "Authorization: Bearer sk-live-KeyInFieldName": "val",
            },
        )
        assert r422.status_code == 422
        assert "sk-live-KeyInFieldName" not in r422.text

        # 4) SSE payload with unpaired Unicode surrogate degrades cleanly to failed event without mid-stream crash.
        def surrogate_answer(*args, **kwargs):
            return {"answer": "bad\ud800surrogate"}

        monkeypatch.setattr(main_mod, "answer", surrogate_answer)
        r_sse = client.post(
            "/v1/query/stream",
            json={"question": "测试孤立代理项", "allowedDocumentIds": [], "offers": []},
        )
        assert r_sse.status_code == 200
        evts = _parse_sse(r_sse.text)
        assert evts[0][0] == "started"
        assert evts[-1] == ("failed", {"errorCode": "AI_UNAVAILABLE"})


def test_lifespan_handles_async_close_hanging_timeout_and_shutdown_body_typeerror(tmp_path, monkeypatch, caplog):
    """验证 lifespan 支持异步 aclose/close、超时不挂起、且 shutdown 内部 TypeError 不会触发阻塞重试。"""
    monkeypatch.setattr(main_mod, "_LIFESPAN_CLOSE_TIMEOUT_SECONDS", 0.05)
    app = create_app(Settings(KEY, str(tmp_path / "life-async.db")))
    events: list[str] = []

    class AsyncAcloseClient:
        async def aclose(self):
            await asyncio.sleep(0)
            events.append("async_aclose")

    class HangingAsyncRedis:
        async def close(self):
            events.append("hanging_started")
            await asyncio.sleep(10.0)
            events.append("hanging_finished")

    class TypeErrorBodyExecutor:
        def __init__(self):
            self.calls: list[Any] = []

        def shutdown(self, wait=True):
            self.calls.append(wait)
            raise TypeError("internal body bug sk-live-EXECSECRET")

    exec_mock = TypeErrorBodyExecutor()
    app.state.products._client = AsyncAcloseClient()
    app.state.gate.redis_cache = HangingAsyncRedis()
    app.state.executor = exec_mock

    orig_store_close = app.state.store.close

    async def async_store_close():
        events.append("async_store_close")
        orig_store_close()

    app.state.store.close = async_store_close

    with caplog.at_level(logging.WARNING, logger="uvicorn.error"):
        with TestClient(app, headers={"X-Service-Key": KEY}) as client:
            assert client.get("/health").status_code == 200

    assert events == ["async_aclose", "hanging_started", "async_store_close"]
    assert exec_mock.calls == [False]  # Never retried with blocking wait=True.
    assert "sk-live-EXECSECRET" not in caplog.text


def test_prometheus_edge_cases_neg_zero_overflow_c1_nel_monotonic_hist_and_cap_bypass(isolated_observability):
    """验证 -0.0、超大整数溢出、C1 NEL 控制符、直方图单调性、NaN distributed 与基数上限防绕过。"""
    # 1) C1 NEL (\x85) escaped in labels and stripped in HELP; backslash escaped in HELP.
    esc_nel = prom_mod._prom_escape("line1\x85line2")
    assert "\x85" not in esc_nel and "\\x85" in esc_nel
    assert prom_mod._prom_escape_help("help\\path\x85next") == "help\\\\path next"

    # 2) -0.0 canonicalized to 0.0 / 0.00; huge int (10**400) never raises OverflowError.
    huge = 10**400
    assert prom_mod.format_prometheus_sample("campus_ai_z", -0.0, precision=2) == "campus_ai_z 0.00"
    assert prom_mod.format_prometheus_sample("campus_ai_z", -0.0) == "campus_ai_z 0.0"
    assert prom_mod._safe_nonneg_int(huge) == huge
    assert prom_mod._safe_nonneg_float(huge) == 0.0
    assert prom_mod._coerce_finite_nonnegative_ms(huge) == prom_mod._MAX_LATENCY_MS
    assert prom_mod._nearest_rank_percentile([-0.0, huge, True, float("nan")], 0.5) == 0.0
    assert obs._normalize_lease_ttl(huge) == obs._MAX_LEASE_TTL_SECONDS

    # 3) Invalid metric_type rejected; poisoned non-monotonic histogram buckets clamped monotonically.
    with pytest.raises(ValueError):
        prom_mod.render_summary_quantiles("campus_ai_q", "h", "op", {}, metric_type="gauge\n# TYPE evil counter")

    hist_lines = prom_mod.render_histogram_family(
        "campus_ai_hist",
        "desc\\x",
        ("retrievalMs",),
        (1.0, 5.0, float("nan"), True),  # type: ignore[arg-type]
        {"retrievalMs": {1.0: 5, 5.0: 2}},
        {"retrievalMs": -0.0},
        {"retrievalMs": 3},
    )
    hist_text = "\n".join(hist_lines)
    assert 'campus_ai_hist_bucket{stage="retrievalMs",le="1"} 5' in hist_text
    assert 'campus_ai_hist_bucket{stage="retrievalMs",le="5"} 5' in hist_text
    assert 'campus_ai_hist_bucket{stage="retrievalMs",le="+Inf"} 5' in hist_text
    assert 'campus_ai_hist_count{stage="retrievalMs"} 5' in hist_text
    assert "-0.0" not in hist_text and "nan" not in hist_text.lower()

    # 4) gate_snapshot distributed=NaN or "false" MUST render 0 (not truthy 1).
    for bad_dist in (float("nan"), "false", "1", 2):
        out = prom_mod.render_prometheus_exposition(
            raw_counts={},
            lat_copy={},
            hist_buckets_copy={s: {le: 0 for le in prom_mod._STAGE_HISTOGRAM_BUCKETS_MS} for s in prom_mod._STAGE_NAMES},
            hist_count_copy={s: 0 for s in prom_mod._STAGE_NAMES},
            hist_sum_copy={s: 0.0 for s in prom_mod._STAGE_NAMES},
            route_counts_copy={},
            route_lat_copy={},
            err_reasons_copy={},
            gate_snapshot={"capacity": True, "active": False, "rejected": True, "distributed": bad_dist},
        )
        assert "campus_ai_execution_gate_distributed 0\n" in out
        assert "campus_ai_execution_gate_capacity 0\n" in out

    # 5) Cardinality cap cannot be bypassed via pre-populated counts; tracked error-only ops stay tracked.
    obs.record_error_reason("tracked_err_only_op", "TimeoutError")
    for i in range(obs._MAX_TRACKED_OPERATIONS + 20):
        obs.counts[f"preseeded_op_{i}.calls"] = 1
        obs.record_latency(f"preseeded_op_{i}", 1.0)
    assert obs.record_error_reason("tracked_err_only_op", "ValueError")[0] == "tracked_err_only_op"
    with obs.lock:
        assert len(obs._tracked_non_core_ops) <= obs._MAX_TRACKED_OPERATIONS

    # 6) Secrets in unknown route paths or custom stages are redacted and never leak into /metrics.
    norm_rt = obs.normalize_route_label("/v1/probe/sk-live-RouteSecret999/detail")
    assert "sk-live-RouteSecret999" not in norm_rt
    assert obs.normalize_stage_label("sk-live-StageSecret999") == "other"

