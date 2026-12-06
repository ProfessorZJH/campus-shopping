#!/usr/bin/env python3
"""Wave 2 全栈线协议冒烟验收脚本（纯 Python 标准库）。

支持两种运行模式：
1. --base-url http://127.0.0.1:8091：针对本地运行中的后端执行真实 HTTP 冒烟（CSRF、健康/可观测、审计游标、W3C traceparent、SSE 响应头与帧）。
2. --self-test：在 127.0.0.1:0 拉起最小 Wave 1/2 线协议回环服务，端到端自验所有解析器与断言，并输出 JSON 报告至 var/verify/smoke-wave2-self-test.json。

不读取 .env，不修改业务数据库，不打印或落盘任何真实凭据。
"""
from __future__ import annotations

import argparse
import datetime
import http.cookiejar
import http.server
import json
import os
import re
import secrets
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
W3C_TRACEPARENT_RE = re.compile(r"^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$")
ZERO_TRACE_ID = "0" * 32
ZERO_SPAN_ID = "0" * 16
UUID_SEGMENT_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
PROM_LABEL_PAIR_SRC = r'[a-zA-Z_][a-zA-Z0-9_]*="(?:\\.|[^"\\])*"'
PROM_SAMPLE_RE = re.compile(
    rf'^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{{(\s*(?:{PROM_LABEL_PAIR_SRC}(?:\s*,\s*{PROM_LABEL_PAIR_SRC})*\s*,?\s*)?)\}})?\s+([-+]?[0-9]+(?:\.[0-9]+)?(?:[eE][-+]?[0-9]+)?)$'
)
PROM_LABEL_RE = re.compile(r'([a-zA-Z_][a-zA-Z0-9_]*)="((?:\\.|[^"\\])*)"')
AUDIT_CURSOR_RE = re.compile(r"^\d+_.+$")
SSE_LINE_SPLIT_RE = re.compile(r"\r\n|\n|\r")
VERIFY_ROOT = (ROOT / "var/verify").resolve()


def parse_traceparent(header_value: str | None) -> tuple[str, str, str] | None:
    """严格校验 W3C traceparent：拒绝超长、控制字符（CR/LF）、全零 traceId 或全零 spanId。"""
    if not header_value or len(header_value) > 128:
        return None
    for ch in header_value:
        code = ord(ch)
        if (code < 0x20 and ch != "\t") or code == 0x7F:
            return None
    trimmed = header_value.strip(" \t")
    if len(trimmed) != 55:
        return None
    match = W3C_TRACEPARENT_RE.fullmatch(trimmed)
    if not match:
        return None
    trace_id, span_id, flags = match.group(1), match.group(2), match.group(3)
    if trace_id == ZERO_TRACE_ID or span_id == ZERO_SPAN_ID:
        return None
    return trace_id, span_id, flags


def mint_traceparent(incoming: str | None) -> tuple[str, str, str]:
    """透传合法入站 traceId 并生成新子 spanId；非法/恶意入站值则重新签发干净 traceId。"""
    parsed = parse_traceparent(incoming)
    if parsed is not None:
        trace_id, _, flags = parsed
    else:
        trace_id = secrets.token_hex(16)
        while trace_id == ZERO_TRACE_ID:
            trace_id = secrets.token_hex(16)
        flags = "01"
    span_id = secrets.token_hex(8)
    while span_id == ZERO_SPAN_ID:
        span_id = secrets.token_hex(8)
    return trace_id, span_id, f"00-{trace_id}-{span_id}-{flags}"


def _unescape_prom_label(value: str) -> str:
    return re.sub(r'\\([\\"n])', lambda m: {"\\": "\\", '"': '"', "n": "\n"}[m.group(1)], value)


def parse_prometheus_text(text: str) -> dict[str, Any]:
    """解析 Prometheus 0.0.4 文本协议，校验 HELP/TYPE 与样本数值格式。"""
    if "\r" in text:
        raise AssertionError("Prometheus 0.0.4 文本不允许包含 raw CR 字符")
    metric_types: dict[str, str] = {}
    metric_helps: dict[str, str] = {}
    samples: list[dict[str, Any]] = []
    for raw_line in text.split("\n"):
        line = raw_line.strip()
        if not line:
            continue
        if line.startswith("# HELP "):
            parts = line[len("# HELP ") :].split(" ", 1)
            if len(parts) == 2:
                metric_helps[parts[0]] = parts[1]
            continue
        if line.startswith("# TYPE "):
            parts = line[len("# TYPE ") :].split(" ", 1)
            if len(parts) != 2 or parts[1] not in {"counter", "gauge", "histogram", "summary", "untyped"}:
                raise AssertionError(f"非法 Prometheus # TYPE 声明: {line}")
            metric_types[parts[0]] = parts[1]
            continue
        if line.startswith("#"):
            continue
        match = PROM_SAMPLE_RE.fullmatch(line)
        if not match:
            raise AssertionError(f"无法解析 Prometheus 指标行: {line}")
        name, raw_labels, raw_val = match.group(1), match.group(2) or "", match.group(3)
        labels: dict[str, str] = {}
        if raw_labels:
            for lbl_match in PROM_LABEL_RE.finditer(raw_labels):
                labels[lbl_match.group(1)] = _unescape_prom_label(lbl_match.group(2))
        samples.append({"name": name, "labels": labels, "value": float(raw_val)})
    return {"types": metric_types, "helps": metric_helps, "samples": samples}


def parse_sse_events(raw_bytes: bytes) -> list[dict[str, Any]]:
    """按 WHATWG SSE 规范解析 UTF-8 事件流（仅按 CRLF/LF/CR 断行 + 空行分帧）。"""
    text = raw_bytes.decode("utf-8")
    events: list[dict[str, Any]] = []
    current_event: str | None = None
    data_lines: list[str] = []

    def flush_event() -> None:
        nonlocal current_event, data_lines
        if current_event is not None or data_lines:
            joined = "\n".join(data_lines)
            parsed_data: Any = joined
            if joined:
                try:
                    parsed_data = json.loads(joined)
                except json.JSONDecodeError:
                    parsed_data = joined
            events.append({"event": current_event or "message", "data": parsed_data})
        current_event = None
        data_lines = []

    for line in SSE_LINE_SPLIT_RE.split(text):
        if line == "":
            flush_event()
            continue
        if line.startswith(":"):
            continue
        if line.startswith("event:"):
            val = line[len("event:") :]
            current_event = val[1:] if val.startswith(" ") else val
        elif line.startswith("data:"):
            val = line[len("data:") :]
            data_lines.append(val[1:] if val.startswith(" ") else val)
    flush_event()
    return events


def normalize_route(path: str) -> str:
    """与服务端 ObservabilityMetricsRegistry 一致的路径归一化（将 UUID/数字折叠为 {id}）。"""
    clean = path.split("?", 1)[0]
    parts = [p for p in clean.split("/") if p]
    out: list[str] = []
    for part in parts:
        if UUID_SEGMENT_RE.fullmatch(part) or part.isdigit():
            out.append("{id}")
        else:
            out.append(part)
    return "/" + "/".join(out) if out else "/"


class HttpSmokeClient:
    """纯 stdlib HTTP 客户端，维护独立 CookieJar 与 CSRF 令牌。"""

    def __init__(self, base_url: str, timeout: float = 30.0) -> None:
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self.jar = http.cookiejar.CookieJar()
        # 显式禁用系统与环境 HTTP 代理，防止本机回环请求被宿主机代理拦截。
        self.opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}),
            urllib.request.HTTPCookieProcessor(self.jar),
        )
        self.csrf_header: str | None = None
        self.csrf_token: str | None = None

    def request_raw(
        self,
        method: str,
        path: str,
        *,
        body: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        include_csrf: bool = False,
    ) -> tuple[int, dict[str, str], bytes]:
        req_headers: dict[str, str] = {"Accept": "application/json"}
        if headers:
            req_headers.update(headers)
        if include_csrf and self.csrf_header and self.csrf_token:
            req_headers[self.csrf_header] = self.csrf_token
        payload: bytes | None = None
        if body is not None:
            req_headers.setdefault("Content-Type", "application/json")
            payload = json.dumps(body, ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(self.base_url + path, data=payload, headers=req_headers, method=method)
        try:
            resp = self.opener.open(req, timeout=self.timeout)
        except urllib.error.HTTPError as err:
            resp = err
        with resp:
            status = resp.status
            resp_headers = {k.lower(): v for k, v in resp.headers.items()}
            raw = resp.read()
        return status, resp_headers, raw

    def cookie_value(self, name: str) -> str | None:
        for cookie in self.jar:
            if cookie.name == name:
                return cookie.value
        return None


class MockWave2State:
    """--self-test 回环服务端共享状态（会话、指标与审计游标数据集）。"""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.started_at = time.monotonic()
        self.sessions: dict[str, dict[str, Any]] = {}
        self.in_flight = 0
        self.total_requests = 0
        self.status_2xx = 0
        self.status_4xx = 0
        self.status_5xx = 0
        self.route_stats: dict[tuple[str, str], dict[str, Any]] = {}
        self.audit_rows: list[dict[str, Any]] = [
            {
                "id": "audit-003",
                "actorUserId": "admin-self-test",
                "action": "MERCHANT_APPROVED",
                "targetId": "m-campus-01",
                "merchantId": "m-campus-01",
                "detail": "审核通过 138****5678 Bearer ***",
                "createdAt": "2026-12-06T10:03:00.500Z",
                "epochMs": 1796551380500,
            },
            {
                "id": "audit-002",
                "actorUserId": "admin-self-test",
                "action": "PRODUCT_FORCE_UNPUBLISH",
                "targetId": "prod-002",
                "merchantId": "m-campus-01",
                "detail": "合规下架复核完成",
                "createdAt": "2026-12-06T10:02:00.250Z",
                "epochMs": 1796551320250,
            },
            {
                "id": "audit-001",
                "actorUserId": "owner-01",
                "action": "ORDER_PICKUP",
                "targetId": "ord-001",
                "merchantId": "m-campus-01",
                "detail": "核销完成 a***@campus.edu.cn",
                "createdAt": "2026-12-06T10:01:00.100Z",
                "epochMs": 1796551260100,
            },
        ]

    def record_metric(self, method: str, raw_path: str, status: int, duration_ms: float) -> None:
        route = normalize_route(raw_path)
        with self.lock:
            self.total_requests += 1
            if 200 <= status < 300:
                self.status_2xx += 1
            elif 400 <= status < 500:
                self.status_4xx += 1
            elif status >= 500:
                self.status_5xx += 1
            key = (method, route)
            bucket = self.route_stats.setdefault(
                key,
                {"method": method, "route": route, "count": 0, "status2xx": 0, "status4xx": 0, "status5xx": 0, "latencies": []},
            )
            bucket["count"] += 1
            if 200 <= status < 300:
                bucket["status2xx"] += 1
            elif 400 <= status < 500:
                bucket["status4xx"] += 1
            elif status >= 500:
                bucket["status5xx"] += 1
            bucket["latencies"].append(max(0.05, duration_ms))

    @staticmethod
    def _percentile(sorted_vals: list[float], p: float) -> float:
        if not sorted_vals:
            return 0.0
        idx = min(len(sorted_vals) - 1, max(0, int(round((len(sorted_vals) - 1) * p))))
        return round(sorted_vals[idx], 3)

    def build_snapshot(self) -> dict[str, Any]:
        with self.lock:
            routes_out: list[dict[str, Any]] = []
            for bucket in self.route_stats.values():
                vals = sorted(bucket["latencies"])
                routes_out.append(
                    {
                        "method": bucket["method"],
                        "route": bucket["route"],
                        "count": bucket["count"],
                        "status2xx": bucket["status2xx"],
                        "status4xx": bucket["status4xx"],
                        "status5xx": bucket["status5xx"],
                        "avgLatencyMs": round(sum(vals) / len(vals), 3) if vals else 0.0,
                        "p50LatencyMs": self._percentile(vals, 0.50),
                        "p95LatencyMs": self._percentile(vals, 0.95),
                        "p99LatencyMs": self._percentile(vals, 0.99),
                        "maxLatencyMs": round(vals[-1], 3) if vals else 0.0,
                    }
                )
            routes_out.sort(key=lambda r: (-r["count"], r["route"], r["method"]))
            total = self.total_requests
            error_rate = round(self.status_5xx / total, 4) if total else 0.0
            return {
                "generatedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                "uptimeSeconds": max(1, int(time.monotonic() - self.started_at)),
                "inFlightRequests": self.in_flight,
                "totalRequests": total,
                "status2xxCount": self.status_2xx,
                "status4xxCount": self.status_4xx,
                "status5xxCount": self.status_5xx,
                "errorRate": error_rate,
                "heapUsedBytes": 64 * 1024 * 1024,
                "heapMaxBytes": 512 * 1024 * 1024,
                "nonHeapUsedBytes": 32 * 1024 * 1024,
                "liveThreads": 24,
                "peakThreads": 32,
                "gcCount": 3,
                "gcTimeMs": 18,
                "routes": routes_out,
                "customCounters": {"wave2_self_test_checks": 1},
            }

    def render_prometheus(self) -> str:
        snap = self.build_snapshot()
        lines = [
            "# HELP campus_http_requests_total Total HTTP requests partitioned by method, normalized route, and status class.",
            "# TYPE campus_http_requests_total counter",
        ]
        for r in snap["routes"]:
            m, path = r["method"], r["route"]
            lines.append(f'campus_http_requests_total{{method="{m}",route="{path}",status_class="2xx"}} {r["status2xx"]}')
            lines.append(f'campus_http_requests_total{{method="{m}",route="{path}",status_class="4xx"}} {r["status4xx"]}')
            lines.append(f'campus_http_requests_total{{method="{m}",route="{path}",status_class="5xx"}} {r["status5xx"]}')
        lines.extend(
            [
                "# HELP campus_http_request_duration_ms HTTP request latency percentiles in milliseconds.",
                "# TYPE campus_http_request_duration_ms gauge",
            ]
        )
        for r in snap["routes"]:
            m, path = r["method"], r["route"]
            lines.append(f'campus_http_request_duration_ms{{method="{m}",route="{path}",quantile="0.5"}} {r["p50LatencyMs"]:.3f}')
            lines.append(f'campus_http_request_duration_ms{{method="{m}",route="{path}",quantile="0.95"}} {r["p95LatencyMs"]:.3f}')
            lines.append(f'campus_http_request_duration_ms{{method="{m}",route="{path}",quantile="0.99"}} {r["p99LatencyMs"]:.3f}')
        lines.extend(
            [
                "# HELP campus_http_inflight_requests Current number of in-flight HTTP requests.",
                "# TYPE campus_http_inflight_requests gauge",
                f'campus_http_inflight_requests {snap["inFlightRequests"]}',
                "# HELP campus_jvm_memory_used_bytes JVM memory currently used in bytes.",
                "# TYPE campus_jvm_memory_used_bytes gauge",
                f'campus_jvm_memory_used_bytes{{area="heap"}} {snap["heapUsedBytes"]}',
                f'campus_jvm_memory_used_bytes{{area="nonheap"}} {snap["nonHeapUsedBytes"]}',
                "# HELP campus_jvm_memory_max_bytes JVM maximum heap memory in bytes.",
                "# TYPE campus_jvm_memory_max_bytes gauge",
                f'campus_jvm_memory_max_bytes{{area="heap"}} {snap["heapMaxBytes"]}',
                "# HELP campus_jvm_threads_live Current live JVM thread count.",
                "# TYPE campus_jvm_threads_live gauge",
                f'campus_jvm_threads_live {snap["liveThreads"]}',
                "# HELP campus_jvm_gc_count_total Total JVM garbage collection count.",
                "# TYPE campus_jvm_gc_count_total counter",
                f'campus_jvm_gc_count_total {snap["gcCount"]}',
                "# HELP campus_jvm_gc_time_ms_total Total JVM garbage collection elapsed milliseconds.",
                "# TYPE campus_jvm_gc_time_ms_total counter",
                f'campus_jvm_gc_time_ms_total {snap["gcTimeMs"]}',
                "# HELP campus_uptime_seconds Application JVM uptime in seconds.",
                "# TYPE campus_uptime_seconds gauge",
                f'campus_uptime_seconds {snap["uptimeSeconds"]}',
            ]
        )
        return "\n".join(lines) + "\n"


def start_mock_wave2_server(admin_username: str, admin_password: str) -> tuple[http.server.ThreadingHTTPServer, threading.Thread]:
    """在 127.0.0.1:0 启动最小 Wave 1/2 线协议回环服务端，供 --self-test 端到端自验。"""
    state = MockWave2State()

    class Wave2Handler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt: str, *args: Any) -> None:
            return

        def _parse_cookie(self, name: str) -> str | None:
            raw = self.headers.get("Cookie", "")
            for part in raw.split(";"):
                if "=" in part:
                    k, v = part.strip().split("=", 1)
                    if k == name:
                        return v
            return None

        def _get_or_create_session(self) -> tuple[str, dict[str, Any], bool]:
            sid = self._parse_cookie("JSESSIONID")
            with state.lock:
                if sid and sid in state.sessions:
                    return sid, state.sessions[sid], False
                new_sid = secrets.token_hex(16)
                sess = {"csrf": secrets.token_urlsafe(24), "admin": False}
                state.sessions[new_sid] = sess
                return new_sid, sess, True

        def _send_json(
            self,
            status: int,
            payload: dict[str, Any],
            *,
            request_id: str,
            traceparent: str,
            extra_headers: dict[str, str] | None = None,
        ) -> None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("X-Request-ID", request_id)
            self.send_header("traceparent", traceparent)
            if extra_headers:
                for k, v in extra_headers.items():
                    self.send_header(k, v)
            self.end_headers()
            self.wfile.write(body)

        def _handle(self, method: str) -> None:
            started = time.perf_counter()
            request_id = str(uuid.uuid4())
            _, _, out_tp = mint_traceparent(self.headers.get("traceparent"))
            parsed = urllib.parse.urlsplit(self.path)
            path = parsed.path
            query = urllib.parse.parse_qs(parsed.query)
            content_len = int(self.headers.get("Content-Length", "0") or "0")
            raw_body = self.rfile.read(content_len) if content_len > 0 else b""
            status_code = 200
            with state.lock:
                state.in_flight += 1

            try:
                if method == "GET" and path == "/api/v1/auth/csrf":
                    sid, sess, _ = self._get_or_create_session()
                    self._send_json(
                        200,
                        {"code": "0000", "info": "成功", "data": {"headerName": "X-CSRF-TOKEN", "token": sess["csrf"]}},
                        request_id=request_id,
                        traceparent=out_tp,
                        extra_headers={"Cache-Control": "no-store", "Set-Cookie": f"JSESSIONID={sid}; Path=/; HttpOnly"},
                    )
                    return

                if method == "GET" and path == "/api/v1/categories":
                    self._send_json(
                        200,
                        {"code": "0000", "info": "成功", "data": [{"code": "drinks", "name": "校园饮品"}]},
                        request_id=request_id,
                        traceparent=out_tp,
                    )
                    return

                if method == "GET" and path.startswith("/api/v1/products/"):
                    time.sleep(0.002)
                    self._send_json(
                        200,
                        {"code": "0000", "info": "成功", "data": {"productId": path.rsplit("/", 1)[-1]}},
                        request_id=request_id,
                        traceparent=out_tp,
                    )
                    return

                if method == "POST" and path == "/api/v1/auth/login":
                    sid = self._parse_cookie("JSESSIONID")
                    with state.lock:
                        sess = state.sessions.get(sid or "")
                    if not sess or self.headers.get("X-CSRF-TOKEN") != sess["csrf"]:
                        status_code = 403
                        self._send_json(403, {"code": "A0007", "info": "CSRF无效", "data": None}, request_id=request_id, traceparent=out_tp)
                        return
                    creds = json.loads(raw_body.decode("utf-8") or "{}")
                    if creds.get("username") != admin_username or creds.get("password") != admin_password:
                        status_code = 200
                        self._send_json(200, {"code": "A0003", "info": "认证失败", "data": None}, request_id=request_id, traceparent=out_tp)
                        return
                    # 登录后轮换 JSESSIONID 与 CSRF 令牌，与 Spring Security 保持一致。
                    new_sid = secrets.token_hex(16)
                    new_sess = {"csrf": secrets.token_urlsafe(24), "admin": True}
                    with state.lock:
                        state.sessions.pop(sid or "", None)
                        state.sessions[new_sid] = new_sess
                    self._send_json(
                        200,
                        {"code": "0000", "info": "成功", "data": {"userId": "admin-self-test", "username": admin_username}},
                        request_id=request_id,
                        traceparent=out_tp,
                        extra_headers={"Set-Cookie": f"JSESSIONID={new_sid}; Path=/; HttpOnly"},
                    )
                    return

                sid = self._parse_cookie("JSESSIONID")
                with state.lock:
                    sess = state.sessions.get(sid or "")
                is_admin = bool(sess and sess.get("admin"))

                if method == "GET" and path == "/api/v1/admin/observability/snapshot":
                    if not is_admin:
                        status_code = 401
                        self._send_json(401, {"code": "A0004", "info": "未登录", "data": None}, request_id=request_id, traceparent=out_tp)
                        return
                    self._send_json(
                        200,
                        {"code": "0000", "info": "成功", "data": state.build_snapshot()},
                        request_id=request_id,
                        traceparent=out_tp,
                    )
                    return

                if method == "GET" and path == "/api/v1/admin/observability/metrics":
                    if not is_admin:
                        status_code = 401
                        self.send_response(401)
                        self.send_header("Cache-Control", "no-store")
                        self.send_header("Content-Length", "0")
                        self.send_header("X-Request-ID", request_id)
                        self.send_header("traceparent", out_tp)
                        self.end_headers()
                        return
                    prom_bytes = state.render_prometheus().encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
                    self.send_header("Cache-Control", "no-store")
                    self.send_header("Content-Length", str(len(prom_bytes)))
                    self.send_header("X-Request-ID", request_id)
                    self.send_header("traceparent", out_tp)
                    self.end_headers()
                    self.wfile.write(prom_bytes)
                    return

                if method == "GET" and path == "/api/v1/admin/audit-logs":
                    if not is_admin:
                        status_code = 401
                        self._send_json(401, {"code": "A0004", "info": "未登录", "data": None}, request_id=request_id, traceparent=out_tp)
                        return
                    size = max(1, min(int(query.get("size", ["20"])[0]), 100))
                    cursor = query.get("cursor", [None])[0]
                    rows = list(state.audit_rows)
                    if cursor:
                        ts_str, cursor_id = cursor.split("_", 1)
                        cursor_ms = int(ts_str)
                        rows = [r for r in rows if (r["epochMs"] < cursor_ms) or (r["epochMs"] == cursor_ms and r["id"] < cursor_id)]
                    has_next = len(rows) > size
                    page_rows = rows[:size]
                    next_cursor = f'{page_rows[-1]["epochMs"]}_{page_rows[-1]["id"]}' if has_next and page_rows else None
                    public_items = [
                        {k: v for k, v in row.items() if k != "epochMs"}
                        for row in page_rows
                    ]
                    self._send_json(
                        200,
                        {"code": "0000", "info": "成功", "data": {"items": public_items, "size": size, "hasNext": has_next, "nextCursor": next_cursor}},
                        request_id=request_id,
                        traceparent=out_tp,
                    )
                    return

                if method == "POST" and path == "/api/v1/ai/chat/stream":
                    if not is_admin:
                        status_code = 401
                        self._send_json(401, {"code": "A0004", "info": "未登录", "data": None}, request_id=request_id, traceparent=out_tp)
                        return
                    if self.headers.get("X-CSRF-TOKEN") != sess["csrf"]:
                        status_code = 403
                        self._send_json(403, {"code": "A0007", "info": "CSRF无效", "data": None}, request_id=request_id, traceparent=out_tp)
                        return
                    conv_id = "conv-wave2-self-test"
                    frames = [
                        (
                            "started",
                            {"conversationId": conv_id, "mode": "FULL_RESPONSE", "data": None, "errorCode": None},
                        ),
                        (
                            "proposal_preview",
                            {
                                "conversationId": conv_id,
                                "mode": "STREAMING",
                                "data": {
                                    "preview": True,
                                    "items": [
                                        {
                                            "skuId": "sku-oolong-01",
                                            "productId": "prod-oolong-01",
                                            "merchantId": "m-campus-01",
                                            "title": "校园冰镇乌龙茶",
                                            "specKey": "500ml",
                                            "priceCent": 450,
                                            "quantity": 2,
                                            "reason": "低糖解腻适合晚自习",
                                        }
                                    ],
                                },
                                "errorCode": None,
                            },
                        ),
                        (
                            "progress",
                            {"conversationId": conv_id, "mode": "FULL_RESPONSE", "data": {"bytes": 64}, "errorCode": None},
                        ),
                        (
                            "delta",
                            {"conversationId": conv_id, "mode": "STREAMING", "data": {"text": "推荐这款"}, "errorCode": None},
                        ),
                        (
                            "delta",
                            {"conversationId": conv_id, "mode": "STREAMING", "data": {"text": "校园冰镇乌龙茶，"}, "errorCode": None},
                        ),
                        (
                            "delta",
                            {"conversationId": conv_id, "mode": "STREAMING", "data": {"text": "低糖解腻更提神！"}, "errorCode": None},
                        ),
                        (
                            "completed",
                            {
                                "conversationId": conv_id,
                                "mode": "FULL_RESPONSE",
                                "data": {
                                    "conversationId": conv_id,
                                    "answer": "推荐这款校园冰镇乌龙茶，低糖解腻更提神！",
                                    "mode": "LLM",
                                    "retrievalMode": "REMOTE_EMBEDDING",
                                    "warning": None,
                                    "citations": [],
                                    "proposal": {
                                        "id": "prop-wave2-01",
                                        "status": "PENDING",
                                        "items": [{"skuId": "sku-oolong-01", "quantity": 2, "priceCent": 450}],
                                    },
                                    "latencyMs": 36,
                                },
                                "errorCode": None,
                            },
                        ),
                    ]
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                    self.send_header("Cache-Control", "no-cache")
                    self.send_header("Transfer-Encoding", "chunked")
                    self.send_header("X-Request-ID", request_id)
                    self.send_header("traceparent", out_tp)
                    self.end_headers()
                    for idx, (ev_name, ev_payload) in enumerate(frames):
                        chunk_bytes = f"event: {ev_name}\ndata: {json.dumps(ev_payload, ensure_ascii=False)}\n\n".encode("utf-8")
                        if ev_name == "delta" and idx == 4:
                            # 将多字节 UTF-8 中文 delta 拆跨两个 HTTP chunk，验证流式块重组无乱码。
                            marker = chunk_bytes.find("校".encode("utf-8"))
                            split_at = marker + 1 if marker >= 0 else len(chunk_bytes) // 2
                            parts = (chunk_bytes[:split_at], chunk_bytes[split_at:])
                        else:
                            parts = (chunk_bytes,)
                        for part in parts:
                            self.wfile.write(f"{len(part):x}\r\n".encode("ascii"))
                            self.wfile.write(part)
                            self.wfile.write(b"\r\n")
                            self.wfile.flush()
                    self.wfile.write(b"0\r\n\r\n")
                    self.wfile.flush()
                    return

                status_code = 404
                self._send_json(404, {"code": "G0001", "info": "Not Found", "data": None}, request_id=request_id, traceparent=out_tp)
            finally:
                elapsed_ms = (time.perf_counter() - started) * 1000.0
                state.record_metric(method, path, status_code, elapsed_ms)
                with state.lock:
                    state.in_flight = max(0, state.in_flight - 1)

        def do_GET(self) -> None:
            self._handle("GET")

        def do_POST(self) -> None:
            self._handle("POST")

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Wave2Handler)
    thread = threading.Thread(target=server.serve_forever, name="wave2-smoke-mock", daemon=True)
    thread.start()
    return server, thread


def run_smoke(
    *,
    base_url: str,
    mode: str,
    admin_username: str | None,
    admin_password: str | None,
    timeout: float,
) -> dict[str, Any]:
    parsed_url = urllib.parse.urlsplit(base_url)
    if parsed_url.scheme not in {"http", "https"} or parsed_url.hostname not in {"127.0.0.1", "localhost", "::1"}:
        raise ValueError("出于安全约束，仅允许对本机回环 HTTP/HTTPS 地址（127.0.0.1 / localhost / ::1）执行冒烟测试")

    checks: list[dict[str, Any]] = []

    def record(name: str, status: str, detail: dict[str, Any] | None = None) -> None:
        entry: dict[str, Any] = {"name": name, "status": status}
        if detail:
            entry["detail"] = detail
        checks.append(entry)

    # 0. 本地纯函数防御单测：CRLF 注入、全零 traceparent 与非法 Prometheus 文本必须被解析器拒绝。
    assert parse_traceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01") is not None
    assert parse_traceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01\r\nX-Inject: 1") is None
    assert parse_traceparent(f"00-{ZERO_TRACE_ID}-00f067aa0ba902b7-01") is None
    assert parse_traceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01") is None
    for bad_prom in (
        "campus_http_inflight_requests 1\r\n",
        'campus_http_requests_total{method="GET"route="/a"} 1\n',
        "# TYPE campus_http_inflight_requests invalid_type\n",
    ):
        try:
            parse_prometheus_text(bad_prom)
        except AssertionError:
            pass
        else:
            raise AssertionError(f"非法 Prometheus 文本未被拒绝: {bad_prom!r}")
    record("parser_sanitizer_unit", "PASS")

    anon = HttpSmokeClient(base_url, timeout=timeout)

    # 1. CSRF + W3C traceparent 透传与 X-Request-ID 防伪造校验。
    incoming_trace_id = "4bf92f3577b34da6a3ce929d0e0e4736"
    parent_span_id = "00f067aa0ba902b7"
    incoming_tp = f"00-{incoming_trace_id}-{parent_span_id}-01"
    status, headers, raw = anon.request_raw(
        "GET",
        "/api/v1/auth/csrf",
        headers={"traceparent": incoming_tp, "X-Request-ID": "forged-client-id"},
    )
    if status != 200:
        raise AssertionError(f"GET /api/v1/auth/csrf 期望 HTTP 200，实际 {status}")
    csrf_body = json.loads(raw.decode("utf-8"))
    if csrf_body.get("code") != "0000" or not csrf_body.get("data", {}).get("token"):
        raise AssertionError(f"CSRF 响应缺少有效 token: code={csrf_body.get('code')}")
    if "no-store" not in headers.get("cache-control", "").lower():
        raise AssertionError(f"CSRF 响应缺少 Cache-Control: no-store，实际={headers.get('cache-control')}")
    anon.csrf_header = csrf_body["data"]["headerName"]
    anon.csrf_token = csrf_body["data"]["token"]

    echoed_tp = headers.get("traceparent")
    parsed_tp = parse_traceparent(echoed_tp)
    if parsed_tp is None:
        raise AssertionError(f"响应 traceparent 非法: {echoed_tp}")
    if parsed_tp[0] != incoming_trace_id or parsed_tp[1] == parent_span_id or parsed_tp[2] != "01":
        raise AssertionError(f"traceparent 透传或子 span 签发不符合 W3C 规则: {echoed_tp}")
    echoed_req_id = headers.get("x-request-id", "")
    if not echoed_req_id or echoed_req_id == "forged-client-id":
        raise AssertionError(f"服务端必须忽略伪造 X-Request-ID 并签发新值，实际={echoed_req_id}")
    record("csrf_and_valid_traceparent_echo", "PASS", {"traceIdPreserved": True, "childSpanMinted": True})

    # 2. 非法 / 全零 traceId / 全零 spanId 的 traceparent 必须被服务端拒绝并签发干净新 trace。
    for bad_tp in (
        f"00-{ZERO_TRACE_ID}-{parent_span_id}-01",
        f"00-{incoming_trace_id}-{ZERO_SPAN_ID}-01",
        "not-a-valid-traceparent",
    ):
        st, hdrs, _ = anon.request_raw("GET", "/api/v1/categories", headers={"traceparent": bad_tp})
        if st != 200:
            raise AssertionError(f"GET /api/v1/categories 期望 HTTP 200，实际 {st}")
        minted = parse_traceparent(hdrs.get("traceparent"))
        if minted is None or minted[0] == ZERO_TRACE_ID or minted[0] == incoming_trace_id:
            raise AssertionError(f"非法入站 traceparent 未被替换为全新合法 trace: {hdrs.get('traceparent')}")
    record("malformed_traceparent_sanitized", "PASS")

    # 3. 匿名访问平台可观测与审计端点必须被严格拒绝。
    for path, expect_empty_metrics in (
        ("/api/v1/admin/observability/snapshot", False),
        ("/api/v1/admin/observability/metrics", True),
        ("/api/v1/admin/audit-logs", False),
    ):
        st, _, body_bytes = anon.request_raw("GET", path)
        if expect_empty_metrics:
            if st not in {401, 403} or b"campus_http_requests_total" in body_bytes:
                raise AssertionError(f"匿名抓取 {path} 未被拒绝或泄露指标: HTTP {st}")
        else:
            if st not in {200, 401, 403}:
                raise AssertionError(f"匿名访问 {path} 返回异常状态码: HTTP {st}")
            if st == 200:
                parsed_err = json.loads(body_bytes.decode("utf-8"))
                if parsed_err.get("code") not in {"A0004", "A0006"}:
                    raise AssertionError(f"匿名访问 {path} 未返回认证/鉴权拒绝码: HTTP {st} code={parsed_err.get('code')}")
    record("anonymous_admin_endpoints_rejected", "PASS")

    # 4. 触发带 UUID 路径的公开路由，便于验证可观测性路径归一化 /api/v1/products/{id}。
    if mode == "self-test":
        for _ in range(3):
            st, _, _ = anon.request_raw("GET", f"/api/v1/products/{uuid.uuid4()}")
            if st != 200:
                raise AssertionError(f"自检公开商品探针失败: HTTP {st}")
        record("normalized_route_probe_traffic", "PASS", {"samples": 3})

    # 5. 若提供管理员凭据，执行登录、可观测性 JSON/Prometheus 校验、审计游标分页与两阶段 SSE 校验。
    if not admin_username or not admin_password:
        for skipped in ("admin_login", "observability_snapshot", "observability_prometheus", "audit_cursor_pagination", "sse_two_phase_stream"):
            record(skipped, "SKIPPED", {"reason": "未提供管理员凭据（可通过 --admin-username/--admin-password 或环境变量传入）"})
    else:
        admin = HttpSmokeClient(base_url, timeout=timeout)
        st, _, raw = admin.request_raw("GET", "/api/v1/auth/csrf")
        if st != 200:
            raise AssertionError(f"管理员获取 CSRF 失败: HTTP {st}")
        csrf_data = json.loads(raw.decode("utf-8"))["data"]
        admin.csrf_header = csrf_data["headerName"]
        admin.csrf_token = csrf_data["token"]
        before_sid = admin.cookie_value("JSESSIONID")

        st, _, raw = admin.request_raw(
            "POST",
            "/api/v1/auth/login",
            body={"username": admin_username, "password": admin_password},
            include_csrf=True,
        )
        login_json = json.loads(raw.decode("utf-8"))
        if st != 200 or login_json.get("code") != "0000":
            raise AssertionError(f"管理员登录失败: HTTP {st} code={login_json.get('code')}")
        after_sid = admin.cookie_value("JSESSIONID")
        if before_sid and after_sid and before_sid == after_sid:
            raise AssertionError("管理员登录后未轮换 JSESSIONID")
        # 登录后刷新 CSRF 令牌。
        st, _, raw = admin.request_raw("GET", "/api/v1/auth/csrf")
        if st != 200:
            raise AssertionError(f"登录后刷新 CSRF 失败: HTTP {st}")
        csrf_data = json.loads(raw.decode("utf-8"))["data"]
        admin.csrf_header = csrf_data["headerName"]
        admin.csrf_token = csrf_data["token"]
        record("admin_login", "PASS", {"sessionRotated": bool(before_sid and after_sid and before_sid != after_sid)})

        # 5a. 可观测性 JSON 快照。
        st, _, raw = admin.request_raw("GET", "/api/v1/admin/observability/snapshot")
        snap_resp = json.loads(raw.decode("utf-8"))
        if st != 200 or snap_resp.get("code") != "0000":
            raise AssertionError(f"管理员快照查询失败: HTTP {st} code={snap_resp.get('code')}")
        snap = snap_resp["data"]
        if snap["totalRequests"] < 1 or snap["heapUsedBytes"] <= 0 or snap["liveThreads"] <= 0:
            raise AssertionError(f"快照基础指标异常: total={snap['totalRequests']} heap={snap['heapUsedBytes']} threads={snap['liveThreads']}")
        if not (0.0 <= float(snap["errorRate"]) <= 1.0):
            raise AssertionError(f"errorRate 超出 [0, 1] 范围: {snap['errorRate']}")
        for route in snap.get("routes", []):
            p50, p95, p99, max_ms = route["p50LatencyMs"], route["p95LatencyMs"], route["p99LatencyMs"], route["maxLatencyMs"]
            if not (0.0 <= p50 <= p95 <= p99 <= max_ms):
                raise AssertionError(f"路由延迟分位非单调: {route['route']} {p50}/{p95}/{p99}/{max_ms}")
        if mode == "self-test":
            prod_routes = [r for r in snap["routes"] if r["route"] == "/api/v1/products/{id}"]
            if not prod_routes or prod_routes[0]["count"] < 3:
                raise AssertionError("自检未在快照中找到归一化路由 /api/v1/products/{id}")
        record("observability_snapshot", "PASS", {"totalRequests": snap["totalRequests"], "routeCount": len(snap.get("routes", []))})

        # 5b. Prometheus 0.0.4 文本抓取与完整解析验证。
        st, hdrs, raw = admin.request_raw("GET", "/api/v1/admin/observability/metrics", headers={"Accept": "text/plain"})
        if st != 200:
            raise AssertionError(f"Prometheus 抓取失败: HTTP {st}")
        ct = hdrs.get("content-type", "")
        if "text/plain" not in ct or "0.0.4" not in ct:
            raise AssertionError(f"Prometheus Content-Type 非预期: {ct}")
        if "no-store" not in hdrs.get("cache-control", "").lower():
            raise AssertionError("Prometheus 端点缺少 Cache-Control: no-store")
        prom_parsed = parse_prometheus_text(raw.decode("utf-8"))
        for required_metric, required_type in (
            ("campus_http_requests_total", "counter"),
            ("campus_http_request_duration_ms", "gauge"),
            ("campus_http_inflight_requests", "gauge"),
            ("campus_jvm_memory_used_bytes", "gauge"),
            ("campus_jvm_memory_max_bytes", "gauge"),
            ("campus_jvm_threads_live", "gauge"),
            ("campus_jvm_gc_count_total", "counter"),
            ("campus_jvm_gc_time_ms_total", "counter"),
            ("campus_uptime_seconds", "gauge"),
        ):
            if prom_parsed["types"].get(required_metric) != required_type:
                raise AssertionError(f"Prometheus 缺少或类型错误指标 {required_metric}: {prom_parsed['types'].get(required_metric)}")
        if mode == "self-test":
            has_norm_route = any(
                s["name"] == "campus_http_requests_total"
                and s["labels"].get("route") == "/api/v1/products/{id}"
                and s["labels"].get("status_class") == "2xx"
                and s["value"] >= 3
                for s in prom_parsed["samples"]
            )
            if not has_norm_route:
                raise AssertionError("Prometheus 样本缺少归一化路由 /api/v1/products/{id} 计数")
        record("observability_prometheus", "PASS", {"sampleCount": len(prom_parsed["samples"])})

        # 5c. 审计日志与游标分页校验。
        page_size = 1 if mode == "self-test" else 2
        seen_ids: set[str] = set()
        cursor: str | None = None
        pages_fetched = 0
        max_pages = 5 if mode == "self-test" else 2
        while pages_fetched < max_pages:
            qs = f"?size={page_size}" + (f"&cursor={urllib.parse.quote(cursor, safe='')}" if cursor else "")
            st, _, raw = admin.request_raw("GET", "/api/v1/admin/audit-logs" + qs)
            audit_resp = json.loads(raw.decode("utf-8"))
            if st != 200 or audit_resp.get("code") != "0000":
                raise AssertionError(f"审计日志分页查询失败: HTTP {st} code={audit_resp.get('code')}")
            page = audit_resp["data"]
            items = page.get("items", [])
            for item in items:
                item_id = item["id"]
                if item_id in seen_ids:
                    raise AssertionError(f"审计游标分页出现重复记录: {item_id}")
                seen_ids.add(item_id)
                detail = item.get("detail") or ""
                if re.search(r"Bearer\s+[A-Za-z0-9._-]{6,}", detail):
                    raise AssertionError("审计日志 detail 疑似泄露未脱敏 Bearer 凭证")
            pages_fetched += 1
            if not page.get("hasNext"):
                if page.get("nextCursor"):
                    raise AssertionError(f"hasNext=false 时不应返回 nextCursor: {page.get('nextCursor')}")
                break
            cursor = page.get("nextCursor")
            if not cursor or not AUDIT_CURSOR_RE.fullmatch(cursor):
                raise AssertionError(f"hasNext=true 但 nextCursor 非法: {cursor!r}")
        if mode == "self-test" and len(seen_ids) != 3:
            raise AssertionError(f"自检审计游标分页应遍历全部 3 条记录，实际 {len(seen_ids)}")
        record("audit_cursor_pagination", "PASS", {"pagesFetched": pages_fetched, "uniqueItems": len(seen_ids)})

        # 5d. 两阶段 SSE 流式响应头与帧协议校验。
        sse_trace_id = "80e1afed08e019fc1110464cfa66635c"
        sse_parent_span = "7a085853722dc6d2"
        st, hdrs, raw = admin.request_raw(
            "POST",
            "/api/v1/ai/chat/stream",
            body={"question": "推荐一款校园低糖乌龙茶"},
            headers={
                "Accept": "text/event-stream",
                "traceparent": f"00-{sse_trace_id}-{sse_parent_span}-01",
            },
            include_csrf=True,
        )
        if st != 200:
            raise AssertionError(f"POST /api/v1/ai/chat/stream 期望 HTTP 200，实际 {st}")
        sse_ct = hdrs.get("content-type", "").lower()
        if "text/event-stream" not in sse_ct:
            raise AssertionError(f"SSE Content-Type 必须为 text/event-stream，实际={sse_ct}")
        if "gzip" in hdrs.get("content-encoding", "").lower():
            raise AssertionError("SSE 响应不得启用 gzip 压缩缓冲")
        sse_tp = parse_traceparent(hdrs.get("traceparent"))
        if sse_tp is None or sse_tp[0] != sse_trace_id or sse_tp[1] == sse_parent_span:
            raise AssertionError(f"SSE 响应 traceparent 透传失败: {hdrs.get('traceparent')}")
        events = parse_sse_events(raw)
        event_names = [e["event"] for e in events]
        if mode == "self-test":
            for required_ev in ("started", "proposal_preview", "delta", "completed"):
                if required_ev not in event_names:
                    raise AssertionError(f"SSE 事件流缺少 {required_ev}: {event_names}")
            started_idx = event_names.index("started")
            preview_idx = event_names.index("proposal_preview")
            first_delta_idx = event_names.index("delta")
            completed_idx = event_names.index("completed")
            if not (started_idx < preview_idx < first_delta_idx < completed_idx):
                raise AssertionError(f"SSE 两阶段事件顺序非法（应为 started -> proposal_preview -> delta -> completed）: {event_names}")
            preview_ev = next(e for e in events if e["event"] == "proposal_preview")
            preview_payload = preview_ev["data"]["data"]
            if preview_payload.get("preview") is not True or not preview_payload.get("items"):
                raise AssertionError(f"proposal_preview 载荷结构异常: {preview_payload}")
            accumulated = "".join(e["data"]["data"]["text"] for e in events if e["event"] == "delta")
            completed_ev = next(e for e in events if e["event"] == "completed")
            completed_answer = completed_ev["data"]["data"]["answer"]
            if accumulated != "推荐这款校园冰镇乌龙茶，低糖解腻更提神！" or completed_answer != accumulated:
                raise AssertionError(f"SSE 增量拼接与最终答案不一致: delta={accumulated!r} completed={completed_answer!r}")
        else:
            if not events or ("completed" not in event_names and "failed" not in event_names):
                raise AssertionError(f"实时 SSE 流未包含终态事件: {event_names}")
        record("sse_two_phase_stream", "PASS", {"events": event_names})

    return {
        "timestamp": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "mode": mode,
        "baseUrl": base_url,
        "status": "PASS",
        "passed": sum(1 for c in checks if c["status"] == "PASS"),
        "skipped": sum(1 for c in checks if c["status"] == "SKIPPED"),
        "checks": checks,
    }


def resolve_verify_output(output: Path | None, default_name: str) -> Path:
    """严格约束输出文件只落在 var/verify/ 下，避免污染跟踪目录或 docs/testing/evidence/。"""
    if output is None:
        candidate = (VERIFY_ROOT / default_name).resolve()
    else:
        candidate = (output if output.is_absolute() else (ROOT / output)).resolve()
    try:
        candidate.relative_to(VERIFY_ROOT)
    except ValueError as err:
        raise ValueError(f"输出路径仅允许位于 var/verify/ 目录下，实际={candidate}") from err
    return candidate


def main() -> int:
    parser = argparse.ArgumentParser(description="Wave 2 全栈回环与实时冒烟验收 CLI（纯 stdlib）")
    target = parser.add_mutually_exclusive_group(required=True)
    target.add_argument("--base-url", help="本地运行中的后端基址，例如 http://127.0.0.1:8091")
    target.add_argument("--self-test", action="store_true", help="启动 127.0.0.1:0 最小回环服务并端到端自验所有协议")
    parser.add_argument("--admin-username", default=os.getenv("ADMIN_USERNAME"), help="可选：实时模式下的管理员用户名")
    parser.add_argument("--admin-password", default=os.getenv("ADMIN_PASSWORD"), help="可选：实时模式下的管理员密码")
    parser.add_argument("--timeout", type=float, default=30.0, help="单次 HTTP 请求超时秒数（默认 30）")
    parser.add_argument("--output", type=Path, help="JSON 汇总输出路径（仅允许写入 var/verify/）")
    args = parser.parse_args()

    if args.self_test:
        out_path = resolve_verify_output(args.output, "smoke-wave2-self-test.json")
        ephemeral_user = "wave2_self_test_admin"
        ephemeral_pass = secrets.token_urlsafe(18)
        server, thread = start_mock_wave2_server(ephemeral_user, ephemeral_pass)
        try:
            port = server.server_address[1]
            report = run_smoke(
                base_url=f"http://127.0.0.1:{port}",
                mode="self-test",
                admin_username=ephemeral_user,
                admin_password=ephemeral_pass,
                timeout=args.timeout,
            )
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=5.0)
    else:
        out_path = resolve_verify_output(args.output, "smoke-wave2-live.json")
        report = run_smoke(
            base_url=args.base_url,
            mode="live",
            admin_username=args.admin_username,
            admin_password=args.admin_password,
            timeout=args.timeout,
        )

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
