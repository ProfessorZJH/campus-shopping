"""模型与向量服务的底层 HTTP 传输韧性原语。

职责边界：
1. 线程安全、代际隔离的端点熔断器（CLOSED -> OPEN -> HALF_OPEN -> CLOSED）。
2. 严格截止时间预算控制与指数退避重试策略（绝不睡过剩余截止时间）。
3. 出站 URL/SSRF 卫生校验与防 CRLF 注入的 W3C traceparent 请求头构造。
4. 有界响应字节/JSON 读取与凭据/正文/URL 令牌脱敏。
"""
from __future__ import annotations

from contextlib import contextmanager
from dataclasses import dataclass
import inspect
from ipaddress import IPv4Address, IPv6Address, ip_address
import json
import math
import re
import socket
import threading
import time
from typing import Any, Callable, Iterable, Mapping, TypeVar
from urllib.parse import urlsplit

import httpx

from .config import validate_service_url
from .observability import (
    span_id as obs_span_id,
    trace_flags as obs_trace_flags,
    trace_id as obs_trace_id,
)


from contextvars import ContextVar

request_deadline_mono: ContextVar[float | None] = ContextVar("campus_ai_request_deadline_mono", default=None)


class DeadlineExceededError(httpx.ReadTimeout):
    """总截止时间耗尽异常（httpx.ReadTimeout 子类，确保调用方强关底层连接并立即中止）。"""


class EmbeddingCircuitOpenError(httpx.HTTPError):
    """远端向量嵌入软熔断开启，供检索层立即降级为 BM25。"""


class LlmCircuitOpenError(httpx.HTTPError):
    """远端聊天模型软熔断开启，防止下游持续故障拖垮工作线程。"""


def tighten_deadline(deadline: float, *, clock: Callable[[], float] | None = None) -> float:
    """结合上游透传的 X-Deadline-Ms 预算收紧本地截止时间（只收紧不放宽）。"""
    eff_clock = clock or time.monotonic
    if eff_clock is not time.monotonic:
        return deadline
    req_deadline = request_deadline_mono.get()
    return min(deadline, req_deadline) if req_deadline is not None else deadline


def _extract_response_socket(response: Any) -> socket.socket | None:
    """提取 httpx/httpcore 同步响应底层原始 socket，用于收紧内核读超时及跨线程强制中断阻塞 recv。"""
    ext = getattr(response, "extensions", None)
    if isinstance(ext, dict):
        network_stream = ext.get("network_stream")
        if network_stream is not None:
            get_extra = getattr(network_stream, "get_extra_info", None)
            if callable(get_extra):
                try:
                    sock = get_extra("socket")
                    if isinstance(sock, socket.socket):
                        return sock
                except Exception:
                    pass
            raw_sock = getattr(network_stream, "_sock", None)
            if isinstance(raw_sock, socket.socket):
                return raw_sock
    return None


def tighten_response_read_timeout(
    response: Any,
    deadline: float | None,
    *,
    clock: Callable[[], float] | None = None,
) -> float | None:
    """按剩余总截止时间动态收紧响应底层 socket 与 httpcore 每次读超时，防止响应头耗时耗尽预算后正文仍按旧超时阻塞。"""
    if deadline is None or (clock is not None and clock is not time.monotonic):
        return None
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        return remaining
    eff = max(0.001, remaining)
    req_ext = getattr(getattr(response, "request", None), "extensions", None)
    if isinstance(req_ext, dict):
        timeout_cfg = req_ext.get("timeout")
        if isinstance(timeout_cfg, dict):
            timeout_cfg["read"] = eff
    sock = _extract_response_socket(response)
    if sock is not None:
        try:
            sock.settimeout(eff)
        except Exception:
            pass
    return remaining


def abort_response_stream(response: Any) -> None:
    """强中断底层活跃 socket 读操作并关闭响应流，确保截止时间到期时立即唤醒阻塞线程。"""
    sock = _extract_response_socket(response)
    if sock is not None:
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except Exception:
            pass
        try:
            sock.close()
        except Exception:
            pass
    close_fn = getattr(response, "close", None)
    if callable(close_fn):
        try:
            close_fn()
        except Exception:
            pass


_close_response_quietly = abort_response_stream


def arm_deadline_watchdog(
    response: Any,
    deadline: float | None,
    *,
    clock: Callable[[], float] | None,
) -> tuple[threading.Timer | None, threading.Event]:
    fired = threading.Event()
    if deadline is None or (clock is not None and clock is not time.monotonic):
        return None, fired
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        fired.set()
        abort_response_stream(response)
        return None, fired

    def _on_deadline() -> None:
        fired.set()
        abort_response_stream(response)

    timer = threading.Timer(remaining, _on_deadline)
    timer.daemon = True
    timer.start()
    return timer, fired


_arm_deadline_watchdog = arm_deadline_watchdog


RETRYABLE_HTTP_STATUSES = frozenset({502, 503, 504})
MAX_EMBED_REQUEST_BYTES = 1 * 1024 * 1024
MAX_LLM_REQUEST_BYTES = 512 * 1024
MAX_LLM_RESPONSE_BYTES = 262_144
MAX_EMBED_RESPONSE_BYTES = 8_388_608

_W3C_TRACEPARENT_RE = re.compile(r"^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$")
_HEADER_NAME_RE = re.compile(r"^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$")
_CONTENT_LENGTH_RE = re.compile(r"^[0-9]+$")
_REAL_HTTPX_CLIENT = httpx.Client
_SHARED_SSL_CONTEXT_LOCK = threading.Lock()
_SHARED_SSL_CONTEXT: Any = None


def shared_ssl_context() -> Any:
    """进程级复用默认只读 TLS 根证书上下文，避免冷创建 httpx.Client 时重复从磁盘解析 CA 包挤占请求截止预算。"""
    global _SHARED_SSL_CONTEXT
    if _SHARED_SSL_CONTEXT is None:
        with _SHARED_SSL_CONTEXT_LOCK:
            if _SHARED_SSL_CONTEXT is None:
                _SHARED_SSL_CONTEXT = httpx.create_ssl_context(trust_env=False)
    return _SHARED_SSL_CONTEXT

# 凭据与 URL 令牌脱敏模式（不回显 API Key、Bearer/Basic/Token、X-Service-Key、内嵌口令或查询参数密钥）。
_AUTH_BEARER_HEADER_RE = re.compile(
    r"""(["']?authorization["']?\s*[:=]\s*["']?(?:(?:Bearer|Basic|Token)\s+)?)[^\s,;'"}\]]+""",
    re.IGNORECASE,
)
_BEARER_TOKEN_RE = re.compile(r"\b(Bearer\s+)[A-Za-z0-9._~+/=-]{4,}", re.IGNORECASE)
_API_KEY_TOKEN_RE = re.compile(r"\b(?:sk|rk|pk|nvapi)-[A-Za-z0-9_-]{6,}(?![A-Za-z0-9_-])")
_QUERY_SECRET_RE = re.compile(
    r"([?&](?:api[_-]?key|x-api-key|x-service-key|service[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|token|key|secret|password|passwd|auth|sig|signature)=)[^&#\s'\"]+",
    re.IGNORECASE,
)
_URL_USERINFO_RE = re.compile(r"([a-zA-Z][a-zA-Z0-9+.-]*://)([^/\s@?#]+)@")
_KV_SECRET_RE = re.compile(
    r"""(["']?(?:x-service-key|x-api-key|service[_-]?key|api[_-]?key|secret[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|milvus[_-]?token|password|passwd)["']?\s*[:=]\s*["']?)[^\s"',;}{&#\]]+""",
    re.IGNORECASE,
)

_BLOCKED_METADATA_HOSTS = frozenset(
    {
        "metadata",
        "metadata.goog",
        "metadata.google.internal",
        "instance-data",
        "instance-data.ec2.internal",
    }
)
_BLOCKED_METADATA_IPS = frozenset(
    {
        ip_address("169.254.169.254"),
        ip_address("100.100.100.200"),
        ip_address("192.0.0.192"),
        ip_address("fd00:ec2::254"),
    }
)
_ALLOWED_LOOPBACK_IPS = frozenset({IPv4Address("127.0.0.1"), IPv6Address("::1")})
_OBFUSCATED_IP_LABEL_RE = re.compile(r"^(?:0x[0-9a-f]+|0[0-7]+|[0-9]+)$", re.IGNORECASE)


def has_control_chars(value: str) -> bool:
    """检查字符串是否包含 CR/LF/NUL 或其它 ASCII 控制字符。"""
    return any(ord(ch) < 32 or ord(ch) == 127 for ch in value)


def sanitize_traceparent(raw: str | None) -> str | None:
    """严格校验 W3C traceparent，拒绝任何 CRLF、控制字符、非 ASCII 或全零标识。"""
    if not isinstance(raw, str) or not raw:
        return None
    if any(ord(ch) < 32 or ord(ch) >= 127 for ch in raw):
        return None
    candidate = raw.strip(" \t")
    match = _W3C_TRACEPARENT_RE.fullmatch(candidate)
    if not match:
        return None
    tid, sid, flags = match.groups()
    if all(ch == "0" for ch in tid) or all(ch == "0" for ch in sid):
        return None
    return f"00-{tid}-{sid}-{flags}"


def current_traceparent(explicit: str | None = None) -> str | None:
    """解析待透传的 W3C traceparent；显式传入非法值时严格丢弃，绝不注入原始头。"""
    if explicit is not None:
        return sanitize_traceparent(explicit)
    tid = obs_trace_id.get()
    sid = obs_span_id.get()
    flags = obs_trace_flags.get() or "01"
    if not tid or not sid:
        return None
    return sanitize_traceparent(f"00-{tid}-{sid}-{flags}")


FORBIDDEN_OUTBOUND_HEADERS = frozenset(
    {
        "authorization",
        "host",
        "cookie",
        "set-cookie",
        "content-length",
        "transfer-encoding",
        "connection",
        "traceparent",
        "tracestate",
        "x-forwarded-for",
        "x-real-ip",
        "proxy-authorization",
    }
)
_EXTRA_HEADER_NAME_RE = re.compile(r"^[A-Za-z0-9-]+$")
_REASONING_TOKEN_PARAM_RE = re.compile(r"^(?:openai/)?(?:o1|o3|o4|gpt-5)(?:[-_.]|$)", re.IGNORECASE)


def build_outbound_headers(
    auth_token: str,
    *,
    traceparent: str | None = None,
    extra: Mapping[str, str] | None = None,
) -> dict[str, str]:
    """构造带鉴权与安全 W3C traceparent 透传的外发请求头，阻断 CRLF 注入且不回显凭据。"""
    if (
        not isinstance(auth_token, str)
        or not auth_token
        or auth_token.strip() != auth_token
        or not auth_token.isascii()
        or has_control_chars(auth_token)
    ):
        raise ValueError("上游访问凭据格式无效")
    headers: dict[str, str] = {"Authorization": "Bearer " + auth_token}
    if extra:
        for key, value in extra.items():
            if (
                not isinstance(key, str)
                or not key
                or len(key) > 64
                or not _HEADER_NAME_RE.fullmatch(key)
                or key.lower() in FORBIDDEN_OUTBOUND_HEADERS
            ):
                raise ValueError("外发请求头名称无效")
            if not isinstance(value, str) or len(value) > 256 or not value.isascii() or has_control_chars(value):
                raise ValueError("外发请求头内容无效")
            headers[key] = value
    clean_tp = current_traceparent(traceparent)
    if clean_tp:
        headers["traceparent"] = clean_tp
    return headers


def _is_obfuscated_ip_hostname(host: str) -> bool:
    """拦截十进制、十六进制或前导零八进制 IP 混淆主机名，防止绕过字面量 IP 校验。"""
    if host.isdigit():
        return True
    labels = host.split(".")
    return 1 <= len(labels) <= 4 and all(_OBFUSCATED_IP_LABEL_RE.fullmatch(label) for label in labels)


def _validate_ssrf_host(
    host: str,
    *,
    trusted_http_hosts: tuple[str, ...],
    allow_loopback: bool,
    label: str,
) -> None:
    if not host or "%" in host:
        raise ValueError(f"{label} 连接地址主机非法")
    host_lower = host.rstrip(".").lower()
    if not host_lower:
        raise ValueError(f"{label} 连接地址主机非法")
    if (
        host_lower in _BLOCKED_METADATA_HOSTS
        or host_lower.endswith(".metadata.google.internal")
        or host_lower.endswith(".metadata.goog")
    ):
        raise ValueError(f"{label} 连接地址不允许访问云元数据主机")
    trusted_set = {item.strip().rstrip(".").lower() for item in trusted_http_hosts if isinstance(item, str) and item.strip()}
    try:
        ip = ip_address(host_lower)
    except ValueError:
        if host_lower == "localhost":
            if not allow_loopback:
                raise ValueError(f"{label} 连接地址不允许访问回环主机")
            return
        if host_lower.endswith(".localhost") or _is_obfuscated_ip_hostname(host_lower):
            raise ValueError(f"{label} 连接地址主机存在 SSRF 风险")
        return

    if (
        ip in _BLOCKED_METADATA_IPS
        or ip.is_link_local
        or ip.is_unspecified
        or ip.is_multicast
        or getattr(ip, "ipv4_mapped", None) is not None
        or getattr(ip, "sixtofour", None) is not None
        or getattr(ip, "teredo", None) is not None
    ):
        raise ValueError(f"{label} 连接地址不允许访问链路本地、元数据或映射 IP")
    if ip.is_loopback:
        if allow_loopback and ip in _ALLOWED_LOOPBACK_IPS:
            return
        raise ValueError(f"{label} 连接地址不允许访问回环地址")
    if ip.is_reserved:
        raise ValueError(f"{label} 连接地址不允许访问保留网段 IP")
    if (ip.is_private or not ip.is_global) and host_lower not in trusted_set:
        raise ValueError(f"{label} 连接地址不允许访问未授信内网 IP")


def validate_outbound_url(
    base_url: str,
    path: str = "",
    *,
    trusted_http_hosts: tuple[str, ...] = (),
    allow_loopback: bool = True,
    label: str = "上游服务",
) -> str:
    """校验出站基础地址与相对路径，防止 SSRF、权威部走私、路径穿越或控制字符注入。"""
    if not isinstance(base_url, str) or not base_url.strip():
        raise ValueError(f"{label} 连接地址无效")
    normalized_base = base_url.rstrip("/")
    validate_service_url(normalized_base, label, trusted_http_hosts)
    base_parts = urlsplit(normalized_base)
    _validate_ssrf_host(
        base_parts.hostname or "",
        trusted_http_hosts=trusted_http_hosts,
        allow_loopback=allow_loopback,
        label=label,
    )
    if path:
        if (
            not isinstance(path, str)
            or not path.isascii()
            or has_control_chars(path)
            or any(ch.isspace() for ch in path)
            or any(bad in path for bad in ("?", "#", "\\", "@", "://"))
        ):
            raise ValueError(f"{label} 请求路径无效")
        segments = [seg for seg in path.split("/") if seg]
        if any(seg in (".", "..") for seg in segments):
            raise ValueError(f"{label} 请求路径不允许目录穿越")
        joined = normalized_base + "/" + path.lstrip("/")
    else:
        joined = normalized_base
    validate_service_url(joined, label, trusted_http_hosts)
    joined_parts = urlsplit(joined)
    if (
        joined_parts.scheme != base_parts.scheme
        or joined_parts.hostname != base_parts.hostname
        or joined_parts.port != base_parts.port
    ):
        raise ValueError(f"{label} 连接地址校验不一致")
    return joined


def assert_payload_size(payload: Any, max_bytes: int, label: str = "上游请求体") -> int:
    """严格校验外发 JSON 载荷字节数，防止超大请求放大下游/内存压力。"""
    size = len(json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8"))
    if size > max_bytes:
        raise ValueError(f"{label}超过容量限制")
    return size


def validate_stream_response_headers(response: Any, *, max_response_bytes: int) -> None:
    """校验下游响应压缩编码与 Content-Length 上限，防止解压炸弹或超长正文分配。"""
    resp_headers = getattr(response, "headers", None)
    if resp_headers is None:
        return
    encoding = resp_headers.get("content-encoding", "identity").strip().lower()
    if encoding not in ("", "identity"):
        raise ValueError("供应商响应编码不受支持")
    length = resp_headers.get("content-length")
    if length is not None and (
        not _CONTENT_LENGTH_RE.fullmatch(length.strip())
        or int(length.strip()) > max_response_bytes
    ):
        raise ValueError("供应商响应超过容量限制")


def read_bounded_response_bytes(
    response: Any,
    *,
    max_bytes: int,
    deadline: float | None = None,
    clock: Callable[[], float] | None = None,
    timeout_error: Callable[[], BaseException] | None = None,
    chunk_size: int = 65_536,
) -> bytes:
    """按有界分块读取响应字节流，超限或总截止时间耗尽时强关连接并立即中止。"""
    if max_bytes <= 0:
        raise ValueError("响应容量上限必须为正整数")
    validate_stream_response_headers(response, max_response_bytes=max_bytes)
    eff_clock = clock or time.monotonic

    def _raise_deadline() -> None:
        _close_response_quietly(response)
        if timeout_error is not None:
            raise timeout_error() from None
        raise DeadlineExceededError("上游响应读取超时") from None

    use_wall_clock = clock is None or clock is time.monotonic
    if deadline is not None and use_wall_clock and eff_clock() >= deadline:
        _raise_deadline()
    tighten_response_read_timeout(response, deadline, clock=clock)
    data = bytearray()
    timer, watchdog_fired = arm_deadline_watchdog(response, deadline, clock=clock)
    try:
        for part in response.iter_bytes(chunk_size=chunk_size):
            if deadline is not None and eff_clock() >= deadline:
                _raise_deadline()
            if not part:
                tighten_response_read_timeout(response, deadline, clock=clock)
                continue
            if len(part) > max_bytes - len(data):
                abort_response_stream(response)
                raise ValueError("供应商响应超过容量限制")
            data.extend(part)
            tighten_response_read_timeout(response, deadline, clock=clock)
        if deadline is not None and eff_clock() >= deadline:
            _raise_deadline()
        return bytes(data)
    except BaseException as exc:
        if watchdog_fired.is_set() or (
            deadline is not None
            and use_wall_clock
            and (eff_clock() >= deadline or (isinstance(exc, httpx.ReadTimeout) and eff_clock() >= deadline - 0.05))
        ):
            _raise_deadline()
        raise
    finally:
        if timer is not None:
            timer.cancel()


def read_bounded_json(
    client: Any,
    method: str,
    url: str,
    *,
    limit: int,
    headers: Mapping[str, str] | None = None,
    deadline: float | None = None,
    clock: Callable[[], float] | None = None,
    **kwargs: Any,
) -> dict[str, Any]:
    """在字节上限与总截止时间内读取并解析上游 JSON 对象响应。"""
    merged_headers = {**(headers or {}), "Accept-Encoding": "identity"}
    if deadline is not None and "timeout" not in kwargs and isinstance(client, _REAL_HTTPX_CLIENT):
        kwargs["timeout"] = remaining_timeout(deadline, clock=clock)
    with client.stream(method, url, headers=merged_headers, **kwargs) as response:
        response.raise_for_status()
        raw = read_bounded_response_bytes(response, max_bytes=limit, deadline=deadline, clock=clock)
        result = json.loads(raw)
        if not isinstance(result, dict):
            raise ValueError("供应商响应格式无效")
        return result


def _redact_url_userinfo(match: re.Match[str]) -> str:
    prefix, userinfo = match.group(1), match.group(2)
    if ":" in userinfo:
        return f"{prefix}[REDACTED]:[REDACTED]@"
    return f"{prefix}[REDACTED]@"


def redact_secrets(text: str, *, extra_secrets: Iterable[str] = ()) -> str:
    """脱敏文本中的 API 密钥、Bearer/Basic/Token、X-Service-Key、URL 查询令牌与内嵌凭据，防止日志/错误泄露。"""
    if not isinstance(text, str) or not text:
        return ""
    cleaned = _AUTH_BEARER_HEADER_RE.sub(r"\1[REDACTED]", text)
    cleaned = _BEARER_TOKEN_RE.sub(r"\1[REDACTED]", cleaned)
    cleaned = _API_KEY_TOKEN_RE.sub("[REDACTED_KEY]", cleaned)
    cleaned = _URL_USERINFO_RE.sub(_redact_url_userinfo, cleaned)
    cleaned = _QUERY_SECRET_RE.sub(r"\1[REDACTED]", cleaned)
    cleaned = _KV_SECRET_RE.sub(r"\1[REDACTED]", cleaned)
    literals = sorted({s for s in extra_secrets if isinstance(s, str) and s}, key=len, reverse=True)
    for secret in literals:
        cleaned = cleaned.replace(secret, "[REDACTED]")
    return cleaned


def redact_url_for_log(url: str) -> str:
    """仅保留协议与主机名，剥离凭据、路径、查询参数与片段供安全日志记录。"""
    if not isinstance(url, str) or not url:
        return "redacted.upstream"
    try:
        parsed = urlsplit(url)
        if parsed.scheme and parsed.hostname:
            return f"{parsed.scheme}://{parsed.hostname}"
    except ValueError:
        pass
    return "redacted.upstream"


def sanitized_http_error(error: BaseException, operation: str) -> BaseException:
    """剥离下游 URL、请求头凭据与原始响应正文，仅保留安全错误类型与状态码。"""
    if isinstance(error, (EmbeddingCircuitOpenError, LlmCircuitOpenError)):
        return error
    safe_op = redact_secrets(str(operation or "upstream")).replace("\r", "").replace("\n", "")
    if isinstance(error, httpx.HTTPStatusError):
        status = getattr(getattr(error, "response", None), "status_code", None)
        code = int(status) if isinstance(status, int) and 100 <= status <= 599 else 502
        safe_req = httpx.Request("POST", "https://redacted.upstream")
        safe_resp = httpx.Response(code, request=safe_req)
        return httpx.HTTPStatusError(f"{safe_op} 上游返回 HTTP {code}", request=safe_req, response=safe_resp)
    if isinstance(error, httpx.TimeoutException):
        return httpx.ReadTimeout(f"{safe_op} 上游请求超时")
    if isinstance(error, httpx.TransportError):
        return httpx.ConnectError(f"{safe_op} 上游连接失败")
    if isinstance(error, httpx.HTTPError):
        return httpx.HTTPError(f"{safe_op} 上游请求失败")
    return error


def is_retryable_status(status: Any) -> bool:
    """仅对瞬态网关/过载 5xx（502/503/504）允许重试，4xx/429 绝不自动重试。"""
    return isinstance(status, int) and not isinstance(status, bool) and status in RETRYABLE_HTTP_STATUSES


def is_retryable_transport_error(error: BaseException) -> bool:
    """仅对瞬态网络/远端传输异常允许重试，本地协议错误与不支持协议绝不重试。"""
    return isinstance(error, httpx.TransportError) and not isinstance(
        error, (httpx.UnsupportedProtocol, httpx.LocalProtocolError)
    )


def is_circuit_failure(error: BaseException) -> bool:
    """仅对下游可用性/过载/传输故障计入熔断，不把 400/401/403/404/422 误判为下游宕机。"""
    if isinstance(error, (httpx.TransportError, httpx.TimeoutException, TimeoutError)):
        return True
    if isinstance(error, httpx.HTTPStatusError):
        status = getattr(getattr(error, "response", None), "status_code", None)
        return isinstance(status, int) and not isinstance(status, bool) and (status == 429 or status >= 500)
    return False


_is_circuit_failure = is_circuit_failure


def remaining_timeout(
    deadline: float,
    *,
    clock: Callable[[], float] | None = None,
    connect_cap: float = 8.0,
) -> httpx.Timeout:
    """按剩余截止时间构造单次请求的连接与读取超时。"""
    eff_clock = clock or time.monotonic
    remaining = max(0.05, deadline - eff_clock())
    return httpx.Timeout(min(connect_cap, remaining), read=remaining)


@dataclass(frozen=True)
class RetryBudgetPolicy:
    """截止时间感知的指数退避重试策略，确保重试睡眠绝不超过剩余截止时间。"""

    max_retries: int = 2
    base_delay: float = 0.25
    max_delay: float = 1.0
    min_attempt_budget: float = 0.02
    min_post_sleep_budget: float = 0.01

    def compute_delay(self, attempt: int) -> float:
        if attempt < 0:
            return 0.0
        base = float(self.base_delay)
        cap = float(self.max_delay)
        if not math.isfinite(base) or base <= 0.0:
            return 0.0
        if not math.isfinite(cap) or cap < 0.0:
            cap = base
        return min(base * (2 ** attempt), cap)

    def wait_if_budget_allows(
        self,
        attempt: int,
        deadline: float,
        *,
        clock: Callable[[], float] | None = None,
        sleeper: Callable[[float], None] | None = None,
    ) -> bool:
        if attempt < 0 or attempt >= max(0, int(self.max_retries)):
            return False
        eff_clock = clock or time.monotonic
        eff_sleeper = sleeper or time.sleep
        remaining = deadline - eff_clock()
        delay = self.compute_delay(attempt)
        if remaining - delay <= self.min_attempt_budget:
            return False
        if delay > 0.0:
            eff_sleeper(delay)
        return (deadline - eff_clock()) > self.min_post_sleep_budget


def backoff_if_budget_allows(
    attempt: int,
    max_retries: int,
    deadline: float,
    *,
    base_delay: float = 0.25,
    max_delay: float = 1.0,
    clock: Callable[[], float] | None = None,
    sleeper: Callable[[float], None] | None = None,
) -> bool:
    """按给定重试次数与截止时间预算决定是否退避睡眠并继续重试。"""
    policy = RetryBudgetPolicy(
        max_retries=max_retries,
        base_delay=base_delay,
        max_delay=max_delay,
    )
    return policy.wait_if_budget_allows(attempt, deadline, clock=clock, sleeper=sleeper)


def _is_real_httpx_client(client_cls: Any | None = None) -> bool:
    target = httpx.Client if client_cls is None else client_cls
    return getattr(target, "__module__", "").startswith("httpx")


def is_valid_vector(vector: Any) -> bool:
    """校验单条向量为非空有限浮点数列表且维度在安全上限内。"""
    return (
        isinstance(vector, list)
        and bool(vector)
        and len(vector) <= 8192
        and all(isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) for v in vector)
    )


def extract_embedding_vectors(data: list[dict[str, Any]], expected_count: int) -> list[list[float]]:
    """按 index 排序并严格校验上游向量嵌入批量响应（兼容 Proto3 省略默认值 index=0）。"""
    indexed: list[tuple[int, dict[str, Any]]] = []
    seen_indices: set[int] = set()
    for item in data:
        if not isinstance(item, dict):
            raise ValueError("向量嵌入响应格式无效")
        if "index" in item:
            raw_idx = item["index"]
            if isinstance(raw_idx, bool) or not isinstance(raw_idx, int):
                raise ValueError("向量嵌入响应格式无效")
            idx = raw_idx
        else:
            # 部分 OpenAI 兼容端点（如 Gemini Proto3 JSON）省略默认值为 0 的 index 字段；
            # 仅允许唯一一条缺省项映射至 index=0，并强制最终索引集合严格覆盖 0..expected_count-1。
            idx = 0
        if idx < 0 or idx >= expected_count or idx in seen_indices:
            raise ValueError("向量嵌入响应格式无效")
        seen_indices.add(idx)
        indexed.append((idx, item))
    if len(indexed) != expected_count:
        raise ValueError("向量数量不匹配")
    indexed.sort(key=lambda pair: pair[0])
    vectors: list[list[float]] = []
    for _idx, item in indexed:
        vector = item.get("embedding")
        if not is_valid_vector(vector):
            raise ValueError("非法向量结果")
        vectors.append(vector)
    return vectors


def _safe_nonneg_int(val: Any) -> int:
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        return 0
    if isinstance(val, float) and not math.isfinite(val):
        return 0
    return max(0, int(val))


def extract_usage_details(body_or_usage: Any) -> tuple[int, int, int, int | None, bool]:
    """提取 (prompt_tokens, completion_tokens, total_tokens, reasoning_tokens, usage_present)。"""
    usage = body_or_usage
    if isinstance(body_or_usage, Mapping) and isinstance(body_or_usage.get("usage"), Mapping):
        usage = body_or_usage.get("usage")
    if not isinstance(usage, Mapping):
        return (0, 0, 0, None, False)
    has_any = any(
        key in usage
        for key in ("prompt_tokens", "input_tokens", "completion_tokens", "output_tokens", "total_tokens")
    )
    if not has_any:
        return (0, 0, 0, None, False)
    pt = _safe_nonneg_int(usage.get("prompt_tokens") if "prompt_tokens" in usage else usage.get("input_tokens"))
    ct = _safe_nonneg_int(usage.get("completion_tokens") if "completion_tokens" in usage else usage.get("output_tokens"))
    tt = _safe_nonneg_int(usage.get("total_tokens"))
    if tt == 0 and (pt > 0 or ct > 0):
        tt = pt + ct
    reasoning: int | None = None
    details = usage.get("completion_tokens_details")
    if isinstance(details, Mapping) and "reasoning_tokens" in details and details.get("reasoning_tokens") is not None:
        reasoning = _safe_nonneg_int(details.get("reasoning_tokens"))
    elif "reasoning_tokens" in usage and usage.get("reasoning_tokens") is not None:
        reasoning = _safe_nonneg_int(usage.get("reasoning_tokens"))
    return (pt, ct, tt, reasoning, True)


def extract_usage_tokens(body_or_usage: Any) -> tuple[int, int, int]:
    """从响应体或 usage 字典安全提取 (prompt_tokens, completion_tokens, total_tokens)。"""
    pt, ct, tt, _reasoning, _present = extract_usage_details(body_or_usage)
    return (pt, ct, tt)


def new_llm_call_ledger(*, provider_host: str | None = None, model: str | None = None) -> dict[str, Any]:
    """创建单轮 LLM 调用与 Token 账本（明确区分主/辅助调用、重试、成功/失败与 usage 缺失）。"""
    return {
        "providerHost": provider_host or None,
        "model": model or None,
        "primaryLlmCalls": 0,
        "auxLlmCalls": 0,
        "llmCalls": 0,
        "upstreamHttpRequests": 0,
        "retryCount": 0,
        "succeededCalls": 0,
        "failedCalls": 0,
        "promptTokens": None,
        "completionTokens": None,
        "reasoningTokens": None,
        "totalTokens": None,
        "usageMissingCalls": 0,
        "usageStatus": "NOT_APPLICABLE",
        "usageSource": "NOT_APPLICABLE",
        "upstreamHttpStatus": None,
        "_usagePresentCalls": 0,
    }


def _ensure_ledger_fields(meta_sink: dict[str, Any]) -> None:
    defaults = new_llm_call_ledger()
    for key, val in defaults.items():
        if key not in meta_sink:
            meta_sink[key] = val


def record_llm_http_attempt(meta_sink: dict[str, Any] | None, *, is_retry: bool = False) -> None:
    if meta_sink is None:
        return
    _ensure_ledger_fields(meta_sink)
    meta_sink["upstreamHttpRequests"] = int(meta_sink.get("upstreamHttpRequests") or 0) + 1
    if is_retry:
        meta_sink["retryCount"] = int(meta_sink.get("retryCount") or 0) + 1


def record_llm_call_result(
    meta_sink: dict[str, Any] | None,
    *,
    call_role: str = "primary",
    succeeded: bool,
    body_or_usage: Any = None,
    model: str | None = None,
    provider_host: str | None = None,
    http_status: int | None = None,
) -> None:
    if meta_sink is None:
        return
    _ensure_ledger_fields(meta_sink)
    if provider_host:
        meta_sink["providerHost"] = provider_host
    if model and (call_role == "primary" or not meta_sink.get("model")):
        meta_sink["model"] = model
    if http_status is not None:
        meta_sink["upstreamHttpStatus"] = int(http_status)
    if call_role == "aux":
        meta_sink["auxLlmCalls"] = int(meta_sink.get("auxLlmCalls") or 0) + 1
    else:
        meta_sink["primaryLlmCalls"] = int(meta_sink.get("primaryLlmCalls") or 0) + 1
    meta_sink["llmCalls"] = int(meta_sink.get("primaryLlmCalls") or 0) + int(meta_sink.get("auxLlmCalls") or 0)
    if succeeded:
        meta_sink["succeededCalls"] = int(meta_sink.get("succeededCalls") or 0) + 1
        pt, ct, tt, reasoning, present = extract_usage_details(body_or_usage)
        if present:
            meta_sink["_usagePresentCalls"] = int(meta_sink.get("_usagePresentCalls") or 0) + 1
            meta_sink["promptTokens"] = int(meta_sink.get("promptTokens") or 0) + pt
            meta_sink["completionTokens"] = int(meta_sink.get("completionTokens") or 0) + ct
            meta_sink["totalTokens"] = int(meta_sink.get("totalTokens") or 0) + tt
            if reasoning is not None:
                meta_sink["reasoningTokens"] = int(meta_sink.get("reasoningTokens") or 0) + reasoning
        else:
            meta_sink["usageMissingCalls"] = int(meta_sink.get("usageMissingCalls") or 0) + 1
    else:
        meta_sink["failedCalls"] = int(meta_sink.get("failedCalls") or 0) + 1


def finalize_llm_call_ledger(meta_sink: dict[str, Any] | None) -> dict[str, Any]:
    """收口单轮模型调用账本；usage 缺失时明确标记 UNKNOWN，严禁伪造为 0。"""
    if not isinstance(meta_sink, Mapping):
        out = new_llm_call_ledger()
        out.pop("_usagePresentCalls", None)
        return out
    primary = int(meta_sink.get("primaryLlmCalls") or 0)
    aux = int(meta_sink.get("auxLlmCalls") or 0)
    total_calls = max(int(meta_sink.get("llmCalls") or 0), primary + aux)
    succeeded = int(meta_sink.get("succeededCalls") or 0)
    failed = int(meta_sink.get("failedCalls") or 0)
    http_reqs = int(meta_sink.get("upstreamHttpRequests") or 0)
    retries = int(meta_sink.get("retryCount") or 0)
    missing = int(meta_sink.get("usageMissingCalls") or 0)
    present_calls = int(meta_sink.get("_usagePresentCalls") or 0)
    has_tokens = present_calls > 0 or (
        meta_sink.get("totalTokens") is not None
        or meta_sink.get("promptTokens") is not None
        or meta_sink.get("completionTokens") is not None
    )
    if succeeded <= 0 and not has_tokens:
        usage_status = "NOT_APPLICABLE"
        usage_source = "NOT_APPLICABLE"
    elif has_tokens and missing == 0:
        usage_status = "COMPLETE"
        usage_source = "PROVIDER_USAGE"
    elif has_tokens and missing > 0:
        usage_status = "PARTIAL"
        usage_source = "PROVIDER_USAGE"
    else:
        usage_status = "UNKNOWN"
        usage_source = "UNKNOWN"
    return {
        "providerHost": meta_sink.get("providerHost") if total_calls > 0 else None,
        "model": meta_sink.get("model") if total_calls > 0 else None,
        "primaryLlmCalls": primary,
        "auxLlmCalls": aux,
        "llmCalls": total_calls,
        "upstreamHttpRequests": http_reqs,
        "retryCount": retries,
        "succeededCalls": succeeded,
        "failedCalls": failed,
        "promptTokens": meta_sink.get("promptTokens") if has_tokens else None,
        "completionTokens": meta_sink.get("completionTokens") if has_tokens else None,
        "reasoningTokens": meta_sink.get("reasoningTokens") if has_tokens else None,
        "totalTokens": meta_sink.get("totalTokens") if has_tokens else None,
        "usageMissingCalls": missing,
        "usageStatus": usage_status,
        "usageSource": usage_source,
        "upstreamHttpStatus": meta_sink.get("upstreamHttpStatus"),
    }


def build_embedding_request_payload(
    model_name: str,
    items: list[str],
    *,
    dims: int = 0,
    input_type: str = "passage",
) -> dict[str, Any]:
    body: dict[str, Any] = {"model": model_name, "input": items}
    if dims > 0:
        body["dimensions"] = dims
    if model_name.startswith("nvidia/"):
        body.update(input_type=input_type, truncate="END")
    return body


def dedupe_embedding_requests(
    missing: list[tuple[int, str, str | None]],
) -> list[tuple[str, str | None, list[int]]]:
    unique_order: list[tuple[str, str | None, list[int]]] = []
    unique_lookup: dict[str, int] = {}
    for orig_idx, text, cache_key in missing:
        pos = unique_lookup.get(text)
        if pos is None:
            unique_lookup[text] = len(unique_order)
            unique_order.append((text, cache_key, [orig_idx]))
        else:
            unique_order[pos][2].append(orig_idx)
    return unique_order


def fetch_embedding_batch_with_fallback(
    *,
    batch: list[str],
    primary_model: str,
    fallback_model: str,
    dims: int,
    input_type: str,
    embedding_url: str,
    real_http: bool,
    deadline: float,
    clock: Callable[[], float],
    audit_fn: Callable[[str, str, int, Any], None],
    post_embed_fn: Callable[..., list[dict[str, Any]]],
) -> tuple[list[list[float]], bool]:
    """执行单批向量嵌入并在 413/422/500 或主模型异常时按策略逐条降级或切换备选模型。"""

    def _fetch(model_name: str) -> list[list[float]]:
        body = build_embedding_request_payload(model_name, batch, dims=dims, input_type=input_type)
        audit_fn(embedding_url, "embedding." + input_type, len(batch), body)
        try:
            data = post_embed_fn(body, allow_retry=real_http and len(batch) == 1, deadline=deadline)
            return extract_embedding_vectors(data, len(batch))
        except httpx.HTTPStatusError as error:
            status = getattr(getattr(error, "response", None), "status_code", None)
            if fallback_model and model_name == primary_model and status == 500:
                raise
            if len(batch) <= 1 or status not in (413, 422, 500):
                raise
            out: list[list[float]] = []
            for text in batch:
                single_body = build_embedding_request_payload(model_name, [text], dims=dims, input_type=input_type)
                audit_fn(embedding_url, "embedding." + input_type, 1, single_body)
                single_data = post_embed_fn(single_body, allow_retry=real_http, deadline=deadline)
                out.extend(extract_embedding_vectors(single_data, 1))
            return out

    try:
        return _fetch(primary_model), False
    except (httpx.HTTPError, ValueError):
        if not fallback_model or clock() >= deadline:
            raise
        return _fetch(fallback_model), True


def resolve_cached_embeddings(
    prepared: list[str],
    *,
    real_http: bool,
    cache_key_fn: Callable[[str], str],
    redis_cache: Any,
    record_cache_fn: Callable[..., None],
) -> tuple[list[list[float] | None], list[tuple[int, str, str | None]]]:
    """批量查 Redis 嵌入缓存，返回 (已解析列表, 缺失列表)。"""
    resolved: list[list[float] | None] = [None] * len(prepared)
    if not real_http:
        return resolved, [(idx, text, None) for idx, text in enumerate(prepared)]
    cache_keys = [cache_key_fn(text) for text in prepared]
    cached_map = redis_cache.get_embedding_many(cache_keys)
    missing: list[tuple[int, str, str | None]] = []
    hits = 0
    for idx, (text, key) in enumerate(zip(prepared, cache_keys)):
        cached = cached_map.get(key)
        if is_valid_vector(cached):
            resolved[idx] = cached
            hits += 1
        else:
            missing.append((idx, text, key))
    record_cache_fn(hits=hits, misses=len(missing))
    return resolved, missing


def execute_chat_completion_http(
    *,
    http_client_fn: Callable[[float], Any],
    bounded_json_fn: Callable[..., Any],
    is_real_client_fn: Callable[[Any], bool],
    url: str,
    headers: Mapping[str, str],
    model: str,
    system: str,
    clean_payload: dict[str, Any],
    response_schema: dict[str, Any] | None,
    max_completion_tokens: int | None,
    deadline: float,
    max_retries: int,
    base_delay: float,
    max_delay: float,
    clock: Callable[[], float],
    sleeper: Callable[[float], None],
    on_attempt: Callable[[], None],
    run_retry_fn: Callable[..., Any] | None = None,
) -> dict[str, Any]:
    """执行非流式 chat/completions 请求并在 400/422 时降级移除 response_schema 重试。"""
    data = build_chat_request_payload(
        model,
        system,
        clean_payload,
        stream=False,
        response_schema=response_schema,
        max_completion_tokens=max_completion_tokens,
    )

    def _send_body(req_body: dict[str, Any], remaining: float) -> dict[str, Any]:
        with http_client_fn(remaining) as client:
            req_kwargs: dict[str, Any] = {"headers": headers, "json": req_body}
            if is_real_client_fn(client):
                req_kwargs["timeout"] = remaining_timeout(deadline, clock=clock, connect_cap=8.0)
            return bounded_json_fn(
                client,
                "POST",
                url,
                limit=MAX_LLM_RESPONSE_BYTES,
                deadline=deadline,
                clock=clock,
                **req_kwargs,
            )

    def _send(remaining: float) -> dict[str, Any]:
        try:
            return _send_body(data, remaining)
        except httpx.HTTPStatusError as status_err:
            code = getattr(getattr(status_err, "response", None), "status_code", None)
            if response_schema and code in (400, 422) and clock() < deadline:
                on_attempt()
                fb = build_chat_request_payload(
                    model,
                    system,
                    clean_payload,
                    stream=False,
                    response_schema=None,
                    max_completion_tokens=max_completion_tokens,
                )
                return _send_body(fb, max(0.05, deadline - clock()))
            raise

    eff_retry = run_with_retry if run_retry_fn is None else run_retry_fn
    return eff_retry(
        _send,
        deadline=deadline,
        max_retries=max_retries,
        base_delay=base_delay,
        max_delay=max_delay,
        operation="llm",
        clock=clock,
        sleeper=sleeper,
        on_attempt=on_attempt,
    )


def open_chat_stream_with_usage_fallback(
    *,
    http_client_fn: Callable[[float], Any],
    is_real_client_fn: Callable[[Any], bool],
    url: str,
    headers: Mapping[str, str],
    model: str,
    system: str,
    clean_payload: dict[str, Any],
    json_mode: bool,
    want_usage: bool,
    deadline: float,
    max_retries: int,
    base_delay: float,
    max_delay: float,
    max_response_bytes: int,
    clock: Callable[[], float],
    sleeper: Callable[[float], None],
    on_attempt: Callable[[], None],
    open_stream_fn: Callable[..., Any] | None = None,
):
    """打开 OpenAI 兼容流式连接；若上游拒绝 stream_options.include_usage (400/422)，自动退回不带该字段重试。"""
    eff_open_stream = open_stream_with_retry if open_stream_fn is None else open_stream_fn

    def _open(include_stream_usage: bool):
        req_body = build_chat_request_payload(
            model,
            system,
            clean_payload,
            stream=True,
            json_mode=json_mode,
            supports_stream_usage=include_stream_usage,
        )
        return eff_open_stream(
            http_client_fn,
            method="POST",
            url=url,
            headers=headers,
            json_body=req_body,
            deadline=deadline,
            max_retries=max_retries,
            base_delay=base_delay,
            max_delay=max_delay,
            max_response_bytes=max_response_bytes,
            operation="llm",
            clock=clock,
            sleeper=sleeper,
            on_attempt=on_attempt,
            use_real_timeout=is_real_client_fn,
        )

    try:
        cm = _open(want_usage)
        return cm, cm.__enter__()
    except httpx.HTTPStatusError as status_err:
        code = getattr(getattr(status_err, "response", None), "status_code", None)
        if want_usage and code in (400, 422) and clock() < deadline:
            cm = _open(False)
            return cm, cm.__enter__()
        raise


def call_with_compatible_kwargs(fn: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
    """兼容单测中仅声明窄参数签名的 monkeypatch 函数，只透传目标接受的关键字参数。"""
    if not kwargs:
        return fn(*args)
    try:
        params = inspect.signature(fn).parameters
    except (TypeError, ValueError):
        return fn(*args)
    if any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()):
        return fn(*args, **kwargs)
    filtered = {k: v for k, v in kwargs.items() if k in params}
    return fn(*args, **filtered)


def resolve_token_param_name(model: str, token_param: str = "AUTO") -> str:
    """按兼容选项与模型名解析 token 上限字段名（max_completion_tokens vs max_tokens）。"""
    mode = (token_param or "AUTO").strip().upper()
    if mode == "MAX_TOKENS":
        return "max_tokens"
    if mode == "MAX_COMPLETION_TOKENS":
        return "max_completion_tokens"
    clean_model = (model or "").strip()
    if _REASONING_TOKEN_PARAM_RE.match(clean_model):
        return "max_completion_tokens"
    return "max_tokens"


def build_chat_request_payload(
    model: str,
    system: str,
    clean_payload: dict[str, Any],
    *,
    stream: bool,
    json_mode: bool = True,
    response_schema: dict[str, Any] | None = None,
    max_completion_tokens: int | None = None,
    max_bytes: int = MAX_LLM_REQUEST_BYTES,
    token_param: str = "AUTO",
    supports_json_mode: bool = True,
    supports_stream_usage: bool = False,
) -> dict[str, Any]:
    """构造并校验 OpenAI 兼容聊天补全请求体（支持 json_schema Structured Output 与 json_object）。"""
    clean_model = (model or "").strip().lower()
    is_reasoning_model = (
        clean_model.startswith("deepseek-reasoner")
        or bool(_REASONING_TOKEN_PARAM_RE.match(clean_model))
        or clean_model.endswith("-reasoner")
    )
    default_tokens = 4096 if (is_reasoning_model or not json_mode) else 2048
    eff_tokens = default_tokens if max_completion_tokens is None else max(64, min(4096, int(max_completion_tokens)))
    token_key = resolve_token_param_name(model, token_param)
    data: dict[str, Any] = {
        "model": model,
        token_key: eff_tokens,
        "stream": stream,
        "messages": [
            {"role": "system", "content": system},
            {"role": "user", "content": json.dumps(clean_payload, ensure_ascii=False)},
        ],
    }
    # 纯文本解说流（json_mode=False）、关闭 JSON 模式、星火与 deepseek-reasoner 不强制 response_format；
    # deepseek-chat 优先使用 json_object 规避 strict json_schema 兼容差异。
    if json_mode and supports_json_mode and not model.startswith("spark-") and not clean_model.startswith("deepseek-reasoner"):
        if isinstance(response_schema, dict) and response_schema and not clean_model.startswith("deepseek-"):
            data["response_format"] = {"type": "json_schema", "json_schema": response_schema}
        else:
            data["response_format"] = {"type": "json_object"}
    if stream and supports_stream_usage:
        data["stream_options"] = {"include_usage": True}
    assert_payload_size(data, max_bytes, "模型请求")
    return data


def build_agent_messages_payload(
    model: str,
    messages: list[dict[str, Any]],
    *,
    tools: list[dict[str, Any]] | None = None,
    tool_choice: str | dict[str, Any] | None = None,
    stream: bool = True,
    max_completion_tokens: int | None = None,
    max_bytes: int = MAX_LLM_REQUEST_BYTES,
    token_param: str = "AUTO",
    supports_stream_usage: bool = False,
    reasoning_effort: str | None = None,
) -> dict[str, Any]:
    """构造原生多轮 OpenAI messages[] + tools[] 请求体（Agent v5，不再将历史塞入单条 JSON）。"""
    clean_model = (model or "").strip().lower()
    is_reasoning_model = (
        clean_model.startswith("deepseek-reasoner")
        or bool(_REASONING_TOKEN_PARAM_RE.match(clean_model))
        or clean_model.endswith("-reasoner")
    )
    default_tokens = 6144 if (is_reasoning_model or not tools) else 4096
    eff_tokens = default_tokens if max_completion_tokens is None else max(64, min(8192, int(max_completion_tokens)))
    token_key = resolve_token_param_name(model, token_param)
    data: dict[str, Any] = {
        "model": model,
        token_key: eff_tokens,
        "stream": stream,
        "messages": messages,
    }
    if tools:
        data["tools"] = tools
        if tool_choice is not None:
            data["tool_choice"] = tool_choice
    eff_reasoning = (reasoning_effort or "").strip().lower()
    if eff_reasoning and eff_reasoning != "none":
        data["reasoning_effort"] = eff_reasoning
    if stream and supports_stream_usage:
        data["stream_options"] = {"include_usage": True}
    assert_payload_size(data, max_bytes, "模型请求")
    return data


def open_agent_chat_stream_with_usage_fallback(
    *,
    http_client_fn: Callable[[float], Any],
    is_real_client_fn: Callable[[Any], bool],
    url: str,
    headers: dict[str, str],
    model: str,
    messages: list[dict[str, Any]],
    tools: list[dict[str, Any]] | None,
    tool_choice: str | dict[str, Any] | None,
    want_usage: bool,
    deadline: float,
    max_retries: int,
    base_delay: float,
    max_delay: float,
    max_response_bytes: int,
    clock: Callable[[], float],
    sleeper: Callable[[float], None],
    on_attempt: Callable[[], None],
    open_stream_fn: Callable[..., Any] | None = None,
    reasoning_effort: str | None = None,
):
    """打开原生多轮 Tool-Calling SSE 连接；上游拒绝 reasoning_effort 或 stream_options (400/422) 时自动降级重试。"""
    eff_open_stream = open_stream_with_retry if open_stream_fn is None else open_stream_fn
    eff_reasoning_raw = (reasoning_effort or "").strip().lower()
    eff_reasoning: str | None = eff_reasoning_raw if (eff_reasoning_raw and eff_reasoning_raw != "none") else None

    def _open(include_stream_usage: bool, effort: str | None):
        req_body = build_agent_messages_payload(
            model,
            messages,
            tools=tools,
            tool_choice=tool_choice,
            stream=True,
            supports_stream_usage=include_stream_usage,
            reasoning_effort=effort,
        )
        return eff_open_stream(
            http_client_fn,
            method="POST",
            url=url,
            headers=headers,
            json_body=req_body,
            deadline=deadline,
            max_retries=max_retries,
            base_delay=base_delay,
            max_delay=max_delay,
            max_response_bytes=max_response_bytes,
            operation="llm",
            clock=clock,
            sleeper=sleeper,
            on_attempt=on_attempt,
            use_real_timeout=is_real_client_fn,
        )

    try:
        cm = _open(want_usage, eff_reasoning)
        return cm, cm.__enter__()
    except httpx.HTTPStatusError as status_err:
        code = getattr(getattr(status_err, "response", None), "status_code", None)
        if code in (400, 422) and clock() < deadline:
            if eff_reasoning is not None:
                try:
                    cm = _open(want_usage, None)
                    return cm, cm.__enter__()
                except httpx.HTTPStatusError as retry_err:
                    code2 = getattr(getattr(retry_err, "response", None), "status_code", None)
                    if want_usage and code2 in (400, 422) and clock() < deadline:
                        cm = _open(False, None)
                        return cm, cm.__enter__()
                    raise
            if want_usage:
                cm = _open(False, None)
                return cm, cm.__enter__()
        raise


_T = TypeVar("_T")


def run_with_retry(
    fn: Callable[[float], _T],
    *,
    deadline: float,
    max_retries: int,
    base_delay: float,
    max_delay: float,
    operation: str,
    clock: Callable[[], float] | None = None,
    sleeper: Callable[[float], None] | None = None,
    can_retry: Callable[[], bool] | None = None,
    on_attempt: Callable[[], None] | None = None,
) -> _T:
    """在截止时间预算内执行单次或可重试 HTTP 操作；绝不跨越截止时间睡眠或重试 4xx/429。"""
    eff_clock = clock or time.monotonic
    policy = RetryBudgetPolicy(max_retries=max_retries, base_delay=base_delay, max_delay=max_delay)
    attempt = 0
    while True:
        remaining = deadline - eff_clock()
        if remaining <= 0:
            raise sanitized_http_error(httpx.ReadTimeout("timeout"), operation) from None
        if on_attempt is not None:
            on_attempt()
        try:
            return fn(remaining)
        except httpx.HTTPStatusError as error:
            status = getattr(getattr(error, "response", None), "status_code", None)
            if (
                (can_retry is None or can_retry())
                and is_retryable_status(status)
                and policy.wait_if_budget_allows(attempt, deadline, clock=eff_clock, sleeper=sleeper)
            ):
                attempt += 1
                continue
            raise
        except httpx.TransportError as error:
            if (
                (can_retry is None or can_retry())
                and is_retryable_transport_error(error)
                and policy.wait_if_budget_allows(attempt, deadline, clock=eff_clock, sleeper=sleeper)
            ):
                attempt += 1
                continue
            raise


@contextmanager
def open_stream_with_retry(
    open_client: Callable[[float], Any],
    *,
    method: str,
    url: str,
    headers: Mapping[str, str],
    json_body: Any,
    deadline: float,
    max_retries: int,
    base_delay: float,
    max_delay: float,
    max_response_bytes: int,
    operation: str,
    clock: Callable[[], float] | None = None,
    sleeper: Callable[[float], None] | None = None,
    on_attempt: Callable[[], None] | None = None,
    use_real_timeout: Callable[[Any], bool] | None = None,
):
    """带响应头前重试的流式连接上下文；一旦响应头校验通过开始读正文，后续故障绝不重试。"""
    eff_clock = clock or time.monotonic
    policy = RetryBudgetPolicy(max_retries=max_retries, base_delay=base_delay, max_delay=max_delay)
    streaming_started = False
    attempt = 0
    while True:
        remaining = deadline - eff_clock()
        if remaining <= 0:
            raise sanitized_http_error(httpx.ReadTimeout("timeout"), operation) from None
        if on_attempt is not None:
            on_attempt()
        try:
            with open_client(remaining) as client:
                req_kwargs: dict[str, Any] = {"headers": headers, "json": json_body}
                if use_real_timeout is not None and use_real_timeout(client):
                    req_kwargs["timeout"] = remaining_timeout(deadline, clock=eff_clock, connect_cap=8.0)
                with client.stream(method, url, **req_kwargs) as response:
                    response.raise_for_status()
                    validate_stream_response_headers(response, max_response_bytes=max_response_bytes)
                    # 响应头确认成功后进入流式正文消费，后续禁止重试。
                    streaming_started = True
                    yield response
            return
        except httpx.HTTPStatusError as error:
            status = getattr(getattr(error, "response", None), "status_code", None)
            if (
                not streaming_started
                and is_retryable_status(status)
                and policy.wait_if_budget_allows(attempt, deadline, clock=eff_clock, sleeper=sleeper)
            ):
                attempt += 1
                continue
            raise
        except httpx.TransportError as error:
            if (
                not streaming_started
                and is_retryable_transport_error(error)
                and policy.wait_if_budget_allows(attempt, deadline, clock=eff_clock, sleeper=sleeper)
            ):
                attempt += 1
                continue
            raise


class EndpointHttpPool:
    """管理嵌入与聊天端点的 httpx 连接池，并在单测替换 httpx.Client 时自动退回临时客户端。"""

    def __init__(self, *, llm_timeout_seconds: float = 60.0, embed_timeout_seconds: float = 25.0, embed_proxy: str = "", llm_proxy: str = ""):
        self._llm_timeout_seconds = float(llm_timeout_seconds)
        self._embed_timeout_seconds = float(embed_timeout_seconds)
        self._embed_proxy = (embed_proxy or "").strip()
        self._llm_proxy = (llm_proxy or "").strip()
        self._lock = threading.Lock()
        self.embed_client: httpx.Client | None = None
        self.llm_client: httpx.Client | None = None
        shared_ssl_context()

    @contextmanager
    def acquire(
        self,
        kind: str,
        *,
        read_timeout: float | None = None,
        llm_timeout_seconds: float | None = None,
        client_cls: Any | None = None,
    ):
        cls = httpx.Client if client_cls is None else client_cls
        eff_llm_timeout = self._llm_timeout_seconds if llm_timeout_seconds is None else float(llm_timeout_seconds)
        if _is_real_httpx_client(cls):
            ssl_verify = shared_ssl_context() if cls is _REAL_HTTPX_CLIENT else True
            with self._lock:
                if kind == "embed":
                    if self.embed_client is None or self.embed_client.is_closed:
                        embed_kwargs: dict[str, Any] = {
                            "timeout": self._embed_timeout_seconds,
                            "follow_redirects": False,
                            "trust_env": False,
                            "verify": ssl_verify,
                            "limits": httpx.Limits(max_connections=32, max_keepalive_connections=16, keepalive_expiry=20.0),
                        }
                        if self._embed_proxy:
                            embed_kwargs["proxy"] = self._embed_proxy
                        self.embed_client = cls(**embed_kwargs)
                    client = self.embed_client
                else:
                    if self.llm_client is None or self.llm_client.is_closed:
                        llm_kwargs: dict[str, Any] = {
                            "timeout": httpx.Timeout(8.0, read=eff_llm_timeout),
                            "follow_redirects": False,
                            "trust_env": False,
                            "verify": ssl_verify,
                            "limits": httpx.Limits(max_connections=32, max_keepalive_connections=16, keepalive_expiry=20.0),
                        }
                        if self._llm_proxy:
                            llm_kwargs["proxy"] = self._llm_proxy
                        self.llm_client = cls(**llm_kwargs)
                    client = self.llm_client
            yield client
            return
        eff_read = eff_llm_timeout if read_timeout is None else max(0.05, read_timeout)
        timeout = self._embed_timeout_seconds if kind == "embed" else httpx.Timeout(min(30.0, eff_read), read=eff_read)
        with cls(timeout=timeout, follow_redirects=False, trust_env=False) as client:
            yield client

    def close(self) -> None:
        with self._lock:
            for client in (self.embed_client, self.llm_client):
                if client is not None and not client.is_closed:
                    try:
                        client.close()
                    except Exception:
                        pass
            self.embed_client = None
            self.llm_client = None


class EndpointCircuitBreaker:
    """线程安全的滑动窗口 + 代际隔离半开探针熔断器（CLOSED -> OPEN -> HALF_OPEN -> CLOSED）。"""

    def __init__(
        self,
        *,
        threshold: int = 3,
        window_seconds: float = 30.0,
        open_seconds: float = 20.0,
        clock: Callable[[], float] | None = None,
    ):
        if threshold < 1 or window_seconds <= 0 or open_seconds <= 0:
            raise ValueError("熔断器参数无效")
        self._threshold = int(threshold)
        self._window_seconds = float(window_seconds)
        self._open_seconds = float(open_seconds)
        self._clock = clock or time.monotonic
        self._lock = threading.Lock()
        self._state = "CLOSED"
        self._failure_times: list[float] = []
        self._open_until: float = 0.0
        self._probe_in_flight: bool = False
        self._generation: int = 0

    def acquire_ticket(
        self,
        error_factory: Callable[[], BaseException],
        *,
        threshold: int | None = None,
        window_seconds: float | None = None,
        open_seconds: float | None = None,
    ) -> tuple[bool, int]:
        """检查是否允许发起调用；返回 (是否为半开探针, 状态代际)，避免陈旧/非探针请求误改半开状态。"""
        with self._lock:
            now = self._clock()
            if self._state == "OPEN":
                if now < self._open_until:
                    raise error_factory()
                self._state = "HALF_OPEN"
                self._probe_in_flight = True
                self._generation += 1
                return True, self._generation
            if self._state == "HALF_OPEN":
                if self._probe_in_flight:
                    raise error_factory()
                self._probe_in_flight = True
                self._generation += 1
                return True, self._generation
            return False, self._generation

    def acquire(
        self,
        error_factory: Callable[[], BaseException],
        *,
        threshold: int | None = None,
        window_seconds: float | None = None,
        open_seconds: float | None = None,
    ) -> bool:
        """检查是否允许发起调用；返回 True 表示本次调用获得半开单次探测资格。"""
        is_probe, _ = self.acquire_ticket(
            error_factory,
            threshold=threshold,
            window_seconds=window_seconds,
            open_seconds=open_seconds,
        )
        return is_probe

    def record_success(
        self,
        *,
        is_probe: bool | None = None,
        generation: int | None = None,
    ) -> None:
        with self._lock:
            if self._state == "HALF_OPEN" and is_probe is False:
                return
            if generation is not None:
                if self._state == "OPEN":
                    return
                if self._state == "HALF_OPEN" and (not is_probe or generation != self._generation):
                    return
                if self._state == "CLOSED" and generation != self._generation:
                    return
            self._failure_times.clear()
            self._open_until = 0.0
            self._probe_in_flight = False
            if self._state != "CLOSED":
                self._generation += 1
            self._state = "CLOSED"

    def record_failure(
        self,
        *,
        threshold: int | None = None,
        window_seconds: float | None = None,
        open_seconds: float | None = None,
        is_probe: bool | None = None,
        generation: int | None = None,
    ) -> None:
        eff_threshold = max(1, int(threshold if threshold is not None else self._threshold))
        eff_window = max(0.01, float(window_seconds if window_seconds is not None else self._window_seconds))
        eff_open = max(0.01, float(open_seconds if open_seconds is not None else self._open_seconds))
        with self._lock:
            now = self._clock()
            if self._state == "OPEN":
                return
            if self._state == "HALF_OPEN":
                if is_probe is False:
                    return
                if generation is not None and (not is_probe or generation != self._generation):
                    return
                self._state = "OPEN"
                self._open_until = now + eff_open
                self._probe_in_flight = False
                self._failure_times.clear()
                self._generation += 1
                return
            if generation is not None and generation != self._generation:
                return
            cutoff = now - eff_window
            self._failure_times = [t for t in self._failure_times if t >= cutoff]
            self._failure_times.append(now)
            if len(self._failure_times) >= eff_threshold:
                self._state = "OPEN"
                self._open_until = now + eff_open
                self._failure_times.clear()
                self._generation += 1

    def release_probe(
        self,
        *,
        is_probe: bool | None = None,
        generation: int | None = None,
    ) -> None:
        """当半开探测因非可用性异常或提前中止退出时释放探测锁，避免熔断器卡死。"""
        with self._lock:
            if is_probe is False:
                return
            if generation is not None and generation != self._generation:
                return
            now = self._clock()
            if self._state == "HALF_OPEN" and self._probe_in_flight:
                self._probe_in_flight = False
                self._state = "OPEN"
                self._open_until = now
                self._generation += 1

    def reset(self) -> None:
        with self._lock:
            self._state = "CLOSED"
            self._failure_times.clear()
            self._open_until = 0.0
            self._probe_in_flight = False
            self._generation += 1

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            now = self._clock()
            cutoff = now - self._window_seconds
            recent = [t for t in self._failure_times if t >= cutoff]
            state = self._state
            if state == "OPEN" and now >= self._open_until:
                state = "HALF_OPEN"
            remaining = max(0.0, self._open_until - now) if state == "OPEN" else 0.0
            return {
                "state": state,
                "failuresInWindow": len(recent),
                "openRemainingSeconds": round(remaining, 3),
                "probeInFlight": self._probe_in_flight,
            }
