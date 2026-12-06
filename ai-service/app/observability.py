"""仅记录可公开的故障元数据、W3C 链路标识与有界滑动窗口延迟指标，不记录异常正文、提示词、URL、密钥和业务内容。"""
from __future__ import annotations

from collections import Counter, deque
from contextvars import ContextVar
from functools import wraps
import json
import logging
import math
import re
import secrets
import threading
import time
from typing import Any
import uuid

from .observability_prometheus import (
    _BEARER_RE, _CONTROL_OR_SURROGATE_RE, _CORE_OPERATIONS, _DYNAMIC_SEGMENT_RE,
    _KNOWN_STATIC_ROUTES, _LATENCY_WINDOW_SIZE, _MAX_LABEL_LEN, _MAX_LATENCY_MS,
    _MAX_TRACKED_ERROR_REASONS, _MAX_TRACKED_OPERATIONS, _MAX_TRACKED_ROUTES,
    _MAX_TRACKED_STAGES, _OVERFLOW_LABEL, _PROM_LABEL_ESCAPE_RE, _QUERY_CREDENTIAL_RE,
    _SAFE_IDENT_RE, _SAFE_REASON_RE, _SECRET_ASSIGN_RE, _SK_TOKEN_RE,
    _STAGE_HISTOGRAM_BUCKETS_MS, _STAGE_NAMES, _URL_CREDENTIAL_RE,
    _coerce_finite_nonnegative_ms, _nearest_rank_percentile, _prom_escape,
    _safe_nonneg_float, _safe_nonneg_int, _sanitize_log_token, _sanitize_operation_name,
    _strip_surrogates, build_diagnostics_snapshot, build_stage_timings_snapshot,
    format_prometheus_labels, format_prometheus_sample, normalize_error_reason,
    normalize_route_label, normalize_stage_label_bounded, redact_sensitive_text,
    render_histogram_family, render_prometheus_exposition, render_summary_quantiles,
    resolve_bounded_error_key, resolve_bounded_route, resolve_operation_label,
    safe_log_fields, sync_tracked_non_core_ops, validate_label_name, validate_metric_name,
)

request_id = ContextVar("request_id", default="background")
trace_id = ContextVar("trace_id", default="")
span_id = ContextVar("span_id", default="")
trace_flags = ContextVar("trace_flags", default="01")
_active_gate_tokens: ContextVar[tuple[tuple[str, object], ...]] = ContextVar("_active_gate_tokens", default=())
_last_stage_timings: ContextVar[dict[str, float] | None] = ContextVar("_last_stage_timings", default=None)
_LOCAL_LEASE = object()
_UNSET = object()

logger = logging.getLogger("uvicorn.error")
counts = Counter()
lock = threading.Lock()

_MAX_CONTEXT_TOKEN_STACK = 1024
_MIN_LEASE_TTL_SECONDS = 10
_MAX_LEASE_TTL_SECONDS = 3600
_MAX_GATE_CAPACITY = 10_000
_STAGE_TRACE_WINDOW_SIZE = 64

_latency_samples: dict[str, deque[float]] = {}
_tracked_non_core_ops: set[str] = set()
_route_counts: dict[tuple[str, str], int] = {}
_route_latencies: dict[str, deque[float]] = {}
_tracked_routes: set[str] = set()
_error_reason_counts: dict[tuple[str, str], int] = {}
_tracked_stage_labels: set[str] = set()

_stage_hist_buckets: dict[str, dict[float, int]] = {
    stage: {le: 0 for le in _STAGE_HISTOGRAM_BUCKETS_MS} for stage in _STAGE_NAMES
}
_stage_hist_count: dict[str, int] = {stage: 0 for stage in _STAGE_NAMES}
_stage_hist_sum: dict[str, float] = {stage: 0.0 for stage in _STAGE_NAMES}
_recent_stage_traces: deque[dict[str, Any]] = deque(maxlen=_STAGE_TRACE_WINDOW_SIZE)

_TRACEPARENT_RE = re.compile(r"^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$")
_REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9-]{16,64}$")
_NAMESPACE_STRIP_RE = re.compile(r"[\x00-\x1f\x7f\ud800-\udfff\s]+")

# 分布式并发门控原子 Lua：先清理已过期租约，再检查幂等重入或全局容量并写入带 TTL 保护的本次租约令牌。
_DISTRIBUTED_ACQUIRE_LUA = """
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', tonumber(ARGV[1]))
if redis.call('ZSCORE', KEYS[1], ARGV[4]) then
    redis.call('ZADD', KEYS[1], tonumber(ARGV[2]), ARGV[4])
    redis.call('EXPIRE', KEYS[1], tonumber(ARGV[5]))
    return 1
end
local current = redis.call('ZCARD', KEYS[1])
if current >= tonumber(ARGV[3]) then
    return 0
end
redis.call('ZADD', KEYS[1], tonumber(ARGV[2]), ARGV[4])
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[5]))
return 1
""".strip()

_DISTRIBUTED_RELEASE_LUA = "return redis.call('ZREM', KEYS[1], ARGV[1])"


def _sync_tracked_non_core_ops_unlocked() -> None:
    sync_tracked_non_core_ops(_tracked_non_core_ops, counts, _latency_samples, _error_reason_counts)


def _resolve_operation_label_unlocked(operation: Any) -> str:
    return resolve_operation_label(operation, _tracked_non_core_ops, counts, _latency_samples, _error_reason_counts)


def normalize_stage_label(stage: Any) -> str:
    """规整阶段标签：核心 4 阶段直通，自定义阶段有界收敛到 other。"""
    if isinstance(stage, str) and stage in _STAGE_NAMES:
        return stage
    with lock:
        return normalize_stage_label_bounded(stage, _tracked_stage_labels)


def _append_latency_unlocked(store: dict[str, deque[float]], key: str, value: float) -> None:
    store.setdefault(key, deque(maxlen=_LATENCY_WINDOW_SIZE)).append(value)


def record_route_metric(route: str, status_code: int, elapsed_ms: float) -> str:
    """记录有界基数路由请求计数与滑动窗口耗时；高基数未知路径自动归并到 other。"""
    norm_route = normalize_route_label(route)
    code_int = _safe_nonneg_int(status_code, default=0)
    status_class = f"{code_int // 100}xx" if 100 <= code_int <= 599 else "unknown"
    latency = _coerce_finite_nonnegative_ms(elapsed_ms)
    with lock:
        tracked = resolve_bounded_route(norm_route, _tracked_routes)
        key = (tracked, status_class)
        _route_counts[key] = _route_counts.get(key, 0) + 1
        if latency is not None:
            _append_latency_unlocked(_route_latencies, tracked, latency)
    return tracked


def record_error_reason(operation: str, error_or_reason: Any) -> tuple[str, str]:
    """按有界基数记录 (operation, reason) 错误原因计数，防止动态异常文案导致标签 OOM。"""
    reason = normalize_error_reason(error_or_reason)
    with lock:
        op = _resolve_operation_label_unlocked(operation)
        key = resolve_bounded_error_key(op, reason, _error_reason_counts)
        _error_reason_counts[key] = _error_reason_counts.get(key, 0) + 1
    return key


def _new_nonzero_hex(num_bytes: int) -> str:
    while True:
        val = secrets.token_hex(num_bytes)
        if any(ch != "0" for ch in val):
            return val


def parse_or_create_traceparent(raw: str | None) -> tuple[str, str, str, str]:
    """校验 W3C traceparent（00-<32hex>-<16hex>-<2hex>），严格拒绝 CRLF/控制字符/非 ASCII，有效时沿用 trace_id 并生成子 span_id。"""
    if isinstance(raw, str) and not any(ord(ch) < 32 or ord(ch) >= 127 for ch in raw):
        match = _TRACEPARENT_RE.fullmatch(raw.strip(" \t"))
        if match:
            tid, parent_sid, flags = match.groups()
            if any(ch != "0" for ch in tid) and any(ch != "0" for ch in parent_sid):
                sid = _new_nonzero_hex(8)
                return tid, sid, flags, f"00-{tid}-{sid}-{flags}"
    tid = _new_nonzero_hex(16)
    sid = _new_nonzero_hex(8)
    flags = "01"
    return tid, sid, flags, f"00-{tid}-{sid}-{flags}"


def format_structured_log(event: str, **fields: Any) -> str:
    """将脱敏后的链路元数据与安全业务指标序列化为单行 JSON，绝不含凭据、提示词或原始换行。"""
    payload: dict[str, str] = {
        "event": _sanitize_log_token(event, fallback="event"),
        "request_id": _sanitize_log_token(request_id.get(), fallback="background"),
        "trace_id": _sanitize_log_token(trace_id.get(), fallback=""),
        "span_id": _sanitize_log_token(span_id.get(), fallback=""),
    }
    payload.update(safe_log_fields(**fields))
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def record_latency(operation: str, elapsed_ms: float) -> None:
    """记录每个操作最近 256 次调用的有限非负耗时样本（拒绝 NaN/Inf/负数并限制基数上限）。"""
    value = _coerce_finite_nonnegative_ms(elapsed_ms)
    if value is None:
        return
    with lock:
        _append_latency_unlocked(_latency_samples, _resolve_operation_label_unlocked(operation), value)


def failure(operation, error):
    raw_status = getattr(getattr(error, "response", None), "status_code", None)
    status = raw_status if isinstance(raw_status, int) and not isinstance(raw_status, bool) else None
    exc_type = normalize_error_reason(error)
    with lock:
        op = _resolve_operation_label_unlocked(operation)
        counts[op + ".failures"] += 1
        counts[op + ".last_failure_at"] = time.time()
        err_key = resolve_bounded_error_key(op, exc_type, _error_reason_counts)
        _error_reason_counts[err_key] = _error_reason_counts.get(err_key, 0) + 1
    logger.warning(
        "dependency_failed operation=%s request_id=%s trace_id=%s span_id=%s exception_type=%s http_status=%s",
        _sanitize_log_token(op), _sanitize_log_token(request_id.get(), fallback="background"),
        _sanitize_log_token(trace_id.get(), fallback=""), _sanitize_log_token(span_id.get(), fallback=""),
        exc_type, status,
    )


def observed(operation):
    def decorate(function):
        @wraps(function)
        def call(*args, **kwargs):
            started = time.perf_counter()
            with lock:
                op = _resolve_operation_label_unlocked(operation)
                counts[op + ".calls"] += 1
            try:
                result = function(*args, **kwargs)
                with lock:
                    counts[op + ".last_success_at"] = time.time()
                return result
            except Exception as error:
                failure(op, error)
                try:
                    setattr(error, "_observed_recorded", True)
                except Exception:
                    pass
                raise
            finally:
                elapsed_float = _coerce_finite_nonnegative_ms(max(0.0, (time.perf_counter() - started) * 1000.0)) or 0.0
                elapsed = round(elapsed_float)
                with lock:
                    counts[op + ".duration_ms"] += elapsed
                    _append_latency_unlocked(_latency_samples, op, elapsed_float)
                logger.info(
                    "dependency_finished operation=%s request_id=%s trace_id=%s span_id=%s duration_ms=%d",
                    _sanitize_log_token(op), _sanitize_log_token(request_id.get(), fallback="background"),
                    _sanitize_log_token(trace_id.get(), fallback=""), _sanitize_log_token(span_id.get(), fallback=""),
                    elapsed,
                )
        return call
    return decorate


def _record_cache(prefix: str, hits: int, misses: int) -> None:
    safe_hits, safe_misses = _safe_nonneg_int(hits, default=0), _safe_nonneg_int(misses, default=0)
    with lock:
        if safe_hits:
            counts[f"{prefix}.cache_hits"] += safe_hits
        if safe_misses:
            counts[f"{prefix}.cache_misses"] += safe_misses


def record_embedding_cache(hits: int = 0, misses: int = 0):
    _record_cache("embedding", hits, misses)


def embedding_cache_hits() -> int:
    with lock:
        return _safe_nonneg_int(counts.get("embedding.cache_hits", 0))


def record_retrieval_cache(hits: int = 0, misses: int = 0) -> None:
    """记录检索结果缓存命中/未命中次数，用于 /v1/diagnostics 与 Prometheus /metrics。"""
    _record_cache("retrieval", hits, misses)


def retrieval_cache_stats() -> dict[str, int]:
    with lock:
        return {
            "hits": _safe_nonneg_int(counts.get("retrieval.cache_hits", 0)),
            "misses": _safe_nonneg_int(counts.get("retrieval.cache_misses", 0)),
        }


def record_stage_timings(
    *, retrieval_ms: float, rerank_ms: float, llm_ms: float, total_ms: float
) -> dict[str, float]:
    """记录导购各阶段耗时（毫秒）到滑动窗口分位数、Prometheus 直方图桶与内部调试链路轨迹，仅记录有限非负数值与脱敏链路元数据。"""
    raw_pairs = (("retrievalMs", retrieval_ms), ("rerankMs", rerank_ms), ("llmMs", llm_ms), ("totalMs", total_ms))
    sanitized_pairs = [(stage, _coerce_finite_nonnegative_ms(val)) for stage, val in raw_pairs]
    timings = {stage: round(val, 3) if val is not None else 0.0 for stage, val in sanitized_pairs}
    req_id = _sanitize_log_token(request_id.get(), fallback="background")
    tid, sid = _sanitize_log_token(trace_id.get(), fallback=""), _sanitize_log_token(span_id.get(), fallback="")
    trace_entry = {"requestId": req_id, "traceId": tid, "spanId": sid, **timings}
    with lock:
        for stage, val in sanitized_pairs:
            if val is None:
                continue
            op_key = f"stage.{stage}"
            buf = _latency_samples.setdefault(op_key, deque(maxlen=_LATENCY_WINDOW_SIZE))
            buf.append(val)
            counts[f"{op_key}.calls"] += 1
            counts[f"{op_key}.duration_ms"] += round(val)
            buckets = _stage_hist_buckets[stage]
            for le in _STAGE_HISTOGRAM_BUCKETS_MS:
                if val <= le:
                    buckets[le] += 1
            _stage_hist_count[stage] += 1
            _stage_hist_sum[stage] += val
        _recent_stage_traces.append(trace_entry)
    _last_stage_timings.set(dict(timings))
    logger.info(
        "query_stage_timings request_id=%s trace_id=%s span_id=%s retrieval_ms=%.2f rerank_ms=%.2f llm_ms=%.2f total_ms=%.2f",
        req_id, tid, sid, timings["retrievalMs"], timings["rerankMs"], timings["llmMs"], timings["totalMs"],
    )
    return timings


def last_stage_timings() -> dict[str, float] | None:
    """返回当前上下文最近一次导购请求的分阶段耗时（毫秒）。"""
    val = _last_stage_timings.get()
    return dict(val) if val is not None else None


def recent_stage_traces() -> list[dict[str, Any]]:
    """返回最近有界窗口内的内部阶段耗时调试轨迹副本（仅含链路ID与数值耗时）。"""
    with lock:
        return [dict(item) for item in _recent_stage_traces]


def stage_timings_snapshot() -> dict[str, dict[str, Any]]:
    """返回各阶段耗时直方图与滑动窗口分位数快照，供内部诊断与单测核验。"""
    with lock:
        return build_stage_timings_snapshot(_latency_samples, _stage_hist_buckets, _stage_hist_count, _stage_hist_sum)


def diagnostics() -> dict[str, Any]:
    """返回操作计数与基于有界滑动窗口（最近 256 样本）计算的真实 P50/P95/P99 耗时。"""
    with lock:
        return build_diagnostics_snapshot(counts, _latency_samples)


def render_prometheus_metrics(gate_snapshot: dict[str, Any] | None = None) -> str:
    """将当前可公开运维指标渲染为 Prometheus 0.0.4 文本格式，绝不含业务内容或凭据。"""
    with lock:
        snapshot_kwargs = dict(
            raw_counts=dict(counts),
            lat_copy={op: list(buf) for op, buf in _latency_samples.items() if buf},
            hist_buckets_copy={stage: dict(buckets) for stage, buckets in _stage_hist_buckets.items()},
            hist_count_copy=dict(_stage_hist_count),
            hist_sum_copy=dict(_stage_hist_sum),
            route_counts_copy=dict(_route_counts),
            route_lat_copy={rt: list(buf) for rt, buf in _route_latencies.items() if buf},
            err_reasons_copy=dict(_error_reason_counts),
        )
    return render_prometheus_exposition(**snapshot_kwargs, gate_snapshot=gate_snapshot)


def _normalize_lease_ttl(lease_ttl_seconds: Any) -> int:
    if isinstance(lease_ttl_seconds, bool) or not isinstance(lease_ttl_seconds, (int, float)):
        return 120
    try:
        val = float(lease_ttl_seconds)
    except OverflowError:
        return _MAX_LEASE_TTL_SECONDS if lease_ttl_seconds > 0 else _MIN_LEASE_TTL_SECONDS
    if not math.isfinite(val):
        return _MAX_LEASE_TTL_SECONDS if val > 0 else _MIN_LEASE_TTL_SECONDS
    return int(max(_MIN_LEASE_TTL_SECONDS, min(_MAX_LEASE_TTL_SECONDS, val)))


def _normalize_gate_segment(raw: Any, default: str) -> str:
    text = str(raw) if isinstance(raw, str) else ""
    return _NAMESPACE_STRIP_RE.sub("", text)[:_MAX_LABEL_LEN] or default


class ExecutionGate:
    """不排队；在实际执行结束前计入占用。拒绝数反映容量压力。"""

    def __init__(self, capacity: int):
        if isinstance(capacity, bool) or not isinstance(capacity, int) or not 1 <= capacity <= _MAX_GATE_CAPACITY:
            raise ValueError("ExecutionGate capacity must be an integer in [1, 10000]")
        self.semaphore = threading.BoundedSemaphore(capacity)
        self.lock = threading.Lock()
        self.capacity, self.active, self.rejected = capacity, 0, 0

    def acquire(self, blocking: bool = False) -> bool:
        acquired = self.semaphore.acquire(blocking=blocking)
        with self.lock:
            if acquired:
                self.active += 1
            else:
                self.rejected += 1
        return acquired

    def release(self) -> None:
        with self.lock:
            if self.active <= 0:
                return
            self.active -= 1
        self.semaphore.release()

    def snapshot(self) -> dict[str, Any]:
        with self.lock:
            return {"capacity": self.capacity, "active": self.active, "queued": 0, "rejected": self.rejected}


class DistributedExecutionGate(ExecutionGate):
    """基于 Redis Lua 原子租约的分布式执行准入门控，支持多副本全局限流与安全本地降级。"""

    def __init__(
        self, capacity: int, *, redis_cache=None, enabled: bool = False,
        namespace: str = "cs:dev", lease_ttl_seconds: int = 120, key_suffix: str = "ai:exec_gate:v1",
    ):
        super().__init__(capacity)
        self.redis_cache = redis_cache
        self.enabled = bool(enabled)
        self.redis_key = f"{_normalize_gate_segment(namespace, 'cs:dev')}:{_normalize_gate_segment(key_suffix, 'ai:exec_gate:v1')}"
        self.lease_ttl_seconds = _normalize_lease_ttl(lease_ttl_seconds)
        self._gate_id = secrets.token_hex(8)
        self._held_redis_tokens: set[str] = set()
        self._local_lease_count: int = 0
        self._redis_degraded = False
        self._local_fallbacks = 0

    def _can_use_redis(self) -> bool:
        return bool(self.enabled and self.redis_cache is not None and getattr(self.redis_cache, "enabled", False))

    def _push_ctx_token(self, lease: object) -> None:
        stack = _active_gate_tokens.get()
        if len(stack) >= _MAX_CONTEXT_TOKEN_STACK:
            stack = stack[-(_MAX_CONTEXT_TOKEN_STACK - 1) :]
        _active_gate_tokens.set(stack + ((self._gate_id, lease),))

    def pop_context_token(self) -> object:
        """取出当前上下文中归属本门控实例的最近一次租约句柄，用于安全跨线程传递。"""
        stack = _active_gate_tokens.get()
        for idx in range(len(stack) - 1, -1, -1):
            owner_id, lease = stack[idx]
            if owner_id == self._gate_id:
                _active_gate_tokens.set(stack[:idx] + stack[idx + 1 :])
                return lease
        return _UNSET

    def acquire(self, blocking: bool = False) -> bool:
        if not self._can_use_redis():
            if not self.enabled or self.redis_cache is None:
                return super().acquire(blocking=blocking)
            acquired = self.semaphore.acquire(blocking=blocking)
            with self.lock:
                if acquired:
                    self.active += 1
                    self._local_lease_count += 1
                else:
                    self.rejected += 1
            if acquired:
                self._push_ctx_token(_LOCAL_LEASE)
            return acquired
        if not self.semaphore.acquire(blocking=blocking):
            with self.lock:
                self.rejected += 1
            return False

        now_ms = int(time.time() * 1000)
        safe_req = re.sub(r"[^A-Za-z0-9_-]", "", str(request_id.get() or ""))[:32] or "bg"
        token = f"{safe_req}:{self._gate_id}:{secrets.token_hex(16)}"
        try:
            granted = self.redis_cache.eval_script(
                _DISTRIBUTED_ACQUIRE_LUA, [self.redis_key],
                [now_ms, now_ms + self.lease_ttl_seconds * 1000, self.capacity, token, self.lease_ttl_seconds + 30],
            )
            if isinstance(granted, bool) or granted is None or int(granted) not in (0, 1):
                raise ValueError("unexpected redis gate reply")
            granted_int = int(granted)
        except Exception as error:
            failure("execution_gate.redis", error)
            with self.lock:
                self._redis_degraded = True
                self._local_fallbacks += 1
                self.active += 1
                self._local_lease_count += 1
            self._push_ctx_token(_LOCAL_LEASE)
            return True

        if granted_int == 1:
            with self.lock:
                self._redis_degraded = False
                self.active += 1
                self._held_redis_tokens.add(token)
            self._push_ctx_token(token)
            return True

        self.semaphore.release()
        with self.lock:
            self._redis_degraded = False
            self.rejected += 1
        return False

    def release(self, token: object = _UNSET) -> None:
        if not self.enabled or self.redis_cache is None:
            return super().release()
        lease = token if token is not _UNSET else self.pop_context_token()
        token_to_release: str | None = None
        should_release_sem = False
        with self.lock:
            if lease is _LOCAL_LEASE and self._local_lease_count > 0 and self.active > 0:
                self._local_lease_count -= 1
                self.active -= 1
                should_release_sem = True
            elif isinstance(lease, str) and lease in self._held_redis_tokens and self.active > 0:
                self._held_redis_tokens.remove(lease)
                self.active -= 1
                token_to_release = lease
                should_release_sem = True
        if not should_release_sem:
            return
        self.semaphore.release()
        if token_to_release is not None and getattr(self.redis_cache, "enabled", False):
            try:
                self.redis_cache.eval_script(_DISTRIBUTED_RELEASE_LUA, [self.redis_key], [token_to_release])
            except Exception as error:
                failure("execution_gate.redis_release", error)

    def snapshot(self) -> dict[str, Any]:
        with self.lock:
            return {
                "capacity": self.capacity, "active": self.active, "queued": 0, "rejected": self.rejected,
                "distributed": bool(self._can_use_redis() and not self._redis_degraded), "localFallbacks": self._local_fallbacks,
            }


def _decode_single_ascii(values: list[bytes]) -> str | None:
    if len(values) != 1:
        return None
    try:
        return values[0].decode("ascii")
    except UnicodeDecodeError:
        return None


class RequestContext:
    """请求级上下文中间件：严格校验并传播 X-Request-ID 与 W3C traceparent（生成子 span），并记录有界路由指标。"""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        started = time.perf_counter()
        req_id_headers = [v for k, v in scope.get("headers", []) if k.lower() == b"x-request-id"]
        tp_headers = [v for k, v in scope.get("headers", []) if k.lower() == b"traceparent"]

        raw_rid = _decode_single_ascii(req_id_headers) or ""
        supplied = raw_rid if not any(ord(ch) < 32 or ord(ch) >= 127 for ch in raw_rid) else ""
        identifier = supplied if _REQUEST_ID_RE.fullmatch(supplied) else uuid.uuid4().hex
        tid, sid, flags, outbound_tp = parse_or_create_traceparent(_decode_single_ascii(tp_headers))

        req_tok, tid_tok, sid_tok, flg_tok = request_id.set(identifier), trace_id.set(tid), span_id.set(sid), trace_flags.set(flags)
        scope["_campus_request_context"] = (identifier, tid, sid, flags, outbound_tp)
        response_status = 500

        async def response(message):
            nonlocal response_status
            if message["type"] == "http.response.start":
                raw_code = message.get("status", 500)
                if isinstance(raw_code, int) and not isinstance(raw_code, bool):
                    response_status = raw_code
                existing = [(k, v) for k, v in message.get("headers", []) if k.lower() not in (b"x-request-id", b"traceparent")]
                existing.extend([(b"x-request-id", identifier.encode("ascii")), (b"traceparent", outbound_tp.encode("ascii"))])
                message = {**message, "headers": existing}
            await send(message)

        try:
            await self.app(scope, receive, response)
        finally:
            raw_path = scope.get("path")
            if isinstance(raw_path, str) and raw_path:
                record_route_metric(raw_path, response_status, max(0.0, (time.perf_counter() - started) * 1000.0))
            for var, tok in ((request_id, req_tok), (trace_id, tid_tok), (span_id, sid_tok), (trace_flags, flg_tok)):
                var.reset(tok)
