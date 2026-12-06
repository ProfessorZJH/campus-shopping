#!/usr/bin/env python3
"""Wave 3 Performance Micro-Benchmark & SLO Regression Harness (stdlib-only).

Supports two execution modes:
1. --self-test: Fast (<5s), deterministic in-process loopback benchmarks measuring:
   - HTTP JSON throughput & P50/P95/P99 latencies
   - Two-phase SSE first-byte (TTFB) & stream-completion P50/P95/P99 latencies
   - L1/L2 cache hit vs cold-miss speedup ratio & single-flight stampede coalescing
   - Multi-thread concurrent contention throughput
   - Strict SLO budget pass/fail verification (prints structured JSON; exits 0 on PASS, 1 on breach)
2. --live --base-url <url>: Live benchmark mode against a running Java instance
   (/api/v1/products, /api/v1/categories, /api/v1/discovery/home by default)
   with configurable concurrency, request count, and SLO thresholds.

Never writes outside var/verify/ (or an explicit temporary directory in tests), leaving zero dirty files.
"""
from __future__ import annotations

import argparse
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import math
from pathlib import Path
import secrets
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
VERIFY_DIR = (ROOT / "var" / "verify").resolve()
DEFAULT_LIVE_ENDPOINTS: tuple[str, ...] = (
    "/api/v1/products",
    "/api/v1/categories",
    "/api/v1/discovery/home",
)


@dataclass(frozen=True)
class SloBudgets:
    max_http_p95_ms: float = 250.0
    max_http_p99_ms: float = 500.0
    max_sse_ttfb_p95_ms: float = 250.0
    max_sse_completion_p99_ms: float = 600.0
    max_contention_p95_ms: float = 300.0
    max_error_rate: float = 0.0
    min_cache_speedup_ratio: float = 3.0


def percentile(values: list[float], q: float) -> float:
    """Nearest-rank percentile over latency samples in milliseconds (0.0 <= q <= 1.0)."""
    if not values:
        return 0.0
    if q <= 0.0:
        return round(min(values), 3)
    ordered = sorted(values)
    if q >= 1.0:
        return round(ordered[-1], 3)
    idx = max(0, min(len(ordered) - 1, math.ceil(q * len(ordered)) - 1))
    return round(ordered[idx], 3)


def summarize_latencies(latencies_ms: list[float], elapsed_sec: float, error_count: int = 0) -> dict:
    total = len(latencies_ms)
    errors = max(0, min(total, error_count))
    success = total - errors
    ordered = sorted(latencies_ms)
    return {
        "totalRequests": total,
        "successCount": success,
        "errorCount": errors,
        "errorRate": round(errors / total, 4) if total else 0.0,
        "achievedRps": round(total / max(elapsed_sec, 0.0001), 2),
        "meanMs": round(sum(ordered) / total, 3) if total else 0.0,
        "p50Ms": percentile(ordered, 0.50),
        "p95Ms": percentile(ordered, 0.95),
        "p99Ms": percentile(ordered, 0.99),
        "maxMs": round(ordered[-1], 3) if ordered else 0.0,
    }


def _is_finite_number(value: object) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def evaluate_perf_slo(metrics: dict, budgets: SloBudgets) -> dict:
    """Evaluate collected benchmark metrics against strict Wave 3 SLO budgets."""
    violations: list[str] = []

    for budget_name, budget_val in (
        ("maxHttpP95Ms", budgets.max_http_p95_ms),
        ("maxHttpP99Ms", budgets.max_http_p99_ms),
        ("maxSseTtfbP95Ms", budgets.max_sse_ttfb_p95_ms),
        ("maxSseCompletionP99Ms", budgets.max_sse_completion_p99_ms),
        ("maxContentionP95Ms", budgets.max_contention_p95_ms),
        ("maxErrorRate", budgets.max_error_rate),
        ("minCacheSpeedupRatio", budgets.min_cache_speedup_ratio),
    ):
        if not _is_finite_number(budget_val) or budget_val < 0.0:
            violations.append(f"invalid non-finite or negative budget {budget_name}={budget_val}")

    http_json = metrics.get("httpJson") or {}
    if http_json.get("totalRequests", 0) <= 0:
        violations.append("httpJson.totalRequests == 0")
    else:
        if not _is_finite_number(http_json.get("p95Ms")) or http_json["p95Ms"] > budgets.max_http_p95_ms:
            violations.append(
                f"httpJson.p95Ms={http_json.get('p95Ms')} exceeded budget {budgets.max_http_p95_ms}"
            )
        if not _is_finite_number(http_json.get("p99Ms")) or http_json["p99Ms"] > budgets.max_http_p99_ms:
            violations.append(
                f"httpJson.p99Ms={http_json.get('p99Ms')} exceeded budget {budgets.max_http_p99_ms}"
            )
        if not _is_finite_number(http_json.get("errorRate")) or http_json["errorRate"] > budgets.max_error_rate:
            violations.append(
                f"httpJson.errorRate={http_json.get('errorRate')} exceeded budget {budgets.max_error_rate}"
            )

    sse = metrics.get("sseStream")
    if sse is not None:
        if sse.get("totalStreams", 0) <= 0:
            violations.append("sseStream.totalStreams == 0")
        else:
            if not _is_finite_number(sse.get("ttfbP95Ms")) or sse["ttfbP95Ms"] > budgets.max_sse_ttfb_p95_ms:
                violations.append(
                    f"sseStream.ttfbP95Ms={sse.get('ttfbP95Ms')} exceeded budget {budgets.max_sse_ttfb_p95_ms}"
                )
            if (
                not _is_finite_number(sse.get("completionP99Ms"))
                or sse["completionP99Ms"] > budgets.max_sse_completion_p99_ms
            ):
                violations.append(
                    f"sseStream.completionP99Ms={sse.get('completionP99Ms')} exceeded budget {budgets.max_sse_completion_p99_ms}"
                )
            if not _is_finite_number(sse.get("errorRate")) or sse["errorRate"] > budgets.max_error_rate:
                violations.append(
                    f"sseStream.errorRate={sse.get('errorRate')} exceeded budget {budgets.max_error_rate}"
                )

    cache = metrics.get("cacheSpeedup")
    if cache is not None:
        ratio = cache.get("speedupRatio")
        if not _is_finite_number(ratio) or ratio < budgets.min_cache_speedup_ratio:
            violations.append(
                f"cacheSpeedup.speedupRatio={ratio} below minimum {budgets.min_cache_speedup_ratio}"
            )
        if cache.get("singleFlightCoalesced") is not True:
            violations.append("cacheSpeedup.singleFlightCoalesced is not True")

    contention = metrics.get("concurrentContention")
    if contention is not None:
        if contention.get("totalRequests", 0) <= 0:
            violations.append("concurrentContention.totalRequests == 0")
        else:
            if not _is_finite_number(contention.get("p95Ms")) or contention["p95Ms"] > budgets.max_contention_p95_ms:
                violations.append(
                    f"concurrentContention.p95Ms={contention.get('p95Ms')} exceeded budget {budgets.max_contention_p95_ms}"
                )
            if not _is_finite_number(contention.get("errorRate")) or contention["errorRate"] > budgets.max_error_rate:
                violations.append(
                    f"concurrentContention.errorRate={contention.get('errorRate')} exceeded budget {budgets.max_error_rate}"
                )

    return {
        "passed": len(violations) == 0,
        "budgets": {
            "maxHttpP95Ms": budgets.max_http_p95_ms,
            "maxHttpP99Ms": budgets.max_http_p99_ms,
            "maxSseTtfbP95Ms": budgets.max_sse_ttfb_p95_ms,
            "maxSseCompletionP99Ms": budgets.max_sse_completion_p99_ms,
            "maxContentionP95Ms": budgets.max_contention_p95_ms,
            "maxErrorRate": budgets.max_error_rate,
            "minCacheSpeedupRatio": budgets.min_cache_speedup_ratio,
        },
        "violations": violations,
    }


def resolve_safe_output(output: Path | None, default_filename: str) -> Path:
    """Allow output only inside var/verify/ or system temp dir so repo tree stays 100% clean."""
    if output is None:
        return VERIFY_DIR / default_filename
    candidate = (output if output.is_absolute() else (ROOT / output)).resolve()
    temp_root = Path(tempfile.gettempdir()).resolve()
    for allowed_root in (VERIFY_DIR, temp_root):
        try:
            candidate.relative_to(allowed_root)
            return candidate
        except ValueError:
            continue
    raise ValueError(f"Output path must reside inside var/verify/ or system temp dir, got: {candidate}")


def _mint_traceparent() -> str:
    return f"00-{secrets.token_hex(16)}-{secrets.token_hex(8)}-01"


class _SingleFlightLruCache:
    """Deterministic in-process L1 LRU + single-flight cache harness mirroring DisplayCache semantics."""

    def __init__(self, max_entries: int = 128) -> None:
        self._max_entries = max_entries
        self._lock = threading.Lock()
        self._store: OrderedDict[str, str] = OrderedDict()
        self._in_flight: dict[str, threading.Event] = {}
        self.l1_hits = 0
        self.misses = 0
        self.coalesced_waiters = 0

    def read_json(self, key: str, loader) -> dict:
        with self._lock:
            payload = self._store.get(key)
            if payload is not None:
                self._store.move_to_end(key)
                self.l1_hits += 1
                return json.loads(payload)
            flight = self._in_flight.get(key)
            if flight is None:
                flight = threading.Event()
                self._in_flight[key] = flight
                leader = True
            else:
                self.coalesced_waiters += 1
                leader = False

        if not leader:
            flight.wait(timeout=5.0)
            with self._lock:
                cached = self._store.get(key)
            if cached is not None:
                return json.loads(cached)

        try:
            fresh = loader()
            encoded = json.dumps(fresh, ensure_ascii=False)
            with self._lock:
                self.misses += 1
                self._store[key] = encoded
                self._store.move_to_end(key)
                while len(self._store) > self._max_entries:
                    self._store.popitem(last=False)
            return json.loads(encoded)
        finally:
            if leader:
                done = None
                with self._lock:
                    if self._in_flight.get(key) is flight:
                        done = self._in_flight.pop(key)
                if done is not None:
                    done.set()


def _start_loopback_perf_server() -> tuple[ThreadingHTTPServer, threading.Thread]:
    products_payload = json.dumps(
        {
            "code": "0000",
            "info": "成功",
            "data": [
                {"productId": "prod-1", "title": "校园无糖乌龙茶", "minPriceCent": 550},
                {"productId": "prod-2", "title": "现萃冰美式", "minPriceCent": 890},
            ],
        },
        ensure_ascii=False,
    ).encode("utf-8")
    categories_payload = json.dumps(
        {
            "code": "0000",
            "info": "成功",
            "data": [{"code": "DRINK", "name": "饮品"}, {"code": "SNACK", "name": "零食"}],
        },
        ensure_ascii=False,
    ).encode("utf-8")
    discovery_payload = json.dumps(
        {
            "code": "0000",
            "info": "成功",
            "data": {"hotKeywords": ["无糖乌龙茶", "美式"], "featuredCount": 2},
        },
        ensure_ascii=False,
    ).encode("utf-8")
    origin_payload = json.dumps(
        {"code": "0000", "info": "成功", "data": {"skuId": "sku-origin-1", "available": 42}},
        ensure_ascii=False,
    ).encode("utf-8")

    sse_frames = [
        b'event: started\ndata: {"mode":"STREAMING"}\n\n',
        b'event: proposal_preview\ndata: {"recommendations":[{"skuId":"sku-1","quantity":1,"reason":"low-sugar"}],"note":"preview"}\n\n',
        b'event: delta\ndata: {"text":"\xe6\x8e\xa8\xe8\x8d\x90\xe6\x97\xa0\xe7\xb3\x96"}\n\n',
        b'event: delta\ndata: {"text":"\xe4\xb9\x8c\xe9\xbe\x99\xe8\x8c\xb6"}\n\n',
        b'event: completed\ndata: {"answer":"\xe6\x8e\xa8\xe8\x8d\x90\xe6\x97\xa0\xe7\xb3\x96\xe4\xb9\x8c\xe9\xbe\x99\xe8\x8c\xb6","mode":"LLM"}\n\n',
    ]

    class PerfStubHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args) -> None:  # noqa: A002
            return

        def _write_json(self, status: int, body: bytes) -> None:
            tp = self.headers.get("traceparent") or _mint_traceparent()
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            self.send_header("traceparent", tp)
            self.send_header("X-Request-ID", secrets.token_hex(8))
            self.end_headers()
            self.close_connection = True
            self.wfile.write(body)

        def do_GET(self) -> None:  # noqa: N802
            path = self.path.split("?", 1)[0]
            if path in ("/api/v1/products", "/api/v1/products/page"):
                self._write_json(200, products_payload)
            elif path == "/api/v1/categories":
                self._write_json(200, categories_payload)
            elif path == "/api/v1/discovery/home":
                self._write_json(200, discovery_payload)
            elif path == "/internal/origin-db":
                # 模拟数据库冷读回源固定开销，使缓存加速比在任意机器上具备可重复物理意义。
                time.sleep(0.005)
                self._write_json(200, origin_payload)
            else:
                self._write_json(404, b'{"code":"0404","info":"not found"}')

        def do_POST(self) -> None:  # noqa: N802
            length = int(self.headers.get("Content-Length", "0"))
            if length > 0:
                _ = self.rfile.read(length)
            if self.path.split("?", 1)[0] == "/api/v1/ai/chat/stream":
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Connection", "close")
                self.send_header("traceparent", self.headers.get("traceparent") or _mint_traceparent())
                self.end_headers()
                for idx, frame in enumerate(sse_frames):
                    if idx == 2:
                        time.sleep(0.001)
                    self.wfile.write(frame)
                    self.wfile.flush()
                return
            self._write_json(404, b'{"code":"0404","info":"not found"}')

    class FastThreadingHTTPServer(ThreadingHTTPServer):
        request_queue_size = 128
        daemon_threads = True

    server = FastThreadingHTTPServer(("127.0.0.1", 0), PerfStubHandler)
    thread = threading.Thread(target=server.serve_forever, name="w3-perf-loopback", daemon=True)
    thread.start()
    return server, thread


def benchmark_http_json(
    base_url: str,
    endpoints: list[str],
    concurrency: int,
    total_requests: int,
    timeout: float,
) -> dict:
    base = base_url.rstrip("/")
    urls = [f"{base}{ep if ep.startswith('/') else '/' + ep}" for ep in endpoints]
    latencies: list[float] = []
    errors = 0
    lock = threading.Lock()
    counter = [0]

    def worker() -> None:
        nonlocal errors
        while True:
            with lock:
                idx = counter[0]
                if idx >= total_requests:
                    return
                counter[0] = idx + 1
            url = urls[idx % len(urls)]
            req = urllib.request.Request(
                url,
                method="GET",
                headers={"Accept": "application/json", "traceparent": _mint_traceparent()},
            )
            t0 = time.perf_counter()
            ok = False
            try:
                with urllib.request.urlopen(req, timeout=timeout) as resp:
                    raw = resp.read()
                    ok = 200 <= resp.status < 300 and len(raw) > 0
            except (urllib.error.URLError, http.client.HTTPException, TimeoutError, OSError):
                ok = False
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            with lock:
                latencies.append(elapsed_ms)
                if not ok:
                    errors += 1

    started = time.perf_counter()
    with ThreadPoolExecutor(max_workers=max(1, concurrency)) as pool:
        futures = [pool.submit(worker) for _ in range(max(1, concurrency))]
        for f in futures:
            f.result()
    elapsed = time.perf_counter() - started
    summary = summarize_latencies(latencies, elapsed, errors)
    summary["endpoints"] = list(endpoints)
    summary["concurrency"] = concurrency
    return summary


def benchmark_sse_stream(host: str, port: int, concurrency: int, total_streams: int, timeout: float) -> dict:
    ttfb_samples: list[float] = []
    completion_samples: list[float] = []
    errors = 0
    lock = threading.Lock()
    counter = [0]
    body_bytes = json.dumps({"question": "推荐校园无糖乌龙茶"}).encode("utf-8")

    def stream_worker() -> None:
        nonlocal errors
        while True:
            with lock:
                idx = counter[0]
                if idx >= total_streams:
                    return
                counter[0] = idx + 1
            t0 = time.perf_counter()
            first_byte_ms: float | None = None
            saw_completed = False
            ok = False
            conn = http.client.HTTPConnection(host, port, timeout=timeout)
            try:
                conn.request(
                    "POST",
                    "/api/v1/ai/chat/stream",
                    body=body_bytes,
                    headers={
                        "Content-Type": "application/json",
                        "Accept": "text/event-stream",
                        "traceparent": _mint_traceparent(),
                    },
                )
                resp = conn.getresponse()
                if resp.status == 200:
                    while True:
                        line = resp.fp.readline()
                        if not line:
                            break
                        if first_byte_ms is None and line.strip():
                            first_byte_ms = (time.perf_counter() - t0) * 1000.0
                        if line.startswith(b"event: completed"):
                            saw_completed = True
                    ok = first_byte_ms is not None and saw_completed
            except (OSError, http.client.HTTPException):
                ok = False
            finally:
                conn.close()
            total_ms = (time.perf_counter() - t0) * 1000.0
            with lock:
                ttfb_samples.append(first_byte_ms if first_byte_ms is not None else total_ms)
                completion_samples.append(total_ms)
                if not ok:
                    errors += 1

    started = time.perf_counter()
    with ThreadPoolExecutor(max_workers=max(1, concurrency)) as pool:
        futures = [pool.submit(stream_worker) for _ in range(max(1, concurrency))]
        for f in futures:
            f.result()
    elapsed = time.perf_counter() - started
    total = len(completion_samples)
    return {
        "totalStreams": total,
        "errorCount": errors,
        "errorRate": round(errors / total, 4) if total else 0.0,
        "achievedStreamsPerSec": round(total / max(elapsed, 0.0001), 2),
        "ttfbP50Ms": percentile(ttfb_samples, 0.50),
        "ttfbP95Ms": percentile(ttfb_samples, 0.95),
        "ttfbP99Ms": percentile(ttfb_samples, 0.99),
        "completionP50Ms": percentile(completion_samples, 0.50),
        "completionP95Ms": percentile(completion_samples, 0.95),
        "completionP99Ms": percentile(completion_samples, 0.99),
    }


def benchmark_cache_speedup(origin_url: str, timeout: float) -> dict:
    cache = _SingleFlightLruCache(max_entries=128)
    origin_loads = 0
    origin_lock = threading.Lock()

    def fetch_origin() -> dict:
        nonlocal origin_loads
        with origin_lock:
            origin_loads += 1
        req = urllib.request.Request(origin_url, method="GET", headers={"Accept": "application/json"})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))

    # 1. 测量 8 个冷键真实回源延迟。
    cold_latencies: list[float] = []
    for i in range(8):
        t0 = time.perf_counter()
        payload = cache.read_json(f"cold:{i}", fetch_origin)
        cold_latencies.append((time.perf_counter() - t0) * 1000.0)
        assert payload.get("code") == "0000"

    # 2. 测量 16 并发线程同时争抢同一未命中冷键的单飞合流效果。
    loads_before_stampede = origin_loads
    barrier = threading.Barrier(16)

    def stampede_caller() -> dict:
        barrier.wait(timeout=5.0)
        return cache.read_json("stampede:hot-sku", fetch_origin)

    with ThreadPoolExecutor(max_workers=16) as pool:
        results = [f.result() for f in [pool.submit(stampede_caller) for _ in range(16)]]
    stampede_loads = origin_loads - loads_before_stampede
    coalesced_ok = stampede_loads == 1 and all(r.get("code") == "0000" for r in results)

    # 3. 测量 160 次热键 L1 JSON 快照命中延迟。
    hot_latencies: list[float] = []
    for i in range(160):
        t0 = time.perf_counter()
        _ = cache.read_json(f"cold:{i % 8}", fetch_origin)
        hot_latencies.append((time.perf_counter() - t0) * 1000.0)

    cold_mean = sum(cold_latencies) / len(cold_latencies)
    hot_mean = sum(hot_latencies) / len(hot_latencies)
    speedup = round(cold_mean / max(hot_mean, 0.001), 2)
    return {
        "coldSamples": len(cold_latencies),
        "hotSamples": len(hot_latencies),
        "coldMissMeanMs": round(cold_mean, 3),
        "coldMissP95Ms": percentile(cold_latencies, 0.95),
        "hotHitMeanMs": round(hot_mean, 4),
        "hotHitP95Ms": percentile(hot_latencies, 0.95),
        "speedupRatio": speedup,
        "stampedeConcurrentCallers": 16,
        "stampedeOriginLoads": stampede_loads,
        "singleFlightCoalesced": coalesced_ok,
    }


def benchmark_concurrent_contention(base_url: str, endpoint: str, workers: int, ops_per_worker: int, timeout: float) -> dict:
    shared_cache = _SingleFlightLruCache(max_entries=64)
    normalized_ep = endpoint if endpoint.startswith("/") else "/" + endpoint
    target_url = f"{base_url.rstrip('/')}{normalized_ep}"
    latencies: list[float] = []
    errors = 0
    lock = threading.Lock()
    barrier = threading.Barrier(max(1, workers))

    def load_http() -> dict:
        req = urllib.request.Request(target_url, method="GET", headers={"Accept": "application/json"})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def worker(worker_id: int) -> None:
        nonlocal errors
        local_lat: list[float] = []
        local_err = 0
        barrier.wait(timeout=5.0)
        for step in range(ops_per_worker):
            t0 = time.perf_counter()
            ok = True
            try:
                if step % 4 == 0:
                    data = load_http()
                    ok = isinstance(data, dict)
                else:
                    data = shared_cache.read_json(f"contend:{(worker_id + step) % 12}", load_http)
                    ok = isinstance(data, dict)
            except Exception:
                ok = False
            local_lat.append((time.perf_counter() - t0) * 1000.0)
            if not ok:
                local_err += 1
        with lock:
            latencies.extend(local_lat)
            errors += local_err

    started = time.perf_counter()
    with ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
        futures = [pool.submit(worker, w) for w in range(max(1, workers))]
        for f in futures:
            f.result()
    elapsed = time.perf_counter() - started
    summary = summarize_latencies(latencies, elapsed, errors)
    summary["workers"] = workers
    summary["opsPerWorker"] = ops_per_worker
    return summary


def run_self_test(budgets: SloBudgets, output: Path | None = None, write_report: bool = False) -> tuple[int, dict]:
    target_path = resolve_safe_output(output, "wave3-perf-self-test.json") if (write_report or output is not None) else None
    t_start = time.perf_counter()
    server, thread = _start_loopback_perf_server()
    try:
        port = server.server_address[1]
        base_url = f"http://127.0.0.1:{port}"
        http_metrics = benchmark_http_json(
            base_url=base_url,
            endpoints=list(DEFAULT_LIVE_ENDPOINTS),
            concurrency=6,
            total_requests=90,
            timeout=3.0,
        )
        sse_metrics = benchmark_sse_stream(
            host="127.0.0.1",
            port=port,
            concurrency=4,
            total_streams=20,
            timeout=3.0,
        )
        cache_metrics = benchmark_cache_speedup(
            origin_url=f"{base_url}/internal/origin-db",
            timeout=3.0,
        )
        contention_metrics = benchmark_concurrent_contention(
            base_url=base_url,
            endpoint="/api/v1/products",
            workers=8,
            ops_per_worker=30,
            timeout=3.0,
        )
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=3.0)

    metrics = {
        "httpJson": http_metrics,
        "sseStream": sse_metrics,
        "cacheSpeedup": cache_metrics,
        "concurrentContention": contention_metrics,
    }
    slo = evaluate_perf_slo(metrics, budgets)
    total_elapsed_sec = round(time.perf_counter() - t_start, 3)
    report = {
        "status": "PASS" if slo["passed"] else "FAIL",
        "mode": "self-test",
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "elapsedSec": total_elapsed_sec,
        "metrics": metrics,
        "slo": slo,
    }
    if target_path is not None:
        target_path.parent.mkdir(parents=True, exist_ok=True)
        target_path.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return (0 if slo["passed"] else 1), report


def run_live_benchmark(
    base_url: str,
    endpoints: list[str],
    concurrency: int,
    total_requests: int,
    timeout: float,
    budgets: SloBudgets,
    output: Path | None = None,
) -> tuple[int, dict]:
    target_path = resolve_safe_output(output, "wave3-perf-live.json") if output is not None else None
    t_start = time.perf_counter()
    parsed = urllib.parse.urlparse(base_url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError(f"Invalid --base-url: {base_url}")

    http_metrics = benchmark_http_json(
        base_url=base_url,
        endpoints=endpoints,
        concurrency=concurrency,
        total_requests=total_requests,
        timeout=timeout,
    )
    contention_metrics = benchmark_concurrent_contention(
        base_url=base_url,
        endpoint=endpoints[0],
        workers=max(2, min(concurrency, 16)),
        ops_per_worker=max(10, total_requests // max(1, concurrency)),
        timeout=timeout,
    )
    metrics = {
        "httpJson": http_metrics,
        "concurrentContention": contention_metrics,
    }
    slo = evaluate_perf_slo(metrics, budgets)
    report = {
        "status": "PASS" if slo["passed"] else "FAIL",
        "mode": "live",
        "baseUrl": base_url,
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "elapsedSec": round(time.perf_counter() - t_start, 3),
        "metrics": metrics,
        "slo": slo,
    }
    if target_path is not None:
        target_path.parent.mkdir(parents=True, exist_ok=True)
        target_path.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return (0 if slo["passed"] else 1), report


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Wave 3 Performance Micro-Benchmark & SLO Regression Harness")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--self-test", action="store_true", help="Run fast deterministic in-process loopback benchmarks")
    mode.add_argument("--live", action="store_true", help="Run benchmark against a live running Java instance")

    parser.add_argument("--base-url", default="http://127.0.0.1:8091", help="Target server base URL for --live mode")
    parser.add_argument(
        "--endpoints",
        default=",".join(DEFAULT_LIVE_ENDPOINTS),
        help="Comma-separated GET endpoints for --live mode",
    )
    parser.add_argument("--concurrency", type=int, default=8, help="Concurrent worker count for --live mode (1..128)")
    parser.add_argument("--requests", type=int, default=120, help="Total HTTP requests for --live mode")
    parser.add_argument("--timeout", type=float, default=5.0, help="Per-request socket timeout in seconds")

    parser.add_argument("--slo-http-p95-ms", type=float, default=250.0, help="Max allowed HTTP JSON P95 latency (ms)")
    parser.add_argument("--slo-http-p99-ms", type=float, default=500.0, help="Max allowed HTTP JSON P99 latency (ms)")
    parser.add_argument("--slo-sse-ttfb-p95-ms", type=float, default=250.0, help="Max allowed SSE TTFB P95 latency (ms)")
    parser.add_argument(
        "--slo-sse-completion-p99-ms",
        type=float,
        default=600.0,
        help="Max allowed SSE full-stream completion P99 latency (ms)",
    )
    parser.add_argument(
        "--slo-contention-p95-ms",
        type=float,
        default=300.0,
        help="Max allowed concurrent contention P95 latency (ms)",
    )
    parser.add_argument("--slo-max-error-rate", type=float, default=0.0, help="Max allowed error rate (0.0..1.0)")
    parser.add_argument("--slo-min-cache-speedup", type=float, default=3.0, help="Minimum cache hit vs cold-miss speedup ratio")
    parser.add_argument("--output", type=Path, default=None, help="Optional JSON report path inside var/verify/")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(sys.argv[1:] if argv is None else argv)

    if args.concurrency < 1 or args.concurrency > 128:
        print(json.dumps({"status": "FAIL", "error": "--concurrency must be between 1 and 128"}), file=sys.stderr)
        return 1
    if args.requests < 1:
        print(json.dumps({"status": "FAIL", "error": "--requests must be >= 1"}), file=sys.stderr)
        return 1

    budgets = SloBudgets(
        max_http_p95_ms=args.slo_http_p95_ms,
        max_http_p99_ms=args.slo_http_p99_ms,
        max_sse_ttfb_p95_ms=args.slo_sse_ttfb_p95_ms,
        max_sse_completion_p99_ms=args.slo_sse_completion_p99_ms,
        max_contention_p95_ms=args.slo_contention_p95_ms,
        max_error_rate=args.slo_max_error_rate,
        min_cache_speedup_ratio=args.slo_min_cache_speedup,
    )

    if args.self_test:
        exit_code, report = run_self_test(budgets=budgets, output=args.output, write_report=args.output is not None)
    else:
        endpoints = [ep.strip() for ep in args.endpoints.split(",") if ep.strip()]
        if not endpoints:
            endpoints = list(DEFAULT_LIVE_ENDPOINTS)
        exit_code, report = run_live_benchmark(
            base_url=args.base_url,
            endpoints=endpoints,
            concurrency=args.concurrency,
            total_requests=args.requests,
            timeout=args.timeout,
            budgets=budgets,
            output=args.output,
        )

    print(json.dumps(report, ensure_ascii=False, indent=2))
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
