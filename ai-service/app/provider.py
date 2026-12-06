"""模型调用边界：聊天生成与向量嵌入分开，Provider 保留兼容外观。"""
from __future__ import annotations

from contextlib import contextmanager
import hashlib
import json
import math
import re
import threading
import time
from typing import Any, Callable, Mapping
import httpx
from .config import Settings
from .http_limits import bounded_json
from .egress import minimized, audit
from .observability import (
    counts,
    failure,
    lock,
    observed,
    record_embedding_cache,
    record_latency,
    span_id as obs_span_id,
    trace_flags as obs_trace_flags,
    trace_id as obs_trace_id,
)
from .redis_cache import RedisCache


class EmbeddingCircuitOpenError(httpx.HTTPError):
    """远端向量嵌入软熔断开启，供检索层立即降级为 BM25。"""


class LlmCircuitOpenError(httpx.HTTPError):
    """远端聊天模型软熔断开启，防止下游持续故障拖垮工作线程。"""


RETRYABLE_HTTP_STATUSES = frozenset({502, 503, 504})
MAX_EMBED_REQUEST_BYTES = 1 * 1024 * 1024
MAX_LLM_REQUEST_BYTES = 512 * 1024
MAX_LLM_RESPONSE_BYTES = 262_144
MAX_EMBED_RESPONSE_BYTES = 8_388_608
MAX_STREAM_LINE_BYTES = 65_536
MAX_STREAM_RESPONSE_BYTES = 4 * 1024 * 1024
_W3C_TRACEPARENT_RE = re.compile(r"^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$")
_HEADER_NAME_RE = re.compile(r"^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$")
_CONTENT_LENGTH_RE = re.compile(r"^[0-9]+$")
_REAL_HTTPX_CLIENT = httpx.Client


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
                or not _HEADER_NAME_RE.fullmatch(key)
                or key.lower() in ("authorization", "traceparent")
            ):
                raise ValueError("外发请求头名称无效")
            if not isinstance(value, str) or not value.isascii() or has_control_chars(value):
                raise ValueError("外发请求头内容无效")
            headers[key] = value
    clean_tp = current_traceparent(traceparent)
    if clean_tp:
        headers["traceparent"] = clean_tp
    return headers


def assert_payload_size(payload: Any, max_bytes: int, label: str = "上游请求体") -> int:
    """严格校验外发 JSON 载荷字节数，防止超大请求放大下游/内存压力。"""
    size = len(json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8"))
    if size > max_bytes:
        raise ValueError(f"{label}超过容量限制")
    return size


def iter_bounded_sse_lines(
    response: Any,
    *,
    max_line_bytes: int,
    max_total_bytes: int,
    deadline: float,
    clock: Callable[[], float],
    line_error: Callable[[], BaseException],
    total_error: Callable[[], BaseException],
    timeout_error: Callable[[], BaseException],
):
    """按有界原始字节块读取 SSE 文本行，彻底阻断无换行超大单行触发的 OOM。"""
    total_raw_bytes = 0
    iter_bytes_fn = getattr(response, "iter_bytes", None)
    if callable(iter_bytes_fn):
        buf = bytearray()
        for chunk in iter_bytes_fn():
            if clock() >= deadline:
                raise timeout_error() from None
            if not chunk:
                continue
            total_raw_bytes += len(chunk)
            if total_raw_bytes > max_total_bytes:
                raise total_error()
            pos = 0
            chunk_len = len(chunk)
            while pos < chunk_len:
                nl = chunk.find(b"\n", pos)
                if nl == -1:
                    rem = chunk_len - pos
                    # 允许末尾仅多 1 字节的 '\r' 等待下个 chunk 的 '\n'
                    if len(buf) + rem > max_line_bytes + 1:
                        raise line_error()
                    buf.extend(chunk[pos:])
                    break
                seg_len = nl - pos
                if len(buf) + seg_len > max_line_bytes + 1:
                    raise line_error()
                buf.extend(chunk[pos:nl])
                if buf.endswith(b"\r"):
                    del buf[-1]
                if len(buf) > max_line_bytes:
                    raise line_error()
                line = bytes(buf).decode("utf-8", "replace")
                buf.clear()
                yield line
                if clock() >= deadline:
                    raise timeout_error() from None
                pos = nl + 1
        if buf:
            if buf.endswith(b"\r"):
                del buf[-1]
            if len(buf) > max_line_bytes:
                raise line_error()
            yield bytes(buf).decode("utf-8", "replace")
        return

    for line in response.iter_lines():
        if clock() >= deadline:
            raise timeout_error() from None
        if isinstance(line, bytes):
            line = line.decode("utf-8", "replace")
        line_bytes = len(line.encode("utf-8"))
        if line_bytes > max_line_bytes:
            raise line_error()
        total_raw_bytes += line_bytes
        if total_raw_bytes > max_total_bytes:
            raise total_error()
        yield line


def sanitized_http_error(error: BaseException, operation: str) -> BaseException:
    """剥离下游 URL、请求头凭据与原始响应正文，仅保留安全错误类型与状态码。"""
    if isinstance(error, (EmbeddingCircuitOpenError, LlmCircuitOpenError)):
        return error
    if isinstance(error, httpx.HTTPStatusError):
        status = getattr(getattr(error, "response", None), "status_code", None)
        code = int(status) if isinstance(status, int) and 100 <= status <= 599 else 502
        safe_req = httpx.Request("POST", "https://redacted.upstream")
        safe_resp = httpx.Response(code, request=safe_req)
        return httpx.HTTPStatusError(f"{operation} 上游返回 HTTP {code}", request=safe_req, response=safe_resp)
    if isinstance(error, httpx.TimeoutException):
        return httpx.ReadTimeout(f"{operation} 上游请求超时")
    if isinstance(error, httpx.TransportError):
        return httpx.ConnectError(f"{operation} 上游连接失败")
    if isinstance(error, httpx.HTTPError):
        return httpx.HTTPError(f"{operation} 上游请求失败")
    return error


def _is_circuit_failure(error: BaseException) -> bool:
    """仅对下游可用性/过载/传输故障计入熔断，不把 400/401/403/422 误判为下游宕机。"""
    if isinstance(error, (httpx.TransportError, httpx.TimeoutException, TimeoutError)):
        return True
    if isinstance(error, httpx.HTTPStatusError):
        status = getattr(getattr(error, "response", None), "status_code", None)
        return isinstance(status, int) and (status == 429 or status >= 500)
    return False


class EndpointCircuitBreaker:
    """线程安全的滑动窗口 + 半开探针熔断器（CLOSED -> OPEN -> HALF_OPEN -> CLOSED）。"""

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


_DEFAULT_FAKE_EXEC_RE = re.compile(
    r'已下单|已付款|已支付|已扣款|已退款|完成下单|完成支付|下单成功|支付成功|退款成功'
)
_LONE_SURROGATE_RE = re.compile(r'[\ud800-\udfff]')


def _contains_surrogate(obj: Any) -> bool:
    """递归检查 JSON 解码结果中是否残留孤立 UTF-16 代理字符（UTF-8 编码非法）。"""
    if isinstance(obj, str):
        return bool(_LONE_SURROGATE_RE.search(obj))
    if isinstance(obj, dict):
        return any(_contains_surrogate(k) or _contains_surrogate(v) for k, v in obj.items())
    if isinstance(obj, list):
        return any(_contains_surrogate(item) for item in obj)
    return False


class IncrementalAnswerExtractor:
    """面向流式 JSON 输出的增量安全 answer 字段提取器。

    特性：
    1. 精确跟踪 JSON 顶层对象深度，支持键顺序任意（如 recommendations 在前、answer 在后）
       及前置 Markdown 代码块/空白，完整解码 JSON 字符串转义与 \\uXXXX / UTF-16 代理对。
    2. 维护前瞻安全窗口（lookahead），在释放每个增量块前实时检查虚假交易执行声称
       （FAKE_EXEC_ANSWER）；一旦命中立即阻断后续输出且不泄露窗口内违禁文本。
    """

    def __init__(
        self,
        *,
        field_name: str = "answer",
        lookahead: int = 16,
        guard_pattern: re.Pattern[str] | None = _DEFAULT_FAKE_EXEC_RE,
    ):
        self.field_name = field_name
        self.lookahead = max(0, int(lookahead))
        self.guard_pattern = guard_pattern

        # JSON 有限状态机：seek_root -> object_key -> key_str -> after_key -> value -> target_str -> done
        self._state = "seek_root"
        self._depth = 0  # 当前大括号/方括号嵌套深度（顶层对象为 1）
        self._in_str = False
        self._escape = False
        self._unicode_buf: str | None = None
        self._high_surrogate: int | None = None
        self._key_buf: list[str] = []
        self._matched_key = False
        self._expect_key_at_top = False

        self._pending: str = ""
        self._emitted_parts: list[str] = []
        self._emitted_tail: str = ""
        self.blocked: bool = False
        self.completed: bool = False

    @property
    def emitted_text(self) -> str:
        return "".join(self._emitted_parts)

    def _decode_string_char(self, ch: str) -> tuple[str, bool, bool]:
        """解码 JSON 字符串中的单字符；返回 (解码文本, 字符串是否闭合, 是否检测到畸形/孤立代理对)。"""
        if self._unicode_buf is not None:
            if ch not in "0123456789abcdefABCDEF":
                self._unicode_buf = None
                self._high_surrogate = None
                return "", False, True
            self._unicode_buf += ch
            if len(self._unicode_buf) < 4:
                return "", False, False
            hex_part = self._unicode_buf
            self._unicode_buf = None
            code = int(hex_part, 16)
            if 0xD800 <= code <= 0xDBFF:
                if self._high_surrogate is not None:
                    self._high_surrogate = None
                    return "", False, True
                self._high_surrogate = code
                return "", False, False
            if 0xDC00 <= code <= 0xDFFF:
                if self._high_surrogate is None:
                    return "", False, True
                full = 0x10000 + ((self._high_surrogate - 0xD800) << 10) + (code - 0xDC00)
                self._high_surrogate = None
                return chr(full), False, False
            if self._high_surrogate is not None:
                self._high_surrogate = None
                return "", False, True
            return chr(code), False, False

        if self._escape:
            self._escape = False
            if ch == "u":
                self._unicode_buf = ""
                return "", False, False
            if self._high_surrogate is not None:
                self._high_surrogate = None
                return "", False, True
            escapes = {'"': '"', "\\": "\\", "/": "/", "b": "\b", "f": "\f", "n": "\n", "r": "\r", "t": "\t"}
            if ch not in escapes:
                return "", False, True
            return escapes[ch], False, False

        if ch == "\\":
            self._escape = True
            return "", False, False
        if self._high_surrogate is not None:
            self._high_surrogate = None
            return "", False, True
        if ch == '"':
            return "", True, False
        if ord(ch) < 0x20 or 0xD800 <= ord(ch) <= 0xDFFF:
            return "", False, True
        return ch, False, False

    def _check_guard_and_flush(self, *, flush_all: bool = False) -> str:
        if self.blocked:
            self._pending = ""
            return ""
        if self.guard_pattern is not None and self._pending:
            window = self._emitted_tail + self._pending
            if self.guard_pattern.search(window):
                self.blocked = True
                self._pending = ""
                return ""
        if flush_all:
            out = self._pending
            self._pending = ""
        else:
            if len(self._pending) <= self.lookahead:
                return ""
            cut = len(self._pending) - self.lookahead
            out = self._pending[:cut]
            self._pending = self._pending[cut:]
        if out:
            self._emitted_parts.append(out)
            tail_window = max(self.lookahead, 16)
            self._emitted_tail = (self._emitted_tail + out)[-tail_window:]
        return out

    def feed(self, fragment: str) -> str:
        """喂入原始流式 JSON 片段，返回当前已通过前瞻安全检查的可推送文本。"""
        if not fragment or self.blocked or self.completed:
            return ""
        for ch in fragment:
            if self.blocked or self.completed:
                break
            if self._state == "seek_root":
                if ch == "{":
                    self._depth = 1
                    self._state = "top_key_wait"
                continue

            if self._state == "top_key_wait":
                if ch.isspace() or ch == ",":
                    continue
                if ch == '"':
                    self._key_buf = []
                    self._escape = False
                    self._unicode_buf = None
                    self._state = "top_key_str"
                elif ch == "}":
                    self._depth = 0
                    self.completed = True
                continue

            if self._state == "top_key_str":
                decoded, closed, malformed = self._decode_string_char(ch)
                if malformed:
                    self.blocked = True
                    self._pending = ""
                    return ""
                if decoded:
                    self._key_buf.append(decoded)
                if closed:
                    self._matched_key = "".join(self._key_buf) == self.field_name
                    self._state = "after_top_key"
                continue

            if self._state == "after_top_key":
                if ch.isspace():
                    continue
                if ch == ":":
                    self._state = "top_val_start"
                else:
                    self._state = "skip_val"
                continue

            if self._state == "top_val_start":
                if ch.isspace():
                    continue
                if self._matched_key and ch == '"':
                    self._escape = False
                    self._unicode_buf = None
                    self._high_surrogate = None
                    self._state = "target_str"
                else:
                    self._state = "skip_val"
                    self._in_str = (ch == '"')
                    self._escape = False
                    if ch in "{[":
                        self._depth += 1
                    elif ch == "}" and self._depth == 1:
                        self._depth = 0
                        self.completed = True
                continue

            if self._state == "target_str":
                decoded, closed, malformed = self._decode_string_char(ch)
                if malformed:
                    self.blocked = True
                    self._pending = ""
                    return ""
                if decoded:
                    self._pending += decoded
                    # 实时检查前瞻缓冲区，避免长 chunk 中途违禁短语漏出。
                    if self.guard_pattern is not None and self.guard_pattern.search(self._emitted_tail + self._pending):
                        self.blocked = True
                        self._pending = ""
                        return ""
                if closed:
                    self.completed = True
                    break
                continue

            if self._state == "skip_val":
                if self._in_str:
                    if self._escape:
                        self._escape = False
                    elif ch == "\\":
                        self._escape = True
                    elif ch == '"':
                        self._in_str = False
                    continue
                if ch == '"':
                    self._in_str = True
                    self._escape = False
                elif ch in "{[":
                    self._depth += 1
                elif ch in "}]":
                    self._depth -= 1
                    if self._depth <= 0:
                        self.completed = True
                elif ch == "," and self._depth == 1:
                    self._state = "top_key_wait"

        return self._check_guard_and_flush(flush_all=False)

    def finalize(self) -> tuple[str, bool]:
        """在流结束且外部校验通过后冲刷尾部前瞻缓冲区，返回 (剩余安全文本, 是否曾触发阻断)。"""
        if self._high_surrogate is not None or self._unicode_buf is not None or self._escape:
            self.blocked = True
            self._pending = ""
            return "", True
        tail = self._check_guard_and_flush(flush_all=True)
        return tail, self.blocked


def _is_real_httpx_client() -> bool:
    return getattr(httpx.Client, "__module__", "").startswith("httpx")


def _bounded_json(*args, **kwargs):
    # 保留旧测试/联调入口 app.retrieval.bounded_json 的替换能力。
    from . import retrieval

    return retrieval.bounded_json(*args, **kwargs)


def _valid_vector(vector: Any) -> bool:
    return (
        isinstance(vector, list)
        and bool(vector)
        and len(vector) <= 8192
        and all(isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) for v in vector)
    )


class _ProviderCore:
    _CB_THRESHOLD = 3
    _CB_WINDOW_SECONDS = 30.0
    _CB_OPEN_SECONDS = 20.0
    _RETRY_DELAY_SECONDS = 0.25
    _RETRY_MAX_DELAY_SECONDS = 1.0
    _MAX_RETRIES = 2

    def __init__(self, settings: Settings, *, clock: Callable[[], float] | None = None):
        self.settings = settings
        self._clock = clock or time.monotonic
        self.redis_cache = RedisCache(
            url=settings.redis_url,
            password=settings.redis_password,
            namespace=settings.redis_namespace,
        )
        self._client_lock = threading.Lock()
        self._embed_client: httpx.Client | None = None
        self._llm_client: httpx.Client | None = None
        self._embed_breaker = EndpointCircuitBreaker(
            threshold=self._CB_THRESHOLD,
            window_seconds=self._CB_WINDOW_SECONDS,
            open_seconds=self._CB_OPEN_SECONDS,
            clock=self._clock,
        )
        self._llm_breaker = EndpointCircuitBreaker(
            threshold=self._CB_THRESHOLD,
            window_seconds=self._CB_WINDOW_SECONDS,
            open_seconds=self._CB_OPEN_SECONDS,
            clock=self._clock,
        )

    @property
    def vector_mode(self):
        return 'REMOTE_EMBEDDING' if self.settings.embedding_key else 'LOCAL_CHAR_NGRAM_DEMO'

    @property
    def model_tag(self):
        return self.settings.embedding_model or 'local-char-ngram-v1'

    @property
    def redis_connected(self) -> bool:
        return bool(self.settings.redis_url) and self.redis_cache.ping()

    def reset_circuit_breakers(self) -> None:
        """复位嵌入与聊天模型熔断器，供单测隔离与恢复演练调用。"""
        self._embed_breaker.reset()
        self._llm_breaker.reset()

    def circuit_breaker_snapshot(self) -> dict[str, Any]:
        return {
            "embedding": self._embed_breaker.snapshot(),
            "llm": self._llm_breaker.snapshot(),
        }

    @contextmanager
    def _http_client(self, kind: str, read_timeout: float | None = None):
        s = self.settings
        if _is_real_httpx_client():
            with self._client_lock:
                if kind == 'embed':
                    if self._embed_client is None or self._embed_client.is_closed:
                        self._embed_client = httpx.Client(
                            timeout=25.0,
                            follow_redirects=False,
                            trust_env=False,
                            limits=httpx.Limits(max_connections=32, max_keepalive_connections=16),
                        )
                    client = self._embed_client
                else:
                    if self._llm_client is None or self._llm_client.is_closed:
                        self._llm_client = httpx.Client(
                            timeout=httpx.Timeout(30.0, read=s.llm_timeout_seconds),
                            follow_redirects=False,
                            trust_env=False,
                            limits=httpx.Limits(max_connections=32, max_keepalive_connections=16),
                        )
                    client = self._llm_client
            yield client
            return
        eff_read = s.llm_timeout_seconds if read_timeout is None else max(0.05, read_timeout)
        timeout = 25.0 if kind == 'embed' else httpx.Timeout(min(30.0, eff_read), read=eff_read)
        with httpx.Client(timeout=timeout, follow_redirects=False, trust_env=False) as client:
            yield client

    def close(self) -> None:
        with self._client_lock:
            for client in (self._embed_client, self._llm_client):
                if client is not None and not client.is_closed:
                    try:
                        client.close()
                    except Exception:
                        pass
            self._embed_client = None
            self._llm_client = None
        self.redis_cache.close()

    def _embed_cache_key(self, text: str, input_type: str) -> str:
        text_hash = hashlib.sha256(text.encode('utf-8')).hexdigest()
        composite = hashlib.sha256(
            f"{self.settings.embedding_model}\0{input_type}\0{text_hash}".encode('utf-8')
        ).hexdigest()
        ns = (self.settings.redis_namespace or 'cs:dev').strip() or 'cs:dev'
        return f"{ns}:ai:emb:v1:{composite}"

    def _check_embed_circuit(self) -> tuple[bool, int]:
        return self._embed_breaker.acquire_ticket(
            lambda: EmbeddingCircuitOpenError('远端向量嵌入软熔断开启'),
            threshold=self._CB_THRESHOLD,
            window_seconds=self._CB_WINDOW_SECONDS,
            open_seconds=self._CB_OPEN_SECONDS,
        )

    def _record_embed_success(self, *, is_probe: bool | None = None, generation: int | None = None) -> None:
        self._embed_breaker.record_success(is_probe=is_probe, generation=generation)

    def _record_embed_failure(self, *, is_probe: bool | None = None, generation: int | None = None) -> None:
        self._embed_breaker.record_failure(
            threshold=self._CB_THRESHOLD,
            window_seconds=self._CB_WINDOW_SECONDS,
            open_seconds=self._CB_OPEN_SECONDS,
            is_probe=is_probe,
            generation=generation,
        )

    def _check_llm_circuit(self) -> tuple[bool, int]:
        return self._llm_breaker.acquire_ticket(
            lambda: LlmCircuitOpenError('远端模型软熔断开启'),
            threshold=self._CB_THRESHOLD,
            window_seconds=self._CB_WINDOW_SECONDS,
            open_seconds=self._CB_OPEN_SECONDS,
        )

    def _record_llm_success(self, *, is_probe: bool | None = None, generation: int | None = None) -> None:
        self._llm_breaker.record_success(is_probe=is_probe, generation=generation)

    def _record_llm_failure(self, *, is_probe: bool | None = None, generation: int | None = None) -> None:
        self._llm_breaker.record_failure(
            threshold=self._CB_THRESHOLD,
            window_seconds=self._CB_WINDOW_SECONDS,
            open_seconds=self._CB_OPEN_SECONDS,
            is_probe=is_probe,
            generation=generation,
        )

    def _backoff_if_budget_allows(self, attempt: int, max_retries: int, deadline: float) -> bool:
        if attempt >= max_retries:
            return False
        remaining = deadline - self._clock()
        delay = min(max(0.0, float(self._RETRY_DELAY_SECONDS)) * (2 ** attempt), self._RETRY_MAX_DELAY_SECONDS)
        if remaining - delay <= 0.02:
            return False
        if delay > 0:
            time.sleep(delay)
        return (deadline - self._clock()) > 0.01

    def _post_embed(
        self,
        client,
        payload: dict[str, Any],
        *,
        allow_retry: bool,
        deadline: float | None = None,
    ) -> list[dict[str, Any]]:
        s = self.settings
        assert_payload_size(payload, MAX_EMBED_REQUEST_BYTES, '向量嵌入请求')
        headers = build_outbound_headers(s.embedding_key)
        url = s.embedding_url + '/embeddings'
        eff_deadline = deadline if deadline is not None else (self._clock() + 25.0)
        max_retries = 1 if allow_retry else 0
        attempt = 0
        while True:
            remaining = eff_deadline - self._clock()
            if remaining <= 0:
                raise sanitized_http_error(httpx.ReadTimeout('timeout'), 'embedding') from None
            try:
                req_kwargs: dict[str, Any] = {'headers': headers, 'json': payload}
                if isinstance(client, _REAL_HTTPX_CLIENT):
                    req_kwargs['timeout'] = httpx.Timeout(min(25.0, max(0.05, remaining)), read=max(0.05, remaining))
                body = _bounded_json(client, 'POST', url, limit=MAX_EMBED_RESPONSE_BYTES, **req_kwargs)
                data = body.get('data') if isinstance(body, dict) else None
                if not isinstance(data, list):
                    raise ValueError('向量嵌入响应格式无效')
                return data
            except httpx.HTTPStatusError as error:
                status = getattr(getattr(error, 'response', None), 'status_code', None)
                if status in RETRYABLE_HTTP_STATUSES and self._backoff_if_budget_allows(attempt, max_retries, eff_deadline):
                    attempt += 1
                    continue
                raise sanitized_http_error(error, 'embedding') from None
            except httpx.TransportError as error:
                if self._backoff_if_budget_allows(attempt, max_retries, eff_deadline):
                    attempt += 1
                    continue
                raise sanitized_http_error(error, 'embedding') from None
            except httpx.HTTPError as error:
                raise sanitized_http_error(error, 'embedding') from None
            except json.JSONDecodeError:
                raise ValueError('向量嵌入响应不是合法 JSON') from None

    @observed('embedding')
    def embed(self, texts: list[str], input_type: str = "passage") -> list[list[float]]:
        from .retrieval import local_vector
        s = self.settings
        if not s.embedding_key:
            return [local_vector(t) for t in texts]
        if not texts:
            return []

        real_http = _is_real_httpx_client()
        prepared = [minimized(t, 'content') for t in texts]
        resolved: list[list[float] | None] = [None] * len(prepared)
        missing: list[tuple[int, str, str | None]] = []

        if real_http:
            cache_keys = [self._embed_cache_key(m_text, input_type) for m_text in prepared]
            cached_map = self.redis_cache.get_json_many(cache_keys)
            cache_hits = 0
            cache_misses = 0
            for idx, (m_text, cache_key) in enumerate(zip(prepared, cache_keys)):
                cached = cached_map.get(cache_key)
                if _valid_vector(cached):
                    resolved[idx] = cached
                    cache_hits += 1
                else:
                    missing.append((idx, m_text, cache_key))
                    cache_misses += 1
            record_embedding_cache(hits=cache_hits, misses=cache_misses)
            if not missing:
                vectors = [v for v in resolved if v is not None]
                if len({len(v) for v in vectors}) != 1:
                    raise ValueError('向量维度不一致')
                return vectors
        else:
            missing = [(idx, m_text, None) for idx, m_text in enumerate(prepared)]

        # 同批次重复文本只发送一次远端嵌入，再回填全部索引。
        unique_order: list[tuple[str, str | None, list[int]]] = []
        unique_lookup: dict[str, int] = {}
        for orig_idx, m_text, cache_key in missing:
            pos = unique_lookup.get(m_text)
            if pos is None:
                unique_lookup[m_text] = len(unique_order)
                unique_order.append((m_text, cache_key, [orig_idx]))
            else:
                unique_order[pos][2].append(orig_idx)

        embed_is_probe, embed_gen = self._check_embed_circuit()
        recorded_outcome = False
        to_cache: list[tuple[str, list[float]]] = []
        deadline = self._clock() + 25.0
        try:
            with self._http_client('embed') as client:
                for start in range(0, len(unique_order), 32):
                    slice_items = unique_order[start:start + 32]
                    batch = [item[0] for item in slice_items]
                    payload = {'model': s.embedding_model, 'input': batch}
                    if s.embedding_model.startswith('nvidia/'):
                        payload.update(input_type=input_type, truncate='END')
                    # 审计仅含供应商、用途、数量和字节，不含待嵌入文本。
                    audit(s.embedding_url, 'embedding.' + input_type, len(batch), payload)
                    allow_retry = real_http and len(batch) == 1
                    try:
                        data = self._post_embed(client, payload, allow_retry=allow_retry, deadline=deadline)
                    except httpx.HTTPStatusError as error:
                        status = getattr(getattr(error, 'response', None), 'status_code', None)
                        if len(batch) <= 1 or status not in (413, 422, 500):
                            raise
                        data = []
                        for text in batch:
                            single_payload = dict(payload)
                            single_payload['input'] = [text]
                            audit(s.embedding_url, 'embedding.' + input_type, 1, single_payload)
                            data.extend(self._post_embed(client, single_payload, allow_retry=real_http, deadline=deadline))
                    if any(
                        not isinstance(item, dict)
                        or isinstance(item.get('index'), bool)
                        or not isinstance(item.get('index'), int)
                        for item in data
                    ):
                        raise ValueError('向量嵌入响应格式无效')
                    data.sort(key=lambda x: x['index'])
                    if len(data) != len(batch):
                        raise ValueError('向量数量不匹配')
                    for (_, cache_key, orig_indices), item in zip(slice_items, data):
                        vector = item.get('embedding')
                        if not _valid_vector(vector):
                            raise ValueError('非法向量结果')
                        for orig_idx in orig_indices:
                            resolved[orig_idx] = vector
                        if real_http and cache_key:
                            to_cache.append((cache_key, vector))
            self._record_embed_success(is_probe=embed_is_probe, generation=embed_gen)
            recorded_outcome = True
        except httpx.HTTPError as error:
            if _is_circuit_failure(error):
                self._record_embed_failure(is_probe=embed_is_probe, generation=embed_gen)
                recorded_outcome = True
            raise sanitized_http_error(error, 'embedding') from None
        finally:
            if not recorded_outcome:
                self._embed_breaker.release_probe(is_probe=embed_is_probe, generation=embed_gen)
        if to_cache:
            self.redis_cache.set_json_many(to_cache, ttl_seconds=86400)

        result = [v for v in resolved if v is not None]
        if len(result) != len(texts) or len({len(v) for v in result}) != 1:
            raise ValueError('向量维度不一致')
        return result

    @observed('llm')
    def complete(self, system: str, payload: dict[str, Any]) -> dict[str, Any]:
        s = self.settings
        if not s.llm_key:
            raise RuntimeError('未配置真实模型')
        payload = minimized(payload)
        data = {'model': s.llm_model, 'max_completion_tokens': 2048, 'stream': False,
                'messages': [{'role': 'system', 'content': system}, {'role': 'user', 'content': json.dumps(payload, ensure_ascii=False)}]}
        # 星火兼容接口无须强制 response_format/temperature；其余供应商保留 JSON mode。
        if not s.llm_model.startswith('spark-'):
            data['response_format'] = {'type': 'json_object'}
        assert_payload_size(data, MAX_LLM_REQUEST_BYTES, '模型请求')
        headers = build_outbound_headers(s.llm_key)
        audit(s.llm_url, 'completion', len(payload.get('authorizedEvidence', [])), payload)

        llm_is_probe, llm_gen = self._check_llm_circuit()
        recorded_outcome = False
        attempted = False
        deadline = self._clock() + max(0.05, float(s.llm_timeout_seconds))
        url = s.llm_url + '/chat/completions'
        try:
            attempt = 0
            while True:
                remaining = deadline - self._clock()
                if remaining <= 0:
                    raise sanitized_http_error(httpx.ReadTimeout('timeout'), 'llm') from None
                attempted = True
                try:
                    with self._http_client('llm', read_timeout=remaining) as client:
                        req_kwargs: dict[str, Any] = {'headers': headers, 'json': data}
                        if isinstance(client, _REAL_HTTPX_CLIENT) and _is_real_httpx_client():
                            req_kwargs['timeout'] = httpx.Timeout(min(30.0, max(0.05, remaining)), read=max(0.05, remaining))
                        result = _bounded_json(client, 'POST', url, limit=MAX_LLM_RESPONSE_BYTES, **req_kwargs)
                    break
                except httpx.HTTPStatusError as error:
                    status = getattr(getattr(error, 'response', None), 'status_code', None)
                    if status in RETRYABLE_HTTP_STATUSES and self._backoff_if_budget_allows(attempt, self._MAX_RETRIES, deadline):
                        attempt += 1
                        continue
                    raise
                except httpx.TransportError:
                    if self._backoff_if_budget_allows(attempt, self._MAX_RETRIES, deadline):
                        attempt += 1
                        continue
                    raise
            try:
                content = result['choices'][0]['message']['content']
            except (KeyError, IndexError, TypeError):
                raise ValueError('模型输出无效或超限') from None
            if not isinstance(content, str) or len(content) > 20000:
                raise ValueError('模型输出无效或超限')
            self._record_llm_success(is_probe=llm_is_probe, generation=llm_gen)
            recorded_outcome = True
            return self.parse_json_content(content)
        except httpx.HTTPError as error:
            if attempted and _is_circuit_failure(error):
                self._record_llm_failure(is_probe=llm_is_probe, generation=llm_gen)
                recorded_outcome = True
            raise sanitized_http_error(error, 'llm') from None
        except json.JSONDecodeError:
            raise ValueError('模型输出不是合法 JSON') from None
        finally:
            if not recorded_outcome:
                self._llm_breaker.release_probe(is_probe=llm_is_probe, generation=llm_gen)

    def stream_complete(self, system: str, payload: dict[str, Any]):
        """读取 OpenAI 兼容供应商的真实 SSE 分块；调用方负责消费到结束或主动关闭。"""
        started = time.perf_counter(); operation = 'llm'; succeeded = False
        with lock:
            counts[operation + '.calls'] += 1
        s = self.settings
        recorded_outcome = False
        circuit_acquired = False
        llm_is_probe = False
        llm_gen: int | None = None
        attempted = False
        try:
            if not s.llm_key:
                raise RuntimeError('未配置真实模型')
            payload = minimized(payload)
            data = {'model': s.llm_model, 'max_completion_tokens': 2048, 'stream': True,
                    'messages': [{'role': 'system', 'content': system}, {'role': 'user', 'content': json.dumps(payload, ensure_ascii=False)}]}
            if not s.llm_model.startswith('spark-'):
                data['response_format'] = {'type': 'json_object'}
            assert_payload_size(data, MAX_LLM_REQUEST_BYTES, '模型请求')
            headers = build_outbound_headers(s.llm_key, extra={'Accept-Encoding': 'identity'})
            audit(s.llm_url, 'completion.stream', len(payload.get('authorizedEvidence', [])), payload)

            llm_is_probe, llm_gen = self._check_llm_circuit()
            circuit_acquired = True
            deadline = self._clock() + max(0.05, float(s.llm_timeout_seconds))
            url = s.llm_url + '/chat/completions'
            streaming_started = False
            total = 0; finish_reason = None; saw_done = False

            attempt = 0
            while True:
                remaining = deadline - self._clock()
                if remaining <= 0:
                    raise sanitized_http_error(httpx.ReadTimeout('timeout'), 'llm') from None
                attempted = True
                try:
                    with self._http_client('llm', read_timeout=remaining) as client:
                        req_kwargs: dict[str, Any] = {'headers': headers, 'json': data}
                        if isinstance(client, _REAL_HTTPX_CLIENT) and _is_real_httpx_client():
                            req_kwargs['timeout'] = httpx.Timeout(min(30.0, max(0.05, remaining)), read=max(0.05, remaining))
                        with client.stream('POST', url, **req_kwargs) as response:
                            response.raise_for_status()
                            resp_headers = getattr(response, 'headers', None)
                            if resp_headers is not None:
                                encoding = resp_headers.get('content-encoding', 'identity').strip().lower()
                                if encoding not in ('', 'identity'):
                                    raise ValueError('供应商响应编码不受支持')
                                length = resp_headers.get('content-length')
                                if length is not None and (
                                    not _CONTENT_LENGTH_RE.fullmatch(length.strip())
                                    or int(length.strip()) > MAX_STREAM_RESPONSE_BYTES
                                ):
                                    raise ValueError('供应商响应超过容量限制')
                            # 响应头确认成功后进入流式正文消费，后续禁止重试。
                            streaming_started = True
                            for line in iter_bounded_sse_lines(
                                response,
                                max_line_bytes=MAX_STREAM_LINE_BYTES,
                                max_total_bytes=MAX_STREAM_RESPONSE_BYTES,
                                deadline=deadline,
                                clock=self._clock,
                                line_error=lambda: ValueError('模型流式行超限'),
                                total_error=lambda: ValueError('供应商响应超过容量限制'),
                                timeout_error=lambda: sanitized_http_error(httpx.ReadTimeout('stream timeout'), 'llm'),
                            ):
                                if not line or line.startswith(':'):
                                    continue
                                if not line.startswith('data:'):
                                    continue
                                body = line[5:].strip()
                                if body == '[DONE]':
                                    saw_done = True
                                    break
                                try:
                                    chunk = json.loads(body)
                                except (TypeError, ValueError):
                                    raise ValueError('模型流式数据无效') from None
                                choices = chunk.get('choices') if isinstance(chunk, dict) else None
                                if not isinstance(choices, list) or not choices:
                                    continue
                                choice = choices[0]
                                if not isinstance(choice, dict):
                                    raise ValueError('模型流式数据无效')
                                reason = choice.get('finish_reason')
                                if reason not in (None, ''):
                                    if reason != 'stop':
                                        raise ValueError('模型流式未正常结束')
                                    finish_reason = reason
                                raw_delta = choice.get('delta')
                                if raw_delta is not None and not isinstance(raw_delta, dict):
                                    raise ValueError('模型流式数据无效')
                                raw_content = (raw_delta or {}).get('content')
                                content = '' if raw_content is None else raw_content
                                if not isinstance(content, str):
                                    raise ValueError('模型流式内容无效')
                                total += len(content.encode('utf-8'))
                                if total > 20000:
                                    raise ValueError('模型输出无效或超限')
                                if content:
                                    yield content
                    break
                except httpx.HTTPStatusError as error:
                    status = getattr(getattr(error, 'response', None), 'status_code', None)
                    if not streaming_started and status in RETRYABLE_HTTP_STATUSES and self._backoff_if_budget_allows(attempt, self._MAX_RETRIES, deadline):
                        attempt += 1
                        continue
                    raise
                except httpx.TransportError:
                    if not streaming_started and self._backoff_if_budget_allows(attempt, self._MAX_RETRIES, deadline):
                        attempt += 1
                        continue
                    raise
            if finish_reason != 'stop' or not saw_done:
                raise ValueError('模型流式未正常结束')
            self._record_llm_success(is_probe=llm_is_probe, generation=llm_gen)
            recorded_outcome = True
            succeeded = True
        except httpx.HTTPError as error:
            safe_error = sanitized_http_error(error, 'llm')
            if circuit_acquired and attempted and _is_circuit_failure(safe_error):
                self._record_llm_failure(is_probe=llm_is_probe, generation=llm_gen)
                recorded_outcome = True
            failure(operation, safe_error)
            raise safe_error from None
        except Exception as error:
            failure(operation, error)
            raise
        finally:
            if circuit_acquired and not recorded_outcome:
                self._llm_breaker.release_probe(is_probe=llm_is_probe, generation=llm_gen)
            elapsed_ms = (time.perf_counter() - started) * 1000.0
            with lock:
                if succeeded:
                    counts[operation + '.last_success_at'] = time.time()
                counts[operation + '.duration_ms'] += round(elapsed_ms)
            record_latency(operation, elapsed_ms)

    @staticmethod
    def parse_json_content(content: str) -> dict[str, Any]:
        content = content.strip()
        if content.startswith('```'):
            content = re.sub(r'^```(?:json)?\s*|\s*```$', '', content).strip()
        try:
            result = json.loads(content)
        except json.JSONDecodeError:
            fenced = re.search(r'```(?:json)?\s*(\{.*?\})\s*```', content, re.DOTALL)
            if fenced:
                try:
                    result = json.loads(fenced.group(1))
                except json.JSONDecodeError:
                    raise ValueError('模型输出不是合法 JSON') from None
            else:
                start = content.find('{')
                if start < 0:
                    raise ValueError('模型输出不是合法 JSON') from None
                decoder = json.JSONDecoder()
                try:
                    result, end = decoder.raw_decode(content, start)
                except json.JSONDecodeError:
                    raise ValueError('模型输出不是合法 JSON') from None
                trailing = content[end:].strip()
                if trailing and ('{' in trailing or '}' in trailing):
                    raise ValueError('模型返回多个或残缺 JSON 对象')
        if not isinstance(result, dict):
            raise ValueError('模型应返回 JSON 对象')
        if _contains_surrogate(result):
            raise ValueError('模型返回包含非法 Unicode 代理字符')
        return result


class EmbeddingProvider:
    """负责向量嵌入；不向调用方暴露聊天生成。"""
    def __init__(self, core: _ProviderCore):
        self._core = core

    @property
    def vector_mode(self):
        return self._core.vector_mode

    @property
    def model_tag(self):
        return self._core.model_tag

    @property
    def redis_cache(self) -> RedisCache:
        return self._core.redis_cache

    @property
    def redis_connected(self) -> bool:
        return self._core.redis_connected

    def embed(self, texts: list[str], input_type: str = "passage") -> list[list[float]]:
        return self._core.embed(texts, input_type)

    def reset_circuit_breakers(self) -> None:
        self._core.reset_circuit_breakers()

    def close(self) -> None:
        self._core.close()


class ChatProvider:
    """负责一次性/流式聊天生成和 JSON 内容解析。"""
    def __init__(self, core: _ProviderCore):
        self._core = core

    def complete(self, system: str, payload: dict[str, Any]) -> dict[str, Any]:
        return self._core.complete(system, payload)

    def stream_complete(self, system: str, payload: dict[str, Any]):
        return self._core.stream_complete(system, payload)

    def reset_circuit_breakers(self) -> None:
        self._core.reset_circuit_breakers()

    @staticmethod
    def parse_json_content(content: str) -> dict[str, Any]:
        return _ProviderCore.parse_json_content(content)


class Provider:
    """兼容外观：旧调用方继续使用 Provider，新代码可依赖窄 Provider。"""
    def __init__(self, settings: Settings):
        self.settings = settings
        self._core = _ProviderCore(settings)
        self.chat = ChatProvider(self._core)
        self.embedding = EmbeddingProvider(self._core)

    @property
    def vector_mode(self):
        return self.embedding.vector_mode

    @property
    def model_tag(self):
        return self.embedding.model_tag

    @property
    def redis_cache(self) -> RedisCache:
        return self.embedding.redis_cache

    @property
    def redis_connected(self) -> bool:
        return self.embedding.redis_connected

    def embed(self, texts: list[str], input_type: str = "passage") -> list[list[float]]:
        return self.embedding.embed(texts, input_type)

    def complete(self, system: str, payload: dict[str, Any]) -> dict[str, Any]:
        return self.chat.complete(system, payload)

    def stream_complete(self, system: str, payload: dict[str, Any]):
        return self.chat.stream_complete(system, payload)

    def reset_circuit_breakers(self) -> None:
        self._core.reset_circuit_breakers()

    def circuit_breaker_snapshot(self) -> dict[str, Any]:
        return self._core.circuit_breaker_snapshot()

    def close(self) -> None:
        self._core.close()

    @staticmethod
    def parse_json_content(content: str) -> dict[str, Any]:
        return ChatProvider.parse_json_content(content)
