"""仅记录可公开的故障元数据、W3C 链路标识与有界滑动窗口延迟指标，不记录异常正文、提示词、URL、密钥和业务内容。"""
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
_active_gate_tokens: ContextVar[tuple[tuple[str, object], ...]] = ContextVar("_active_gate_tokens", default=())
_last_stage_timings: ContextVar[dict[str, float] | None] = ContextVar("_last_stage_timings", default=None)
_LOCAL_LEASE = object()
_UNSET = object()

logger = logging.getLogger("uvicorn.error")
counts = Counter()
lock = threading.Lock()

_LATENCY_WINDOW_SIZE = 256
_MAX_TRACKED_OPERATIONS = 128
_MAX_TRACKED_ROUTES = 64
_MAX_TRACKED_STAGES = 32
_MAX_TRACKED_ERROR_REASONS = 128
_MAX_LABEL_LEN = 64
_MAX_LATENCY_MS = 86_400_000.0
_OVERFLOW_LABEL = "other"
_MAX_CONTEXT_TOKEN_STACK = 1024
_MIN_LEASE_TTL_SECONDS = 10
_MAX_LEASE_TTL_SECONDS = 3600
_MAX_GATE_CAPACITY = 10_000

_CORE_OPERATIONS = frozenset(
    {
        "llm",
        "embedding",
        "reranker",
        "qdrant",
        "query",
        "recall",
        "knowledge.index",
        "knowledge.delete",
        "product.index",
        "product.search",
        "product.delete",
        "agent.llm",
        "agent.llm.stream",
        "agent.runtime",
        "execution_gate.redis",
        "execution_gate.redis_release",
        "stage.retrievalMs",
        "stage.rerankMs",
        "stage.llmMs",
        "stage.totalMs",
        _OVERFLOW_LABEL,
    }
)

_KNOWN_STATIC_ROUTES = frozenset(
    {
        "/health",
        "/ready",
        "/metrics",
        "/v1/index",
        "/v1/recall",
        "/v1/query",
        "/v1/query/stream",
        "/v1/products/index",
        "/v1/products/search",
        "/v1/products/delete",
        "/v1/diagnostics",
        "/v1/extract",
        "/internal/v1/agent/runtime/turn",
    }
)

_latency_samples: dict[str, deque[float]] = {}
_tracked_non_core_ops: set[str] = set()
_route_counts: dict[tuple[str, str], int] = {}
_route_latencies: dict[str, deque[float]] = {}
_tracked_routes: set[str] = set()
_error_reason_counts: dict[tuple[str, str], int] = {}
_tracked_stage_labels: set[str] = set()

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
_PROM_LABEL_ESCAPE_RE = re.compile(r'([\\"\n\r\x00-\x1f\x7f\u2028\u2029])')
_CONTROL_OR_SURROGATE_RE = re.compile(r"[\x00-\x1f\x7f\ud800-\udfff\u2028\u2029]")
_URL_CREDENTIAL_RE = re.compile(r"(?i)([a-z][a-z0-9+.-]*://)([^/\s@]+)@")
_SECRET_ASSIGN_RE = re.compile(
    r"(?i)(?:([A-Za-z0-9_.-]*(?:password|passwd|pwd|secret|token|api[_-]?key|service[_-]?key|authorization|credential|prompt))\s*([=:])\s*\S+"
    r"|\b(password|passwd|pwd|secret|token|api[_-]?key|service[_-]?key|authorization|bearer|credential|prompt)\s+\S+)"
)
_BEARER_RE = re.compile(r"(?i)\bbearer\s+\S+")
_SAFE_IDENT_RE = re.compile(r"^[A-Za-z0-9_.:/-]{1,64}$")
_SAFE_REASON_RE = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")
_DYNAMIC_SEGMENT_RE = re.compile(
    r"^(?:\d+|[0-9a-fA-F]{16,}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$"
)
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

_DISTRIBUTED_RELEASE_LUA = """
return redis.call('ZREM', KEYS[1], ARGV[1])
""".strip()


def _strip_surrogates(text: str) -> str:
    return text.encode("utf-8", errors="replace").decode("utf-8")


def _coerce_finite_nonnegative_ms(value: Any) -> float | None:
    """将耗时规整为 [0.0, _MAX_LATENCY_MS] 有限非负毫秒；拒绝 bool/NaN/Inf/负数。"""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    fval = float(value)
    if not math.isfinite(fval) or fval < 0.0:
        return None
    return min(_MAX_LATENCY_MS, fval)


def _safe_nonneg_int(value: Any, default: int = 0) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return default
    fval = float(value)
    if not math.isfinite(fval) or fval < 0.0:
        return default
    return int(fval)


def _sanitize_log_token(value: Any, *, fallback: str = "unknown", max_len: int = _MAX_LABEL_LEN) -> str:
    """单行脱敏结构化日志字段：阻断 CRLF 注入、孤立代理项、凭据 URL 与密钥/提示词泄露。"""
    if value is None:
        return fallback
    raw = _strip_surrogates(str(value))
    cleaned = _CONTROL_OR_SURROGATE_RE.sub(" ", raw).strip()
    if not cleaned:
        return fallback
    cleaned = _URL_CREDENTIAL_RE.sub(r"\1[REDACTED]@", cleaned)
    cleaned = _BEARER_RE.sub("Bearer_[REDACTED]", cleaned)
    cleaned = _SECRET_ASSIGN_RE.sub(lambda m: f"{m.group(1) or m.group(3)}=[REDACTED]", cleaned)
    # 屏蔽可能包含凭据、查询参数或完整提示词的 URL/长文本。
    if "://" in cleaned or "?" in cleaned:
        return "[REDACTED]"
    cleaned = re.sub(r"\s+", "_", cleaned)
    if len(cleaned) > max_len:
        cleaned = cleaned[:max_len]
    return cleaned or fallback


def safe_log_fields(**fields: Any) -> dict[str, str]:
    """生成安全的结构化日志字段字典，拒绝凭据、提示词正文、URL 与控制字符。"""
    sanitized: dict[str, str] = {}
    for key, val in fields.items():
        safe_key = _sanitize_log_token(key, fallback="field", max_len=32)
        low_key = safe_key.lower()
        if any(tok in low_key for tok in ("password", "passwd", "secret", "token", "key", "prompt", "authorization", "body", "content", "query")):
            sanitized[safe_key] = "[REDACTED]"
        else:
            sanitized[safe_key] = _sanitize_log_token(val, fallback="none", max_len=_MAX_LABEL_LEN)
    return sanitized


def _sanitize_operation_name(operation: Any) -> str:
    if not isinstance(operation, str):
        return "unknown"
    raw = _CONTROL_OR_SURROGATE_RE.sub("", _strip_surrogates(operation)).strip()
    if not raw:
        return "unknown"
    if "://" in raw or "?" in raw or _SECRET_ASSIGN_RE.search(raw) or _BEARER_RE.search(raw):
        return _OVERFLOW_LABEL
    raw = re.sub(r"\s+", "_", raw)
    if len(raw) > _MAX_LABEL_LEN:
        raw = raw[:_MAX_LABEL_LEN]
    return raw if _SAFE_IDENT_RE.fullmatch(raw) else _OVERFLOW_LABEL


def _sync_tracked_non_core_ops_unlocked() -> None:
    if not _tracked_non_core_ops:
        return
    if not counts and not _latency_samples and not _error_reason_counts:
        _tracked_non_core_ops.clear()
        return
    active = set(_latency_samples.keys())
    active.update(op for op, _ in _error_reason_counts)
    for key in counts:
        for suffix in (".calls", ".failures", ".duration_ms", ".last_success_at", ".last_failure_at"):
            if key.endswith(suffix):
                active.add(key[:-len(suffix)])
                break
    _tracked_non_core_ops.intersection_update(active)


def _resolve_operation_label_unlocked(operation: Any) -> str:
    op = _sanitize_operation_name(operation)
    if op in _CORE_OPERATIONS:
        return op
    if op in _latency_samples or f"{op}.calls" in counts or f"{op}.failures" in counts:
        _tracked_non_core_ops.add(op)
        return op
    if len(_tracked_non_core_ops) >= _MAX_TRACKED_OPERATIONS:
        _sync_tracked_non_core_ops_unlocked()
    if len(_tracked_non_core_ops) >= _MAX_TRACKED_OPERATIONS:
        return _OVERFLOW_LABEL
    _tracked_non_core_ops.add(op)
    return op


def normalize_route_label(route: Any) -> str:
    """将 HTTP 路由规整为低基数标签，折叠路径参数与未知高基数路径。"""
    if not isinstance(route, str):
        return _OVERFLOW_LABEL
    cleaned = _CONTROL_OR_SURROGATE_RE.sub("", _strip_surrogates(route)).strip()
    if not cleaned:
        return _OVERFLOW_LABEL
    cleaned = cleaned.split("?", 1)[0].split("#", 1)[0]
    if "://" in cleaned:
        return _OVERFLOW_LABEL
    if not cleaned.startswith("/"):
        cleaned = "/" + cleaned
    cleaned = re.sub(r"/{2,}", "/", cleaned)
    if cleaned != "/" and cleaned.endswith("/"):
        cleaned = cleaned[:-1]
    if cleaned in _KNOWN_STATIC_ROUTES:
        return cleaned
    parts = cleaned.split("/")
    if len(parts) == 4 and parts[1] == "v1" and parts[2] == "index" and parts[3]:
        return "/v1/index/:id"
    norm_parts = [parts[0]]
    for seg in parts[1:6]:
        if _DYNAMIC_SEGMENT_RE.fullmatch(seg):
            norm_parts.append(":id")
        elif _SAFE_REASON_RE.fullmatch(seg):
            norm_parts.append(seg)
        else:
            norm_parts.append(":param")
    candidate = "/".join(norm_parts)[:_MAX_LABEL_LEN]
    return candidate or _OVERFLOW_LABEL


def normalize_stage_label(stage: Any) -> str:
    """规整阶段标签：核心 4 阶段直通，自定义阶段有界收敛到 other。"""
    if not isinstance(stage, str):
        return _OVERFLOW_LABEL
    cleaned = _CONTROL_OR_SURROGATE_RE.sub("", _strip_surrogates(stage)).strip()
    if cleaned in _STAGE_NAMES:
        return cleaned
    if not cleaned or len(cleaned) > _MAX_LABEL_LEN or not _SAFE_REASON_RE.fullmatch(cleaned):
        return _OVERFLOW_LABEL
    with lock:
        if cleaned in _tracked_stage_labels:
            return cleaned
        if len(_tracked_stage_labels) >= _MAX_TRACKED_STAGES:
            return _OVERFLOW_LABEL
        _tracked_stage_labels.add(cleaned)
        return cleaned


def normalize_error_reason(error_or_reason: Any) -> str:
    """仅保留安全异常类名或短标识符，绝不提取异常正文、URL、凭据或提示词。"""
    if isinstance(error_or_reason, BaseException):
        raw = type(error_or_reason).__name__
    elif isinstance(error_or_reason, str):
        raw = error_or_reason
    else:
        return "unknown"
    cleaned = _CONTROL_OR_SURROGATE_RE.sub("", _strip_surrogates(raw)).strip()
    if not cleaned or "://" in cleaned or _SECRET_ASSIGN_RE.search(cleaned) or _BEARER_RE.search(cleaned):
        return "sanitized_error"
    if len(cleaned) > _MAX_LABEL_LEN:
        cleaned = cleaned[:_MAX_LABEL_LEN]
    return cleaned if _SAFE_REASON_RE.fullmatch(cleaned) else "sanitized_error"


def record_route_metric(route: str, status_code: int, elapsed_ms: float) -> str:
    """记录有界基数路由请求计数与滑动窗口耗时；高基数未知路径自动归并到 other。"""
    norm_route = normalize_route_label(route)
    code_int = _safe_nonneg_int(status_code, default=0)
    status_class = f"{code_int // 100}xx" if 100 <= code_int <= 599 else "unknown"
    latency = _coerce_finite_nonnegative_ms(elapsed_ms)
    with lock:
        if norm_route in _KNOWN_STATIC_ROUTES or norm_route == "/v1/index/:id":
            tracked = norm_route
        elif norm_route in _tracked_routes:
            tracked = norm_route
        elif len(_tracked_routes) < _MAX_TRACKED_ROUTES:
            _tracked_routes.add(norm_route)
            tracked = norm_route
        else:
            tracked = _OVERFLOW_LABEL
        key = (tracked, status_class)
        _route_counts[key] = _route_counts.get(key, 0) + 1
        if latency is not None:
            buf = _route_latencies.get(tracked)
            if buf is None:
                buf = deque(maxlen=_LATENCY_WINDOW_SIZE)
                _route_latencies[tracked] = buf
            buf.append(latency)
    return tracked


def record_error_reason(operation: str, error_or_reason: Any) -> tuple[str, str]:
    """按有界基数记录 (operation, reason) 错误原因计数，防止动态异常文案导致标签 OOM。"""
    reason = normalize_error_reason(error_or_reason)
    with lock:
        op = _resolve_operation_label_unlocked(operation)
        key = (op, reason)
        if key not in _error_reason_counts and len(_error_reason_counts) >= _MAX_TRACKED_ERROR_REASONS:
            key = (op if op in _CORE_OPERATIONS else _OVERFLOW_LABEL, _OVERFLOW_LABEL)
            if key not in _error_reason_counts and len(_error_reason_counts) >= _MAX_TRACKED_ERROR_REASONS + len(_CORE_OPERATIONS) + 1:
                key = (_OVERFLOW_LABEL, _OVERFLOW_LABEL)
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
    """记录每个操作最近 256 次调用的有限非负耗时样本（拒绝 NaN/Inf/负数并限制基数上限）。"""
    value = _coerce_finite_nonnegative_ms(elapsed_ms)
    if value is None:
        return
    with lock:
        op = _resolve_operation_label_unlocked(operation)
        buf = _latency_samples.get(op)
        if buf is None:
            buf = deque(maxlen=_LATENCY_WINDOW_SIZE)
            _latency_samples[op] = buf
        buf.append(value)


def _nearest_rank_percentile(samples: list[float], percentile: float) -> float:
    finite = [float(x) for x in samples if not isinstance(x, bool) and isinstance(x, (int, float)) and math.isfinite(float(x)) and float(x) >= 0.0]
    if not finite:
        return 0.0
    ordered = sorted(finite)
    idx = max(0, min(len(ordered) - 1, math.ceil(percentile * len(ordered)) - 1))
    return round(ordered[idx], 2)


def failure(operation, error):
    raw_status = getattr(getattr(error, "response", None), "status_code", None)
    status = raw_status if isinstance(raw_status, int) and not isinstance(raw_status, bool) else None
    exc_type = normalize_error_reason(error)
    with lock:
        op = _resolve_operation_label_unlocked(operation)
        counts[op + ".failures"] += 1
        counts[op + ".last_failure_at"] = time.time()
        err_key = (op, exc_type)
        if err_key not in _error_reason_counts and len(_error_reason_counts) >= _MAX_TRACKED_ERROR_REASONS:
            err_key = (op if op in _CORE_OPERATIONS else _OVERFLOW_LABEL, _OVERFLOW_LABEL)
            if err_key not in _error_reason_counts and len(_error_reason_counts) >= _MAX_TRACKED_ERROR_REASONS + len(_CORE_OPERATIONS) + 1:
                err_key = (_OVERFLOW_LABEL, _OVERFLOW_LABEL)
        _error_reason_counts[err_key] = _error_reason_counts.get(err_key, 0) + 1
    logger.warning(
        "dependency_failed operation=%s request_id=%s trace_id=%s span_id=%s exception_type=%s http_status=%s",
        _sanitize_log_token(op),
        _sanitize_log_token(request_id.get(), fallback="background"),
        _sanitize_log_token(trace_id.get(), fallback=""),
        _sanitize_log_token(span_id.get(), fallback=""),
        exc_type,
        status,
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
                raw_elapsed = (time.perf_counter() - started) * 1000.0
                elapsed_float = _coerce_finite_nonnegative_ms(max(0.0, raw_elapsed))
                if elapsed_float is None:
                    elapsed_float = 0.0
                elapsed = round(elapsed_float)
                with lock:
                    counts[op + ".duration_ms"] += elapsed
                    buf = _latency_samples.get(op)
                    if buf is None:
                        buf = deque(maxlen=_LATENCY_WINDOW_SIZE)
                        _latency_samples[op] = buf
                    buf.append(elapsed_float)
                logger.info(
                    "dependency_finished operation=%s request_id=%s trace_id=%s span_id=%s duration_ms=%d",
                    _sanitize_log_token(op),
                    _sanitize_log_token(request_id.get(), fallback="background"),
                    _sanitize_log_token(trace_id.get(), fallback=""),
                    _sanitize_log_token(span_id.get(), fallback=""),
                    elapsed,
                )
        return call
    return decorate


def record_embedding_cache(hits: int = 0, misses: int = 0):
    safe_hits = _safe_nonneg_int(hits, default=0)
    safe_misses = _safe_nonneg_int(misses, default=0)
    with lock:
        if safe_hits:
            counts["embedding.cache_hits"] += safe_hits
        if safe_misses:
            counts["embedding.cache_misses"] += safe_misses


def embedding_cache_hits() -> int:
    with lock:
        return int(counts.get("embedding.cache_hits", 0))


def record_retrieval_cache(hits: int = 0, misses: int = 0) -> None:
    """记录检索结果缓存命中/未命中次数，用于 /v1/diagnostics 与 Prometheus /metrics。"""
    safe_hits = _safe_nonneg_int(hits, default=0)
    safe_misses = _safe_nonneg_int(misses, default=0)
    with lock:
        if safe_hits:
            counts["retrieval.cache_hits"] += safe_hits
        if safe_misses:
            counts["retrieval.cache_misses"] += safe_misses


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
    """记录导购各阶段耗时（毫秒）到滑动窗口分位数、Prometheus 直方图桶与内部调试链路轨迹，仅记录有限非负数值与脱敏链路元数据。"""
    raw_pairs = (
        ("retrievalMs", retrieval_ms),
        ("rerankMs", rerank_ms),
        ("llmMs", llm_ms),
        ("totalMs", total_ms),
    )
    sanitized_pairs = [(stage, _coerce_finite_nonnegative_ms(val)) for stage, val in raw_pairs]
    timings = {
        stage: round(val, 3) if val is not None else 0.0
        for stage, val in sanitized_pairs
    }
    req_id = _sanitize_log_token(request_id.get(), fallback="background")
    tid = _sanitize_log_token(trace_id.get(), fallback="")
    sid = _sanitize_log_token(span_id.get(), fallback="")
    trace_entry = {
        "requestId": req_id,
        "traceId": tid,
        "spanId": sid,
        **timings,
    }
    with lock:
        for stage, val in sanitized_pairs:
            if val is None:
                continue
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
        timings["retrievalMs"],
        timings["rerankMs"],
        timings["llmMs"],
        timings["totalMs"],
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
            raw_sum = _stage_hist_sum[stage]
            safe_sum = round(raw_sum, 3) if math.isfinite(raw_sum) and raw_sum >= 0.0 else 0.0
            result[stage] = {
                "count": int(_stage_hist_count[stage]),
                "sumMs": safe_sum,
                "buckets": {str(le): int(cnt) for le, cnt in _stage_hist_buckets[stage].items()},
                "p50Ms": _nearest_rank_percentile(vals, 0.50) if vals else 0.0,
                "p95Ms": _nearest_rank_percentile(vals, 0.95) if vals else 0.0,
                "p99Ms": _nearest_rank_percentile(vals, 0.99) if vals else 0.0,
            }
        return result


def diagnostics() -> dict[str, Any]:
    """返回操作计数与基于有界滑动窗口（最近 256 样本）计算的真实 P50/P95/P99 耗时。"""
    with lock:
        snapshot: dict[str, Any] = {}
        for key, val in counts.items():
            if isinstance(val, float) and not math.isfinite(val):
                continue
            snapshot[key] = val
        for op, buf in _latency_samples.items():
            if not buf:
                continue
            vals = list(buf)
            snapshot[f"{op}.p50_ms"] = _nearest_rank_percentile(vals, 0.50)
            snapshot[f"{op}.p95_ms"] = _nearest_rank_percentile(vals, 0.95)
            snapshot[f"{op}.p99_ms"] = _nearest_rank_percentile(vals, 0.99)
        return snapshot


def _prom_escape(value: Any) -> str:
    text = _strip_surrogates(str(value))

    def _repl(match: re.Match[str]) -> str:
        ch = match.group(1)
        if ch == "\n":
            return "\\n"
        if ch == "\r":
            return "\\r"
        if ch in ("\\", '"'):
            return "\\" + ch
        code = ord(ch)
        if code <= 0xFF:
            return f"\\x{code:02x}"
        return f"\\u{code:04x}"

    return _PROM_LABEL_ESCAPE_RE.sub(_repl, text)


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
        route_counts_copy = dict(_route_counts)
        route_lat_copy = {rt: list(buf) for rt, buf in _route_latencies.items() if buf}
        err_reasons_copy = dict(_error_reason_counts)

    calls_ops: dict[str, int] = {}
    failures_ops: dict[str, int] = {}
    duration_ops: dict[str, float] = {}
    for key, val in raw_counts.items():
        if key.endswith(".calls"):
            calls_ops[key[:-6]] = _safe_nonneg_int(val)
        elif key.endswith(".failures"):
            failures_ops[key[:-9]] = _safe_nonneg_int(val)
        elif key.endswith(".duration_ms"):
            if not isinstance(val, bool) and isinstance(val, (int, float)):
                fval = float(val)
                duration_ops[key[:-12]] = fval if (math.isfinite(fval) and fval >= 0.0) else 0.0
            else:
                duration_ops[key[:-12]] = 0.0

    lines: list[str] = []
    lines.append("# HELP campus_ai_operation_calls_total Total observed calls per operation.")
    lines.append("# TYPE campus_ai_operation_calls_total counter")
    for op in sorted(calls_ops):
        lines.append(f'campus_ai_operation_calls_total{{operation="{_prom_escape(op)}"}} {calls_ops[op]}')

    lines.append("# HELP campus_ai_operation_failures_total Total failures per operation.")
    lines.append("# TYPE campus_ai_operation_failures_total counter")
    for op in sorted(failures_ops):
        lines.append(f'campus_ai_operation_failures_total{{operation="{_prom_escape(op)}"}} {failures_ops[op]}')

    if err_reasons_copy:
        lines.append("# HELP campus_ai_operation_error_reasons_total Total failures by operation and bounded error reason.")
        lines.append("# TYPE campus_ai_operation_error_reasons_total counter")
        for (op, reason) in sorted(err_reasons_copy):
            lines.append(
                f'campus_ai_operation_error_reasons_total{{operation="{_prom_escape(op)}",reason="{_prom_escape(reason)}"}} '
                f'{_safe_nonneg_int(err_reasons_copy[(op, reason)])}'
            )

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

    if route_counts_copy:
        lines.append("# HELP campus_ai_http_route_requests_total Total HTTP requests by bounded route and status class.")
        lines.append("# TYPE campus_ai_http_route_requests_total counter")
        for (route, status_cls) in sorted(route_counts_copy):
            lines.append(
                f'campus_ai_http_route_requests_total{{route="{_prom_escape(route)}",status="{_prom_escape(status_cls)}"}} '
                f'{_safe_nonneg_int(route_counts_copy[(route, status_cls)])}'
            )

    if route_lat_copy:
        lines.append("# HELP campus_ai_http_route_latency_ms Sliding-window HTTP route latency percentiles in milliseconds.")
        lines.append("# TYPE campus_ai_http_route_latency_ms gauge")
        for route in sorted(route_lat_copy):
            vals = route_lat_copy[route]
            esc_route = _prom_escape(route)
            for q_label, q_val in (("0.5", 0.50), ("0.95", 0.95), ("0.99", 0.99)):
                p_ms = _nearest_rank_percentile(vals, q_val)
                lines.append(f'campus_ai_http_route_latency_ms{{route="{esc_route}",quantile="{q_label}"}} {p_ms}')

    lines.append("# HELP campus_ai_embedding_cache_hits_total Total embedding cache hits.")
    lines.append("# TYPE campus_ai_embedding_cache_hits_total counter")
    lines.append(f'campus_ai_embedding_cache_hits_total {_safe_nonneg_int(raw_counts.get("embedding.cache_hits", 0))}')

    lines.append("# HELP campus_ai_embedding_cache_misses_total Total embedding cache misses.")
    lines.append("# TYPE campus_ai_embedding_cache_misses_total counter")
    lines.append(f'campus_ai_embedding_cache_misses_total {_safe_nonneg_int(raw_counts.get("embedding.cache_misses", 0))}')

    lines.append("# HELP campus_ai_retrieval_cache_hits_total Total retrieval cache hits.")
    lines.append("# TYPE campus_ai_retrieval_cache_hits_total counter")
    lines.append(f'campus_ai_retrieval_cache_hits_total {_safe_nonneg_int(raw_counts.get("retrieval.cache_hits", 0))}')

    lines.append("# HELP campus_ai_retrieval_cache_misses_total Total retrieval cache misses.")
    lines.append("# TYPE campus_ai_retrieval_cache_misses_total counter")
    lines.append(f'campus_ai_retrieval_cache_misses_total {_safe_nonneg_int(raw_counts.get("retrieval.cache_misses", 0))}')

    lines.append("# HELP campus_ai_stage_duration_ms Pipeline stage duration histogram in milliseconds.")
    lines.append("# TYPE campus_ai_stage_duration_ms histogram")
    for stage in _STAGE_NAMES:
        esc_stage = _prom_escape(stage)
        stage_buckets = hist_buckets_copy[stage]
        for le in _STAGE_HISTOGRAM_BUCKETS_MS:
            le_str = str(int(le)) if le.is_integer() else str(le)
            lines.append(
                f'campus_ai_stage_duration_ms_bucket{{stage="{esc_stage}",le="{le_str}"}} {_safe_nonneg_int(stage_buckets[le])}'
            )
        lines.append(
            f'campus_ai_stage_duration_ms_bucket{{stage="{esc_stage}",le="+Inf"}} {_safe_nonneg_int(hist_count_copy[stage])}'
        )
        raw_sum = hist_sum_copy[stage]
        safe_sum = (
            float(raw_sum)
            if (not isinstance(raw_sum, bool) and isinstance(raw_sum, (int, float)) and math.isfinite(float(raw_sum)) and float(raw_sum) >= 0.0)
            else 0.0
        )
        lines.append(f'campus_ai_stage_duration_ms_sum{{stage="{esc_stage}"}} {safe_sum:.3f}')
        lines.append(f'campus_ai_stage_duration_ms_count{{stage="{esc_stage}"}} {_safe_nonneg_int(hist_count_copy[stage])}')

    if isinstance(gate_snapshot, dict):
        lines.append("# HELP campus_ai_execution_gate_capacity Configured max concurrent execution permits.")
        lines.append("# TYPE campus_ai_execution_gate_capacity gauge")
        lines.append(f'campus_ai_execution_gate_capacity {_safe_nonneg_int(gate_snapshot.get("capacity", 0))}')
        lines.append("# HELP campus_ai_execution_gate_active Currently active in-flight executions.")
        lines.append("# TYPE campus_ai_execution_gate_active gauge")
        lines.append(f'campus_ai_execution_gate_active {_safe_nonneg_int(gate_snapshot.get("active", 0))}')
        lines.append("# HELP campus_ai_execution_gate_rejected_total Total requests rejected due to capacity limit.")
        lines.append("# TYPE campus_ai_execution_gate_rejected_total counter")
        lines.append(f'campus_ai_execution_gate_rejected_total {_safe_nonneg_int(gate_snapshot.get("rejected", 0))}')
        lines.append("# HELP campus_ai_execution_gate_distributed Whether Redis distributed gate is active (1=yes, 0=local).")
        lines.append("# TYPE campus_ai_execution_gate_distributed gauge")
        lines.append(f'campus_ai_execution_gate_distributed {1 if gate_snapshot.get("distributed") else 0}')

    return "\n".join(lines) + "\n"


def _normalize_lease_ttl(lease_ttl_seconds: Any) -> int:
    if isinstance(lease_ttl_seconds, bool) or not isinstance(lease_ttl_seconds, (int, float)):
        return 120
    val = float(lease_ttl_seconds)
    if not math.isfinite(val):
        return _MAX_LEASE_TTL_SECONDS if val > 0 else _MIN_LEASE_TTL_SECONDS
    if val < _MIN_LEASE_TTL_SECONDS:
        return _MIN_LEASE_TTL_SECONDS
    if val > _MAX_LEASE_TTL_SECONDS:
        return _MAX_LEASE_TTL_SECONDS
    return int(val)


def _normalize_gate_segment(raw: Any, default: str) -> str:
    text = str(raw) if isinstance(raw, str) else ""
    cleaned = _NAMESPACE_STRIP_RE.sub("", text)[:_MAX_LABEL_LEN]
    return cleaned or default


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
    """基于 Redis Lua 原子租约的分布式执行准入门控，支持多副本全局限流与安全本地降级。

    不变量：
    - 许可必须持续持有到实际执行结束（含流式后台线程完成）；若节点异常崩溃，ZSET 成员 TTL 租约兜底回收。
    - 严格按本实例持有令牌所有权释放：绝不误删其他持有人、其他实例或已释放/伪造的 Redis 租约令牌。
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
        ns = _normalize_gate_segment(namespace, "cs:dev")
        suffix = _normalize_gate_segment(key_suffix, "ai:exec_gate:v1")
        self.redis_key = f"{ns}:{suffix}"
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
        entry = (self._gate_id, lease)
        if len(stack) >= _MAX_CONTEXT_TOKEN_STACK:
            stack = stack[-(_MAX_CONTEXT_TOKEN_STACK - 1):]
        _active_gate_tokens.set(stack + (entry,))

    def pop_context_token(self) -> object:
        """取出当前上下文中归属本门控实例的最近一次租约句柄，用于安全跨线程传递。"""
        stack = _active_gate_tokens.get()
        if not stack:
            return _UNSET
        for idx in range(len(stack) - 1, -1, -1):
            owner_id, lease = stack[idx]
            if owner_id == self._gate_id:
                _active_gate_tokens.set(stack[:idx] + stack[idx + 1:])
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
        expires_at_ms = now_ms + self.lease_ttl_seconds * 1000
        key_ttl_s = self.lease_ttl_seconds + 30
        safe_req = re.sub(r"[^A-Za-z0-9_-]", "", str(request_id.get() or ""))[:32] or "bg"
        token = f"{safe_req}:{self._gate_id}:{secrets.token_hex(16)}"
        try:
            granted = self.redis_cache.eval_script(
                _DISTRIBUTED_ACQUIRE_LUA,
                [self.redis_key],
                [now_ms, expires_at_ms, self.capacity, token, key_ttl_s],
            )
            if isinstance(granted, bool) or granted is None:
                raise ValueError("unexpected redis gate reply")
            granted_int = int(granted)
            if granted_int not in (0, 1):
                raise ValueError("unexpected redis gate reply")
        except Exception as error:
            # Redis 故障或返回异常类型时显式降级为本地准入，保留本地信号量保护而不中断请求或泄漏许可。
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
        should_release_sem = False
        with self.lock:
            if lease is _LOCAL_LEASE:
                if self._local_lease_count > 0 and self.active > 0:
                    self._local_lease_count -= 1
                    self.active -= 1
                    should_release_sem = True
            elif isinstance(lease, str):
                # 严格验证令牌归属本实例当前持有集合；拒绝释放他人/伪造/重复令牌。
                if lease in self._held_redis_tokens and self.active > 0:
                    self._held_redis_tokens.remove(lease)
                    self.active -= 1
                    token_to_release = lease
                    should_release_sem = True
            # 若 lease 为 _UNSET 或非法句柄，绝不挪用 _held_redis_tokens 中其他持有人令牌。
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
                "capacity": self.capacity,
                "active": self.active,
                "queued": 0,
                "rejected": self.rejected,
                "distributed": bool(self._can_use_redis() and not self._redis_degraded),
                "localFallbacks": self._local_fallbacks,
            }


class RequestContext:
    """请求级上下文中间件：严格校验并传播 X-Request-ID 与 W3C traceparent（生成子 span），并记录有界路由指标。"""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        started = time.perf_counter()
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
        response_status = 500

        async def response(message):
            nonlocal response_status
            if message["type"] == "http.response.start":
                raw_code = message.get("status", 500)
                if isinstance(raw_code, int) and not isinstance(raw_code, bool):
                    response_status = raw_code
                message["headers"] = list(message.get("headers", [])) + [
                    (b"x-request-id", identifier.encode("ascii")),
                    (b"traceparent", outbound_tp.encode("ascii")),
                ]
            await send(message)

        try:
            await self.app(scope, receive, response)
        finally:
            raw_path = scope.get("path")
            if isinstance(raw_path, str) and raw_path:
                elapsed_ms = max(0.0, (time.perf_counter() - started) * 1000.0)
                record_route_metric(raw_path, response_status, elapsed_ms)
            request_id.reset(req_tok)
            trace_id.reset(tid_tok)
            span_id.reset(sid_tok)
            trace_flags.reset(flg_tok)
