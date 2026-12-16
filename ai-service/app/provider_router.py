"""多 AI 供应商动态路由、按能力槽位降级、多 Key 池健康管理与在线探活。

设计边界：
1. 所有熔断逻辑均复用 provider_http.EndpointCircuitBreaker，绝不新增手写熔断状态机。
2. 所有出站地址与代理均经 validate_service_url / validate_outbound_url 校验，阻断 SSRF 与明文凭据内联。
3. 绝不在日志、响应或异常中回显明文 API Key、原始上游响应体或提示词正文。
4. 数据库未启用某能力路线且 fallbackToEnv=True 时，平滑回退启动期 .env Settings 基线。
"""
from __future__ import annotations

from collections import deque
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
import base64
import json
import math
import re
import threading
import time
from typing import Any, Callable, Mapping
import uuid

import httpx

from .config import Settings, validate_service_url
from .egress import audit, minimized
from .provider_http import (
    EmbeddingCircuitOpenError,
    EndpointCircuitBreaker,
    FORBIDDEN_OUTBOUND_HEADERS,
    LlmCircuitOpenError,
    MAX_EMBED_REQUEST_BYTES,
    MAX_EMBED_RESPONSE_BYTES,
    MAX_LLM_RESPONSE_BYTES,
    _REAL_HTTPX_CLIENT,
    _is_real_httpx_client,
    arm_deadline_watchdog,
    assert_payload_size,
    build_chat_request_payload,
    build_outbound_headers,
    extract_embedding_vectors,
    has_control_chars,
    read_bounded_json,
    remaining_timeout,
    resolve_token_param_name,
    sanitized_http_error,
    tighten_deadline,
    tighten_response_read_timeout,
    validate_outbound_url,
    validate_stream_response_headers,
)
from .provider_stream import (
    MAX_STREAM_CONTENT_BYTES,
    MAX_STREAM_EVENT_BYTES,
    MAX_STREAM_LINE_BYTES,
    MAX_STREAM_RESPONSE_BYTES,
    extract_openai_chat_delta,
    iter_bounded_sse_lines,
    iter_openai_chat_stream,
)

CAPABILITIES: tuple[str, ...] = ("CHAT_MAIN", "CHAT_FAST", "EMBEDDING", "VISION", "RERANKER")
STRATEGIES: tuple[str, ...] = (
    "PRIORITY_FAILOVER",
    "WEIGHTED_ROUND_ROBIN",
    "LOWEST_LATENCY",
    "DRAIN_QUOTA",
)
PROTOCOLS: tuple[str, ...] = ("OPENAI_COMPAT",)
KEY_STATUSES: tuple[str, ...] = ("ACTIVE", "DISABLED", "EXHAUSTED")

ERROR_AUTH_OR_BILLING = "AUTH_OR_BILLING"
ERROR_RATE_LIMIT = "RATE_LIMIT"
ERROR_TRANSIENT = "TRANSIENT"
ERROR_CLIENT = "CLIENT_ERROR"

STATE_HEALTHY = "HEALTHY"
STATE_COOLDOWN = "COOLDOWN"
STATE_EXHAUSTED = "EXHAUSTED"
STATE_CIRCUIT_OPEN = "CIRCUIT_OPEN"
STATE_DISABLED = "DISABLED"

ENDPOINT_PATH_KEYS: frozenset[str] = frozenset({"chatPath", "embeddingPath", "rerankPath", "modelsPath"})
RERANK_ADAPTERS: tuple[str, ...] = ("OPENAI_COMPAT", "DASHSCOPE")
TOKEN_PARAMS: tuple[str, ...] = ("AUTO", "MAX_COMPLETION_TOKENS", "MAX_TOKENS")
DISCOVER_CAPABILITY_ORDER: tuple[str, ...] = ("CHAT_MAIN", "CHAT_FAST", "REASONING", "VISION", "EMBEDDING", "RERANKER")
_EXTRA_HEADER_NAME_RE = re.compile(r"^[A-Za-z0-9-]+$")
_PROBE_MINIMAL_PNG_DATA_URI = (
    "data:image/png;base64,"
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
)
MAX_MODELS_RESPONSE_BYTES = 4 * 1024 * 1024
_MAX_RECENT_EVENTS = 200
_MAX_WINDOW_SAMPLES = 5000
_DEFAULT_PLAYGROUND_RERANK_DOCS: tuple[str, ...] = (
    "三得利无糖乌龙茶 500ml 宿舍整箱",
    "康师傅冰红茶 500ml 柠檬味",
    "校园宿舍护眼充电 LED 台灯",
)
_RE_DISCOVER_RERANK = re.compile(r"rerank", re.IGNORECASE)
_RE_DISCOVER_EMBED = re.compile(r"embed|bge-(?!rerank)|gte-(?!rerank)|e5-|text-embedding|nomic-embed|mxbai-embed", re.IGNORECASE)
_RE_DISCOVER_VISION = re.compile(
    r"(?:-vl(?:$|[-_.\d])|vision|gpt-4o|gpt-4\.1|gemini-2|gemini-1\.5|claude-3|claude-4|glm-4v|qvq|pixtral|llava|internvl|qwen2\.5-vl|qwen-vl)",
    re.IGNORECASE,
)
_RE_DISCOVER_REASONING = re.compile(r"(?:reasoner|-r1(?:$|[-_.])|qwq|qvq|(?:^|/)o[134](?:$|[-_.])|thinking)", re.IGNORECASE)
_RE_DISCOVER_FAST = re.compile(r"(?:flash|mini|turbo|lite|7b|8b|haiku|nano|small|instant|schnell)", re.IGNORECASE)
_KNOWN_EMBEDDING_DIMS: tuple[tuple[str, int], ...] = (
    ("text-embedding-3-large", 3072),
    ("text-embedding-3-small", 1536),
    ("text-embedding-ada-002", 1536),
    ("text-embedding-v4", 1024),
    ("text-embedding-v3", 1024),
    ("text-embedding-004", 768),
    ("gemini-embedding", 768),
    ("bge-m3", 1024),
    ("bge-large", 1024),
    ("bge-base", 768),
    ("bge-small", 512),
)

_AUTH_BILLING_COOLDOWN_SECONDS = 1800.0
_RATE_LIMIT_BACKOFF_STEPS: tuple[float, ...] = (15.0, 30.0, 60.0, 120.0)
_RATE_LIMIT_MAX_RETRY_AFTER_SECONDS = 300.0
_EWMA_ALPHA = 0.3

_BILLING_OR_AUTH_KEYWORDS: tuple[str, ...] = (
    "insufficient_quota",
    "insufficient_balance",
    "insufficient balance",
    "quota exceeded",
    "exceeded your current quota",
    "billing",
    "balance",
    "credit",
    "payment required",
    "account_deactivated",
    "invalid_api_key",
    "incorrect api key",
    "authentication",
    "unauthorized",
    "余额不足",
    "欠费",
    "额度不足",
    "配额不足",
    "配额已用尽",
)

_RATE_LIMIT_KEYWORDS: tuple[str, ...] = (
    "rate_limit",
    "rate limit",
    "too many requests",
    "requests per minute",
    "tokens per minute",
    "rpm limit",
    "tpm limit",
    "qps limit",
    "频率超限",
    "限流",
    "请求过于频繁",
)

_TRANSIENT_VALUE_ERROR_KEYWORDS: tuple[str, ...] = (
    "json",
    "html",
    "content-type",
    "流式",
    "格式无效",
    "模型输出",
    "响应",
    "results",
    "有效得分",
)


@dataclass(frozen=True)
class ProviderKeyConfig:
    key_id: str
    provider_id: str
    label: str
    api_key: str
    key_mask: str
    weight: int = 100
    status: str = "ACTIVE"


@dataclass(frozen=True)
class ProviderConfig:
    provider_id: str
    name: str
    protocol: str
    base_url: str
    egress_proxy_url: str
    connect_timeout_ms: int
    read_timeout_ms: int
    enabled: bool
    keys: tuple[ProviderKeyConfig, ...]
    extra_headers: dict[str, str] = field(default_factory=dict)
    endpoint_paths: dict[str, str] = field(default_factory=dict)
    compat_options: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class RouteTargetConfig:
    target_id: str
    capability: str
    provider_id: str
    upstream_model: str
    priority: int = 10
    weight: int = 100
    dimensions: int | None = None
    enabled: bool = True


@dataclass(frozen=True)
class RoutingPolicyConfig:
    capability: str
    strategy: str = "PRIORITY_FAILOVER"
    max_attempts: int = 3
    first_token_timeout_ms: int = 15000
    fallback_to_env: bool = True
    cb_failure_threshold: int = 3
    cb_cooldown_seconds: int = 20
    targets: tuple[RouteTargetConfig, ...] = ()


@dataclass(frozen=True)
class RoutingSnapshot:
    revision: int = 0
    providers: dict[str, ProviderConfig] = field(default_factory=dict)
    policies: dict[str, RoutingPolicyConfig] = field(default_factory=dict)


@dataclass(frozen=True)
class ResolvedCandidate:
    capability: str
    effective_capability: str
    provider_id: str
    provider_name: str
    protocol: str
    base_url: str
    egress_proxy_url: str
    connect_timeout_ms: int
    read_timeout_ms: int
    target_id: str
    upstream_model: str
    priority: int
    target_weight: int
    dimensions: int | None
    key_id: str
    key_label: str
    api_key: str
    key_mask: str
    key_weight: int
    is_env_fallback: bool = False
    cb_failure_threshold: int = 3
    cb_cooldown_seconds: int = 20
    first_token_timeout_ms: int = 15000
    max_attempts: int = 3
    strategy: str = "PRIORITY_FAILOVER"
    extra_headers: dict[str, str] = field(default_factory=dict)
    endpoint_paths: dict[str, str] = field(default_factory=dict)
    compat_options: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class RoutePlan:
    capability: str
    effective_capability: str
    mode: str  # "ROUTED" | "ENV_FALLBACK" | "UNCONFIGURED"
    policy: RoutingPolicyConfig
    candidates: tuple[ResolvedCandidate, ...]


@dataclass(frozen=True)
class FailureDecision:
    category: str
    http_status: int
    should_failover: bool
    cooldown_seconds: float = 0.0
    marked_exhausted: bool = False


@dataclass
class _KeyRuntimeHealth:
    breaker: EndpointCircuitBreaker
    cooldown_until_monotonic: float = 0.0
    consecutive_rate_limits: int = 0
    ewma_ttft_ms: float | None = None
    success_count: int = 0
    failure_count: int = 0
    failover_count: int = 0
    last_error_category: str = ""
    last_http_status: int = 0
    exhausted: bool = False
    api_key_fingerprint: str = ""
    prompt_tokens: int = 0
    completion_tokens: int = 0
    total_tokens: int = 0
    last_success_at: str | None = None
    last_failure_at: str | None = None


def _utc_iso(wall_ts: float) -> str:
    return datetime.fromtimestamp(float(wall_ts), tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _safe_nonneg_int(val: Any) -> int:
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        return 0
    if isinstance(val, float) and not math.isfinite(val):
        return 0
    return max(0, int(val))


def extract_usage_tokens(body_or_usage: Any) -> tuple[int, int, int]:
    """从响应体或 usage 字典安全提取 (prompt_tokens, completion_tokens, total_tokens)。"""
    usage = body_or_usage
    if isinstance(body_or_usage, Mapping) and isinstance(body_or_usage.get("usage"), Mapping):
        usage = body_or_usage.get("usage")
    if not isinstance(usage, Mapping):
        return (0, 0, 0)
    pt = _safe_nonneg_int(usage.get("prompt_tokens") if "prompt_tokens" in usage else usage.get("input_tokens"))
    ct = _safe_nonneg_int(usage.get("completion_tokens") if "completion_tokens" in usage else usage.get("output_tokens"))
    tt = _safe_nonneg_int(usage.get("total_tokens"))
    if tt == 0 and (pt > 0 or ct > 0):
        tt = pt + ct
    return (pt, ct, tt)


def validate_extra_headers(raw: Any) -> dict[str, str]:
    """严格校验自定义外发 HTTP 请求头（最多 16 项、禁止敏感/受管头、ASCII 可打印值无 CRLF/NUL）。"""
    if raw is None:
        return {}
    if not isinstance(raw, Mapping):
        raise ValueError("自定义请求头格式无效")
    if len(raw) > 16:
        raise ValueError("自定义请求头最多允许 16 项")
    cleaned: dict[str, str] = {}
    seen_lower: set[str] = set()
    for k, v in raw.items():
        if not isinstance(k, str) or not k or len(k) > 64 or not _EXTRA_HEADER_NAME_RE.fullmatch(k):
            raise ValueError("自定义请求头名称无效")
        k_low = k.lower()
        if k_low in FORBIDDEN_OUTBOUND_HEADERS:
            raise ValueError(f"自定义请求头禁止覆盖受保护字段: {k}")
        if k_low in seen_lower:
            raise ValueError("自定义请求头名称重复")
        if not isinstance(v, str) or len(v) > 256 or any(ord(ch) < 32 or ord(ch) > 126 for ch in v):
            raise ValueError("自定义请求头内容无效")
        seen_lower.add(k_low)
        cleaned[k] = v
    return cleaned


def validate_endpoint_paths(raw: Any) -> dict[str, str]:
    """严格校验相对端点路径覆盖（chatPath/embeddingPath/rerankPath/modelsPath）。"""
    if raw is None:
        return {}
    if not isinstance(raw, Mapping):
        raise ValueError("端点路径配置格式无效")
    cleaned: dict[str, str] = {}
    for k, v in raw.items():
        if k not in ENDPOINT_PATH_KEYS:
            raise ValueError("不支持的端点路径配置项")
        if v is None or v == "":
            cleaned[k] = ""
            continue
        if not isinstance(v, str):
            raise ValueError("端点路径必须为字符串")
        if (
            len(v) > 160
            or not v.startswith("/")
            or not v.isascii()
            or has_control_chars(v)
            or any(ch.isspace() for ch in v)
            or any(bad in v for bad in ("..", "://", "?", "#", "\\", "@"))
        ):
            raise ValueError("端点路径格式无效")
        cleaned[k] = v
    return cleaned


def validate_compat_options(raw: Any) -> dict[str, Any]:
    """严格校验协议兼容选项（rerankAdapter/tokenParam/supportsJsonMode/supportsStreamUsage）。"""
    out: dict[str, Any] = {
        "rerankAdapter": "OPENAI_COMPAT",
        "tokenParam": "AUTO",
        "supportsJsonMode": True,
        "supportsStreamUsage": True,
    }
    if raw is None:
        return out
    if not isinstance(raw, Mapping):
        raise ValueError("协议兼容选项格式无效")
    if raw.get("rerankAdapter") not in (None, ""):
        adapter = str(raw["rerankAdapter"]).strip().upper()
        if adapter not in RERANK_ADAPTERS:
            raise ValueError("不支持的重排协议适配器")
        out["rerankAdapter"] = adapter
    if raw.get("tokenParam") not in (None, ""):
        tp = str(raw["tokenParam"]).strip().upper()
        if tp not in TOKEN_PARAMS:
            raise ValueError("不支持的 Token 上限参数模式")
        out["tokenParam"] = tp
    if raw.get("supportsJsonMode") is not None:
        if not isinstance(raw["supportsJsonMode"], bool):
            raise ValueError("supportsJsonMode 必须为布尔值")
        out["supportsJsonMode"] = raw["supportsJsonMode"]
    if raw.get("supportsStreamUsage") is not None:
        if not isinstance(raw["supportsStreamUsage"], bool):
            raise ValueError("supportsStreamUsage 必须为布尔值")
        out["supportsStreamUsage"] = raw["supportsStreamUsage"]
    return out


def merge_outbound_headers(extra_headers: Mapping[str, str] | None, *, stream: bool = False) -> dict[str, str]:
    """合并已校验自定义请求头；流式请求强制设置 Accept-Encoding: identity。"""
    merged: dict[str, str] = {}
    if extra_headers:
        for k, v in extra_headers.items():
            if stream and k.lower() == "accept-encoding":
                continue
            merged[k] = v
    if stream:
        merged["Accept-Encoding"] = "identity"
    return merged


def resolve_rerank_url(
    base_url: str,
    endpoint_paths: Mapping[str, str] | None,
    compat_options: Mapping[str, Any] | None,
    *,
    trusted_http_hosts: tuple[str, ...],
    label: str,
) -> str:
    """按 endpointPaths.rerankPath 与 compatOptions.rerankAdapter 解析重排目标地址。"""
    adapter = str((compat_options or {}).get("rerankAdapter") or "OPENAI_COMPAT").strip().upper()
    custom_path = str((endpoint_paths or {}).get("rerankPath") or "").strip()
    clean_base = (base_url or "").strip().rstrip("/")
    if custom_path:
        return validate_outbound_url(clean_base, custom_path, trusted_http_hosts=trusted_http_hosts, label=label)
    if adapter == "DASHSCOPE":
        if clean_base.endswith("/text-rerank"):
            suffix = ""
        else:
            if clean_base.endswith("/compatible-mode/v1"):
                clean_base = clean_base[: -len("/compatible-mode/v1")]
            suffix = "/api/v1/services/rerank/text-rerank/text-rerank"
        return validate_outbound_url(clean_base, suffix, trusted_http_hosts=trusted_http_hosts, label=label)
    suffix = "" if clean_base.endswith("/rerank") else "/rerank"
    return validate_outbound_url(clean_base, suffix, trusted_http_hosts=trusted_http_hosts, label=label)


def build_rerank_payload(
    model: str,
    query: str,
    documents: list[str],
    *,
    top_n: int | None = None,
    compat_options: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """按协议适配器构造 OPENAI_COMPAT 或 DASHSCOPE 重排请求体。"""
    eff_top_n = len(documents) if top_n is None else max(1, min(len(documents), int(top_n)))
    adapter = str((compat_options or {}).get("rerankAdapter") or "OPENAI_COMPAT").strip().upper()
    if adapter == "DASHSCOPE":
        return {
            "model": model,
            "input": {"query": query, "documents": documents},
            "parameters": {"top_n": eff_top_n, "return_documents": False},
        }
    return {
        "model": model,
        "query": query,
        "documents": documents,
        "top_n": eff_top_n,
    }


def extract_rerank_results(body: Any) -> list[dict[str, Any]]:
    """同时兼容标准 results 列表与 DashScope output.results 列表。"""
    if not isinstance(body, Mapping):
        raise ValueError("远端重排响应缺少 results 列表")
    raw_results = body.get("results")
    if not isinstance(raw_results, list):
        output = body.get("output")
        if isinstance(output, Mapping) and isinstance(output.get("results"), list):
            raw_results = output.get("results")
    if not isinstance(raw_results, list):
        raise ValueError("远端重排响应缺少 results 列表")
    return raw_results


def _cosine_similarity(a: list[float], b: list[float]) -> float:
    dot = 0.0
    na = 0.0
    nb = 0.0
    for x, y in zip(a, b):
        dot += float(x) * float(y)
        na += float(x) * float(x)
        nb += float(y) * float(y)
    if na <= 0.0 or nb <= 0.0:
        return 0.0
    return dot / (math.sqrt(na) * math.sqrt(nb))


def _nearest_rank_percentile_local(sorted_vals: list[float], q: float) -> float:
    if not sorted_vals:
        return 0.0
    idx = max(0, min(len(sorted_vals) - 1, math.ceil(q * len(sorted_vals)) - 1))
    return float(sorted_vals[idx])


def classify_discovered_model(raw: Mapping[str, Any]) -> dict[str, Any] | None:
    """三层确定性模型能力分类器：1) 上游元数据 -> 2) 模型名正则 -> 3) 已知嵌入维度。"""
    model_id = str(raw.get("id") or raw.get("model") or "").strip()
    if not model_id or len(model_id) > 128 or has_control_chars(model_id):
        return None
    display_name = str(raw.get("name") or raw.get("display_name") or model_id).strip()[:128] or model_id
    owned_by = str(raw.get("owned_by") or raw.get("provider") or "").strip()[:64]

    caps: set[str] = set()
    context_length: int | None = None
    for ctx_key in ("context_length", "context_window", "max_context_length", "max_model_len", "input_token_limit"):
        raw_ctx = raw.get(ctx_key)
        if not isinstance(raw_ctx, bool) and isinstance(raw_ctx, int) and 0 < raw_ctx <= 10_000_000:
            context_length = raw_ctx
            break

    suggested_dims: int | None = None
    for dim_key in ("dimensions", "embedding_dimensions", "output_dimensions"):
        raw_d = raw.get(dim_key)
        if not isinstance(raw_d, bool) and isinstance(raw_d, int) and 64 <= raw_d <= 4096:
            suggested_dims = raw_d
            break

    # Tier 1: 上游结构化元数据
    arch = raw.get("architecture")
    if isinstance(arch, Mapping):
        input_mods = arch.get("input_modalities")
        if isinstance(input_mods, list):
            low_mods = {str(m).strip().lower() for m in input_mods if isinstance(m, str)}
            if "image" in low_mods:
                caps.add("VISION")
            if "text" in low_mods:
                caps.add("CHAT_MAIN")
        modality = str(arch.get("modality") or "").lower()
        if "image" in modality:
            caps.add("VISION")

    raw_type = str(raw.get("type") or raw.get("model_type") or "").strip().lower()
    if "rerank" in raw_type:
        caps.add("RERANKER")
    elif "embed" in raw_type:
        caps.add("EMBEDDING")

    raw_caps = raw.get("capabilities")
    if isinstance(raw_caps, Mapping):
        if raw_caps.get("vision") or raw_caps.get("image"):
            caps.add("VISION")
        if raw_caps.get("reasoning"):
            caps.add("REASONING")
        if raw_caps.get("embedding"):
            caps.add("EMBEDDING")
        if raw_caps.get("rerank") or raw_caps.get("reranker"):
            caps.add("RERANKER")
    elif isinstance(raw_caps, list):
        for item in raw_caps:
            s_item = str(item or "").strip().lower()
            if s_item in ("vision", "image", "multimodal"):
                caps.add("VISION")
            elif s_item in ("reasoning", "thinking"):
                caps.add("REASONING")
            elif s_item in ("embedding", "embeddings"):
                caps.add("EMBEDDING")
            elif s_item in ("rerank", "reranker"):
                caps.add("RERANKER")
            elif s_item in ("chat_fast", "fast"):
                caps.add("CHAT_FAST")
            elif s_item in ("chat", "chat_main", "completion"):
                caps.add("CHAT_MAIN")

    # Tier 2: 确定性 slug 正则规则
    low_id = model_id.lower()
    if _RE_DISCOVER_RERANK.search(low_id):
        caps = {"RERANKER"}
    elif _RE_DISCOVER_EMBED.search(low_id):
        caps = {"EMBEDDING"}
    else:
        if _RE_DISCOVER_VISION.search(low_id):
            caps.add("VISION")
        if _RE_DISCOVER_REASONING.search(low_id):
            caps.add("REASONING")
        if _RE_DISCOVER_FAST.search(low_id):
            caps.add("CHAT_FAST")
        if "EMBEDDING" not in caps and "RERANKER" not in caps:
            caps.add("CHAT_MAIN")

    # Tier 3: 已知向量模型建议维度
    if "EMBEDDING" in caps and suggested_dims is None:
        for slug, dim_val in _KNOWN_EMBEDDING_DIMS:
            if slug in low_id:
                suggested_dims = dim_val
                break

    ordered_caps = [tag for tag in DISCOVER_CAPABILITY_ORDER if tag in caps]
    if not ordered_caps:
        ordered_caps = ["CHAT_MAIN"]

    return {
        "modelId": model_id,
        "displayName": display_name,
        "ownedBy": owned_by,
        "capabilities": ordered_caps,
        "suggestedDimensions": suggested_dims,
        "contextLength": context_length,
    }


def _safe_error_text_for_classification(exc: BaseException) -> str:
    """仅用于内存内错误语义分类，严禁将返回结果写入日志或对外返回。"""
    chunks: list[str] = []
    if isinstance(exc, httpx.HTTPStatusError):
        resp = getattr(exc, "response", None)
        if resp is not None:
            try:
                content = getattr(resp, "content", None)
                if isinstance(content, (bytes, bytearray)) and content:
                    chunks.append(content[:2048].decode("utf-8", errors="ignore"))
            except Exception:
                try:
                    text = getattr(resp, "text", None)
                    if isinstance(text, str) and text:
                        chunks.append(text[:2048])
                except Exception:
                    pass
    try:
        msg = str(exc)
        if msg:
            chunks.append(msg[:512])
    except Exception:
        pass
    return " ".join(chunks).lower()


def extract_retry_after_seconds(
    exc: BaseException,
    *,
    max_seconds: float = _RATE_LIMIT_MAX_RETRY_AFTER_SECONDS,
    wall_clock: Callable[[], float] | None = None,
) -> float | None:
    """解析上游 429 响应的 Retry-After 头并限制在安全上限内。"""
    if not isinstance(exc, httpx.HTTPStatusError):
        return None
    resp = getattr(exc, "response", None)
    headers = getattr(resp, "headers", None)
    if headers is None:
        return None
    raw = headers.get("retry-after") if hasattr(headers, "get") else None
    if not isinstance(raw, str) or not raw.strip():
        return None
    val = raw.strip()
    try:
        secs = float(val)
        if math.isfinite(secs) and secs >= 0.0:
            return min(max_seconds, max(0.05, secs))
    except ValueError:
        pass
    try:
        dt = parsedate_to_datetime(val)
        if dt is not None:
            now_wall = wall_clock() if wall_clock is not None else time.time()
            delta = dt.timestamp() - now_wall
            if math.isfinite(delta):
                return min(max_seconds, max(0.05, delta))
    except Exception:
        pass
    return None


def classify_provider_error(exc: BaseException) -> str:
    """精细化分类上游 AI 供应商错误，驱动差异化冷却与故障转移。

    返回值：
    - AUTH_OR_BILLING: 401/402/403 或 400/422 掩码账单/余额/鉴权错误
    - RATE_LIMIT: 429 或 400/422 掩码限流错误
    - TRANSIENT: 408/5xx、超时、网络传输异常、非 JSON HTML 响应
    - CLIENT_ERROR: 纯客户端参数/上下文错误（不故障转移、不惩罚健康度）
    """
    if isinstance(exc, httpx.HTTPStatusError):
        status = getattr(getattr(exc, "response", None), "status_code", None)
        if isinstance(status, int) and not isinstance(status, bool):
            if status in (401, 402, 403):
                return ERROR_AUTH_OR_BILLING
            if status == 429:
                return ERROR_RATE_LIMIT
            if status in (400, 422):
                text = _safe_error_text_for_classification(exc)
                if any(kw in text for kw in _BILLING_OR_AUTH_KEYWORDS):
                    return ERROR_AUTH_OR_BILLING
                if any(kw in text for kw in _RATE_LIMIT_KEYWORDS):
                    return ERROR_RATE_LIMIT
                return ERROR_CLIENT
            if status == 408 or status >= 500:
                return ERROR_TRANSIENT
            return ERROR_CLIENT
        return ERROR_TRANSIENT

    if isinstance(exc, (httpx.TimeoutException, TimeoutError)):
        return ERROR_TRANSIENT
    if isinstance(exc, httpx.TransportError):
        if isinstance(exc, (httpx.UnsupportedProtocol, httpx.LocalProtocolError)):
            return ERROR_CLIENT
        return ERROR_TRANSIENT
    if isinstance(exc, (json.JSONDecodeError, OSError)):
        return ERROR_TRANSIENT
    if isinstance(exc, ValueError):
        msg = _safe_error_text_for_classification(exc)
        if any(kw in msg for kw in _TRANSIENT_VALUE_ERROR_KEYWORDS):
            return ERROR_TRANSIENT
        return ERROR_CLIENT
    if isinstance(exc, httpx.HTTPError):
        return ERROR_TRANSIENT
    return ERROR_CLIENT


def _http_status_from_error(exc: BaseException) -> int:
    if isinstance(exc, httpx.HTTPStatusError):
        status = getattr(getattr(exc, "response", None), "status_code", None)
        if isinstance(status, int) and not isinstance(status, bool) and 100 <= status <= 599:
            return status
    return 0


def _validate_provider_urls(
    base_url: str,
    egress_proxy_url: str,
    *,
    trusted_http_hosts: tuple[str, ...],
    label: str,
) -> tuple[str, str]:
    clean_base = (base_url or "").strip().rstrip("/")
    validate_service_url(clean_base, label, trusted_http_hosts)
    validate_outbound_url(clean_base, "", trusted_http_hosts=trusted_http_hosts, label=label)

    clean_proxy = (egress_proxy_url or "").strip()
    if clean_proxy:
        proxy_label = f"{label} 代理"
        validate_service_url(clean_proxy, proxy_label, trusted_http_hosts)
        validate_outbound_url(clean_proxy, "", trusted_http_hosts=trusted_http_hosts, label=proxy_label)
    return clean_base, clean_proxy


def _safe_probe_message(category: str, http_status: int, exc: BaseException) -> str:
    if category == ERROR_AUTH_OR_BILLING:
        return f"鉴权失败或账户余额不足（HTTP {http_status}）" if http_status else "鉴权失败或账户余额不足"
    if category == ERROR_RATE_LIMIT:
        return f"上游触发限流（HTTP {http_status}）" if http_status else "上游触发限流"
    if category == ERROR_TRANSIENT:
        if isinstance(exc, (httpx.TimeoutException, TimeoutError)):
            return "上游请求超时"
        if isinstance(exc, httpx.TransportError):
            return "上游网络连接失败"
        if http_status:
            return f"上游服务暂不可用（HTTP {http_status}）"
        return "上游响应格式异常"
    if http_status:
        return f"请求参数或模型名不被上游接受（HTTP {http_status}）"
    return "请求参数校验未通过"


def _default_policy(capability: str) -> RoutingPolicyConfig:
    return RoutingPolicyConfig(
        capability=capability,
        strategy="PRIORITY_FAILOVER",
        max_attempts=3,
        first_token_timeout_ms=15000,
        fallback_to_env=True,
        cb_failure_threshold=3,
        cb_cooldown_seconds=20,
        targets=(),
    )


class ProviderRouter:
    """线程安全的按能力槽位多供应商路由器与运行时健康管理器。"""

    def __init__(
        self,
        settings: Settings,
        *,
        clock: Callable[[], float] | None = None,
        wall_clock: Callable[[], float] | None = None,
    ):
        self._settings = settings
        self._clock = clock or time.monotonic
        self._wall_clock = wall_clock or time.time
        self._lock = threading.RLock()
        self._snapshot = RoutingSnapshot(
            revision=0,
            providers={},
            policies={cap: _default_policy(cap) for cap in CAPABILITIES},
        )
        # 按 (effective_capability, provider_id, key_id) 隔离健康状态，确保各能力槽位互不拖垮。
        self._health: dict[tuple[str, str, str], _KeyRuntimeHealth] = {}
        # 平滑加权轮询状态：按维度分别维护 current_weight。
        self._swrr_targets: dict[str, dict[str, float]] = {}
        self._swrr_keys: dict[tuple[str, str], dict[str, float]] = {}
        # 复用的 httpx 连接池，按 (provider_id, egress_proxy_url) 分桶。
        self._http_clients: dict[tuple[str, str], httpx.Client] = {}
        # 有界脱敏路由/故障转移事件环形缓冲与 1 小时滚动窗口统计（绝不含提示词、密钥或原始异常体）。
        self._recent_events: deque[dict[str, Any]] = deque(maxlen=_MAX_RECENT_EVENTS)
        self._window_samples: deque[dict[str, Any]] = deque(maxlen=_MAX_WINDOW_SAMPLES)
        # Prometheus 累计计数器（单调递增，不随滚动窗口淘汰）。
        self._prom_requests: dict[tuple[str, str, str], int] = {}
        self._prom_failovers: dict[tuple[str, str], int] = {}
        self._prom_tokens: dict[tuple[str, str, str], int] = {}

    @property
    def current_revision(self) -> int:
        with self._lock:
            return self._snapshot.revision

    @property
    def snapshot(self) -> RoutingSnapshot:
        with self._lock:
            return self._snapshot

    def close(self) -> None:
        with self._lock:
            for client in self._http_clients.values():
                if client is not None and not client.is_closed:
                    try:
                        client.close()
                    except Exception:
                        pass
            self._http_clients.clear()

    def _new_breaker(self, threshold: int = 3, cooldown_seconds: int = 20) -> EndpointCircuitBreaker:
        return EndpointCircuitBreaker(
            threshold=max(1, int(threshold)),
            window_seconds=30.0,
            open_seconds=max(1.0, float(cooldown_seconds)),
            clock=self._clock,
        )

    def _get_or_create_health_locked(
        self,
        capability: str,
        provider_id: str,
        key_id: str,
        *,
        threshold: int = 3,
        cooldown_seconds: int = 20,
        api_key: str = "",
        db_status: str = "ACTIVE",
    ) -> _KeyRuntimeHealth:
        hkey = (capability, provider_id, key_id)
        entry = self._health.get(hkey)
        fp = f"{len(api_key)}:{hash(api_key)}" if api_key else ""
        if entry is None:
            entry = _KeyRuntimeHealth(
                breaker=self._new_breaker(threshold=threshold, cooldown_seconds=cooldown_seconds),
                exhausted=(db_status == "EXHAUSTED"),
                api_key_fingerprint=fp,
            )
            self._health[hkey] = entry
        else:
            if fp and entry.api_key_fingerprint and fp != entry.api_key_fingerprint:
                # 密钥轮换后立即清除旧密钥的耗尽与冷却状态。
                entry.breaker.reset()
                entry.cooldown_until_monotonic = 0.0
                entry.consecutive_rate_limits = 0
                entry.exhausted = False
                entry.last_error_category = ""
                entry.last_http_status = 0
            if fp:
                entry.api_key_fingerprint = fp
            if db_status == "EXHAUSTED":
                entry.exhausted = True
        return entry

    def _parse_snapshot(self, raw: dict[str, Any]) -> RoutingSnapshot:
        if not isinstance(raw, dict):
            raise ValueError("配置快照格式无效")
        revision = raw.get("revision")
        if isinstance(revision, bool) or not isinstance(revision, int) or revision < 0:
            raise ValueError("配置快照版本号无效")

        raw_providers = raw.get("providers") or []
        raw_policies = raw.get("policies") or []
        if not isinstance(raw_providers, list) or not isinstance(raw_policies, list):
            raise ValueError("供应商或路由策略列表格式无效")

        providers: dict[str, ProviderConfig] = {}
        for item in raw_providers:
            if not isinstance(item, dict):
                raise ValueError("供应商配置项无效")
            pid = str(item.get("providerId") or "").strip()
            name = str(item.get("name") or pid).strip()
            protocol = str(item.get("protocol") or "OPENAI_COMPAT").strip().upper()
            if not pid or has_control_chars(pid) or len(pid) > 64:
                raise ValueError("供应商编号无效")
            if protocol not in PROTOCOLS:
                raise ValueError("不支持的供应商协议类型")

            clean_base, clean_proxy = _validate_provider_urls(
                str(item.get("baseUrl") or ""),
                str(item.get("egressProxyUrl") or ""),
                trusted_http_hosts=self._settings.trusted_http_hosts,
                label=f"供应商({name[:32]})",
            )
            connect_ms = max(500, min(60000, int(item.get("connectTimeoutMs") or 8000)))
            read_ms = max(1000, min(300000, int(item.get("readTimeoutMs") or 60000)))
            enabled = bool(item.get("enabled", True))
            extra_headers = validate_extra_headers(item.get("extraHeaders"))
            endpoint_paths = validate_endpoint_paths(item.get("endpointPaths"))
            compat_options = validate_compat_options(item.get("compatOptions"))

            keys_list: list[ProviderKeyConfig] = []
            for kitem in item.get("keys") or []:
                if not isinstance(kitem, dict):
                    raise ValueError("密钥配置项无效")
                kid = str(kitem.get("keyId") or "").strip()
                if not kid or has_control_chars(kid) or len(kid) > 64:
                    raise ValueError("密钥编号无效")
                api_key = str(kitem.get("apiKey") or "").strip()
                if has_control_chars(api_key):
                    raise ValueError("密钥包含非法控制字符")
                status = str(kitem.get("status") or "ACTIVE").strip().upper()
                if status not in KEY_STATUSES:
                    raise ValueError("密钥状态非法")
                weight = max(1, min(10000, int(kitem.get("weight") or 100)))
                keys_list.append(
                    ProviderKeyConfig(
                        key_id=kid,
                        provider_id=pid,
                        label=str(kitem.get("label") or "").strip()[:64],
                        api_key=api_key,
                        key_mask=str(kitem.get("keyMask") or "****").strip()[:32],
                        weight=weight,
                        status=status,
                    )
                )
            providers[pid] = ProviderConfig(
                provider_id=pid,
                name=name[:80],
                protocol=protocol,
                base_url=clean_base,
                egress_proxy_url=clean_proxy,
                connect_timeout_ms=connect_ms,
                read_timeout_ms=read_ms,
                enabled=enabled,
                keys=tuple(keys_list),
                extra_headers=extra_headers,
                endpoint_paths=endpoint_paths,
                compat_options=compat_options,
            )

        policies: dict[str, RoutingPolicyConfig] = {cap: _default_policy(cap) for cap in CAPABILITIES}
        for pitem in raw_policies:
            if not isinstance(pitem, dict):
                raise ValueError("路由策略配置项无效")
            cap = str(pitem.get("capability") or "").strip().upper()
            if cap not in CAPABILITIES:
                raise ValueError("不支持的 AI 能力槽位")
            strategy = str(pitem.get("strategy") or "PRIORITY_FAILOVER").strip().upper()
            if strategy not in STRATEGIES:
                raise ValueError("不支持的路由策略")
            max_attempts = max(1, min(10, int(pitem.get("maxAttempts") or 3)))
            first_token_ms = max(1000, min(120000, int(pitem.get("firstTokenTimeoutMs") or 15000)))
            fallback_to_env = bool(pitem.get("fallbackToEnv", True))
            cb_threshold = max(1, min(20, int(pitem.get("cbFailureThreshold") or 3)))
            cb_cooldown = max(5, min(3600, int(pitem.get("cbCooldownSeconds") or 20)))

            targets_list: list[RouteTargetConfig] = []
            for titem in pitem.get("targets") or []:
                if not isinstance(titem, dict):
                    raise ValueError("路由目标配置项无效")
                tid = str(titem.get("targetId") or "").strip() or f"{cap}:{len(targets_list)}"
                t_pid = str(titem.get("providerId") or "").strip()
                model = str(titem.get("upstreamModel") or "").strip()
                if not t_pid or not model or has_control_chars(model) or len(model) > 128:
                    raise ValueError("路由目标供应商或模型名无效")
                raw_dims = titem.get("dimensions")
                dims: int | None = None
                if raw_dims is not None and raw_dims != "":
                    if isinstance(raw_dims, bool) or not isinstance(raw_dims, int):
                        raise ValueError("向量维度参数无效")
                    if raw_dims != 0 and not (64 <= raw_dims <= 4096):
                        raise ValueError("向量维度必须为 0 或 64 至 4096")
                    dims = raw_dims if raw_dims > 0 else None
                targets_list.append(
                    RouteTargetConfig(
                        target_id=tid[:64],
                        capability=cap,
                        provider_id=t_pid,
                        upstream_model=model,
                        priority=max(0, min(10000, int(titem.get("priority", 10)))),
                        weight=max(1, min(10000, int(titem.get("weight", 100)))),
                        dimensions=dims,
                        enabled=bool(titem.get("enabled", True)),
                    )
                )
            policies[cap] = RoutingPolicyConfig(
                capability=cap,
                strategy=strategy,
                max_attempts=max_attempts,
                first_token_timeout_ms=first_token_ms,
                fallback_to_env=fallback_to_env,
                cb_failure_threshold=cb_threshold,
                cb_cooldown_seconds=cb_cooldown,
                targets=tuple(targets_list),
            )

        return RoutingSnapshot(revision=revision, providers=providers, policies=policies)

    def _active_db_capabilities_locked(self, snap: RoutingSnapshot) -> list[str]:
        active: list[str] = []
        for cap in CAPABILITIES:
            if self._enabled_targets_locked(snap, cap):
                active.append(cap)
        return active

    def apply_snapshot(self, raw_snapshot: dict[str, Any]) -> dict[str, Any]:
        """校验并原子应用新的路由快照；单调版本号拒绝乱序旧快照。"""
        parsed = self._parse_snapshot(raw_snapshot)
        with self._lock:
            if parsed.revision < self._snapshot.revision:
                return {
                    "applied": False,
                    "currentRevision": self._snapshot.revision,
                    "providerCount": len(self._snapshot.providers),
                    "activeCapabilities": self._active_db_capabilities_locked(self._snapshot),
                }

            old_snapshot = self._snapshot
            self._snapshot = parsed

            # 同步运行时健康表：保留存续 Key 状态、轮换 Key 自动复位、清理已移除条目。
            valid_health_keys: set[tuple[str, str, str]] = set()
            for cap in CAPABILITIES:
                policy = parsed.policies.get(cap) or _default_policy(cap)
                for target in policy.targets:
                    provider = parsed.providers.get(target.provider_id)
                    if provider is None:
                        continue
                    for key in provider.keys:
                        hkey = (cap, provider.provider_id, key.key_id)
                        valid_health_keys.add(hkey)
                        old_prov = old_snapshot.providers.get(provider.provider_id)
                        old_key = next((k for k in old_prov.keys if k.key_id == key.key_id), None) if old_prov else None
                        entry = self._get_or_create_health_locked(
                            cap,
                            provider.provider_id,
                            key.key_id,
                            threshold=policy.cb_failure_threshold,
                            cooldown_seconds=policy.cb_cooldown_seconds,
                            api_key=key.api_key,
                            db_status=key.status,
                        )
                        if old_key is not None and old_key.status == "EXHAUSTED" and key.status == "ACTIVE":
                            entry.exhausted = False
                            entry.cooldown_until_monotonic = 0.0
                            entry.consecutive_rate_limits = 0
                            entry.breaker.reset()

            for stale_key in [k for k in self._health if k not in valid_health_keys]:
                self._health.pop(stale_key, None)

            # 清理不再使用的连接池条目，防止泄漏。
            valid_pool_keys = {(p.provider_id, p.egress_proxy_url) for p in parsed.providers.values()}
            for pool_key in [k for k in self._http_clients if k not in valid_pool_keys]:
                client = self._http_clients.pop(pool_key, None)
                if client is not None and not client.is_closed:
                    try:
                        client.close()
                    except Exception:
                        pass

            return {
                "applied": True,
                "currentRevision": self._snapshot.revision,
                "providerCount": len(self._snapshot.providers),
                "activeCapabilities": self._active_db_capabilities_locked(self._snapshot),
            }

    def _enabled_targets_locked(
        self,
        snap: RoutingSnapshot,
        capability: str,
    ) -> list[tuple[RouteTargetConfig, ProviderConfig, list[ProviderKeyConfig]]]:
        policy = snap.policies.get(capability)
        if policy is None:
            return []
        result: list[tuple[RouteTargetConfig, ProviderConfig, list[ProviderKeyConfig]]] = []
        for target in policy.targets:
            if not target.enabled:
                continue
            provider = snap.providers.get(target.provider_id)
            if provider is None or not provider.enabled:
                continue
            usable_keys = [k for k in provider.keys if k.status == "ACTIVE" and bool(k.api_key)]
            if not usable_keys:
                continue
            result.append((target, provider, usable_keys))
        return result

    def _env_candidate_for_capability(self, capability: str) -> ResolvedCandidate | None:
        s = self._settings
        if capability in ("CHAT_MAIN", "CHAT_FAST"):
            if not s.llm_key:
                return None
            return ResolvedCandidate(
                capability=capability,
                effective_capability=capability,
                provider_id="env-llm",
                provider_name="ENV LLM",
                protocol="OPENAI_COMPAT",
                base_url=s.llm_url,
                egress_proxy_url="",
                connect_timeout_ms=8000,
                read_timeout_ms=int(s.llm_timeout_seconds * 1000),
                target_id="env-llm-target",
                upstream_model=s.llm_model,
                priority=10,
                target_weight=100,
                dimensions=None,
                key_id="env-llm-key",
                key_label="ENV",
                api_key=s.llm_key,
                key_mask="****",
                key_weight=100,
                is_env_fallback=True,
            )
        if capability == "EMBEDDING":
            if not s.embedding_key:
                return None
            dims = int(getattr(s, "embedding_dimensions", 0) or 0)
            return ResolvedCandidate(
                capability=capability,
                effective_capability=capability,
                provider_id="env-embedding",
                provider_name="ENV Embedding",
                protocol="OPENAI_COMPAT",
                base_url=s.embedding_url,
                egress_proxy_url=s.embedding_proxy,
                connect_timeout_ms=8000,
                read_timeout_ms=25000,
                target_id="env-embedding-target",
                upstream_model=s.embedding_model,
                priority=10,
                target_weight=100,
                dimensions=dims if dims > 0 else None,
                key_id="env-embedding-key",
                key_label="ENV",
                api_key=s.embedding_key,
                key_mask="****",
                key_weight=100,
                is_env_fallback=True,
            )
        if capability == "VISION":
            v_url, v_key, v_model = s.resolved_vision_config
            if not (v_url and v_key and v_model):
                return None
            proxy = s.embedding_proxy if (s.embedding_proxy and v_url == s.embedding_url) else ""
            return ResolvedCandidate(
                capability=capability,
                effective_capability=capability,
                provider_id="env-vision",
                provider_name="ENV Vision",
                protocol="OPENAI_COMPAT",
                base_url=v_url,
                egress_proxy_url=proxy,
                connect_timeout_ms=6000,
                read_timeout_ms=min(12000, max(5000, int(s.llm_timeout_seconds * 1000))),
                target_id="env-vision-target",
                upstream_model=v_model,
                priority=10,
                target_weight=100,
                dimensions=None,
                key_id="env-vision-key",
                key_label="ENV",
                api_key=v_key,
                key_mask="****",
                key_weight=100,
                is_env_fallback=True,
            )
        if capability == "RERANKER":
            if not (s.reranker_url and s.reranker_key and s.reranker_model):
                return None
            return ResolvedCandidate(
                capability=capability,
                effective_capability=capability,
                provider_id="env-reranker",
                provider_name="ENV Reranker",
                protocol="OPENAI_COMPAT",
                base_url=s.reranker_url,
                egress_proxy_url="",
                connect_timeout_ms=5000,
                read_timeout_ms=10000,
                target_id="env-reranker-target",
                upstream_model=s.reranker_model,
                priority=10,
                target_weight=100,
                dimensions=None,
                key_id="env-reranker-key",
                key_label="ENV",
                api_key=s.reranker_key,
                key_mask="****",
                key_weight=100,
                is_env_fallback=True,
            )
        return None

    def _compute_key_state_locked(
        self,
        entry: _KeyRuntimeHealth,
        *,
        db_status: str,
        now: float,
    ) -> tuple[str, int]:
        if db_status == "DISABLED":
            return STATE_DISABLED, 0
        if db_status == "EXHAUSTED":
            return STATE_EXHAUSTED, max(0, int(math.ceil(entry.cooldown_until_monotonic - now))) if now < entry.cooldown_until_monotonic else 0
        if entry.exhausted:
            if now < entry.cooldown_until_monotonic:
                return STATE_EXHAUSTED, int(math.ceil(entry.cooldown_until_monotonic - now))
            # 长冷却期满后允许再次探活验证，避免充值后永久锁死。
            entry.exhausted = False
            entry.cooldown_until_monotonic = 0.0
        if now < entry.cooldown_until_monotonic:
            return STATE_COOLDOWN, int(math.ceil(entry.cooldown_until_monotonic - now))
        snap = entry.breaker.snapshot()
        open_rem = float(snap.get("openRemainingSeconds") or 0.0)
        if snap.get("state") == "OPEN" or open_rem > 0.0:
            return STATE_CIRCUIT_OPEN, max(1, int(math.ceil(open_rem))) if open_rem > 0.0 else 0
        if snap.get("probeInFlight"):
            return STATE_CIRCUIT_OPEN, 0
        return STATE_HEALTHY, 0

    def _is_key_healthy_locked(self, entry: _KeyRuntimeHealth, *, db_status: str, now: float) -> bool:
        state, _ = self._compute_key_state_locked(entry, db_status=db_status, now=now)
        return state == STATE_HEALTHY

    def _swrr_order_targets_locked(
        self,
        bucket_key: str,
        items: list[tuple[RouteTargetConfig, ProviderConfig, list[ProviderKeyConfig]]],
    ) -> list[tuple[RouteTargetConfig, ProviderConfig, list[ProviderKeyConfig]]]:
        if len(items) <= 1:
            return list(items)
        weights_map = self._swrr_targets.setdefault(bucket_key, {})
        total_weight = sum(max(1, t.weight) for t, _, _ in items)
        best_idx = 0
        best_score: tuple[float, int, int] | None = None
        for idx, (target, _, _) in enumerate(items):
            eff_w = float(max(1, target.weight))
            cur = weights_map.get(target.target_id, 0.0) + eff_w
            weights_map[target.target_id] = cur
            score = (cur, target.weight, -idx)
            if best_score is None or score > best_score:
                best_score = score
                best_idx = idx
        picked = items[best_idx]
        weights_map[picked[0].target_id] -= float(total_weight)
        rest = [it for idx, it in enumerate(items) if idx != best_idx]
        rest.sort(key=lambda it: (it[0].priority, -it[0].weight))
        return [picked, *rest]

    def _swrr_order_keys_locked(
        self,
        capability: str,
        target_id: str,
        keys: list[ProviderKeyConfig],
    ) -> list[ProviderKeyConfig]:
        if len(keys) <= 1:
            return list(keys)
        weights_map = self._swrr_keys.setdefault((capability, target_id), {})
        total_weight = sum(max(1, k.weight) for k in keys)
        best_idx = 0
        best_score: tuple[float, int, int] | None = None
        for idx, key in enumerate(keys):
            eff_w = float(max(1, key.weight))
            cur = weights_map.get(key.key_id, 0.0) + eff_w
            weights_map[key.key_id] = cur
            score = (cur, key.weight, -idx)
            if best_score is None or score > best_score:
                best_score = score
                best_idx = idx
        picked = keys[best_idx]
        weights_map[picked.key_id] -= float(total_weight)
        rest = [k for idx, k in enumerate(keys) if idx != best_idx]
        rest.sort(key=lambda k: -k.weight)
        return [picked, *rest]

    def _build_candidate(
        self,
        *,
        requested_capability: str,
        effective_capability: str,
        policy: RoutingPolicyConfig,
        target: RouteTargetConfig,
        provider: ProviderConfig,
        key: ProviderKeyConfig,
    ) -> ResolvedCandidate:
        return ResolvedCandidate(
            capability=requested_capability,
            effective_capability=effective_capability,
            provider_id=provider.provider_id,
            provider_name=provider.name,
            protocol=provider.protocol,
            base_url=provider.base_url,
            egress_proxy_url=provider.egress_proxy_url,
            connect_timeout_ms=provider.connect_timeout_ms,
            read_timeout_ms=provider.read_timeout_ms,
            target_id=target.target_id,
            upstream_model=target.upstream_model,
            priority=target.priority,
            target_weight=target.weight,
            dimensions=target.dimensions,
            key_id=key.key_id,
            key_label=key.label,
            api_key=key.api_key,
            key_mask=key.key_mask,
            key_weight=key.weight,
            is_env_fallback=False,
            cb_failure_threshold=policy.cb_failure_threshold,
            cb_cooldown_seconds=policy.cb_cooldown_seconds,
            first_token_timeout_ms=policy.first_token_timeout_ms,
            max_attempts=policy.max_attempts,
            strategy=policy.strategy,
            extra_headers=dict(provider.extra_headers),
            endpoint_paths=dict(provider.endpoint_paths),
            compat_options=dict(provider.compat_options),
        )

    def is_fallback_to_env_enabled(self, capability: str) -> bool:
        cap = (capability or "CHAT_MAIN").strip().upper()
        with self._lock:
            policy = self._snapshot.policies.get(cap) or _default_policy(cap)
            return bool(policy.fallback_to_env)

    def has_db_routes(self, capability: str) -> bool:
        cap = (capability or "CHAT_MAIN").strip().upper()
        with self._lock:
            if self._enabled_targets_locked(self._snapshot, cap):
                return True
            if cap == "CHAT_FAST" and self._enabled_targets_locked(self._snapshot, "CHAT_MAIN"):
                return True
            return False

    def is_capability_configured(self, capability: str) -> bool:
        cap = (capability or "CHAT_MAIN").strip().upper()
        with self._lock:
            snap = self._snapshot
            if self._enabled_targets_locked(snap, cap):
                return True
            if cap == "CHAT_FAST" and self._enabled_targets_locked(snap, "CHAT_MAIN"):
                return True
            policy = snap.policies.get(cap) or _default_policy(cap)
            if policy.fallback_to_env and self._env_candidate_for_capability(cap) is not None:
                return True
            if cap == "CHAT_FAST":
                main_policy = snap.policies.get("CHAT_MAIN") or _default_policy("CHAT_MAIN")
                if policy.fallback_to_env and main_policy.fallback_to_env and self._env_candidate_for_capability("CHAT_MAIN") is not None:
                    return True
            return False

    def primary_embedding_identity(self) -> tuple[str, int | None]:
        """返回当前主向量模型标识 (upstream_model, dimensions)，用于缓存空间一致性校验。"""
        with self._lock:
            snap = self._snapshot
            enabled = self._enabled_targets_locked(snap, "EMBEDDING")
            if enabled:
                ordered = sorted(enabled, key=lambda it: (it[0].priority, -it[0].weight))
                primary_target = ordered[0][0]
                return (primary_target.upstream_model, primary_target.dimensions)
            policy = snap.policies.get("EMBEDDING") or _default_policy("EMBEDDING")
            if policy.fallback_to_env and self._settings.embedding_model:
                dims = int(getattr(self._settings, "embedding_dimensions", 0) or 0)
                return (self._settings.embedding_model, dims if dims > 0 else None)
            return ("", None)

    def active_embedding_model_tag(self) -> str:
        with self._lock:
            snap = self._snapshot
            enabled = self._enabled_targets_locked(snap, "EMBEDDING")
            if enabled:
                ordered = sorted(enabled, key=lambda it: (it[0].priority, -it[0].weight))
                primary_target = ordered[0][0]
                base = primary_target.upstream_model
                dims = int(primary_target.dimensions or 0)
                return f"{base}@{dims}d" if dims > 0 else base
            policy = snap.policies.get("EMBEDDING") or _default_policy("EMBEDDING")
            if policy.fallback_to_env and self._settings.embedding_model:
                base = self._settings.embedding_model
                dims = int(getattr(self._settings, "embedding_dimensions", 0) or 0)
                return f"{base}@{dims}d" if dims > 0 else base
            return "local-char-ngram-v1"

    def resolve_plan(self, capability: str) -> RoutePlan:
        """按能力槽位与当前策略生成本次请求的有序候选链。"""
        req_cap = (capability or "CHAT_MAIN").strip().upper()
        if req_cap not in CAPABILITIES:
            raise ValueError(f"不支持的 AI 能力槽位: {req_cap}")

        with self._lock:
            snap = self._snapshot
            now = self._clock()
            eff_cap = req_cap
            policy = snap.policies.get(req_cap) or _default_policy(req_cap)
            enabled_targets = self._enabled_targets_locked(snap, req_cap)

            # CHAT_FAST 未单独配置启用目标时，自动复用 CHAT_MAIN 路由池。
            if not enabled_targets and req_cap == "CHAT_FAST":
                main_targets = self._enabled_targets_locked(snap, "CHAT_MAIN")
                if main_targets:
                    eff_cap = "CHAT_MAIN"
                    policy = snap.policies.get("CHAT_MAIN") or _default_policy("CHAT_MAIN")
                    enabled_targets = main_targets

            if not enabled_targets:
                if policy.fallback_to_env:
                    env_cand = self._env_candidate_for_capability(req_cap)
                    if env_cand is not None:
                        return RoutePlan(
                            capability=req_cap,
                            effective_capability=eff_cap,
                            mode="ENV_FALLBACK",
                            policy=policy,
                            candidates=(env_cand,),
                        )
                return RoutePlan(
                    capability=req_cap,
                    effective_capability=eff_cap,
                    mode="UNCONFIGURED",
                    policy=policy,
                    candidates=(),
                )

            # 过滤出当前健康的 (target, provider, healthy_keys)
            healthy_targets: list[tuple[RouteTargetConfig, ProviderConfig, list[ProviderKeyConfig]]] = []
            for target, provider, active_keys in enabled_targets:
                healthy_keys: list[ProviderKeyConfig] = []
                for key in active_keys:
                    entry = self._get_or_create_health_locked(
                        eff_cap,
                        provider.provider_id,
                        key.key_id,
                        threshold=policy.cb_failure_threshold,
                        cooldown_seconds=policy.cb_cooldown_seconds,
                        api_key=key.api_key,
                        db_status=key.status,
                    )
                    if self._is_key_healthy_locked(entry, db_status=key.status, now=now):
                        healthy_keys.append(key)
                if healthy_keys:
                    healthy_targets.append((target, provider, healthy_keys))

            if not healthy_targets:
                return RoutePlan(
                    capability=req_cap,
                    effective_capability=eff_cap,
                    mode="ROUTED",
                    policy=policy,
                    candidates=(),
                )

            strategy = policy.strategy
            ordered_candidates: list[ResolvedCandidate] = []

            if strategy == "PRIORITY_FAILOVER":
                tiers: dict[int, list[tuple[RouteTargetConfig, ProviderConfig, list[ProviderKeyConfig]]]] = {}
                for item in healthy_targets:
                    tiers.setdefault(item[0].priority, []).append(item)
                for prio in sorted(tiers):
                    tier_items = tiers[prio]
                    tier_ordered = self._swrr_order_targets_locked(f"{eff_cap}:prio:{prio}", tier_items)
                    for target, provider, hkeys in tier_ordered:
                        sorted_keys = sorted(hkeys, key=lambda k: -k.weight)
                        for key in sorted_keys:
                            ordered_candidates.append(
                                self._build_candidate(
                                    requested_capability=req_cap,
                                    effective_capability=eff_cap,
                                    policy=policy,
                                    target=target,
                                    provider=provider,
                                    key=key,
                                )
                            )

            elif strategy == "WEIGHTED_ROUND_ROBIN":
                ordered_targets = self._swrr_order_targets_locked(f"{eff_cap}:wrr", healthy_targets)
                for target, provider, hkeys in ordered_targets:
                    ordered_keys = self._swrr_order_keys_locked(eff_cap, target.target_id, hkeys)
                    for key in ordered_keys:
                        ordered_candidates.append(
                            self._build_candidate(
                                requested_capability=req_cap,
                                effective_capability=eff_cap,
                                policy=policy,
                                target=target,
                                provider=provider,
                                key=key,
                            )
                        )

            elif strategy == "LOWEST_LATENCY":
                scored_cands: list[tuple[tuple[int, float, int, int, int], ResolvedCandidate]] = []
                for target, provider, hkeys in healthy_targets:
                    for key in hkeys:
                        entry = self._health[(eff_cap, provider.provider_id, key.key_id)]
                        ewma = entry.ewma_ttft_ms
                        # 冷启动无延迟样本候选轻度优先探索，确保新节点永不被饿死。
                        sort_key = (
                            0 if ewma is None else 1,
                            0.0 if ewma is None else ewma,
                            target.priority,
                            -target.weight,
                            -key.weight,
                        )
                        scored_cands.append(
                            (
                                sort_key,
                                self._build_candidate(
                                    requested_capability=req_cap,
                                    effective_capability=eff_cap,
                                    policy=policy,
                                    target=target,
                                    provider=provider,
                                    key=key,
                                ),
                            )
                        )
                scored_cands.sort(key=lambda pair: pair[0])
                ordered_candidates = [cand for _, cand in scored_cands]

            elif strategy == "DRAIN_QUOTA":
                # 严格按 (priority, 原始目标顺序, 原始 Key 顺序) 锁定首个健康主池直至触发冷却或耗尽。
                indexed = list(enumerate(healthy_targets))
                indexed.sort(key=lambda pair: (pair[1][0].priority, pair[0]))
                for _, (target, provider, hkeys) in indexed:
                    for key in hkeys:
                        ordered_candidates.append(
                            self._build_candidate(
                                requested_capability=req_cap,
                                effective_capability=eff_cap,
                                policy=policy,
                                target=target,
                                provider=provider,
                                key=key,
                            )
                        )

            return RoutePlan(
                capability=req_cap,
                effective_capability=eff_cap,
                mode="ROUTED",
                policy=policy,
                candidates=tuple(ordered_candidates),
            )

    def acquire_candidate(
        self,
        candidate: ResolvedCandidate,
        error_factory: Callable[[], BaseException],
    ) -> tuple[bool, int]:
        """向候选 Key 对应的复用 EndpointCircuitBreaker 申请调用票据。"""
        with self._lock:
            entry = self._get_or_create_health_locked(
                candidate.effective_capability,
                candidate.provider_id,
                candidate.key_id,
                threshold=candidate.cb_failure_threshold,
                cooldown_seconds=candidate.cb_cooldown_seconds,
                api_key=candidate.api_key,
            )
            breaker = entry.breaker
        return breaker.acquire_ticket(
            error_factory,
            threshold=candidate.cb_failure_threshold,
            window_seconds=30.0,
            open_seconds=float(candidate.cb_cooldown_seconds),
        )

    def release_candidate_probe(
        self,
        candidate: ResolvedCandidate,
        *,
        is_probe: bool,
        generation: int,
    ) -> None:
        with self._lock:
            entry = self._health.get((candidate.effective_capability, candidate.provider_id, candidate.key_id))
            breaker = entry.breaker if entry is not None else None
        if breaker is not None:
            breaker.release_probe(is_probe=is_probe, generation=generation)

    def record_success(
        self,
        candidate: ResolvedCandidate,
        *,
        is_probe: bool,
        generation: int,
        ttft_ms: float | None = None,
        prompt_tokens: int = 0,
        completion_tokens: int = 0,
        total_tokens: int = 0,
    ) -> None:
        pt = _safe_nonneg_int(prompt_tokens)
        ct = _safe_nonneg_int(completion_tokens)
        tt = _safe_nonneg_int(total_tokens)
        if tt == 0 and (pt > 0 or ct > 0):
            tt = pt + ct
        now_iso = _utc_iso(self._wall_clock())
        with self._lock:
            entry = self._get_or_create_health_locked(
                candidate.effective_capability,
                candidate.provider_id,
                candidate.key_id,
                threshold=candidate.cb_failure_threshold,
                cooldown_seconds=candidate.cb_cooldown_seconds,
                api_key=candidate.api_key,
            )
            entry.breaker.record_success(is_probe=is_probe, generation=generation)
            entry.cooldown_until_monotonic = 0.0
            entry.consecutive_rate_limits = 0
            entry.exhausted = False
            entry.success_count += 1
            entry.last_error_category = ""
            entry.last_http_status = 200
            entry.last_success_at = now_iso
            entry.prompt_tokens += pt
            entry.completion_tokens += ct
            entry.total_tokens += tt
            if ttft_ms is not None and math.isfinite(ttft_ms) and ttft_ms >= 0.0:
                if entry.ewma_ttft_ms is None:
                    entry.ewma_ttft_ms = float(ttft_ms)
                else:
                    entry.ewma_ttft_ms = (_EWMA_ALPHA * float(ttft_ms)) + ((1.0 - _EWMA_ALPHA) * entry.ewma_ttft_ms)

    def record_failure(
        self,
        candidate: ResolvedCandidate,
        exc: BaseException,
        *,
        is_probe: bool,
        generation: int,
    ) -> FailureDecision:
        """按错误语义记录故障与冷却，返回是否允许同请求内故障转移。"""
        category = classify_provider_error(exc)
        status = _http_status_from_error(exc)
        now = self._clock()

        with self._lock:
            entry = self._get_or_create_health_locked(
                candidate.effective_capability,
                candidate.provider_id,
                candidate.key_id,
                threshold=candidate.cb_failure_threshold,
                cooldown_seconds=candidate.cb_cooldown_seconds,
                api_key=candidate.api_key,
            )

            if category == ERROR_CLIENT:
                # 纯客户端 400/422 错误：不惩罚健康度、不触发熔断、不切换供应商。
                entry.breaker.release_probe(is_probe=is_probe, generation=generation)
                return FailureDecision(
                    category=category,
                    http_status=status,
                    should_failover=False,
                    cooldown_seconds=0.0,
                    marked_exhausted=False,
                )

            entry.failure_count += 1
            entry.last_error_category = category
            entry.last_http_status = status
            entry.last_failure_at = _utc_iso(self._wall_clock())

            if category == ERROR_AUTH_OR_BILLING:
                entry.breaker.release_probe(is_probe=is_probe, generation=generation)
                entry.exhausted = True
                entry.cooldown_until_monotonic = now + _AUTH_BILLING_COOLDOWN_SECONDS
                return FailureDecision(
                    category=category,
                    http_status=status,
                    should_failover=True,
                    cooldown_seconds=_AUTH_BILLING_COOLDOWN_SECONDS,
                    marked_exhausted=True,
                )

            if category == ERROR_RATE_LIMIT:
                entry.breaker.release_probe(is_probe=is_probe, generation=generation)
                entry.consecutive_rate_limits += 1
                retry_after = extract_retry_after_seconds(exc, wall_clock=self._wall_clock)
                if retry_after is not None:
                    cooldown = retry_after
                else:
                    step_idx = min(entry.consecutive_rate_limits - 1, len(_RATE_LIMIT_BACKOFF_STEPS) - 1)
                    cooldown = _RATE_LIMIT_BACKOFF_STEPS[step_idx]
                entry.cooldown_until_monotonic = now + cooldown
                # 429 绝不永久标记为 EXHAUSTED，冷却期满自动恢复。
                return FailureDecision(
                    category=category,
                    http_status=status,
                    should_failover=True,
                    cooldown_seconds=cooldown,
                    marked_exhausted=False,
                )

            # ERROR_TRANSIENT: 计入复用的 EndpointCircuitBreaker。
            entry.breaker.record_failure(
                threshold=candidate.cb_failure_threshold,
                window_seconds=30.0,
                open_seconds=float(candidate.cb_cooldown_seconds),
                is_probe=is_probe,
                generation=generation,
            )
            return FailureDecision(
                category=ERROR_TRANSIENT,
                http_status=status,
                should_failover=True,
                cooldown_seconds=0.0,
                marked_exhausted=False,
            )

    def record_failover(self, candidate: ResolvedCandidate) -> None:
        with self._lock:
            entry = self._health.get((candidate.effective_capability, candidate.provider_id, candidate.key_id))
            if entry is not None:
                entry.failover_count += 1

    @contextmanager
    def http_client_for(
        self,
        candidate: ResolvedCandidate,
        *,
        read_timeout: float | None = None,
        client_cls: Any | None = None,
    ):
        """获取供应商对应的复用连接池客户端；单测替换 httpx.Client 时自动创建临时客户端。"""
        cls = httpx.Client if client_cls is None else client_cls
        connect_sec = max(0.5, float(candidate.connect_timeout_ms) / 1000.0)
        read_sec = max(0.05, float(candidate.read_timeout_ms) / 1000.0 if read_timeout is None else float(read_timeout))
        if _is_real_httpx_client(cls):
            pool_key = (candidate.provider_id, candidate.egress_proxy_url)
            with self._lock:
                client = self._http_clients.get(pool_key)
                if client is None or client.is_closed:
                    kwargs: dict[str, Any] = {
                        "timeout": httpx.Timeout(connect_sec, read=read_sec),
                        "follow_redirects": False,
                        "trust_env": False,
                        "limits": httpx.Limits(max_connections=32, max_keepalive_connections=16, keepalive_expiry=20.0),
                    }
                    if candidate.egress_proxy_url:
                        kwargs["proxy"] = candidate.egress_proxy_url
                    client = cls(**kwargs)
                    self._http_clients[pool_key] = client
            yield client
            return

        kwargs_tmp: dict[str, Any] = {
            "timeout": httpx.Timeout(min(connect_sec, read_sec), read=read_sec),
            "follow_redirects": False,
            "trust_env": False,
        }
        if candidate.egress_proxy_url:
            kwargs_tmp["proxy"] = candidate.egress_proxy_url
        with cls(**kwargs_tmp) as client:
            yield client

    def health_snapshot(self) -> dict[str, Any]:
        """导出当前版本号、.env 回退能力列表以及全部路由 Key 的实时健康态。"""
        with self._lock:
            snap = self._snapshot
            now = self._clock()
            env_caps: list[str] = []
            for cap in CAPABILITIES:
                if self._enabled_targets_locked(snap, cap):
                    continue
                if cap == "CHAT_FAST" and self._enabled_targets_locked(snap, "CHAT_MAIN"):
                    continue
                policy = snap.policies.get(cap) or _default_policy(cap)
                if policy.fallback_to_env and self._env_candidate_for_capability(cap) is not None:
                    env_caps.append(cap)

            keys_out: list[dict[str, Any]] = []
            seen: set[tuple[str, str, str]] = set()
            for cap in CAPABILITIES:
                policy = snap.policies.get(cap) or _default_policy(cap)
                for target in policy.targets:
                    provider = snap.providers.get(target.provider_id)
                    if provider is None:
                        continue
                    for key in provider.keys:
                        hkey = (cap, provider.provider_id, key.key_id)
                        if hkey in seen:
                            continue
                        seen.add(hkey)
                        entry = self._get_or_create_health_locked(
                            cap,
                            provider.provider_id,
                            key.key_id,
                            threshold=policy.cb_failure_threshold,
                            cooldown_seconds=policy.cb_cooldown_seconds,
                            api_key=key.api_key,
                            db_status=key.status,
                        )
                        state, cooldown_rem = self._compute_key_state_locked(entry, db_status=key.status, now=now)
                        cb_snap = entry.breaker.snapshot()
                        keys_out.append(
                            {
                                "capability": cap,
                                "providerId": provider.provider_id,
                                "keyId": key.key_id,
                                "state": state,
                                "cooldownRemainingSec": cooldown_rem,
                                "ewmaTtftMs": int(round(entry.ewma_ttft_ms)) if entry.ewma_ttft_ms is not None else None,
                                "lastErrorCategory": entry.last_error_category,
                                "lastHttpStatus": entry.last_http_status,
                                "successCount": entry.success_count,
                                "failureCount": entry.failure_count,
                                "failoverCount": entry.failover_count,
                                "circuitState": str(cb_snap.get("state") or "CLOSED"),
                                "failuresInWindow": int(cb_snap.get("failuresInWindow") or 0),
                                "promptTokens": entry.prompt_tokens,
                                "completionTokens": entry.completion_tokens,
                                "totalTokens": entry.total_tokens,
                                "lastSuccessAt": entry.last_success_at,
                                "lastFailureAt": entry.last_failure_at,
                            }
                        )

            return {
                "currentRevision": snap.revision,
                "envFallbackCapabilities": env_caps,
                "keys": keys_out,
            }

    def reset_health(
        self,
        capability: str = "",
        provider_id: str = "",
        key_id: str = "",
    ) -> dict[str, Any]:
        """立即清除匹配维度的冷却、EXHAUSTED 标记与熔断计数。"""
        cap_norm = (capability or "").strip().upper()
        if cap_norm and cap_norm != "ALL" and cap_norm not in CAPABILITIES:
            raise ValueError("不支持的 AI 能力槽位")
        pid_norm = (provider_id or "").strip()
        kid_norm = (key_id or "").strip()

        with self._lock:
            reset_count = 0
            for (h_cap, h_pid, h_kid), entry in self._health.items():
                if cap_norm and cap_norm != "ALL" and h_cap != cap_norm:
                    continue
                if pid_norm and h_pid != pid_norm:
                    continue
                if kid_norm and h_kid != kid_norm:
                    continue
                entry.breaker.reset()
                entry.cooldown_until_monotonic = 0.0
                entry.consecutive_rate_limits = 0
                entry.exhausted = False
                entry.last_error_category = ""
                entry.last_http_status = 0
                reset_count += 1
            return {
                "resetCount": reset_count,
                "currentRevision": self._snapshot.revision,
            }

    def record_route_event(
        self,
        *,
        capability: str,
        strategy: str,
        outcome: str,
        failover_occurred: bool,
        total_ms: float,
        ttft_ms: float | None = None,
        prompt_tokens: int = 0,
        completion_tokens: int = 0,
        winning_provider_name: str = "",
        winning_key_mask: str = "",
        winning_model: str = "",
        error_category: str = "",
        attempts_count: int = 1,
        hops: list[tuple[str, int]] | None = None,
        failed_categories: list[str] | None = None,
    ) -> None:
        """记录脱敏的路由与故障转移元数据事件（绝不含提示词、密钥或原始异常体）。"""
        cap = (capability or "CHAT_MAIN").strip().upper()
        strat = (strategy or "PRIORITY_FAILOVER").strip().upper()
        out = outcome if outcome in ("OK", "FAILOVER_OK", "FAILED") else "FAILED"
        pt = _safe_nonneg_int(prompt_tokens)
        ct = _safe_nonneg_int(completion_tokens)
        tot_ms_int = max(0, int(round(total_ms))) if math.isfinite(total_ms) else 0
        ttft_int = max(0, int(round(ttft_ms))) if (ttft_ms is not None and math.isfinite(ttft_ms) and ttft_ms >= 0.0) else None
        hops_parts: list[str] = []
        for pname, status in (hops or []):
            safe_name = str(pname or "unknown").replace("\r", "").replace("\n", "")[:64]
            code_str = str(int(status)) if isinstance(status, int) and status > 0 else "ERR"
            hops_parts.append(f"{safe_name}({code_str})")
        hops_summary = " → ".join(hops_parts)
        event = {
            "eventId": f"evt-{uuid.uuid4().hex[:12]}",
            "timestamp": _utc_iso(self._wall_clock()),
            "capability": cap,
            "strategy": strat,
            "outcome": out,
            "failoverOccurred": bool(failover_occurred),
            "totalMs": tot_ms_int,
            "ttftMs": ttft_int,
            "promptTokens": pt,
            "completionTokens": ct,
            "winningProviderName": str(winning_provider_name or "")[:80],
            "winningKeyMask": str(winning_key_mask or "")[:32],
            "winningModel": str(winning_model or "")[:128],
            "errorCategory": str(error_category or "")[:32],
            "attemptsCount": max(1, int(attempts_count)),
            "hopsSummary": hops_summary[:256],
        }
        now_mono = self._clock()
        cats = [str(c)[:32] for c in (failed_categories or []) if c]
        sample = {
            "ts": now_mono,
            "outcome": out,
            "ttft_ms": float(ttft_int) if ttft_int is not None else None,
            "prompt_tokens": pt,
            "completion_tokens": ct,
            "error_categories": cats,
        }
        prov_label = (winning_provider_name or (hops[0][0] if hops else "") or "none")[:64]
        with self._lock:
            self._recent_events.append(event)
            self._window_samples.append(sample)
            req_key = (cap, prov_label, out)
            self._prom_requests[req_key] = self._prom_requests.get(req_key, 0) + 1
            if failover_occurred:
                fail_cat = cats[0] if cats else (error_category or "UNKNOWN")
                fo_key = (cap, fail_cat)
                self._prom_failovers[fo_key] = self._prom_failovers.get(fo_key, 0) + 1
            if pt > 0:
                tk_p = (cap, prov_label, "prompt")
                self._prom_tokens[tk_p] = self._prom_tokens.get(tk_p, 0) + pt
            if ct > 0:
                tk_c = (cap, prov_label, "completion")
                self._prom_tokens[tk_c] = self._prom_tokens.get(tk_c, 0) + ct

    def observability_snapshot(self, *, window_seconds: int = 3600) -> dict[str, Any]:
        """导出 1 小时滚动窗口汇总、错误分类分布、活跃降级矩阵与最近 200 条脱敏路由事件。"""
        win = max(60, int(window_seconds))
        with self._lock:
            snap = self._snapshot
            now = self._clock()
            cutoff = now - float(win)
            while self._window_samples and self._window_samples[0]["ts"] < cutoff:
                self._window_samples.popleft()

            total_req = len(self._window_samples)
            success_req = 0
            failed_req = 0
            failover_ok = 0
            ttft_vals: list[float] = []
            prompt_tok = 0
            comp_tok = 0
            err_counts: dict[str, int] = {}

            for s in self._window_samples:
                out = s["outcome"]
                if out == "OK":
                    success_req += 1
                elif out == "FAILOVER_OK":
                    success_req += 1
                    failover_ok += 1
                else:
                    failed_req += 1
                if s["ttft_ms"] is not None:
                    ttft_vals.append(s["ttft_ms"])
                prompt_tok += s["prompt_tokens"]
                comp_tok += s["completion_tokens"]
                for cat in s["error_categories"]:
                    err_counts[cat] = err_counts.get(cat, 0) + 1

            ttft_vals.sort()
            avg_ttft = int(round(sum(ttft_vals) / len(ttft_vals))) if ttft_vals else None
            p50_ttft = int(round(_nearest_rank_percentile_local(ttft_vals, 0.50))) if ttft_vals else None
            p95_ttft = int(round(_nearest_rank_percentile_local(ttft_vals, 0.95))) if ttft_vals else None
            success_rate = round(100.0 * success_req / total_req, 1) if total_req > 0 else 0.0

            degraded_items: list[dict[str, Any]] = []
            active_cooldown_cnt = 0
            circuit_open_cnt = 0
            exhausted_cnt = 0
            seen: set[tuple[str, str, str]] = set()
            for cap in CAPABILITIES:
                policy = snap.policies.get(cap) or _default_policy(cap)
                for target in policy.targets:
                    provider = snap.providers.get(target.provider_id)
                    if provider is None:
                        continue
                    for key in provider.keys:
                        hkey = (cap, provider.provider_id, key.key_id)
                        if hkey in seen:
                            continue
                        seen.add(hkey)
                        entry = self._get_or_create_health_locked(
                            cap,
                            provider.provider_id,
                            key.key_id,
                            threshold=policy.cb_failure_threshold,
                            cooldown_seconds=policy.cb_cooldown_seconds,
                            api_key=key.api_key,
                            db_status=key.status,
                        )
                        state, cooldown_rem = self._compute_key_state_locked(entry, db_status=key.status, now=now)
                        if state in (STATE_COOLDOWN, STATE_CIRCUIT_OPEN, STATE_EXHAUSTED):
                            if state == STATE_COOLDOWN:
                                active_cooldown_cnt += 1
                            elif state == STATE_CIRCUIT_OPEN:
                                circuit_open_cnt += 1
                            elif state == STATE_EXHAUSTED:
                                exhausted_cnt += 1
                            cb_snap = entry.breaker.snapshot()
                            degraded_items.append(
                                {
                                    "capability": cap,
                                    "providerId": provider.provider_id,
                                    "providerName": provider.name,
                                    "keyId": key.key_id,
                                    "keyLabel": key.label,
                                    "keyMask": key.key_mask,
                                    "state": state,
                                    "circuitState": str(cb_snap.get("state") or "CLOSED"),
                                    "cooldownRemainingSec": cooldown_rem,
                                    "lastErrorCategory": entry.last_error_category,
                                    "lastHttpStatus": entry.last_http_status,
                                    "failureCount": entry.failure_count,
                                }
                            )

            error_breakdown = [
                {"category": cat, "count": cnt}
                for cat, cnt in sorted(err_counts.items(), key=lambda pair: (-pair[1], pair[0]))
            ]
            recent_events = [dict(ev) for ev in reversed(self._recent_events)]
            return {
                "revision": snap.revision,
                "windowSeconds": win,
                "summary": {
                    "totalRequests": total_req,
                    "successRequests": success_req,
                    "failedRequests": failed_req,
                    "failoverSuccessCount": failover_ok,
                    "successRate": success_rate,
                    "avgTtftMs": avg_ttft,
                    "p50TtftMs": p50_ttft,
                    "p95TtftMs": p95_ttft,
                    "promptTokens": prompt_tok,
                    "completionTokens": comp_tok,
                    "totalTokens": prompt_tok + comp_tok,
                    "activeCooldownCount": active_cooldown_cnt,
                    "circuitOpenCount": circuit_open_cnt,
                    "exhaustedKeyCount": exhausted_cnt,
                },
                "errorBreakdown": error_breakdown,
                "degradedItems": degraded_items,
                "recentEvents": recent_events,
            }

    def prometheus_snapshot(self) -> dict[str, Any]:
        """导出可供 Prometheus 暴露的脱敏供应商路由指标快照。"""
        with self._lock:
            snap = self._snapshot
            now = self._clock()
            degraded_counts: dict[tuple[str, str], int] = {}
            seen: set[tuple[str, str, str]] = set()
            for cap in CAPABILITIES:
                policy = snap.policies.get(cap) or _default_policy(cap)
                for target in policy.targets:
                    provider = snap.providers.get(target.provider_id)
                    if provider is None:
                        continue
                    for key in provider.keys:
                        hkey = (cap, provider.provider_id, key.key_id)
                        if hkey in seen:
                            continue
                        seen.add(hkey)
                        entry = self._get_or_create_health_locked(
                            cap,
                            provider.provider_id,
                            key.key_id,
                            threshold=policy.cb_failure_threshold,
                            cooldown_seconds=policy.cb_cooldown_seconds,
                            api_key=key.api_key,
                            db_status=key.status,
                        )
                        state, _ = self._compute_key_state_locked(entry, db_status=key.status, now=now)
                        if state in (STATE_COOLDOWN, STATE_CIRCUIT_OPEN, STATE_EXHAUSTED):
                            dk = (cap, state)
                            degraded_counts[dk] = degraded_counts.get(dk, 0) + 1
            return {
                "requests": dict(self._prom_requests),
                "failovers": dict(self._prom_failovers),
                "tokens": dict(self._prom_tokens),
                "degradedKeys": degraded_counts,
            }

    def probe_endpoint(self, request_dict: dict[str, Any]) -> dict[str, Any]:
        """对指定候选供应商执行最小有界连通性与 TTFT 探活；绝不污染生产熔断器或冷却表。"""
        if not isinstance(request_dict, dict):
            raise ValueError("探测请求参数无效")
        capability = str(request_dict.get("capability") or "CHAT_MAIN").strip().upper()
        protocol = str(request_dict.get("protocol") or "OPENAI_COMPAT").strip().upper()
        if capability not in CAPABILITIES:
            raise ValueError("不支持的探测能力槽位")
        if protocol not in PROTOCOLS:
            raise ValueError("不支持的探测协议类型")

        clean_base, clean_proxy = _validate_provider_urls(
            str(request_dict.get("baseUrl") or ""),
            str(request_dict.get("egressProxyUrl") or ""),
            trusted_http_hosts=self._settings.trusted_http_hosts,
            label="探测目标",
        )
        api_key = str(request_dict.get("apiKey") or "").strip()
        model = str(request_dict.get("model") or "").strip()
        if not api_key or has_control_chars(api_key):
            raise ValueError("探测 API Key 不能为空或包含非法字符")
        if not model or has_control_chars(model) or len(model) > 128:
            raise ValueError("探测模型名无效")

        extra_headers = validate_extra_headers(request_dict.get("extraHeaders"))
        endpoint_paths = validate_endpoint_paths(request_dict.get("endpointPaths"))
        compat_options = validate_compat_options(request_dict.get("compatOptions"))
        raw_dims = request_dict.get("dimensions")
        dims = 0
        if raw_dims is not None and raw_dims != "":
            if isinstance(raw_dims, bool) or not isinstance(raw_dims, int):
                raise ValueError("向量维度参数无效")
            if raw_dims != 0 and not (64 <= raw_dims <= 4096):
                raise ValueError("向量维度必须为 0 或 64 至 4096")
            dims = raw_dims

        raw_timeout_ms = request_dict.get("timeoutMs")
        timeout_ms = 10000 if raw_timeout_ms is None else max(1000, min(30000, int(raw_timeout_ms)))
        timeout_sec = timeout_ms / 1000.0
        deadline = tighten_deadline(self._clock() + timeout_sec, clock=self._clock)

        client_kwargs: dict[str, Any] = {
            "timeout": remaining_timeout(deadline, clock=self._clock, connect_cap=min(6.0, timeout_sec)),
            "follow_redirects": False,
            "trust_env": False,
        }
        if clean_proxy:
            client_kwargs["proxy"] = clean_proxy

        started = time.perf_counter()
        try:
            with httpx.Client(**client_kwargs) as client:
                if capability in ("CHAT_MAIN", "CHAT_FAST", "VISION"):
                    chat_path = endpoint_paths.get("chatPath") or "/chat/completions"
                    url = validate_outbound_url(
                        clean_base,
                        chat_path,
                        trusted_http_hosts=self._settings.trusted_http_hosts,
                        label="探测目标",
                    )
                    headers = build_outbound_headers(api_key, extra=merge_outbound_headers(extra_headers, stream=True))
                    token_key = resolve_token_param_name(model, compat_options["tokenParam"])
                    if capability == "VISION":
                        messages: list[dict[str, Any]] = [
                            {
                                "role": "user",
                                "content": [
                                    {"type": "text", "text": "hi"},
                                    {"type": "image_url", "image_url": {"url": _PROBE_MINIMAL_PNG_DATA_URI}},
                                ],
                            }
                        ]
                        token_limit = 8 if token_key == "max_tokens" else 16
                    else:
                        messages = [{"role": "user", "content": "hi"}]
                        token_limit = 1 if token_key == "max_tokens" else 16
                    payload: dict[str, Any] = {
                        "model": model,
                        "stream": True,
                        token_key: token_limit,
                        "messages": messages,
                    }
                    audit(url, f"probe.{capability.lower()}", 1, {"model": model})
                    req_kwargs: dict[str, Any] = {"headers": headers, "json": payload}
                    if isinstance(client, _REAL_HTTPX_CLIENT) and _is_real_httpx_client():
                        req_kwargs["timeout"] = remaining_timeout(deadline, clock=self._clock, connect_cap=min(6.0, timeout_sec))
                    ttft_ms: int | None = None
                    saw_valid_sse = False
                    with client.stream("POST", url, **req_kwargs) as response:
                        response.raise_for_status()
                        validate_stream_response_headers(response, max_response_bytes=MAX_STREAM_RESPONSE_BYTES)
                        resp_headers = getattr(response, "headers", None)
                        ctype = (resp_headers.get("content-type", "") if resp_headers is not None else "").lower()
                        if "text/html" in ctype:
                            raise ValueError("上游返回非 JSON/SSE 的 HTML 页面")
                        for line in iter_bounded_sse_lines(
                            response,
                            max_line_bytes=MAX_STREAM_LINE_BYTES,
                            max_total_bytes=MAX_STREAM_RESPONSE_BYTES,
                            deadline=deadline,
                            clock=self._clock,
                            line_error=lambda: ValueError("探测流式行超限"),
                            total_error=lambda: ValueError("探测响应超限"),
                            timeout_error=lambda: sanitized_http_error(httpx.ReadTimeout("probe timeout"), "probe"),
                        ):
                            if not line or line.startswith(":") or not line.startswith("data:"):
                                continue
                            body_text = line[5:].strip()
                            if len(body_text.encode("utf-8")) > MAX_STREAM_EVENT_BYTES:
                                raise ValueError("探测流式事件超限")
                            delta = extract_openai_chat_delta(body_text, strict=False)
                            saw_valid_sse = True
                            if delta.content or delta.reasoning_content:
                                ttft_ms = max(1, int(round((time.perf_counter() - started) * 1000.0)))
                                break
                            if delta.done or delta.finish_reason in ("stop", "length"):
                                ttft_ms = max(1, int(round((time.perf_counter() - started) * 1000.0)))
                                break
                        if not saw_valid_sse:
                            raise ValueError("探测响应不是有效流式格式")
                        http_status = int(getattr(response, "status_code", 200) or 200)
                    total_ms = max(1, int(round((time.perf_counter() - started) * 1000.0)))
                    return {
                        "ok": True,
                        "httpStatus": http_status,
                        "ttftMs": ttft_ms if ttft_ms is not None else total_ms,
                        "totalMs": total_ms,
                        "errorCategory": "",
                        "safeMessage": "连接正常",
                        "detectedDimensions": None,
                    }

                if capability == "EMBEDDING":
                    emb_path = endpoint_paths.get("embeddingPath") or "/embeddings"
                    url = validate_outbound_url(
                        clean_base,
                        emb_path,
                        trusted_http_hosts=self._settings.trusted_http_hosts,
                        label="探测目标",
                    )
                    headers = build_outbound_headers(api_key, extra=extra_headers or None)
                    payload = {"model": model, "input": ["ping"]}
                    if dims > 0:
                        payload["dimensions"] = dims
                    if model.startswith("nvidia/"):
                        payload.update(input_type="query", truncate="END")
                    audit(url, "probe.embedding", 1, {"model": model})
                    req_kwargs = {"headers": headers, "json": payload}
                    if isinstance(client, _REAL_HTTPX_CLIENT) and _is_real_httpx_client():
                        req_kwargs["timeout"] = remaining_timeout(deadline, clock=self._clock, connect_cap=min(6.0, timeout_sec))
                    body = read_bounded_json(
                        client,
                        "POST",
                        url,
                        limit=MAX_EMBED_RESPONSE_BYTES,
                        deadline=deadline,
                        clock=self._clock,
                        **req_kwargs,
                    )
                    if not isinstance(body, dict) or not isinstance(body.get("data"), list) or not body["data"]:
                        raise ValueError("向量嵌入探测响应格式无效")
                    vectors = extract_embedding_vectors(body["data"], 1)
                    detected_dims = len(vectors[0])
                    total_ms = max(1, int(round((time.perf_counter() - started) * 1000.0)))
                    return {
                        "ok": True,
                        "httpStatus": 200,
                        "ttftMs": total_ms,
                        "totalMs": total_ms,
                        "errorCategory": "",
                        "safeMessage": "连接正常",
                        "detectedDimensions": detected_dims,
                    }

                # RERANKER
                url = resolve_rerank_url(
                    clean_base,
                    endpoint_paths,
                    compat_options,
                    trusted_http_hosts=self._settings.trusted_http_hosts,
                    label="探测目标",
                )
                headers = build_outbound_headers(api_key, extra=extra_headers or None)
                payload = build_rerank_payload(model, "ping", ["ping"], top_n=1, compat_options=compat_options)
                audit(url, "probe.reranker", 1, {"model": model})
                req_kwargs = {"headers": headers, "json": payload}
                if isinstance(client, _REAL_HTTPX_CLIENT) and _is_real_httpx_client():
                    req_kwargs["timeout"] = remaining_timeout(deadline, clock=self._clock, connect_cap=min(6.0, timeout_sec))
                body = read_bounded_json(
                    client,
                    "POST",
                    url,
                    limit=MAX_LLM_RESPONSE_BYTES,
                    deadline=deadline,
                    clock=self._clock,
                    **req_kwargs,
                )
                extract_rerank_results(body)
                total_ms = max(1, int(round((time.perf_counter() - started) * 1000.0)))
                return {
                    "ok": True,
                    "httpStatus": 200,
                    "ttftMs": total_ms,
                    "totalMs": total_ms,
                    "errorCategory": "",
                    "safeMessage": "连接正常",
                    "detectedDimensions": None,
                }
        except Exception as exc:
            total_ms = max(1, int(round((time.perf_counter() - started) * 1000.0)))
            category = classify_provider_error(exc)
            http_status = _http_status_from_error(exc)
            return {
                "ok": False,
                "httpStatus": http_status,
                "ttftMs": 0,
                "totalMs": total_ms,
                "errorCategory": category,
                "safeMessage": _safe_probe_message(category, http_status, exc),
                "detectedDimensions": None,
            }

    def discover_models(self, request_dict: dict[str, Any]) -> dict[str, Any]:
        """实时拉取供应商 /models 目录并按三层规则分类能力与建议维度；绝不泄露密钥或原始错误体。"""
        if not isinstance(request_dict, dict):
            raise ValueError("模型发现请求参数无效")
        protocol = str(request_dict.get("protocol") or "OPENAI_COMPAT").strip().upper()
        if protocol not in PROTOCOLS:
            raise ValueError("不支持的供应商协议类型")

        clean_base, clean_proxy = _validate_provider_urls(
            str(request_dict.get("baseUrl") or ""),
            str(request_dict.get("egressProxyUrl") or ""),
            trusted_http_hosts=self._settings.trusted_http_hosts,
            label="模型发现目标",
        )
        api_key = str(request_dict.get("apiKey") or "").strip()
        if not api_key or has_control_chars(api_key):
            raise ValueError("API Key 不能为空或包含非法字符")
        extra_headers = validate_extra_headers(request_dict.get("extraHeaders"))
        endpoint_paths = validate_endpoint_paths(request_dict.get("endpointPaths"))

        raw_timeout_ms = request_dict.get("timeoutMs")
        timeout_ms = 12000 if raw_timeout_ms is None else max(1000, min(30000, int(raw_timeout_ms)))
        timeout_sec = timeout_ms / 1000.0
        deadline = tighten_deadline(self._clock() + timeout_sec, clock=self._clock)

        models_path = endpoint_paths.get("modelsPath") or "/models"
        url = validate_outbound_url(
            clean_base,
            models_path,
            trusted_http_hosts=self._settings.trusted_http_hosts,
            label="模型发现目标",
        )
        headers = build_outbound_headers(api_key, extra=extra_headers or None)
        client_kwargs: dict[str, Any] = {
            "timeout": remaining_timeout(deadline, clock=self._clock, connect_cap=min(6.0, timeout_sec)),
            "follow_redirects": False,
            "trust_env": False,
        }
        if clean_proxy:
            client_kwargs["proxy"] = clean_proxy

        started = time.perf_counter()
        try:
            audit(url, "discover.models", 1, {"protocol": protocol})
            with httpx.Client(**client_kwargs) as client:
                req_kwargs: dict[str, Any] = {"headers": headers}
                if isinstance(client, _REAL_HTTPX_CLIENT) and _is_real_httpx_client():
                    req_kwargs["timeout"] = remaining_timeout(deadline, clock=self._clock, connect_cap=min(6.0, timeout_sec))
                body = read_bounded_json(
                    client,
                    "GET",
                    url,
                    limit=MAX_MODELS_RESPONSE_BYTES,
                    deadline=deadline,
                    clock=self._clock,
                    **req_kwargs,
                )
            raw_list: Any = None
            if isinstance(body, dict):
                if isinstance(body.get("data"), list):
                    raw_list = body["data"]
                elif isinstance(body.get("models"), list):
                    raw_list = body["models"]
            elif isinstance(body, list):
                raw_list = body
            if not isinstance(raw_list, list):
                raise ValueError("模型列表响应格式无效")

            models_out: list[dict[str, Any]] = []
            seen_ids: set[str] = set()
            for item in raw_list:
                if not isinstance(item, Mapping):
                    continue
                classified = classify_discovered_model(item)
                if classified is None or classified["modelId"] in seen_ids:
                    continue
                seen_ids.add(classified["modelId"])
                models_out.append(classified)

            total_ms = max(1, int(round((time.perf_counter() - started) * 1000.0)))
            return {
                "ok": True,
                "httpStatus": 200,
                "totalMs": total_ms,
                "errorCategory": "",
                "safeMessage": f"已发现 {len(models_out)} 个模型",
                "models": models_out,
            }
        except Exception as exc:
            total_ms = max(1, int(round((time.perf_counter() - started) * 1000.0)))
            category = classify_provider_error(exc)
            http_status = _http_status_from_error(exc)
            if http_status == 404:
                safe_msg = "模型列表端点不存在（HTTP 404），请检查 modelsPath 配置"
            else:
                safe_msg = _safe_probe_message(category, http_status, exc)
            return {
                "ok": False,
                "httpStatus": http_status,
                "totalMs": total_ms,
                "errorCategory": category,
                "safeMessage": safe_msg,
                "models": [],
            }

    def run_playground(self, request_dict: dict[str, Any]) -> dict[str, Any]:
        """在指定能力槽位上按当前路由策略执行有界实测演练，支持 Dry-Fail P1 且绝不污染生产熔断器。"""
        if not isinstance(request_dict, dict):
            raise ValueError("演练请求参数无效")
        capability = str(request_dict.get("capability") or "CHAT_MAIN").strip().upper()
        if capability not in CAPABILITIES:
            raise ValueError("不支持的演练能力槽位")
        prompt = str(request_dict.get("prompt") or "").strip()[:2000]
        second_text = str(request_dict.get("secondText") or "").strip()[:2000]
        raw_docs = request_dict.get("documents") or []
        if not isinstance(raw_docs, list):
            raise ValueError("documents 参数格式无效")
        documents = [str(d).strip()[:1000] for d in raw_docs[:20] if isinstance(d, str) and str(d).strip()]
        image_base64 = str(request_dict.get("imageBase64") or "").strip()
        simulate_primary_failure = bool(request_dict.get("simulatePrimaryFailure", False))
        raw_max_tokens = request_dict.get("maxTokens")
        max_tokens = 256 if raw_max_tokens is None else max(16, min(2048, int(raw_max_tokens)))
        raw_timeout_ms = request_dict.get("timeoutMs")
        timeout_ms = 20000 if raw_timeout_ms is None else max(1000, min(120000, int(raw_timeout_ms)))

        plan = self.resolve_plan(capability)
        strategy = plan.policy.strategy
        overall_started = time.perf_counter()

        def _base_failure(err_cat: str, safe_msg: str, hops_list: list[dict[str, Any]]) -> dict[str, Any]:
            return {
                "ok": False,
                "capability": capability,
                "strategy": strategy,
                "winningProviderId": "",
                "winningProviderName": "",
                "winningKeyMask": "",
                "winningModel": "",
                "usedEnvFallback": False,
                "ttftMs": None,
                "totalMs": max(1, int(round((time.perf_counter() - overall_started) * 1000.0))),
                "tokensPerSec": None,
                "promptTokens": 0,
                "completionTokens": 0,
                "totalTokens": 0,
                "outputPreview": "",
                "detectedDimensions": None,
                "embeddingSimilarity": None,
                "rerankResults": [],
                "errorCategory": err_cat,
                "safeMessage": safe_msg,
                "hops": hops_list,
            }

        if plan.mode == "UNCONFIGURED":
            return _base_failure("UNCONFIGURED", "当前能力槽位尚未配置可用模型或环境变量回退", [])
        if not plan.candidates:
            return _base_failure("CIRCUIT_OPEN", "当前能力槽位所有候选密钥均处于冷却或熔断状态", [])

        max_attempts = max(1, plan.policy.max_attempts)
        cap_limit = max(max_attempts, 2) if simulate_primary_failure else max_attempts
        selected = list(plan.candidates[:cap_limit])
        distinct_prios = sorted({c.priority for c in plan.candidates})
        prio_to_tier = {p: f"P{idx + 1}" for idx, p in enumerate(distinct_prios)}

        timeout_sec = timeout_ms / 1000.0
        deadline = tighten_deadline(self._clock() + timeout_sec, clock=self._clock)
        hops: list[dict[str, Any]] = []
        last_cat = ERROR_TRANSIENT
        last_msg = "演练未能获得有效响应"

        for attempt_idx, cand in enumerate(selected, start=1):
            tier_code = "ENV" if cand.is_env_fallback else prio_to_tier.get(cand.priority, f"P{attempt_idx}")
            if attempt_idx == 1 and simulate_primary_failure:
                hops.append(
                    {
                        "attempt": 1,
                        "tierCode": tier_code,
                        "providerId": cand.provider_id,
                        "providerName": cand.provider_name,
                        "keyMask": cand.key_mask,
                        "model": cand.upstream_model,
                        "ok": False,
                        "httpStatus": 503,
                        "errorCategory": "SIMULATED_FAILURE",
                        "safeMessage": "已按演练配置模拟首跳故障并触发自动故障转移",
                        "ttftMs": None,
                        "totalMs": 1,
                        "simulated": True,
                    }
                )
                last_cat = "SIMULATED_FAILURE"
                last_msg = "已模拟首跳故障，但无更多备用候选可转移"
                continue

            remaining = deadline - self._clock()
            if remaining <= 0.05:
                last_cat = ERROR_TRANSIENT
                last_msg = "演练总超时"
                break

            hop_started = time.perf_counter()
            cand_connect = max(0.5, float(cand.connect_timeout_ms) / 1000.0)
            cand_read = min(remaining, max(1.0, float(cand.read_timeout_ms) / 1000.0))
            cand_deadline = min(deadline, self._clock() + cand_read)
            client_kwargs: dict[str, Any] = {
                "timeout": httpx.Timeout(
                    connect=min(cand_connect, cand_read),
                    read=cand_read,
                    write=cand_read,
                    pool=min(cand_connect, cand_read),
                ),
                "follow_redirects": False,
                "trust_env": False,
            }
            if cand.egress_proxy_url:
                client_kwargs["proxy"] = cand.egress_proxy_url

            try:
                hop_ttft_ms: int | None = None
                prompt_tokens = 0
                completion_tokens = 0
                total_tokens = 0
                output_preview = ""
                detected_dims: int | None = None
                emb_similarity: float | None = None
                rerank_results: list[dict[str, Any]] = []

                with httpx.Client(**client_kwargs) as client:
                    if capability in ("CHAT_MAIN", "CHAT_FAST"):
                        chat_path = cand.endpoint_paths.get("chatPath") or "/chat/completions"
                        url = validate_outbound_url(
                            cand.base_url,
                            chat_path,
                            trusted_http_hosts=self._settings.trusted_http_hosts,
                            label="Playground",
                        )
                        headers = build_outbound_headers(
                            cand.api_key,
                            extra=merge_outbound_headers(cand.extra_headers, stream=True),
                        )
                        token_key = resolve_token_param_name(cand.upstream_model, cand.compat_options.get("tokenParam", "AUTO"))
                        payload: dict[str, Any] = {
                            "model": cand.upstream_model,
                            "stream": True,
                            token_key: max_tokens,
                            "messages": [
                                {"role": "user", "content": prompt or "请用一句话推荐一款适合大学生宿舍使用的护眼台灯。"}
                            ],
                        }
                        if cand.compat_options.get("supportsStreamUsage", True):
                            payload["stream_options"] = {"include_usage": True}
                        audit(url, f"playground.{capability.lower()}", 1, {"model": cand.upstream_model})
                        req_kwargs: dict[str, Any] = {"headers": headers, "json": payload}
                        if isinstance(client, _REAL_HTTPX_CLIENT) and _is_real_httpx_client():
                            req_kwargs["timeout"] = remaining_timeout(cand_deadline, clock=self._clock, connect_cap=cand_connect)
                        chunks_out: list[str] = []
                        chunks_len = 0
                        usage_sink: dict[str, Any] = {}
                        with client.stream("POST", url, **req_kwargs) as response:
                            response.raise_for_status()
                            validate_stream_response_headers(response, max_response_bytes=MAX_STREAM_RESPONSE_BYTES)
                            resp_headers = getattr(response, "headers", None)
                            ctype = (resp_headers.get("content-type", "") if resp_headers is not None else "").lower()
                            if "text/html" in ctype:
                                raise ValueError("上游返回非 JSON/SSE 的 HTML 页面")
                            for line in iter_bounded_sse_lines(
                                response,
                                max_line_bytes=MAX_STREAM_LINE_BYTES,
                                max_total_bytes=MAX_STREAM_RESPONSE_BYTES,
                                deadline=cand_deadline,
                                clock=self._clock,
                                line_error=lambda: ValueError("演练流式行超限"),
                                total_error=lambda: ValueError("演练响应超限"),
                                timeout_error=lambda: sanitized_http_error(httpx.ReadTimeout("playground timeout"), "playground"),
                            ):
                                if not line or line.startswith(":") or not line.startswith("data:"):
                                    continue
                                body_text = line[5:].strip()
                                if len(body_text.encode("utf-8")) > MAX_STREAM_EVENT_BYTES:
                                    raise ValueError("演练流式事件超限")
                                delta = extract_openai_chat_delta(body_text, strict=False)
                                if delta.done:
                                    break
                                if delta.usage is not None:
                                    usage_sink.clear()
                                    usage_sink.update(delta.usage)
                                if (delta.content or delta.reasoning_content) and hop_ttft_ms is None:
                                    hop_ttft_ms = max(1, int(round((time.perf_counter() - hop_started) * 1000.0)))
                                if delta.content and chunks_len < 1200:
                                    remain = 1200 - chunks_len
                                    piece = delta.content[:remain]
                                    chunks_out.append(piece)
                                    chunks_len += len(piece)
                        output_preview = "".join(chunks_out)[:1200]
                        prompt_tokens, completion_tokens, total_tokens = extract_usage_tokens(usage_sink)

                    elif capability == "VISION":
                        chat_path = cand.endpoint_paths.get("chatPath") or "/chat/completions"
                        url = validate_outbound_url(
                            cand.base_url,
                            chat_path,
                            trusted_http_hosts=self._settings.trusted_http_hosts,
                            label="Playground",
                        )
                        headers = build_outbound_headers(cand.api_key, extra=cand.extra_headers or None)
                        if image_base64:
                            if image_base64.startswith("data:image/"):
                                data_uri = image_base64
                            else:
                                try:
                                    raw_img = base64.b64decode(image_base64, validate=True)
                                except Exception:
                                    raise ValueError("imageBase64 编码无效") from None
                                mime = "image/png"
                                if raw_img.startswith(b"\xff\xd8\xff"):
                                    mime = "image/jpeg"
                                elif raw_img.startswith(b"RIFF") and raw_img[8:12] == b"WEBP":
                                    mime = "image/webp"
                                data_uri = f"data:{mime};base64,{image_base64}"
                        else:
                            data_uri = _PROBE_MINIMAL_PNG_DATA_URI
                        token_key = resolve_token_param_name(cand.upstream_model, cand.compat_options.get("tokenParam", "AUTO"))
                        payload = {
                            "model": cand.upstream_model,
                            token_key: max_tokens,
                            "messages": [
                                {
                                    "role": "user",
                                    "content": [
                                        {"type": "text", "text": prompt or "请简短识别图片内容。"},
                                        {"type": "image_url", "image_url": {"url": data_uri}},
                                    ],
                                }
                            ],
                        }
                        audit(url, "playground.vision", 1, {"model": cand.upstream_model})
                        req_kwargs = {"headers": headers, "json": payload}
                        if isinstance(client, _REAL_HTTPX_CLIENT) and _is_real_httpx_client():
                            req_kwargs["timeout"] = remaining_timeout(cand_deadline, clock=self._clock, connect_cap=cand_connect)
                        body = read_bounded_json(
                            client,
                            "POST",
                            url,
                            limit=MAX_LLM_RESPONSE_BYTES,
                            deadline=cand_deadline,
                            clock=self._clock,
                            **req_kwargs,
                        )
                        content_raw = body.get("choices", [{}])[0].get("message", {}).get("content", "") if isinstance(body, dict) else ""
                        if not isinstance(content_raw, str):
                            content_raw = str(content_raw or "")
                        output_preview = content_raw[:1200]
                        prompt_tokens, completion_tokens, total_tokens = extract_usage_tokens(body)

                    elif capability == "EMBEDDING":
                        emb_path = cand.endpoint_paths.get("embeddingPath") or "/embeddings"
                        url = validate_outbound_url(
                            cand.base_url,
                            emb_path,
                            trusted_http_hosts=self._settings.trusted_http_hosts,
                            label="Playground",
                        )
                        headers = build_outbound_headers(cand.api_key, extra=cand.extra_headers or None)
                        texts = [prompt or "校园宿舍护眼台灯"]
                        if second_text:
                            texts.append(second_text)
                        payload = {"model": cand.upstream_model, "input": texts}
                        dims = int(cand.dimensions or 0)
                        if dims > 0:
                            payload["dimensions"] = dims
                        if cand.upstream_model.startswith("nvidia/"):
                            payload.update(input_type="query", truncate="END")
                        audit(url, "playground.embedding", len(texts), {"model": cand.upstream_model})
                        req_kwargs = {"headers": headers, "json": payload}
                        if isinstance(client, _REAL_HTTPX_CLIENT) and _is_real_httpx_client():
                            req_kwargs["timeout"] = remaining_timeout(cand_deadline, clock=self._clock, connect_cap=cand_connect)
                        body = read_bounded_json(
                            client,
                            "POST",
                            url,
                            limit=MAX_EMBED_RESPONSE_BYTES,
                            deadline=cand_deadline,
                            clock=self._clock,
                            **req_kwargs,
                        )
                        data = body.get("data") if isinstance(body, dict) else None
                        if not isinstance(data, list):
                            raise ValueError("向量嵌入响应格式无效")
                        vectors = extract_embedding_vectors(data, len(texts))
                        detected_dims = len(vectors[0])
                        if len(vectors) >= 2:
                            emb_similarity = round(_cosine_similarity(vectors[0], vectors[1]), 4)
                        prompt_tokens, completion_tokens, total_tokens = extract_usage_tokens(body)
                        output_preview = (
                            f"向量维度 {detected_dims}，余弦相似度 {emb_similarity:.4f}"
                            if emb_similarity is not None
                            else f"向量维度 {detected_dims}"
                        )

                    else:  # RERANKER
                        url = resolve_rerank_url(
                            cand.base_url,
                            cand.endpoint_paths,
                            cand.compat_options,
                            trusted_http_hosts=self._settings.trusted_http_hosts,
                            label="Playground",
                        )
                        headers = build_outbound_headers(cand.api_key, extra=cand.extra_headers or None)
                        eff_docs = documents if documents else list(_DEFAULT_PLAYGROUND_RERANK_DOCS)
                        eff_query = prompt or "无糖乌龙茶"
                        payload = build_rerank_payload(
                            cand.upstream_model,
                            eff_query,
                            eff_docs,
                            top_n=len(eff_docs),
                            compat_options=cand.compat_options,
                        )
                        audit(url, "playground.reranker", len(eff_docs), {"model": cand.upstream_model})
                        req_kwargs = {"headers": headers, "json": payload}
                        if isinstance(client, _REAL_HTTPX_CLIENT) and _is_real_httpx_client():
                            req_kwargs["timeout"] = remaining_timeout(cand_deadline, clock=self._clock, connect_cap=cand_connect)
                        body = read_bounded_json(
                            client,
                            "POST",
                            url,
                            limit=MAX_LLM_RESPONSE_BYTES,
                            deadline=cand_deadline,
                            clock=self._clock,
                            **req_kwargs,
                        )
                        raw_items = extract_rerank_results(body)
                        parsed_rr: list[dict[str, Any]] = []
                        for item in raw_items:
                            if not isinstance(item, Mapping):
                                continue
                            ridx = item.get("index")
                            rscore = item.get("relevance_score", item.get("score"))
                            if (
                                isinstance(ridx, bool)
                                or not isinstance(ridx, int)
                                or not (0 <= ridx < len(eff_docs))
                                or isinstance(rscore, bool)
                                or not isinstance(rscore, (int, float))
                                or not math.isfinite(rscore)
                            ):
                                continue
                            parsed_rr.append(
                                {"index": ridx, "score": round(float(rscore), 4), "text": eff_docs[ridx][:200]}
                            )
                        if not parsed_rr:
                            raise ValueError("远端重排未返回有效得分")
                        parsed_rr.sort(key=lambda r: (-r["score"], r["index"]))
                        rerank_results = parsed_rr
                        prompt_tokens, completion_tokens, total_tokens = extract_usage_tokens(body)
                        output_preview = f"已重排 {len(rerank_results)} 条候选文档"

                hop_total_ms = max(1, int(round((time.perf_counter() - hop_started) * 1000.0)))
                eff_ttft = hop_ttft_ms if hop_ttft_ms is not None else hop_total_ms
                overall_total_ms = max(1, int(round((time.perf_counter() - overall_started) * 1000.0)))
                tps = round(completion_tokens / (hop_total_ms / 1000.0), 1) if completion_tokens > 0 and hop_total_ms > 0 else None
                hops.append(
                    {
                        "attempt": attempt_idx,
                        "tierCode": tier_code,
                        "providerId": cand.provider_id,
                        "providerName": cand.provider_name,
                        "keyMask": cand.key_mask,
                        "model": cand.upstream_model,
                        "ok": True,
                        "httpStatus": 200,
                        "errorCategory": "",
                        "safeMessage": "调用成功",
                        "ttftMs": eff_ttft,
                        "totalMs": hop_total_ms,
                        "simulated": False,
                    }
                )
                return {
                    "ok": True,
                    "capability": capability,
                    "strategy": strategy,
                    "winningProviderId": cand.provider_id,
                    "winningProviderName": cand.provider_name,
                    "winningKeyMask": cand.key_mask,
                    "winningModel": cand.upstream_model,
                    "usedEnvFallback": bool(cand.is_env_fallback),
                    "ttftMs": eff_ttft,
                    "totalMs": overall_total_ms,
                    "tokensPerSec": tps,
                    "promptTokens": prompt_tokens,
                    "completionTokens": completion_tokens,
                    "totalTokens": total_tokens,
                    "outputPreview": output_preview[:1200],
                    "detectedDimensions": detected_dims,
                    "embeddingSimilarity": emb_similarity,
                    "rerankResults": rerank_results,
                    "errorCategory": "",
                    "safeMessage": "演练成功",
                    "hops": hops,
                }
            except Exception as exc:
                hop_total_ms = max(1, int(round((time.perf_counter() - hop_started) * 1000.0)))
                category = classify_provider_error(exc)
                http_status = _http_status_from_error(exc)
                safe_msg = _safe_probe_message(category, http_status, exc)
                last_cat = category
                last_msg = safe_msg
                hops.append(
                    {
                        "attempt": attempt_idx,
                        "tierCode": tier_code,
                        "providerId": cand.provider_id,
                        "providerName": cand.provider_name,
                        "keyMask": cand.key_mask,
                        "model": cand.upstream_model,
                        "ok": False,
                        "httpStatus": http_status,
                        "errorCategory": category,
                        "safeMessage": safe_msg,
                        "ttftMs": None,
                        "totalMs": hop_total_ms,
                        "simulated": False,
                    }
                )
                if category == ERROR_CLIENT:
                    break
                continue

        return _base_failure(last_cat, last_msg, hops)

    def execute_embed(
        self,
        plan: RoutePlan,
        unique_order: list[tuple[str, str | None, list[int]]],
        resolved: list[list[float] | None],
        *,
        input_type: str,
        real_http: bool,
        bounded_json_fn: Callable[..., Any],
        client_cls: Any,
        all_prepared: list[str] | None = None,
        had_cache_hits: bool = False,
    ) -> list[tuple[str, list[float]]]:
        """在多候选向量嵌入路由链上执行批量嵌入与故障转移；非主模型故障转移绝不污染主模型缓存或混用向量空间。"""
        if not plan.candidates:
            raise EmbeddingCircuitOpenError("远端向量嵌入候选池均处于冷却或熔断状态")
        max_attempts = max(1, plan.policy.max_attempts)
        selected = plan.candidates[:max_attempts]
        max_cand_read = max((max(1.0, float(c.read_timeout_ms) / 1000.0) for c in selected), default=25.0)
        deadline = tighten_deadline(self._clock() + max(25.0, max_cand_read), clock=self._clock)
        primary_model, primary_dims = self.primary_embedding_identity()
        if not primary_model:
            primary_model = selected[0].upstream_model
            primary_dims = selected[0].dimensions

        overall_started = time.perf_counter()
        hops_meta: list[tuple[str, int]] = []
        failed_cats: list[str] = []
        last_error: BaseException | None = None

        for idx, cand in enumerate(selected):
            remaining = deadline - self._clock()
            if remaining <= 0.02:
                last_error = httpx.ReadTimeout("embedding timeout")
                break
            try:
                is_probe, gen = self.acquire_candidate(
                    cand, lambda: EmbeddingCircuitOpenError("远端向量嵌入软熔断开启")
                )
            except EmbeddingCircuitOpenError as cb_err:
                last_error = cb_err
                continue

            recorded_outcome = False
            attempt_start = time.perf_counter()
            attempt_resolved: list[tuple[list[int], str | None, list[float]]] = []
            is_primary_model = (
                cand.upstream_model == primary_model
                and (cand.dimensions or 0) == (primary_dims or 0)
            )
            if not is_primary_model and had_cache_hits and all_prepared is not None:
                work_order: list[tuple[str, str | None, list[int]]] = []
                lookup: dict[str, int] = {}
                for orig_idx, text in enumerate(all_prepared):
                    pos = lookup.get(text)
                    if pos is None:
                        lookup[text] = len(work_order)
                        work_order.append((text, None, [orig_idx]))
                    else:
                        work_order[pos][2].append(orig_idx)
            else:
                work_order = unique_order

            prompt_tokens = 0
            total_tokens = 0
            try:
                cand_connect_sec = max(0.5, float(cand.connect_timeout_ms) / 1000.0)
                cand_read_sec = min(remaining, max(1.0, float(cand.read_timeout_ms) / 1000.0))
                cand_deadline = min(deadline, self._clock() + cand_read_sec)
                headers = build_outbound_headers(cand.api_key, extra=cand.extra_headers or None)
                emb_path = cand.endpoint_paths.get("embeddingPath") or "/embeddings"
                url = validate_outbound_url(
                    cand.base_url,
                    emb_path,
                    trusted_http_hosts=self._settings.trusted_http_hosts,
                    label="Embedding",
                )

                def _post_cand(client, payload: dict[str, Any]) -> list[dict[str, Any]]:
                    nonlocal prompt_tokens, total_tokens
                    assert_payload_size(payload, MAX_EMBED_REQUEST_BYTES, "向量嵌入请求")
                    eff_deadline = tighten_deadline(cand_deadline, clock=self._clock)
                    req_kwargs: dict[str, Any] = {"headers": headers, "json": payload}
                    if isinstance(client, _REAL_HTTPX_CLIENT) and _is_real_httpx_client(client_cls):
                        rem = max(0.05, eff_deadline - self._clock())
                        req_kwargs["timeout"] = httpx.Timeout(
                            connect=min(cand_connect_sec, rem),
                            read=rem,
                            write=rem,
                            pool=min(cand_connect_sec, rem),
                        )
                    body = bounded_json_fn(
                        client,
                        "POST",
                        url,
                        limit=MAX_EMBED_RESPONSE_BYTES,
                        deadline=eff_deadline,
                        clock=self._clock,
                        **req_kwargs,
                    )
                    data = body.get("data") if isinstance(body, dict) else None
                    if not isinstance(data, list):
                        raise ValueError("向量嵌入响应格式无效")
                    pt, _, tt = extract_usage_tokens(body)
                    prompt_tokens += pt
                    total_tokens += tt
                    return data

                with self.http_client_for(
                    cand,
                    read_timeout=cand_read_sec,
                    client_cls=client_cls,
                ) as client:
                    dims = int(cand.dimensions or 0)
                    for start in range(0, len(work_order), 32):
                        slice_items = work_order[start : start + 32]
                        batch = [item[0] for item in slice_items]

                        def _build_cand_payload(items: list[str]) -> dict[str, Any]:
                            body: dict[str, Any] = {"model": cand.upstream_model, "input": items}
                            if dims > 0:
                                body["dimensions"] = dims
                            if cand.upstream_model.startswith("nvidia/"):
                                body.update(input_type=input_type, truncate="END")
                            return body

                        body = _build_cand_payload(batch)
                        audit(cand.base_url, "embedding." + input_type, len(batch), body)
                        try:
                            data = _post_cand(client, body)
                            vectors = extract_embedding_vectors(data, len(batch))
                        except httpx.HTTPStatusError as error:
                            status = getattr(getattr(error, "response", None), "status_code", None)
                            if len(batch) <= 1 or status not in (413, 422, 500):
                                raise
                            vectors = []
                            for text in batch:
                                single_payload = _build_cand_payload([text])
                                audit(cand.base_url, "embedding." + input_type, 1, single_payload)
                                single_data = _post_cand(client, single_payload)
                                vectors.extend(extract_embedding_vectors(single_data, 1))
                        for (_, cache_key, orig_indices), vector in zip(slice_items, vectors):
                            attempt_resolved.append((orig_indices, cache_key, vector))

                elapsed_ms = (time.perf_counter() - attempt_start) * 1000.0
                self.record_success(
                    cand,
                    is_probe=is_probe,
                    generation=gen,
                    ttft_ms=elapsed_ms,
                    prompt_tokens=prompt_tokens,
                    total_tokens=total_tokens,
                )
                recorded_outcome = True
                hops_meta.append((cand.provider_name, 200))
                failover_occurred = len(hops_meta) > 1
                self.record_route_event(
                    capability=plan.capability,
                    strategy=plan.policy.strategy,
                    outcome="FAILOVER_OK" if failover_occurred else "OK",
                    failover_occurred=failover_occurred,
                    total_ms=(time.perf_counter() - overall_started) * 1000.0,
                    ttft_ms=elapsed_ms,
                    prompt_tokens=prompt_tokens,
                    completion_tokens=0,
                    winning_provider_name=cand.provider_name,
                    winning_key_mask=cand.key_mask,
                    winning_model=cand.upstream_model,
                    attempts_count=len(hops_meta),
                    hops=hops_meta,
                    failed_categories=failed_cats,
                )
                to_cache: list[tuple[str, list[float]]] = []
                for orig_indices, cache_key, vector in attempt_resolved:
                    for orig_idx in orig_indices:
                        resolved[orig_idx] = vector
                    if real_http and cache_key and is_primary_model:
                        to_cache.append((cache_key, vector))
                return to_cache
            except Exception as error:
                decision = self.record_failure(cand, error, is_probe=is_probe, generation=gen)
                recorded_outcome = True
                last_error = error
                hops_meta.append((cand.provider_name, decision.http_status))
                failed_cats.append(decision.category)
                has_more = (idx + 1) < len(selected) and (deadline - self._clock()) > 0.02
                if decision.should_failover and has_more:
                    self.record_failover(cand)
                    continue
                self.record_route_event(
                    capability=plan.capability,
                    strategy=plan.policy.strategy,
                    outcome="FAILED",
                    failover_occurred=len(hops_meta) > 1,
                    total_ms=(time.perf_counter() - overall_started) * 1000.0,
                    ttft_ms=None,
                    error_category=decision.category,
                    attempts_count=len(hops_meta),
                    hops=hops_meta,
                    failed_categories=failed_cats,
                )
                if isinstance(error, httpx.HTTPError):
                    raise sanitized_http_error(error, "embedding") from None
                if isinstance(error, json.JSONDecodeError):
                    raise ValueError("向量嵌入响应不是合法 JSON") from None
                raise
            finally:
                if not recorded_outcome:
                    self.release_candidate_probe(cand, is_probe=is_probe, generation=gen)

        self.record_route_event(
            capability=plan.capability,
            strategy=plan.policy.strategy,
            outcome="FAILED",
            failover_occurred=len(hops_meta) > 1,
            total_ms=(time.perf_counter() - overall_started) * 1000.0,
            ttft_ms=None,
            error_category=failed_cats[-1] if failed_cats else ERROR_TRANSIENT,
            attempts_count=max(1, len(hops_meta)),
            hops=hops_meta,
            failed_categories=failed_cats,
        )
        if isinstance(last_error, httpx.HTTPError):
            raise sanitized_http_error(last_error, "embedding") from None
        if last_error is not None:
            raise last_error
        raise EmbeddingCircuitOpenError("远端向量嵌入软熔断开启")

    def execute_complete(
        self,
        plan: RoutePlan,
        system: str,
        payload: dict[str, Any],
        *,
        timeout_seconds: float | None,
        max_completion_tokens: int | None,
        bounded_json_fn: Callable[..., Any],
        parse_json_fn: Callable[[str], dict[str, Any]],
        client_cls: Any,
    ) -> dict[str, Any]:
        """在多候选聊天补全路由链上执行非流式调用与故障转移。"""
        if not plan.candidates:
            raise LlmCircuitOpenError("远端模型候选池均处于冷却或熔断状态")
        s = self._settings
        clean_payload = minimized(payload)
        max_attempts = max(1, plan.policy.max_attempts)
        selected = plan.candidates[:max_attempts]
        max_cand_read = max((max(1.0, float(c.read_timeout_ms) / 1000.0) for c in selected), default=float(s.llm_timeout_seconds))
        if timeout_seconds is None:
            eff_timeout = max(float(s.llm_timeout_seconds), max_cand_read)
        else:
            eff_timeout = max(0.05, float(timeout_seconds))
        deadline = tighten_deadline(self._clock() + max(0.05, eff_timeout), clock=self._clock)
        overall_started = time.perf_counter()
        hops_meta: list[tuple[str, int]] = []
        failed_cats: list[str] = []
        last_error: BaseException | None = None

        for idx, cand in enumerate(selected):
            remaining = deadline - self._clock()
            if remaining <= 0.02:
                last_error = httpx.ReadTimeout("timeout")
                break
            try:
                is_probe, gen = self.acquire_candidate(
                    cand, lambda: LlmCircuitOpenError("远端模型软熔断开启")
                )
            except LlmCircuitOpenError as cb_err:
                last_error = cb_err
                continue

            recorded_outcome = False
            attempt_start = time.perf_counter()
            try:
                data = build_chat_request_payload(
                    cand.upstream_model,
                    system,
                    clean_payload,
                    stream=False,
                    max_completion_tokens=max_completion_tokens,
                    token_param=cand.compat_options.get("tokenParam", "AUTO"),
                    supports_json_mode=bool(cand.compat_options.get("supportsJsonMode", True)),
                )
                headers = build_outbound_headers(cand.api_key, extra=cand.extra_headers or None)
                chat_path = cand.endpoint_paths.get("chatPath") or "/chat/completions"
                url = validate_outbound_url(
                    cand.base_url,
                    chat_path,
                    trusted_http_hosts=s.trusted_http_hosts,
                    label="LLM",
                )
                audit(cand.base_url, "completion", len(clean_payload.get("authorizedEvidence", [])), clean_payload)
                cand_connect_sec = max(0.5, float(cand.connect_timeout_ms) / 1000.0)
                cand_read_sec = min(remaining, max(0.5, float(cand.read_timeout_ms) / 1000.0))
                cand_deadline = min(deadline, self._clock() + cand_read_sec)
                with self.http_client_for(cand, read_timeout=cand_read_sec, client_cls=client_cls) as client:
                    req_kwargs: dict[str, Any] = {"headers": headers, "json": data}
                    if isinstance(client, _REAL_HTTPX_CLIENT) and _is_real_httpx_client(client_cls):
                        rem = max(0.05, cand_deadline - self._clock())
                        req_kwargs["timeout"] = httpx.Timeout(
                            connect=min(cand_connect_sec, rem),
                            read=rem,
                            write=rem,
                            pool=min(cand_connect_sec, rem),
                        )
                    result = bounded_json_fn(
                        client,
                        "POST",
                        url,
                        limit=MAX_LLM_RESPONSE_BYTES,
                        deadline=cand_deadline,
                        clock=self._clock,
                        **req_kwargs,
                    )
                try:
                    content = result["choices"][0]["message"]["content"]
                except (KeyError, IndexError, TypeError):
                    raise ValueError("模型输出无效或超限") from None
                if not isinstance(content, str) or len(content) > MAX_STREAM_CONTENT_BYTES:
                    raise ValueError("模型输出无效或超限")
                parsed = parse_json_fn(content)
                pt, ct, tt = extract_usage_tokens(result)
                elapsed_ms = (time.perf_counter() - attempt_start) * 1000.0
                self.record_success(
                    cand,
                    is_probe=is_probe,
                    generation=gen,
                    ttft_ms=elapsed_ms,
                    prompt_tokens=pt,
                    completion_tokens=ct,
                    total_tokens=tt,
                )
                recorded_outcome = True
                hops_meta.append((cand.provider_name, 200))
                failover_occurred = len(hops_meta) > 1
                self.record_route_event(
                    capability=plan.capability,
                    strategy=plan.policy.strategy,
                    outcome="FAILOVER_OK" if failover_occurred else "OK",
                    failover_occurred=failover_occurred,
                    total_ms=(time.perf_counter() - overall_started) * 1000.0,
                    ttft_ms=elapsed_ms,
                    prompt_tokens=pt,
                    completion_tokens=ct,
                    winning_provider_name=cand.provider_name,
                    winning_key_mask=cand.key_mask,
                    winning_model=cand.upstream_model,
                    attempts_count=len(hops_meta),
                    hops=hops_meta,
                    failed_categories=failed_cats,
                )
                return parsed
            except Exception as error:
                decision = self.record_failure(cand, error, is_probe=is_probe, generation=gen)
                recorded_outcome = True
                last_error = error
                hops_meta.append((cand.provider_name, decision.http_status))
                failed_cats.append(decision.category)
                has_more = (idx + 1) < len(selected) and (deadline - self._clock()) > 0.02
                if decision.should_failover and has_more:
                    self.record_failover(cand)
                    continue
                self.record_route_event(
                    capability=plan.capability,
                    strategy=plan.policy.strategy,
                    outcome="FAILED",
                    failover_occurred=len(hops_meta) > 1,
                    total_ms=(time.perf_counter() - overall_started) * 1000.0,
                    ttft_ms=None,
                    error_category=decision.category,
                    attempts_count=len(hops_meta),
                    hops=hops_meta,
                    failed_categories=failed_cats,
                )
                if isinstance(error, httpx.HTTPError):
                    raise sanitized_http_error(error, "llm") from None
                if isinstance(error, json.JSONDecodeError):
                    raise ValueError("模型输出不是合法 JSON") from None
                raise
            finally:
                if not recorded_outcome:
                    self.release_candidate_probe(cand, is_probe=is_probe, generation=gen)

        self.record_route_event(
            capability=plan.capability,
            strategy=plan.policy.strategy,
            outcome="FAILED",
            failover_occurred=len(hops_meta) > 1,
            total_ms=(time.perf_counter() - overall_started) * 1000.0,
            ttft_ms=None,
            error_category=failed_cats[-1] if failed_cats else ERROR_TRANSIENT,
            attempts_count=max(1, len(hops_meta)),
            hops=hops_meta,
            failed_categories=failed_cats,
        )
        if isinstance(last_error, httpx.HTTPError):
            raise sanitized_http_error(last_error, "llm") from None
        if last_error is not None:
            raise last_error
        raise LlmCircuitOpenError("远端模型软熔断开启")

    def execute_stream_complete(
        self,
        plan: RoutePlan,
        system: str,
        payload: dict[str, Any],
        *,
        json_mode: bool,
        client_cls: Any,
        iter_stream_fn: Callable[..., Any] | None = None,
    ):
        """流式首包前透明故障转移；一旦向调用方产出首个非空内容分片，绝不中途切换供应商。"""
        if not plan.candidates:
            raise LlmCircuitOpenError("远端模型候选池均处于冷却或熔断状态")
        s = self._settings
        clean_payload = minimized(payload)
        max_attempts = max(1, plan.policy.max_attempts)
        selected = plan.candidates[:max_attempts]
        max_cand_read = max((max(1.0, float(c.read_timeout_ms) / 1000.0) for c in selected), default=float(s.llm_timeout_seconds))
        deadline = tighten_deadline(self._clock() + max(0.05, float(s.llm_timeout_seconds), max_cand_read), clock=self._clock)
        first_token_timeout_s = max(0.5, float(plan.policy.first_token_timeout_ms) / 1000.0)
        stream_iter_impl = iter_openai_chat_stream if iter_stream_fn is None else iter_stream_fn
        overall_started = time.perf_counter()
        hops_meta: list[tuple[str, int]] = []
        failed_cats: list[str] = []
        last_error: BaseException | None = None
        yielded_any = False

        for idx, cand in enumerate(selected):
            remaining = deadline - self._clock()
            if remaining <= 0.02:
                last_error = httpx.ReadTimeout("stream timeout")
                break
            try:
                is_probe, gen = self.acquire_candidate(
                    cand, lambda: LlmCircuitOpenError("远端模型软熔断开启")
                )
            except LlmCircuitOpenError as cb_err:
                last_error = cb_err
                continue

            recorded_outcome = False
            attempt_start = time.perf_counter()
            ttft_ms: float | None = None
            cand_connect_sec = max(0.5, float(cand.connect_timeout_ms) / 1000.0)
            cand_read_sec = min(remaining, max(0.5, float(cand.read_timeout_ms) / 1000.0))
            cand_deadline = min(deadline, self._clock() + cand_read_sec)
            first_token_deadline = min(cand_deadline, self._clock() + first_token_timeout_s)
            usage_sink: dict[str, Any] = {}
            ft_timer: threading.Timer | None = None
            ft_fired: threading.Event | None = None
            first_activity_seen = False

            try:
                data = build_chat_request_payload(
                    cand.upstream_model,
                    system,
                    clean_payload,
                    stream=True,
                    json_mode=json_mode,
                    token_param=cand.compat_options.get("tokenParam", "AUTO"),
                    supports_json_mode=bool(cand.compat_options.get("supportsJsonMode", True)),
                    supports_stream_usage=bool(cand.compat_options.get("supportsStreamUsage", True)),
                )
                headers = build_outbound_headers(
                    cand.api_key,
                    extra=merge_outbound_headers(cand.extra_headers, stream=True),
                )
                chat_path = cand.endpoint_paths.get("chatPath") or "/chat/completions"
                url = validate_outbound_url(
                    cand.base_url,
                    chat_path,
                    trusted_http_hosts=s.trusted_http_hosts,
                    label="LLM",
                )
                audit(cand.base_url, "completion.stream", len(clean_payload.get("authorizedEvidence", [])), clean_payload)
                first_token_rem = max(0.05, first_token_deadline - self._clock())
                init_read = min(first_token_rem, cand_read_sec)
                with self.http_client_for(cand, read_timeout=init_read, client_cls=client_cls) as client:
                    req_kwargs: dict[str, Any] = {"headers": headers, "json": data}
                    if isinstance(client, _REAL_HTTPX_CLIENT) and _is_real_httpx_client(client_cls):
                        req_kwargs["timeout"] = httpx.Timeout(
                            connect=min(cand_connect_sec, init_read),
                            read=init_read,
                            write=cand_read_sec,
                            pool=min(cand_connect_sec, init_read),
                        )
                    with client.stream("POST", url, **req_kwargs) as response:
                        response.raise_for_status()
                        validate_stream_response_headers(response, max_response_bytes=MAX_STREAM_RESPONSE_BYTES)
                        resp_headers = getattr(response, "headers", None)
                        ctype = (resp_headers.get("content-type", "") if resp_headers is not None else "").lower()
                        if "text/html" in ctype:
                            raise ValueError("上游返回非 JSON/SSE 的 HTML 页面")
                        if self._clock is time.monotonic:
                            ft_timer, ft_fired = arm_deadline_watchdog(response, first_token_deadline, clock=self._clock)

                        def _on_first_activity() -> None:
                            nonlocal first_activity_seen, ttft_ms
                            if first_activity_seen:
                                return
                            first_activity_seen = True
                            if ft_timer is not None:
                                ft_timer.cancel()
                            if ttft_ms is None:
                                ttft_ms = (time.perf_counter() - attempt_start) * 1000.0
                            tighten_response_read_timeout(response, cand_deadline, clock=self._clock)

                        iter_kwargs: dict[str, Any] = {
                            "deadline": cand_deadline,
                            "clock": self._clock,
                            "timeout_error": lambda: sanitized_http_error(httpx.ReadTimeout("stream timeout"), "llm"),
                        }
                        if stream_iter_impl is iter_openai_chat_stream:
                            iter_kwargs["usage_sink"] = usage_sink
                            iter_kwargs["on_first_activity"] = _on_first_activity

                        try:
                            for chunk in stream_iter_impl(response, **iter_kwargs):
                                if not yielded_any:
                                    if not first_activity_seen and self._clock() > first_token_deadline:
                                        raise httpx.ReadTimeout("first token timeout")
                                    if chunk:
                                        _on_first_activity()
                                        yielded_any = True
                                        yield chunk
                                else:
                                    yield chunk
                        except BaseException:
                            if ft_fired is not None and ft_fired.is_set() and not first_activity_seen:
                                raise httpx.ReadTimeout("first token timeout") from None
                            raise
                        finally:
                            if ft_timer is not None:
                                ft_timer.cancel()
                final_ttft = ttft_ms if ttft_ms is not None else ((time.perf_counter() - attempt_start) * 1000.0)
                pt, ct, tt = extract_usage_tokens(usage_sink)
                self.record_success(
                    cand,
                    is_probe=is_probe,
                    generation=gen,
                    ttft_ms=final_ttft,
                    prompt_tokens=pt,
                    completion_tokens=ct,
                    total_tokens=tt,
                )
                recorded_outcome = True
                hops_meta.append((cand.provider_name, 200))
                failover_occurred = len(hops_meta) > 1
                self.record_route_event(
                    capability=plan.capability,
                    strategy=plan.policy.strategy,
                    outcome="FAILOVER_OK" if failover_occurred else "OK",
                    failover_occurred=failover_occurred,
                    total_ms=(time.perf_counter() - overall_started) * 1000.0,
                    ttft_ms=final_ttft,
                    prompt_tokens=pt,
                    completion_tokens=ct,
                    winning_provider_name=cand.provider_name,
                    winning_key_mask=cand.key_mask,
                    winning_model=cand.upstream_model,
                    attempts_count=len(hops_meta),
                    hops=hops_meta,
                    failed_categories=failed_cats,
                )
                return
            except Exception as error:
                decision = self.record_failure(cand, error, is_probe=is_probe, generation=gen)
                recorded_outcome = True
                last_error = error
                hops_meta.append((cand.provider_name, decision.http_status))
                failed_cats.append(decision.category)
                # 关键不变量：一旦已输出首个内容增量，严禁中途切换至其他供应商，仍记录失败与遥测事件。
                if yielded_any:
                    self.record_route_event(
                        capability=plan.capability,
                        strategy=plan.policy.strategy,
                        outcome="FAILED",
                        failover_occurred=len(hops_meta) > 1,
                        total_ms=(time.perf_counter() - overall_started) * 1000.0,
                        ttft_ms=ttft_ms,
                        error_category=decision.category,
                        attempts_count=len(hops_meta),
                        hops=hops_meta,
                        failed_categories=failed_cats,
                    )
                    if isinstance(error, httpx.HTTPError):
                        raise sanitized_http_error(error, "llm") from None
                    raise
                has_more = (idx + 1) < len(selected) and (deadline - self._clock()) > 0.02
                if decision.should_failover and has_more:
                    self.record_failover(cand)
                    continue
                self.record_route_event(
                    capability=plan.capability,
                    strategy=plan.policy.strategy,
                    outcome="FAILED",
                    failover_occurred=len(hops_meta) > 1,
                    total_ms=(time.perf_counter() - overall_started) * 1000.0,
                    ttft_ms=ttft_ms,
                    error_category=decision.category,
                    attempts_count=len(hops_meta),
                    hops=hops_meta,
                    failed_categories=failed_cats,
                )
                if isinstance(error, httpx.HTTPError):
                    raise sanitized_http_error(error, "llm") from None
                raise
            finally:
                if ft_timer is not None:
                    ft_timer.cancel()
                if not recorded_outcome:
                    self.release_candidate_probe(cand, is_probe=is_probe, generation=gen)

        self.record_route_event(
            capability=plan.capability,
            strategy=plan.policy.strategy,
            outcome="FAILED",
            failover_occurred=len(hops_meta) > 1,
            total_ms=(time.perf_counter() - overall_started) * 1000.0,
            ttft_ms=None,
            error_category=failed_cats[-1] if failed_cats else ERROR_TRANSIENT,
            attempts_count=max(1, len(hops_meta)),
            hops=hops_meta,
            failed_categories=failed_cats,
        )
        if isinstance(last_error, httpx.HTTPError):
            raise sanitized_http_error(last_error, "llm") from None
        if last_error is not None:
            raise last_error
        raise LlmCircuitOpenError("远端模型软熔断开启")
