"""仅记录可公开的故障元数据、W3C 链路标识与滑动窗口延迟指标，不记录异常正文、提示词、URL、密钥和业务内容。"""
from __future__ import annotations

from collections import Counter, deque
from contextvars import ContextVar
from functools import wraps
import logging
import math
import re
import secrets
import threading
import time
from typing import Any
import uuid

request_id = ContextVar("request_id", default="background")
trace_id = ContextVar("trace_id", default="")
span_id = ContextVar("span_id", default="")
trace_flags = ContextVar("trace_flags", default="01")
_active_gate_tokens: ContextVar[tuple[object, ...]] = ContextVar("_active_gate_tokens", default=())
_last_stage_timings: ContextVar[dict[str, float] | None] = ContextVar("_last_stage_timings", default=None)
_LOCAL_LEASE = object()
_UNSET = object()

logger = logging.getLogger("uvicorn.error")
counts = Counter()
lock = threading.Lock()

_LATENCY_WINDOW_SIZE = 256
_latency_samples: dict[str, deque[float]] = {}
_STAGE_NAMES = ("retrievalMs", "rerankMs", "llmMs", "totalMs")
_STAGE_HISTOGRAM_BUCKETS_MS = (
    1.0,
    5.0,
    10.0,
    25.0,
    50.0,
    100.0,
    250.0,
    500.0,
    1000.0,
    2500.0,
    5000.0,
    15000.0,
    60000.0,
)
_stage_hist_buckets: dict[str, dict[float, int]] = {
    stage: {le: 0 for le in _STAGE_HISTOGRAM_BUCKETS_MS} for stage in _STAGE_NAMES
}
_stage_hist_count: dict[str, int] = {stage: 0 for stage in _STAGE_NAMES}
_stage_hist_sum: dict[str, float] = {stage: 0.0 for stage in _STAGE_NAMES}
_STAGE_TRACE_WINDOW_SIZE = 64
_recent_stage_traces: deque[dict[str, Any]] = deque(maxlen=_STAGE_TRACE_WINDOW_SIZE)

_TRACEPARENT_RE = re.compile(r"^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$")
_PROM_LABEL_ESCAPE_RE = re.compile(r'([\\"\n\r\x00-\x1f])')

# 分布式并发门控原子 Lua：先清理已过期租约，再检查全局容量并写入带 TTL 保护的本次租约令牌。
_DISTRIBUTED_ACQUIRE_LUA = """
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', tonumber(ARGV[1]))
local current = redis.call('ZCARD', KEYS[1])
if current >= tonumber(ARGV[3]) then
    return 0
end
redis.call('ZADD', KEYS[1], tonumber(ARGV[2]), ARGV[4])
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[5]))
return 1
""".strip()

_DISTRIBUTED_RELEASE_LUA = """
return redis.call('ZREM', KEYS[1], ARGV[1])
""".strip()


def _new_nonzero_hex(num_bytes: int) -> str:
    while True:
        val = secrets.token_hex(num_bytes)
        if any(ch != "0" for ch in val):
            return val


def parse_or_create_traceparent(raw: str | None) -> tuple[str, str, str, str]:
    """校验 W3C traceparent（00-<32hex>-<16hex>-<2hex>），严格拒绝 CRLF/控制字符/非 ASCII，有效时沿用 trace_id 并生成子 span_id。"""
    if isinstance(raw, str) and not any(ord(ch) < 32 or ord(ch) >= 127 for ch in raw):
        candidate = raw.strip(" \t")
        match = _TRACEPARENT_RE.fullmatch(candidate)
        if match:
            tid, parent_sid, flags = match.groups()
            if any(ch != "0" for ch in tid) and any(ch != "0" for ch in parent_sid):
                sid = _new_nonzero_hex(8)
                return tid, sid, flags, f"00-{tid}-{sid}-{flags}"
    tid = _new_nonzero_hex(16)
    sid = _new_nonzero_hex(8)
    flags = "01"
    return tid, sid, flags, f"00-{tid}-{sid}-{flags}"


def record_latency(operation: str, elapsed_ms: float) -> None:
    """记录每个操作最近 256 次调用的耗时样本，用于实时计算 P50/P95/P99。"""
    value = max(0.0, float(elapsed_ms))
    with lock:
        buf = _latency_samples.get(operation)
        if buf is None:
            buf = deque(maxlen=_LATENCY_WINDOW_SIZE)
            _latency_samples[operation] = buf
        buf.append(value)


def _nearest_rank_percentile(samples: list[float], percentile: float) -> float:
    ordered = sorted(samples)
    idx = max(0, min(len(ordered) - 1, math.ceil(percentile * len(ordered)) - 1))
    return round(ordered[idx], 2)


def failure(operation, error):
    status = getattr(getattr(error, "response", None), "status_code", None)
    with lock:
        counts[operation + ".failures"] += 1
        counts[operation + ".last_failure_at"] = time.time()
    logger.warning(
        "dependency_failed operation=%s request_id=%s trace_id=%s span_id=%s exception_type=%s http_status=%s",
        operation,
        request_id.get(),
        trace_id.get(),
        span_id.get(),
        type(error).__name__,
        status,
    )


def observed(operation):
    def decorate(function):
        @wraps(function)
        def call(*args, **kwargs):
            started = time.perf_counter()
            with lock:
                counts[operation + ".calls"] += 1
            try:
                result = function(*args, **kwargs)
                with lock:
                    counts[operation + ".last_success_at"] = time.time()
                return result
            except Exception as error:
                failure(operation, error)
                try:
                    setattr(error, "_observed_recorded", True)
                except Exception:
                    pass
                raise
            finally:
                elapsed_float = (time.perf_counter() - started) * 1000.0
                elapsed = round(elapsed_float)
                with lock:
                    counts[operation + ".duration_ms"] += elapsed
                    buf = _latency_samples.get(operation)
                    if buf is None:
                        buf = deque(maxlen=_LATENCY_WINDOW_SIZE)
                        _latency_samples[operation] = buf
                    buf.append(max(0.0, elapsed_float))
                logger.info(
                    "dependency_finished operation=%s request_id=%s trace_id=%s span_id=%s duration_ms=%d",
                    operation,
                    request_id.get(),
                    trace_id.get(),
                    span_id.get(),
                    elapsed,
                )
        return call
    return decorate


def record_embedding_cache(hits: int = 0, misses: int = 0):
    with lock:
        if hits:
            counts["embedding.cache_hits"] += hits
        if misses:
            counts["embedding.cache_misses"] += misses


def embedding_cache_hits() -> int:
    with lock:
        return int(counts.get("embedding.cache_hits", 0))


def record_retrieval_cache(hits: int = 0, misses: int = 0) -> None:
    """记录检索结果缓存命中/未命中次数，用于 /v1/diagnostics 与 Prometheus /metrics。"""
    with lock:
        if hits:
            counts["retrieval.cache_hits"] += hits
        if misses:
            counts["retrieval.cache_misses"] += misses


def retrieval_cache_stats() -> dict[str, int]:
    with lock:
        return {
            "hits": int(counts.get("retrieval.cache_hits", 0)),
            "misses": int(counts.get("retrieval.cache_misses", 0)),
        }


def record_stage_timings(
    *,
    retrieval_ms: float,
    rerank_ms: float,
    llm_ms: float,
    total_ms: float,
) -> dict[str, float]:
    """记录导购各阶段耗时（毫秒）到滑动窗口分位数、Prometheus 直方图桶与内部调试链路轨迹，仅记录数值与链路元数据。"""
    stage_values = (
        ("retrievalMs", max(0.0, float(retrieval_ms))),
        ("rerankMs", max(0.0, float(rerank_ms))),
        ("llmMs", max(0.0, float(llm_ms))),
        ("totalMs", max(0.0, float(total_ms))),
    )
    timings = {stage: round(val, 3) for stage, val in stage_values}
    req_id = request_id.get()
    tid = trace_id.get()
    sid = span_id.get()
    trace_entry = {
        "requestId": req_id,
        "traceId": tid,
        "spanId": sid,
        **timings,
    }
    with lock:
        for stage, val in stage_values:
            op_key = f"stage.{stage}"
            buf = _latency_samples.get(op_key)
            if buf is None:
                buf = deque(maxlen=_LATENCY_WINDOW_SIZE)
                _latency_samples[op_key] = buf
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
        req_id,
        tid,
        sid,
        stage_values[0][1],
        stage_values[1][1],
        stage_values[2][1],
        stage_values[3][1],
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
        result: dict[str, dict[str, Any]] = {}
        for stage in _STAGE_NAMES:
            buf = _latency_samples.get(f"stage.{stage}")
            vals = list(buf) if buf else []
            result[stage] = {
                "count": int(_stage_hist_count[stage]),
                "sumMs": round(_stage_hist_sum[stage], 3),
                "buckets": {str(le): int(cnt) for le, cnt in _stage_hist_buckets[stage].items()},
                "p50Ms": _nearest_rank_percentile(vals, 0.50) if vals else 0.0,
                "p95Ms": _nearest_rank_percentile(vals, 0.95) if vals else 0.0,
                "p99Ms": _nearest_rank_percentile(vals, 0.99) if vals else 0.0,
            }
        return result


def diagnostics() -> dict[str, Any]:
    """返回操作计数与基于有界滑动窗口（最近 256 样本）计算的真实 P50/P95/P99 耗时。"""
    with lock:
        snapshot: dict[str, Any] = dict(counts)
        for op, buf in _latency_samples.items():
            if not buf:
                continue
            vals = list(buf)
            snapshot[f"{op}.p50_ms"] = _nearest_rank_percentile(vals, 0.50)
            snapshot[f"{op}.p95_ms"] = _nearest_rank_percentile(vals, 0.95)
            snapshot[f"{op}.p99_ms"] = _nearest_rank_percentile(vals, 0.99)
        return snapshot


def _prom_escape(value: str) -> str:
    def _repl(match: re.Match[str]) -> str:
        ch = match.group(1)
        if ch == "\n":
            return "\\n"
        if ch == "\r":
            return "\\r"
        if ch in ("\\", '"'):
            return "\\" + ch
        return f"\\x{ord(ch):02x}"
    return _PROM_LABEL_ESCAPE_RE.sub(_repl, value)


def render_prometheus_metrics(gate_snapshot: dict[str, Any] | None = None) -> str:
    """将当前可公开运维指标渲染为 Prometheus 0.0.4 文本格式，绝不含业务内容或凭据。"""
    with lock:
        raw_counts = dict(counts)
        lat_copy = {op: list(buf) for op, buf in _latency_samples.items() if buf}
        hist_buckets_copy = {
            stage: dict(buckets) for stage, buckets in _stage_hist_buckets.items()
        }
        hist_count_copy = dict(_stage_hist_count)
        hist_sum_copy = dict(_stage_hist_sum)

    calls_ops: dict[str, int] = {}
    failures_ops: dict[str, int] = {}
    duration_ops: dict[str, float] = {}
    for key, val in raw_counts.items():
        if key.endswith(".calls"):
            calls_ops[key[:-6]] = int(val)
        elif key.endswith(".failures"):
            failures_ops[key[:-9]] = int(val)
        elif key.endswith(".duration_ms"):
            duration_ops[key[:-12]] = float(val)

    lines: list[str] = []
    lines.append("# HELP campus_ai_operation_calls_total Total observed calls per operation.")
    lines.append("# TYPE campus_ai_operation_calls_total counter")
    for op in sorted(calls_ops):
        lines.append(f'campus_ai_operation_calls_total{{operation="{_prom_escape(op)}"}} {calls_ops[op]}')

    lines.append("# HELP campus_ai_operation_failures_total Total failures per operation.")
    lines.append("# TYPE campus_ai_operation_failures_total counter")
    for op in sorted(failures_ops):
        lines.append(f'campus_ai_operation_failures_total{{operation="{_prom_escape(op)}"}} {failures_ops[op]}')

    lines.append("# HELP campus_ai_operation_duration_ms_total Cumulative duration in milliseconds per operation.")
    lines.append("# TYPE campus_ai_operation_duration_ms_total counter")
    for op in sorted(duration_ops):
        lines.append(f'campus_ai_operation_duration_ms_total{{operation="{_prom_escape(op)}"}} {duration_ops[op]:.2f}')

    lines.append("# HELP campus_ai_operation_latency_ms Sliding-window latency percentiles (last 256 samples) in milliseconds.")
    lines.append("# TYPE campus_ai_operation_latency_ms gauge")
    for op in sorted(lat_copy):
        vals = lat_copy[op]
        esc_op = _prom_escape(op)
        for q_label, q_val in (("0.5", 0.50), ("0.95", 0.95), ("0.99", 0.99)):
            p_ms = _nearest_rank_percentile(vals, q_val)
            lines.append(f'campus_ai_operation_latency_ms{{operation="{esc_op}",quantile="{q_label}"}} {p_ms}')

    lines.append("# HELP campus_ai_embedding_cache_hits_total Total embedding cache hits.")
    lines.append("# TYPE campus_ai_embedding_cache_hits_total counter")
    lines.append(f'campus_ai_embedding_cache_hits_total {int(raw_counts.get("embedding.cache_hits", 0))}')

    lines.append("# HELP campus_ai_embedding_cache_misses_total Total embedding cache misses.")
    lines.append("# TYPE campus_ai_embedding_cache_misses_total counter")
    lines.append(f'campus_ai_embedding_cache_misses_total {int(raw_counts.get("embedding.cache_misses", 0))}')

    lines.append("# HELP campus_ai_retrieval_cache_hits_total Total retrieval cache hits.")
    lines.append("# TYPE campus_ai_retrieval_cache_hits_total counter")
    lines.append(f'campus_ai_retrieval_cache_hits_total {int(raw_counts.get("retrieval.cache_hits", 0))}')

    lines.append("# HELP campus_ai_retrieval_cache_misses_total Total retrieval cache misses.")
    lines.append("# TYPE campus_ai_retrieval_cache_misses_total counter")
    lines.append(f'campus_ai_retrieval_cache_misses_total {int(raw_counts.get("retrieval.cache_misses", 0))}')

    lines.append("# HELP campus_ai_stage_duration_ms Pipeline stage duration histogram in milliseconds.")
    lines.append("# TYPE campus_ai_stage_duration_ms histogram")
    for stage in _STAGE_NAMES:
        esc_stage = _prom_escape(stage)
        stage_buckets = hist_buckets_copy[stage]
        for le in _STAGE_HISTOGRAM_BUCKETS_MS:
            le_str = str(int(le)) if le.is_integer() else str(le)
            lines.append(
                f'campus_ai_stage_duration_ms_bucket{{stage="{esc_stage}",le="{le_str}"}} {stage_buckets[le]}'
            )
        lines.append(
            f'campus_ai_stage_duration_ms_bucket{{stage="{esc_stage}",le="+Inf"}} {hist_count_copy[stage]}'
        )
        lines.append(f'campus_ai_stage_duration_ms_sum{{stage="{esc_stage}"}} {hist_sum_copy[stage]:.3f}')
        lines.append(f'campus_ai_stage_duration_ms_count{{stage="{esc_stage}"}} {hist_count_copy[stage]}')

    if isinstance(gate_snapshot, dict):
        lines.append("# HELP campus_ai_execution_gate_capacity Configured max concurrent execution permits.")
        lines.append("# TYPE campus_ai_execution_gate_capacity gauge")
        lines.append(f'campus_ai_execution_gate_capacity {int(gate_snapshot.get("capacity", 0))}')
        lines.append("# HELP campus_ai_execution_gate_active Currently active in-flight executions.")
        lines.append("# TYPE campus_ai_execution_gate_active gauge")
        lines.append(f'campus_ai_execution_gate_active {int(gate_snapshot.get("active", 0))}')
        lines.append("# HELP campus_ai_execution_gate_rejected_total Total requests rejected due to capacity limit.")
        lines.append("# TYPE campus_ai_execution_gate_rejected_total counter")
        lines.append(f'campus_ai_execution_gate_rejected_total {int(gate_snapshot.get("rejected", 0))}')
        lines.append("# HELP campus_ai_execution_gate_distributed Whether Redis distributed gate is active (1=yes, 0=local).")
        lines.append("# TYPE campus_ai_execution_gate_distributed gauge")
        lines.append(f'campus_ai_execution_gate_distributed {1 if gate_snapshot.get("distributed") else 0}')

    return "\n".join(lines) + "\n"


class ExecutionGate:
    """不排队；在实际执行结束前计入占用。拒绝数反映容量压力。"""
    def __init__(self, capacity: int):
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
            self.active -= 1
        self.semaphore.release()

    def snapshot(self) -> dict[str, Any]:
        with self.lock:
            return {'capacity': self.capacity, 'active': self.active, 'queued': 0, 'rejected': self.rejected}


class DistributedExecutionGate(ExecutionGate):
    """基于 Redis Lua 原子租约的分布式执行准入门控，支持多副本全局限流与安全本地降级。

    不变量：
    - 许可必须持续持有到实际执行结束（含流式后台线程完成）；若节点异常崩溃，ZSET 成员 TTL 租约兜底回收。
    - 当 AI_DISTRIBUTED_GATE_ENABLED=false 或 Redis 不可用时，无感降级到本地 ExecutionGate。
    """

    def __init__(
        self,
        capacity: int,
        *,
        redis_cache=None,
        enabled: bool = False,
        namespace: str = "cs:dev",
        lease_ttl_seconds: int = 120,
        key_suffix: str = "ai:exec_gate:v1",
    ):
        super().__init__(capacity)
        self.redis_cache = redis_cache
        self.enabled = bool(enabled)
        ns = (namespace or "cs:dev").strip() or "cs:dev"
        self.redis_key = f"{ns}:{key_suffix}"
        self.lease_ttl_seconds = max(10, int(lease_ttl_seconds))
        self._held_tokens: deque[object] = deque()
        self._redis_degraded = False
        self._local_fallbacks = 0

    def _can_use_redis(self) -> bool:
        return bool(self.enabled and self.redis_cache is not None and getattr(self.redis_cache, "enabled", False))

    @staticmethod
    def _push_ctx_token(lease: object) -> None:
        stack = _active_gate_tokens.get()
        _active_gate_tokens.set(stack + (lease,))

    def pop_context_token(self) -> object:
        """取出当前上下文最近一次获取的租约句柄，用于安全跨线程传递给后台流式工作线程。"""
        stack = _active_gate_tokens.get()
        if not stack:
            return _UNSET
        _active_gate_tokens.set(stack[:-1])
        return stack[-1]

    def acquire(self, blocking: bool = False) -> bool:
        if not self._can_use_redis():
            acquired = super().acquire(blocking=blocking)
            if acquired and self.enabled and self.redis_cache is not None:
                with self.lock:
                    self._held_tokens.append(_LOCAL_LEASE)
                self._push_ctx_token(_LOCAL_LEASE)
            return acquired
        if not self.semaphore.acquire(blocking=blocking):
            with self.lock:
                self.rejected += 1
            return False

        now_ms = int(time.time() * 1000)
        expires_at_ms = now_ms + self.lease_ttl_seconds * 1000
        key_ttl_s = self.lease_ttl_seconds + 30
        token = f"{request_id.get()}:{uuid.uuid4().hex}"
        try:
            granted = self.redis_cache.eval_script(
                _DISTRIBUTED_ACQUIRE_LUA,
                [self.redis_key],
                [now_ms, expires_at_ms, self.capacity, token, key_ttl_s],
            )
            granted_int = int(granted or 0)
        except Exception as error:
            # Redis 故障或返回异常类型时显式降级为本地准入，保留本地信号量保护而不中断请求或泄漏许可。
            failure("execution_gate.redis", error)
            with self.lock:
                self._redis_degraded = True
                self._local_fallbacks += 1
                self.active += 1
                self._held_tokens.append(_LOCAL_LEASE)
            self._push_ctx_token(_LOCAL_LEASE)
            return True

        if granted_int == 1:
            with self.lock:
                self._redis_degraded = False
                self.active += 1
                self._held_tokens.append(token)
            self._push_ctx_token(token)
            return True

        # 全局并发已满：立即归还本地信号量并计入拒绝。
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
        with self.lock:
            if lease is _LOCAL_LEASE:
                try:
                    self._held_tokens.remove(_LOCAL_LEASE)
                except ValueError:
                    pass
                token_to_release = None
            elif isinstance(lease, str):
                try:
                    self._held_tokens.remove(lease)
                    token_to_release = lease
                except ValueError:
                    token_to_release = lease
            elif self._held_tokens:
                popped = self._held_tokens.popleft()
                token_to_release = popped if isinstance(popped, str) else None
            self.active -= 1
        self.semaphore.release()
        if token_to_release is not None and getattr(self.redis_cache, "enabled", False):
            try:
                self.redis_cache.eval_script(_DISTRIBUTED_RELEASE_LUA, [self.redis_key], [token_to_release])
            except Exception as error:
                failure("execution_gate.redis_release", error)

    def snapshot(self) -> dict[str, Any]:
        with self.lock:
            return {
                'capacity': self.capacity,
                'active': self.active,
                'queued': 0,
                'rejected': self.rejected,
                'distributed': bool(self._can_use_redis() and not self._redis_degraded),
                'localFallbacks': self._local_fallbacks,
            }


class RequestContext:
    """请求级上下文中间件：严格校验并传播 X-Request-ID 与 W3C traceparent（生成子 span）。"""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        req_id_headers: list[bytes] = []
        tp_headers: list[bytes] = []
        for raw_name, raw_val in scope.get("headers", []):
            lname = raw_name.lower()
            if lname == b"x-request-id":
                req_id_headers.append(raw_val)
            elif lname == b"traceparent":
                tp_headers.append(raw_val)

        supplied = ""
        if len(req_id_headers) == 1:
            try:
                supplied = req_id_headers[0].decode("ascii")
            except UnicodeDecodeError:
                supplied = ""
        identifier = supplied if re.fullmatch(r"[A-Za-z0-9-]{16,64}", supplied) else uuid.uuid4().hex

        raw_tp: str | None = None
        if len(tp_headers) == 1:
            try:
                raw_tp = tp_headers[0].decode("ascii")
            except UnicodeDecodeError:
                raw_tp = None
        tid, sid, flags, outbound_tp = parse_or_create_traceparent(raw_tp)

        req_tok = request_id.set(identifier)
        tid_tok = trace_id.set(tid)
        sid_tok = span_id.set(sid)
        flg_tok = trace_flags.set(flags)

        async def response(message):
            if message["type"] == "http.response.start":
                message["headers"] = list(message.get("headers", [])) + [
                    (b"x-request-id", identifier.encode("ascii")),
                    (b"traceparent", outbound_tp.encode("ascii")),
                ]
            await send(message)

        try:
            await self.app(scope, receive, response)
        finally:
            request_id.reset(req_tok)
            trace_id.reset(tid_tok)
            span_id.reset(sid_tok)
            trace_flags.reset(flg_tok)
