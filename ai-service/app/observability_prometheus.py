"""Prometheus 0.0.4 文本格式渲染、低基数标签收敛、数值钳制与敏感信息脱敏工具。

由 app.observability 复用并重导出，严禁输出原始凭据、提示词正文、未转义控制字符、原始 CR 或非有限浮点值。
"""
from __future__ import annotations

from collections import deque
import math
import re
from typing import Any, Mapping

_LATENCY_WINDOW_SIZE = 256
_MAX_TRACKED_OPERATIONS = 128
_MAX_TRACKED_ROUTES = 64
_MAX_TRACKED_STAGES = 32
_MAX_TRACKED_ERROR_REASONS = 128
_MAX_LABEL_LEN = 64
_MAX_LATENCY_MS = 86_400_000.0
_OVERFLOW_LABEL = "other"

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

_PROM_METRIC_NAME_RE = re.compile(r"^[a-zA-Z_:][a-zA-Z0-9_:]*$")
_PROM_LABEL_NAME_RE = re.compile(r"^[a-zA-Z_][a-zA-Z0-9_]*$")
_PROM_VALID_TYPES = frozenset({"counter", "gauge", "summary", "histogram", "untyped"})
_PROM_LABEL_ESCAPE_RE = re.compile(r'([\\"\n\r\x00-\x1f\x7f-\x9f\u2028\u2029])')
_CONTROL_OR_SURROGATE_RE = re.compile(r"[\x00-\x1f\x7f-\x9f\ud800-\udfff\u2028\u2029]")
_URL_CREDENTIAL_RE = re.compile(r"(?i)([a-z][a-z0-9+.-]*://)([^/\s@]+)@")
_QUERY_CREDENTIAL_RE = re.compile(
    r"(?i)([?&](?:[A-Za-z0-9_.-]*(?:password|passwd|pwd|secret|token|api[_-]?key|service[_-]?key|key|auth|sig|signature|credential))=)([^&#\s]+)"
)
_SK_TOKEN_RE = re.compile(r"(?<![A-Za-z0-9])sk-[A-Za-z0-9._-]{4,}")
_SECRET_ASSIGN_RE = re.compile(
    r"""(?i)(?:["']?([A-Za-z0-9_.-]{0,40}(?:password|passwd|pwd|secret|token|api[_-]?key|service[_-]?key|authorization|credential|cookie|prompt))["']?\s*([=:])\s*(?:(?:bearer|basic|token|apikey|api-key|digest)\s+)?(?:"[^"\r\n]{0,512}"|'[^'\r\n]{0,512}'|[^\s,;}\]]+)"""
    r"""|\b(password|passwd|pwd|secret|token|api[_-]?key|service[_-]?key|x-service-key|authorization|bearer|credential|cookie|prompt)\s+(?:(?:bearer|basic|token|apikey|api-key|digest)\s+)?(?:"[^"\r\n]{0,512}"|'[^'\r\n]{0,512}'|\S+))"""
)
_BEARER_RE = re.compile(r"(?i)\bbearer\s+\S+")
_SAFE_IDENT_RE = re.compile(r"^[A-Za-z0-9_.:/-]{1,64}$")
_SAFE_REASON_RE = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")
_DYNAMIC_SEGMENT_RE = re.compile(
    r"^(?:\d+|[0-9a-fA-F]{16,}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$"
)
_SENSITIVE_FIELD_TOKENS = (
    "password",
    "passwd",
    "pwd",
    "secret",
    "token",
    "key",
    "prompt",
    "authorization",
    "credential",
    "cookie",
    "body",
    "content",
    "query",
)


def _strip_surrogates(text: str) -> str:
    return text.encode("utf-8", errors="replace").decode("utf-8")


def _coerce_finite_nonnegative_ms(value: Any) -> float | None:
    """将耗时规整为 [0.0, _MAX_LATENCY_MS] 有限非负毫秒；拒绝 bool/NaN/Inf/负数并归零 -0.0。"""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if isinstance(value, int):
        if value < 0:
            return None
        if value > _MAX_LATENCY_MS:
            return _MAX_LATENCY_MS
        return float(value)
    fval = float(value)
    if not math.isfinite(fval) or fval < 0.0:
        return None
    if fval == 0.0:
        return 0.0
    return min(_MAX_LATENCY_MS, fval)


def _safe_nonneg_int(value: Any, default: int = 0) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return default
    if isinstance(value, int):
        return value if value >= 0 else default
    fval = float(value)
    if not math.isfinite(fval) or fval < 0.0:
        return default
    return int(fval)


def _safe_nonneg_float(value: Any, default: float = 0.0, *, max_value: float | None = None) -> float:
    """将指标浮点值规整为有限非负数；拒绝 bool/NaN/±Inf/负数/超大整数溢出并归零 -0.0。"""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return default
    try:
        fval = float(value)
    except OverflowError:
        return max_value if (max_value is not None and value > 0) else default
    if not math.isfinite(fval) or fval < 0.0:
        return default
    if fval == 0.0:
        return 0.0
    if max_value is not None and fval > max_value:
        return max_value
    return fval


def _nearest_rank_percentile(samples: list[float], percentile: float) -> float:
    if isinstance(percentile, bool) or not isinstance(percentile, (int, float)) or not math.isfinite(float(percentile)):
        return 0.0
    p = max(0.0, min(1.0, float(percentile)))
    finite: list[float] = []
    for x in samples:
        if isinstance(x, bool) or not isinstance(x, (int, float)):
            continue
        try:
            fx = float(x)
        except OverflowError:
            continue
        if math.isfinite(fx) and fx >= 0.0:
            finite.append(0.0 if fx == 0.0 else fx)
    if not finite:
        return 0.0
    ordered = sorted(finite)
    idx = max(0, min(len(ordered) - 1, math.ceil(p * len(ordered)) - 1))
    val = round(ordered[idx], 2)
    return 0.0 if val == 0.0 else val


def redact_sensitive_text(value: Any, *, max_len: int | None = None) -> str:
    """脱敏自由文本中的 Bearer、sk-*、X-Service-Key、URL/查询参数凭据与控制字符。"""
    if value is None:
        return ""
    raw = _strip_surrogates(str(value))
    cleaned = _CONTROL_OR_SURROGATE_RE.sub(" ", raw).strip()
    if not cleaned:
        return ""
    cleaned = _URL_CREDENTIAL_RE.sub(r"\1[REDACTED]@", cleaned)
    cleaned = _QUERY_CREDENTIAL_RE.sub(r"\1[REDACTED]", cleaned)
    cleaned = _BEARER_RE.sub("Bearer [REDACTED]", cleaned)
    cleaned = _SK_TOKEN_RE.sub("[REDACTED]", cleaned)
    cleaned = _SECRET_ASSIGN_RE.sub(lambda m: f"{m.group(1) or m.group(3)}=[REDACTED]", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    if max_len is not None and len(cleaned) > max_len:
        return cleaned[:max_len].rstrip()
    return cleaned


def _sanitize_log_token(value: Any, *, fallback: str = "unknown", max_len: int = _MAX_LABEL_LEN) -> str:
    """单行脱敏结构化日志字段：阻断 CRLF 注入、孤立代理项、凭据 URL 与密钥/提示词泄露。"""
    if value is None:
        return fallback
    raw = _strip_surrogates(str(value))
    cleaned = _CONTROL_OR_SURROGATE_RE.sub(" ", raw).strip()
    if not cleaned:
        return fallback
    cleaned = _URL_CREDENTIAL_RE.sub(r"\1[REDACTED]@", cleaned)
    cleaned = _QUERY_CREDENTIAL_RE.sub(r"\1[REDACTED]", cleaned)
    cleaned = _BEARER_RE.sub("Bearer_[REDACTED]", cleaned)
    cleaned = _SK_TOKEN_RE.sub("[REDACTED]", cleaned)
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
        if any(tok in low_key for tok in _SENSITIVE_FIELD_TOKENS):
            sanitized[safe_key] = "[REDACTED]"
        else:
            sanitized[safe_key] = _sanitize_log_token(val, fallback="none", max_len=_MAX_LABEL_LEN)
    return sanitized


def validate_metric_name(name: Any) -> str:
    """校验 Prometheus 0.0.4 指标名合法性（[a-zA-Z_:][a-zA-Z0-9_:]*）。"""
    if not isinstance(name, str) or not _PROM_METRIC_NAME_RE.fullmatch(name):
        raise ValueError("invalid prometheus metric name")
    return name


def validate_label_name(name: Any) -> str:
    """校验 Prometheus 0.0.4 标签名合法性（禁止以 __ 开头的保留前缀）。"""
    if not isinstance(name, str) or name.startswith("__") or not _PROM_LABEL_NAME_RE.fullmatch(name):
        raise ValueError("invalid prometheus label name")
    return name


def _prom_escape(value: Any) -> str:
    """Prometheus 0.0.4 标签值转义：转义 \\, \", \\n, \\r 及控制字符，确保零原始 CR/LF 与非法代理项。"""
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


def _prom_escape_help(text: Any) -> str:
    cleaned = _CONTROL_OR_SURROGATE_RE.sub(" ", _strip_surrogates(str(text)))
    return re.sub(r"\s+", " ", cleaned).strip().replace("\\", "\\\\")


def _sanitize_operation_name(operation: Any) -> str:
    if not isinstance(operation, str):
        return "unknown"
    raw = _CONTROL_OR_SURROGATE_RE.sub("", _strip_surrogates(operation)).strip()
    if not raw:
        return "unknown"
    if (
        "://" in raw
        or "?" in raw
        or _SECRET_ASSIGN_RE.search(raw)
        or _BEARER_RE.search(raw)
        or _SK_TOKEN_RE.search(raw)
    ):
        return _OVERFLOW_LABEL
    raw = re.sub(r"\s+", "_", raw)
    if len(raw) > _MAX_LABEL_LEN:
        raw = raw[:_MAX_LABEL_LEN]
    return raw if _SAFE_IDENT_RE.fullmatch(raw) else _OVERFLOW_LABEL


def sync_tracked_non_core_ops(
    tracked_non_core_ops: set[str],
    counts: Mapping[str, Any],
    latency_samples: Mapping[str, deque[float]],
    error_reason_counts: Mapping[tuple[str, str], int],
) -> None:
    if not tracked_non_core_ops:
        return
    if not counts and not latency_samples and not error_reason_counts:
        tracked_non_core_ops.clear()
        return
    active = set(latency_samples.keys())
    active.update(op for op, _ in error_reason_counts)
    for key in counts:
        for suffix in (".calls", ".failures", ".duration_ms", ".last_success_at", ".last_failure_at"):
            if key.endswith(suffix):
                active.add(key[: -len(suffix)])
                break
    tracked_non_core_ops.intersection_update(active)


def resolve_operation_label(
    operation: Any,
    tracked_non_core_ops: set[str],
    counts: Mapping[str, Any],
    latency_samples: Mapping[str, deque[float]],
    error_reason_counts: Mapping[tuple[str, str], int],
) -> str:
    op = _sanitize_operation_name(operation)
    if op in _CORE_OPERATIONS:
        return op
    if op in tracked_non_core_ops:
        return op
    if len(tracked_non_core_ops) >= _MAX_TRACKED_OPERATIONS:
        sync_tracked_non_core_ops(tracked_non_core_ops, counts, latency_samples, error_reason_counts)
    if len(tracked_non_core_ops) >= _MAX_TRACKED_OPERATIONS:
        return _OVERFLOW_LABEL
    tracked_non_core_ops.add(op)
    return op


def normalize_route_label(route: Any) -> str:
    """将 HTTP 路由规整为低基数标签，折叠路径参数、敏感令牌与未知高基数路径。"""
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
        if (
            _SK_TOKEN_RE.search(seg)
            or _SECRET_ASSIGN_RE.search(seg)
            or _BEARER_RE.search(seg)
        ):
            norm_parts.append(":param")
        elif _DYNAMIC_SEGMENT_RE.fullmatch(seg):
            norm_parts.append(":id")
        elif _SAFE_REASON_RE.fullmatch(seg):
            norm_parts.append(seg)
        else:
            norm_parts.append(":param")
    candidate = "/".join(norm_parts)[:_MAX_LABEL_LEN]
    return candidate or _OVERFLOW_LABEL


def normalize_stage_label_bounded(stage: Any, tracked_stage_labels: set[str]) -> str:
    """在持锁状态下规整阶段标签：核心 4 阶段直通，自定义阶段有界收敛到 other。"""
    if not isinstance(stage, str):
        return _OVERFLOW_LABEL
    cleaned = _CONTROL_OR_SURROGATE_RE.sub("", _strip_surrogates(stage)).strip()
    if cleaned in _STAGE_NAMES:
        return cleaned
    if (
        not cleaned
        or cleaned == _OVERFLOW_LABEL
        or len(cleaned) > _MAX_LABEL_LEN
        or _SK_TOKEN_RE.search(cleaned)
        or _SECRET_ASSIGN_RE.search(cleaned)
        or _BEARER_RE.search(cleaned)
        or not _SAFE_REASON_RE.fullmatch(cleaned)
    ):
        return _OVERFLOW_LABEL
    if cleaned in tracked_stage_labels:
        return cleaned
    if len(tracked_stage_labels) >= _MAX_TRACKED_STAGES:
        return _OVERFLOW_LABEL
    tracked_stage_labels.add(cleaned)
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
    if (
        not cleaned
        or "://" in cleaned
        or _SECRET_ASSIGN_RE.search(cleaned)
        or _BEARER_RE.search(cleaned)
        or _SK_TOKEN_RE.search(cleaned)
    ):
        return "sanitized_error"
    if len(cleaned) > _MAX_LABEL_LEN:
        cleaned = cleaned[:_MAX_LABEL_LEN]
    return cleaned if _SAFE_REASON_RE.fullmatch(cleaned) else "sanitized_error"


def resolve_bounded_route(norm_route: str, tracked_routes: set[str]) -> str:
    if norm_route in _KNOWN_STATIC_ROUTES or norm_route in ("/v1/index/:id", _OVERFLOW_LABEL):
        return norm_route
    if norm_route in tracked_routes:
        return norm_route
    if len(tracked_routes) < _MAX_TRACKED_ROUTES:
        tracked_routes.add(norm_route)
        return norm_route
    return _OVERFLOW_LABEL


def resolve_bounded_error_key(
    op: str,
    reason: str,
    error_reason_counts: Mapping[tuple[str, str], int],
) -> tuple[str, str]:
    key = (op, reason)
    if key not in error_reason_counts and len(error_reason_counts) >= _MAX_TRACKED_ERROR_REASONS:
        key = (op if op in _CORE_OPERATIONS else _OVERFLOW_LABEL, _OVERFLOW_LABEL)
        if key not in error_reason_counts and len(error_reason_counts) >= _MAX_TRACKED_ERROR_REASONS + len(_CORE_OPERATIONS) + 1:
            key = (_OVERFLOW_LABEL, _OVERFLOW_LABEL)
    return key


def format_prometheus_labels(labels: Mapping[str, Any] | None) -> str:
    if not labels:
        return ""
    parts = [f'{validate_label_name(k)}="{_prom_escape(v)}"' for k, v in labels.items()]
    return "{" + ",".join(parts) + "}"


def format_prometheus_sample(
    metric_name: str,
    value: Any,
    labels: Mapping[str, Any] | None = None,
    *,
    integer: bool = False,
    precision: int | None = None,
) -> str:
    """渲染单条 Prometheus 0.0.4 样本行，执行指标名/标签名校验与非有限/负数钳制。"""
    safe_name = validate_metric_name(metric_name)
    label_str = format_prometheus_labels(labels)
    if integer:
        val_str = str(_safe_nonneg_int(value))
    else:
        num = _safe_nonneg_float(value)
        val_str = f"{num:.{precision}f}" if precision is not None else str(num)
    return f"{safe_name}{label_str} {val_str}"


def render_summary_quantiles(
    metric_name: str,
    help_text: str,
    label_name: str,
    latency_map: Mapping[str, list[float]],
    *,
    quantiles: tuple[tuple[str, float], ...] = (("0.5", 0.50), ("0.95", 0.95), ("0.99", 0.99)),
    metric_type: str = "gauge",
) -> list[str]:
    safe_name = validate_metric_name(metric_name)
    safe_label = validate_label_name(label_name)
    if metric_type not in _PROM_VALID_TYPES:
        raise ValueError("invalid prometheus metric type")
    lines = [
        f"# HELP {safe_name} {_prom_escape_help(help_text)}",
        f"# TYPE {safe_name} {metric_type}",
    ]
    for key in sorted(latency_map):
        vals = latency_map[key]
        esc_key = _prom_escape(key)
        for q_label, q_val in quantiles:
            p_ms = _nearest_rank_percentile(vals, q_val)
            lines.append(f'{safe_name}{{{safe_label}="{esc_key}",quantile="{_prom_escape(q_label)}"}} {p_ms}')
    return lines


def render_histogram_family(
    metric_name: str,
    help_text: str,
    stage_names: tuple[str, ...],
    buckets_ms: tuple[float, ...],
    hist_buckets: Mapping[str, Mapping[float, int]],
    hist_sum: Mapping[str, float],
    hist_count: Mapping[str, int],
) -> list[str]:
    safe_name = validate_metric_name(metric_name)
    lines = [
        f"# HELP {safe_name} {_prom_escape_help(help_text)}",
        f"# TYPE {safe_name} histogram",
    ]
    for stage in stage_names:
        esc_stage = _prom_escape(stage)
        stage_buckets = hist_buckets.get(stage, {})
        running = 0
        for le in buckets_ms:
            if isinstance(le, bool) or not isinstance(le, (int, float)):
                continue
            le_float = float(le)
            if not math.isfinite(le_float) or le_float < 0.0:
                continue
            le_str = str(int(le_float)) if le_float.is_integer() else str(le_float)
            running = max(running, _safe_nonneg_int(stage_buckets.get(le, 0)))
            lines.append(
                f'{safe_name}_bucket{{stage="{esc_stage}",le="{le_str}"}} {running}'
            )
        total_cnt = max(running, _safe_nonneg_int(hist_count.get(stage, 0)))
        lines.append(f'{safe_name}_bucket{{stage="{esc_stage}",le="+Inf"}} {total_cnt}')
        safe_sum = _safe_nonneg_float(hist_sum.get(stage, 0.0))
        lines.append(f'{safe_name}_sum{{stage="{esc_stage}"}} {safe_sum:.3f}')
        lines.append(f'{safe_name}_count{{stage="{esc_stage}"}} {total_cnt}')
    return lines


def build_stage_timings_snapshot(
    latency_samples: Mapping[str, deque[float]],
    hist_buckets: Mapping[str, Mapping[float, int]],
    hist_count: Mapping[str, int],
    hist_sum: Mapping[str, float],
) -> dict[str, dict[str, Any]]:
    result: dict[str, dict[str, Any]] = {}
    for stage in _STAGE_NAMES:
        buf = latency_samples.get(f"stage.{stage}")
        vals = list(buf) if buf else []
        result[stage] = {
            "count": _safe_nonneg_int(hist_count.get(stage, 0)),
            "sumMs": round(_safe_nonneg_float(hist_sum.get(stage, 0.0)), 3),
            "buckets": {str(le): _safe_nonneg_int(cnt) for le, cnt in hist_buckets.get(stage, {}).items()},
            "p50Ms": _nearest_rank_percentile(vals, 0.50) if vals else 0.0,
            "p95Ms": _nearest_rank_percentile(vals, 0.95) if vals else 0.0,
            "p99Ms": _nearest_rank_percentile(vals, 0.99) if vals else 0.0,
        }
    return result


def build_diagnostics_snapshot(
    raw_counts: Mapping[str, Any],
    latency_samples: Mapping[str, deque[float]],
) -> dict[str, Any]:
    snapshot: dict[str, Any] = {
        key: val for key, val in raw_counts.items() if not (isinstance(val, float) and not math.isfinite(val))
    }
    for op, buf in latency_samples.items():
        if not buf:
            continue
        vals = list(buf)
        snapshot[f"{op}.p50_ms"] = _nearest_rank_percentile(vals, 0.50)
        snapshot[f"{op}.p95_ms"] = _nearest_rank_percentile(vals, 0.95)
        snapshot[f"{op}.p99_ms"] = _nearest_rank_percentile(vals, 0.99)
    return snapshot


def render_prometheus_exposition(
    *,
    raw_counts: Mapping[str, Any],
    lat_copy: Mapping[str, list[float]],
    hist_buckets_copy: Mapping[str, Mapping[float, int]],
    hist_count_copy: Mapping[str, int],
    hist_sum_copy: Mapping[str, float],
    route_counts_copy: Mapping[tuple[str, str], int],
    route_lat_copy: Mapping[str, list[float]],
    err_reasons_copy: Mapping[tuple[str, str], int],
    gate_snapshot: dict[str, Any] | None = None,
) -> str:
    """将已快照的可公开运维指标渲染为严格 Prometheus 0.0.4 文本（零原始 CR、零 NaN/Inf、零凭据）。"""
    calls_ops: dict[str, int] = {}
    failures_ops: dict[str, int] = {}
    duration_ops: dict[str, float] = {}
    for key, val in raw_counts.items():
        if key.endswith(".calls"):
            calls_ops[key[:-6]] = _safe_nonneg_int(val)
        elif key.endswith(".failures"):
            failures_ops[key[:-9]] = _safe_nonneg_int(val)
        elif key.endswith(".duration_ms"):
            duration_ops[key[:-12]] = _safe_nonneg_float(val)

    lines: list[str] = [
        "# HELP campus_ai_operation_calls_total Total observed calls per operation.",
        "# TYPE campus_ai_operation_calls_total counter",
    ]
    for op in sorted(calls_ops):
        lines.append(format_prometheus_sample("campus_ai_operation_calls_total", calls_ops[op], {"operation": op}, integer=True))

    lines.extend([
        "# HELP campus_ai_operation_failures_total Total failures per operation.",
        "# TYPE campus_ai_operation_failures_total counter",
    ])
    for op in sorted(failures_ops):
        lines.append(format_prometheus_sample("campus_ai_operation_failures_total", failures_ops[op], {"operation": op}, integer=True))

    if err_reasons_copy:
        lines.extend([
            "# HELP campus_ai_operation_error_reasons_total Total failures by operation and bounded error reason.",
            "# TYPE campus_ai_operation_error_reasons_total counter",
        ])
        for op, reason in sorted(err_reasons_copy):
            lines.append(
                format_prometheus_sample(
                    "campus_ai_operation_error_reasons_total",
                    err_reasons_copy[(op, reason)],
                    {"operation": op, "reason": reason},
                    integer=True,
                )
            )

    lines.extend([
        "# HELP campus_ai_operation_duration_ms_total Cumulative duration in milliseconds per operation.",
        "# TYPE campus_ai_operation_duration_ms_total counter",
    ])
    for op in sorted(duration_ops):
        lines.append(
            format_prometheus_sample("campus_ai_operation_duration_ms_total", duration_ops[op], {"operation": op}, precision=2)
        )

    lines.extend(
        render_summary_quantiles(
            "campus_ai_operation_latency_ms",
            "Sliding-window latency percentiles (last 256 samples) in milliseconds.",
            "operation",
            lat_copy,
        )
    )

    if route_counts_copy:
        lines.extend([
            "# HELP campus_ai_http_route_requests_total Total HTTP requests by bounded route and status class.",
            "# TYPE campus_ai_http_route_requests_total counter",
        ])
        for route, status_cls in sorted(route_counts_copy):
            lines.append(
                format_prometheus_sample(
                    "campus_ai_http_route_requests_total",
                    route_counts_copy[(route, status_cls)],
                    {"route": route, "status": status_cls},
                    integer=True,
                )
            )

    if route_lat_copy:
        lines.extend(
            render_summary_quantiles(
                "campus_ai_http_route_latency_ms",
                "Sliding-window HTTP route latency percentiles in milliseconds.",
                "route",
                route_lat_copy,
            )
        )

    for metric_name, help_text, count_key in (
        ("campus_ai_embedding_cache_hits_total", "Total embedding cache hits.", "embedding.cache_hits"),
        ("campus_ai_embedding_cache_misses_total", "Total embedding cache misses.", "embedding.cache_misses"),
        ("campus_ai_retrieval_cache_hits_total", "Total retrieval cache hits.", "retrieval.cache_hits"),
        ("campus_ai_retrieval_cache_misses_total", "Total retrieval cache misses.", "retrieval.cache_misses"),
    ):
        lines.append(f"# HELP {metric_name} {help_text}")
        lines.append(f"# TYPE {metric_name} counter")
        lines.append(format_prometheus_sample(metric_name, raw_counts.get(count_key, 0), integer=True))

    lines.extend(
        render_histogram_family(
            "campus_ai_stage_duration_ms",
            "Pipeline stage duration histogram in milliseconds.",
            _STAGE_NAMES,
            _STAGE_HISTOGRAM_BUCKETS_MS,
            hist_buckets_copy,
            hist_sum_copy,
            hist_count_copy,
        )
    )

    if isinstance(gate_snapshot, dict):
        raw_dist = gate_snapshot.get("distributed")
        dist_val = 1 if (raw_dist is True or (not isinstance(raw_dist, bool) and isinstance(raw_dist, int) and raw_dist == 1)) else 0
        for metric_name, help_text, metric_type, val in (
            ("campus_ai_execution_gate_capacity", "Configured max concurrent execution permits.", "gauge", gate_snapshot.get("capacity", 0)),
            ("campus_ai_execution_gate_active", "Currently active in-flight executions.", "gauge", gate_snapshot.get("active", 0)),
            ("campus_ai_execution_gate_rejected_total", "Total requests rejected due to capacity limit.", "counter", gate_snapshot.get("rejected", 0)),
            ("campus_ai_execution_gate_distributed", "Whether Redis distributed gate is active (1=yes, 0=local).", "gauge", dist_val),
        ):
            lines.append(f"# HELP {metric_name} {help_text}")
            lines.append(f"# TYPE {metric_name} {metric_type}")
            lines.append(format_prometheus_sample(metric_name, val, integer=True))

    return "\n".join(lines).replace("\r", "") + "\n"
