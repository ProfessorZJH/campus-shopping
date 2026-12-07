from __future__ import annotations

import contextvars
import hashlib
import hmac
import json
import math
import re
import secrets
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Mapping

import httpx
from pydantic import BaseModel, ConfigDict, Field, field_validator

from .agent_contract import AgentContractError, SearchProductsArguments
from .agent_provider import OpenAICompatibleToolModel
from .agent_runtime import AgentModelError, _looks_like_plain_text_tool_call
from .observability import (
    logger,
    redact_sensitive_text,
    request_id as obs_request_id,
    span_id as obs_span_id,
    trace_id as obs_trace_id,
)
from .provider import current_traceparent, has_control_chars, sanitize_traceparent

PROTOCOL_VERSION = "1.0"
MAX_QUESTION = 2000
MAX_TOOL_CALLS = 8
MAX_ROUND_TRIPS = 4
MAX_BODY_TEXT = 12000
MAX_CACHED_STATES = 512
MAX_TOOL_RESULT_BYTES = 65_536
MAX_TOOL_ARGUMENTS_BYTES = 65_536
MAX_CONVERSATION_BYTES = 262_144
DEFAULT_MAX_TURN_SECONDS = 60.0
MAX_TURN_SECONDS_LIMIT = 600.0
_HEX_CHARS = frozenset("0123456789abcdef")
_SAFE_ERROR_CODE_RE = re.compile(r"^[A-Z][A-Z0-9_]{0,63}$")
_SURROGATE_OR_NUL_RE = re.compile(r"[\x00\ud800-\udfff]")
_CONTROL_OR_SURROGATE_RE = re.compile(r"[\x00-\x1f\x7f\ud800-\udfff]")
_PICKUP_PIN_RE = re.compile(
    r"""(?i)(?:["']?(?:pickup[_-]?pin|pin[_-]?code|pickup[_-]?code)["']?\s*(?:[:=]\s*["']?[A-Za-z0-9-]{4,16}["']?|\s+\d{6}\b)"""
    r"""|(?:取件码|自提码|核销码)\s*(?:[:：=]\s*[A-Za-z0-9-]{4,16}|\s+\d{6}\b))"""
)
_PREF_KEY_TOKEN_RE = re.compile(r"(?<![A-Za-z0-9])(?:sk|rk|pk|nvapi)-[A-Za-z0-9._-]{4,}")
MAX_JSON_DEPTH = 64
_SENSITIVE_ANSWER_RE = re.compile(
    r"(?i)\bBearer\s+\S+|(?<![A-Za-z0-9])(?:sk|rk|pk|nvapi)-[A-Za-z0-9._-]{4,}|"
    r"[\"']?(?:x-service-key|x-api-key|service[_-]?key|api[_-]?key)[\"']?\s*[:=]\s*\S+|"
    r"[a-z][a-z0-9+.-]*://[^/\s@]+@|"
    r"[\"']?(?:pickup[_-]?pin|pin[_-]?code|pickup[_-]?code)[\"']?\s*(?:[:=]\s*[\"']?[A-Za-z0-9-]{4,16}[\"']?|\s+\d{6}\b)|"
    r"(?:取件码|自提码|核销码)\s*(?:[:：=]\s*[A-Za-z0-9-]{4,16}|\s+\d{6}\b)"
)


def _reject_json_constant(token: str) -> Any:
    raise ValueError(f"forbidden json constant: {token}")


def _assert_max_json_depth(value: Any, *, max_depth: int = MAX_JSON_DEPTH) -> None:
    """迭代校验 JSON 容器嵌套深度，避免深层嵌套载荷绕过容量限制或触发 RecursionError。"""
    stack: list[tuple[Any, int]] = [(value, 0)]
    while stack:
        current, depth = stack.pop()
        if depth > max_depth:
            raise ValueError("json nesting depth exceeded")
        if isinstance(current, dict):
            next_depth = depth + 1
            for item in current.values():
                if isinstance(item, (dict, list)):
                    stack.append((item, next_depth))
        elif isinstance(current, list):
            next_depth = depth + 1
            for item in current:
                if isinstance(item, (dict, list)):
                    stack.append((item, next_depth))


def _message_utf8_bytes(message: Mapping[str, Any]) -> int:
    _assert_max_json_depth(message)
    return len(
        json.dumps(message, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
    )


def _is_safe_ascii_secret(value: Any) -> bool:
    return (
        isinstance(value, str)
        and bool(value)
        and value == value.strip()
        and all(32 <= ord(ch) < 127 for ch in value)
    )


def _sanitize_error_code(code: Any, fallback: str = "AI_UNAVAILABLE") -> str:
    """只允许稳定大写错误码通过，确保桥接错误响应绝不泄露凭据、取件码或下游正文。"""
    if isinstance(code, str) and _SAFE_ERROR_CODE_RE.fullmatch(code):
        return code
    return fallback


def _sanitize_log_field(value: Any, max_len: int = 80) -> str:
    if value is None:
        return ""
    masked = _PICKUP_PIN_RE.sub("[REDACTED]", str(value))
    masked = _PREF_KEY_TOKEN_RE.sub("[REDACTED]", masked)
    cleaned = redact_sensitive_text(masked, max_len=max_len)
    return _CONTROL_OR_SURROGATE_RE.sub(" ", cleaned)[:max_len]


def _redact_bridge_answer(value: str) -> str:
    cleaned = _SURROGATE_OR_NUL_RE.sub("", value)
    if _SENSITIVE_ANSWER_RE.search(cleaned):
        redacted_lines: list[str] = []
        for line in cleaned.splitlines():
            part = _PICKUP_PIN_RE.sub("[REDACTED]", line)
            part = _PREF_KEY_TOKEN_RE.sub("[REDACTED]", part)
            part = redact_sensitive_text(part) if _SENSITIVE_ANSWER_RE.search(part) else part
            redacted_lines.append(part)
        cleaned = "\n".join(redacted_lines)
    return cleaned.strip()


def _reject_control_chars(value: str | None, label: str = "field", *, forbid_pipe: bool = False) -> str | None:
    if value is None:
        return None
    if has_control_chars(value) or _SURROGATE_OR_NUL_RE.search(value):
        raise ValueError(f"{label} contains forbidden control characters")
    if forbid_pipe and "|" in value:
        raise ValueError(f"{label} contains forbidden delimiter")
    return value


def _is_hex_sha256(value: str | None) -> bool:
    return isinstance(value, str) and len(value) == 64 and all(ch in _HEX_CHARS for ch in value)


class RuntimeBridgeError(RuntimeError):
    def __init__(self, code: str, status: int = 422):
        safe_code = _sanitize_error_code(code, fallback="AI_UNAVAILABLE")
        super().__init__(safe_code)
        self.code = safe_code
        self.status = status


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, populate_by_name=True)


class RuntimeToolDefinition(StrictModel):
    name: str = Field(min_length=1, max_length=64)
    description: str = Field(default="", max_length=1000)
    parameters: dict[str, Any] = Field(default_factory=dict)
    readOnly: bool = True

    @field_validator("name")
    @classmethod
    def safe_name(cls, value: str) -> str:
        _reject_control_chars(value, "tool name")
        return value


class RuntimeScope(StrictModel):
    userId: str = Field(min_length=1, max_length=64)
    identityKind: str = Field(pattern=r"^(consumer|merchant)$")
    identityId: str | None = Field(default=None, max_length=64)
    authorizedMerchantIds: list[str] = Field(default_factory=list, max_length=100)
    permissions: list[str] = Field(default_factory=list, max_length=100)
    conversationId: str = Field(min_length=1, max_length=64)
    turnToken: str = Field(min_length=1, max_length=256)
    turnExpiresAt: float

    @field_validator("userId", "identityId", "conversationId", "turnToken")
    @classmethod
    def safe_scope_ids(cls, value: str | None) -> str | None:
        return _reject_control_chars(value, "scope identifier")

    @field_validator("authorizedMerchantIds", "permissions")
    @classmethod
    def safe_scope_lists(cls, values: list[str]) -> list[str]:
        for item in values:
            _reject_control_chars(item, "scope list item")
        return values

    @field_validator("turnExpiresAt")
    @classmethod
    def finite_expiry(cls, value: float) -> float:
        if not math.isfinite(value) or value <= 0:
            raise ValueError("invalid expiry")
        return value


class RuntimeToolResult(StrictModel):
    callId: str = Field(min_length=1, max_length=128)
    name: str = Field(min_length=1, max_length=64)
    result: dict[str, Any]
    errorCode: str | None = Field(default=None, max_length=64)

    @field_validator("callId", "name", "errorCode")
    @classmethod
    def safe_result_ids(cls, value: str | None) -> str | None:
        return _reject_control_chars(value, "tool result identifier")


class RuntimeBridgeRequest(StrictModel):
    protocolVersion: str = Field(default=PROTOCOL_VERSION, min_length=1, max_length=16)
    runId: str = Field(min_length=1, max_length=64)
    requestId: str = Field(min_length=1, max_length=128)
    phase: str = Field(pattern=r"^(START|CONTINUE)$")
    question: str | None = Field(default=None, max_length=MAX_QUESTION)
    continuationId: str | None = Field(default=None, max_length=128)
    scope: RuntimeScope
    allowedTools: list[RuntimeToolDefinition] = Field(default_factory=list, max_length=8)
    toolResults: list[RuntimeToolResult] = Field(default_factory=list, max_length=8)

    @field_validator("runId", "requestId")
    @classmethod
    def safe_canonical_ids(cls, value: str) -> str:
        _reject_control_chars(value, "canonical identifier", forbid_pipe=True)
        return value

    @field_validator("protocolVersion", "continuationId")
    @classmethod
    def safe_header_fields(cls, value: str | None) -> str | None:
        return _reject_control_chars(value, "protocol field")

    @field_validator("question")
    @classmethod
    def question_trimmed(cls, value: str | None) -> str | None:
        if value is not None:
            cleaned = _SURROGATE_OR_NUL_RE.sub("", value).strip()
            if not cleaned:
                raise ValueError("question required")
            return cleaned
        return value


class RuntimeToolCall(StrictModel):
    callId: str = Field(min_length=1, max_length=128)
    name: str = Field(min_length=1, max_length=64)
    arguments: dict[str, Any]


class RuntimeBridgeResponse(StrictModel):
    protocolVersion: str = PROTOCOL_VERSION
    runId: str
    requestId: str
    status: str
    continuationId: str | None = None
    toolCalls: list[RuntimeToolCall] = Field(default_factory=list)
    answer: str | None = Field(default=None, max_length=MAX_BODY_TEXT)
    evidenceStatus: str = "STUB"
    usage: dict[str, int] = Field(default_factory=dict)
    durationMs: int = 0
    errorCode: str | None = None


@dataclass
class _Continuation:
    run_id: str
    scope_fingerprint: str
    messages: list[dict[str, Any]]
    tools: list[dict[str, Any]]
    expires_at: float
    tool_calls: int = 0
    rounds: int = 0
    pending_calls: tuple[tuple[str, str], ...] = ()


def _canonical(run_id: str, request_id: str, expires: float) -> bytes:
    if (
        not isinstance(run_id, str)
        or not run_id
        or has_control_chars(run_id)
        or _SURROGATE_OR_NUL_RE.search(run_id)
        or "|" in run_id
        or not isinstance(request_id, str)
        or not request_id
        or has_control_chars(request_id)
        or _SURROGATE_OR_NUL_RE.search(request_id)
        or "|" in request_id
        or isinstance(expires, bool)
        or not isinstance(expires, (int, float))
        or not math.isfinite(expires)
        or float(expires) <= 0
    ):
        raise ValueError("invalid signature canonical input")
    return f"{run_id}|{request_id}|{expires:.6f}".encode("utf-8")


def capability_signature(service_key: str, run_id: str, request_id: str, expires: float) -> str:
    if not _is_safe_ascii_secret(service_key):
        raise ValueError("invalid service key")
    return hmac.new(service_key.encode("utf-8"), _canonical(run_id, request_id, expires), hashlib.sha256).hexdigest()


def _fingerprint(scope: RuntimeScope, tools: list[RuntimeToolDefinition]) -> str:
    payload = {"scope": scope.model_dump(mode="json"), "tools": [tool.model_dump(mode="json") for tool in tools]}
    return hashlib.sha256(json.dumps(payload, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


class RuntimeBridge:
    def __init__(
        self,
        settings: Any,
        model: Any | None = None,
        *,
        max_cached_states: int = MAX_CACHED_STATES,
        max_turn_seconds: float = DEFAULT_MAX_TURN_SECONDS,
    ):
        if (
            isinstance(max_turn_seconds, bool)
            or not isinstance(max_turn_seconds, (int, float))
            or not math.isfinite(max_turn_seconds)
            or not 0 < float(max_turn_seconds) <= MAX_TURN_SECONDS_LIMIT
        ):
            raise ValueError("max_turn_seconds must be a finite value in (0, 600]")
        self.settings = settings
        self.model = model or OpenAICompatibleToolModel(settings)
        self._max_cached_states = max(1, max_cached_states)
        self._max_consumed_signatures = max(4096, self._max_cached_states * 8)
        self._max_turn_seconds = float(max_turn_seconds)
        self._lock = threading.RLock()
        self._continuations: dict[str, _Continuation] = {}
        self._responses: dict[tuple[str, str], tuple[float, str, RuntimeBridgeResponse]] = {}
        self._consumed_signatures: dict[str, tuple[float, tuple[str, str], str]] = {}
        self._inflight_requests: set[tuple[str, str]] = set()
        self._inflight_starts: set[tuple[str, str]] = set()
        self._inflight_continuations: set[str] = set()
        self._turns_total = 0
        self._turns_failed = 0

    def close(self) -> None:
        close_fn = getattr(self.model, "close", None)
        if callable(close_fn):
            try:
                close_fn()
            except Exception:
                pass

    def diagnostics(self) -> dict[str, Any]:
        """返回脱敏后的桥接运行指标，绝不暴露问题、凭据、工具载荷或下游正文。"""
        with self._lock:
            return {
                "activeContinuations": len(self._continuations),
                "cachedResponses": len(self._responses),
                "inflightRequests": len(self._inflight_requests),
                "turnsTotal": self._turns_total,
                "turnsFailed": self._turns_failed,
            }

    def _prune_locked(self, now: float) -> None:
        expired_cont = [cid for cid, item in self._continuations.items() if item.expires_at <= now]
        for cid in expired_cont:
            self._continuations.pop(cid, None)

        expired_resp = [key for key, item in self._responses.items() if item[0] <= now]
        for key in expired_resp:
            self._responses.pop(key, None)
        while len(self._responses) > self._max_cached_states:
            self._responses.pop(next(iter(self._responses)), None)

        expired_sigs = [sig for sig, item in self._consumed_signatures.items() if item[0] <= now]
        for sig in expired_sigs:
            self._consumed_signatures.pop(sig, None)
        while len(self._consumed_signatures) > self._max_consumed_signatures:
            self._consumed_signatures.pop(next(iter(self._consumed_signatures)), None)

    def _evidence_status(self) -> str:
        llm_url = str(getattr(self.settings, "llm_url", "") or "")
        llm_key = str(getattr(self.settings, "llm_key", "") or "")
        if isinstance(self.model, OpenAICompatibleToolModel) and bool(llm_key) and llm_url.startswith("https://"):
            return "REAL"
        return "STUB"

    def _auth(
        self,
        request: RuntimeBridgeRequest,
        service_key: str,
        capability: str | None,
        signature: str | None,
        capability_digest: str | None,
        traceparent: str | None = None,
    ) -> str | None:
        configured_key = getattr(self.settings, "api_key", "")
        expected_valid = _is_safe_ascii_secret(configured_key)
        supplied_valid = _is_safe_ascii_secret(service_key)
        expected_key_bytes = configured_key.encode("utf-8") if expected_valid else b""
        supplied_key_bytes = service_key.encode("utf-8", errors="replace") if isinstance(service_key, str) else b""
        key_matched = hmac.compare_digest(supplied_key_bytes, expected_key_bytes)
        if not (expected_valid and supplied_valid and key_matched):
            raise RuntimeBridgeError("AUTH_INVALID", 401)
        if (
            not isinstance(capability, str)
            or not capability.strip()
            or len(capability) > 256
            or has_control_chars(capability)
            or _SURROGATE_OR_NUL_RE.search(capability)
            or not _is_hex_sha256(signature)
            or not _is_hex_sha256(capability_digest)
        ):
            raise RuntimeBridgeError("AUTH_INVALID", 401)
        try:
            expected_digest = hashlib.sha256(capability.encode("utf-8")).hexdigest()
        except UnicodeEncodeError:
            raise RuntimeBridgeError("AUTH_INVALID", 401) from None
        if not hmac.compare_digest(expected_digest.encode("ascii"), capability_digest.encode("ascii")):
            raise RuntimeBridgeError("AUTH_INVALID", 401)
        try:
            expected = capability_signature(service_key, request.runId, request.requestId, request.scope.turnExpiresAt)
        except ValueError:
            raise RuntimeBridgeError("AUTH_INVALID", 401) from None
        if not hmac.compare_digest(expected.encode("ascii"), signature.encode("ascii")):
            raise RuntimeBridgeError("AUTH_INVALID", 401)
        if traceparent is not None:
            clean_tp = sanitize_traceparent(traceparent)
            if clean_tp is None:
                raise RuntimeBridgeError("INVALID_HEADER", 422)
        else:
            clean_tp = current_traceparent()
        if request.protocolVersion != PROTOCOL_VERSION:
            raise RuntimeBridgeError("PROTOCOL_UNSUPPORTED", 422)
        if request.scope.turnExpiresAt <= datetime.now(timezone.utc).timestamp():
            raise RuntimeBridgeError("TURN_LEASE_EXPIRED", 422)
        return clean_tp

    def _tools(self, definitions: list[RuntimeToolDefinition]) -> list[dict[str, Any]]:
        allowed = {"search_products"}
        result = []
        for item in definitions:
            if item.name not in allowed or not item.readOnly:
                raise RuntimeBridgeError("UNKNOWN_TOOL", 422)
            result.append({"type": "function", "function": {"name": item.name, "description": item.description, "parameters": item.parameters}})
        if not result:
            raise RuntimeBridgeError("NO_ALLOWED_TOOLS", 422)
        return result

    def _response(self, request: RuntimeBridgeRequest, **kwargs: Any) -> RuntimeBridgeResponse:
        return RuntimeBridgeResponse(runId=request.runId, requestId=request.requestId, **kwargs)

    def _call_model_with_budget(
        self,
        *,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]],
        metadata: dict[str, Any],
        turn_expires_at: float,
        deadline_mono: float,
        cancel_event: threading.Event | None,
        on_worker_detached=None,
    ) -> Any:
        """在独立守护线程中执行模型调用；若超时/取消时工作线程仍在运行，将许可所有权移交至工作线程退出时释放。"""
        done = threading.Event()
        outcome: dict[str, Any] = {}
        ctx = contextvars.copy_context()
        handoff_lock = threading.Lock()
        worker_finished = False
        exit_callbacks: list[Any] = []

        def _attach_detached_callback() -> None:
            if not callable(on_worker_detached):
                return
            cb = on_worker_detached()
            if not callable(cb):
                return
            run_now = False
            with handoff_lock:
                if worker_finished:
                    run_now = True
                else:
                    exit_callbacks.append(cb)
            if run_now:
                cb()

        def _worker() -> None:
            try:
                outcome["value"] = ctx.run(
                    lambda: self.model.complete(messages=messages, tools=tools, metadata=metadata)
                )
            except BaseException as exc:  # noqa: BLE001
                outcome["error"] = exc
            finally:
                nonlocal worker_finished
                with handoff_lock:
                    worker_finished = True
                    callbacks = list(exit_callbacks)
                    exit_callbacks.clear()
                done.set()
                for cb in callbacks:
                    try:
                        cb()
                    except Exception:
                        pass

        thread = threading.Thread(target=_worker, name="runtime-bridge-model", daemon=True)
        thread.start()
        while True:
            if cancel_event is not None and cancel_event.is_set():
                _attach_detached_callback()
                raise RuntimeBridgeError("RUN_CANCELLED", 499)
            if turn_expires_at <= datetime.now(timezone.utc).timestamp():
                _attach_detached_callback()
                raise RuntimeBridgeError("TURN_LEASE_EXPIRED", 422)
            remaining = deadline_mono - time.monotonic()
            if remaining <= 0:
                _attach_detached_callback()
                raise RuntimeBridgeError("UPSTREAM_TIMEOUT", 503)
            if done.wait(timeout=min(remaining, 0.02)):
                thread.join(timeout=0.05)
                break
        if cancel_event is not None and cancel_event.is_set():
            raise RuntimeBridgeError("RUN_CANCELLED", 499)
        if "error" in outcome:
            raise outcome["error"]
        return outcome["value"]

    def turn(
        self,
        request: RuntimeBridgeRequest,
        *,
        service_key: str,
        capability: str | None,
        signature: str | None,
        capability_digest: str | None = None,
        traceparent: str | None = None,
        deadline_seconds: float | None = None,
        cancel_event: threading.Event | None = None,
        on_worker_detached=None,
    ) -> RuntimeBridgeResponse:
        started = time.perf_counter()
        now = datetime.now(timezone.utc).timestamp()
        with self._lock:
            self._prune_locked(now)
            self._turns_total += 1
        try:
            clean_tp = self._auth(request, service_key, capability, signature, capability_digest, traceparent=traceparent)
        except RuntimeBridgeError:
            with self._lock:
                self._turns_failed += 1
            raise
        if cancel_event is not None and cancel_event.is_set():
            with self._lock:
                self._turns_failed += 1
            raise RuntimeBridgeError("RUN_CANCELLED", 499)

        key = (request.runId, request.requestId)
        try:
            for tool_def in request.allowedTools:
                _assert_max_json_depth(tool_def.parameters)
            for tool_res in request.toolResults:
                _assert_max_json_depth(tool_res.result)
            fingerprint = hashlib.sha256(
                (request.model_dump_json() + "|" + (capability_digest or "")).encode("utf-8")
            ).hexdigest()
            scope_fingerprint = _fingerprint(request.scope, request.allowedTools)
        except (TypeError, ValueError, UnicodeEncodeError, RecursionError):
            with self._lock:
                self._turns_failed += 1
            raise RuntimeBridgeError("INVALID_CONTINUE" if request.phase == "CONTINUE" else "INVALID_START", 422) from None

        with self._lock:
            now_lock = datetime.now(timezone.utc).timestamp()
            self._prune_locked(now_lock)
            prior = self._responses.get(key)
            if prior:
                if prior[1] != fingerprint:
                    self._turns_failed += 1
                    raise RuntimeBridgeError("REQUEST_CONFLICT", 409)
                return prior[2]
            if signature is not None:
                consumed = self._consumed_signatures.get(signature)
                if consumed is not None and consumed[0] > now_lock:
                    self._turns_failed += 1
                    raise RuntimeBridgeError("SIGNATURE_REPLAYED", 409)
            if key in self._inflight_requests:
                self._turns_failed += 1
                raise RuntimeBridgeError("REQUEST_IN_PROGRESS", 409)
            if request.phase == "START":
                if request.question is None or request.continuationId is not None or request.toolResults:
                    self._turns_failed += 1
                    raise RuntimeBridgeError("INVALID_START", 422)
                if len(self._continuations) + len(self._inflight_starts) >= self._max_cached_states:
                    self._turns_failed += 1
                    raise RuntimeBridgeError("RUNTIME_BUSY", 429)
                candidate_messages: list[dict[str, Any]] = [{"role": "user", "content": request.question}]
                try:
                    tools = self._tools(request.allowedTools)
                except RuntimeBridgeError:
                    self._turns_failed += 1
                    raise
                continuation_id = secrets.token_hex(16)
                prior_tool_calls = 0
                next_rounds = 1
                expected_state: _Continuation | None = None
                self._inflight_requests.add(key)
                self._inflight_starts.add(key)
            else:
                if not request.continuationId or request.continuationId not in self._continuations:
                    self._turns_failed += 1
                    raise RuntimeBridgeError("CONTINUATION_NOT_FOUND", 409)
                if request.continuationId in self._inflight_continuations:
                    self._turns_failed += 1
                    raise RuntimeBridgeError("CONTINUATION_IN_PROGRESS", 409)
                state = self._continuations[request.continuationId]
                if state.run_id != request.runId or state.scope_fingerprint != scope_fingerprint:
                    self._turns_failed += 1
                    raise RuntimeBridgeError("CONTINUATION_CONFLICT", 409)
                if request.question is not None or not request.toolResults:
                    self._turns_failed += 1
                    raise RuntimeBridgeError("INVALID_CONTINUE", 422)
                if not state.pending_calls or len(request.toolResults) != len(state.pending_calls):
                    self._turns_failed += 1
                    raise RuntimeBridgeError("INVALID_CONTINUE", 422)
                expected_calls = dict(state.pending_calls)
                results_by_id: dict[str, RuntimeToolResult] = {}
                for result in request.toolResults:
                    if result.callId in results_by_id or expected_calls.get(result.callId) != result.name:
                        self._turns_failed += 1
                        raise RuntimeBridgeError("INVALID_CONTINUE", 422)
                    results_by_id[result.callId] = result
                if state.rounds >= MAX_ROUND_TRIPS:
                    self._turns_failed += 1
                    raise RuntimeBridgeError("ROUND_TRIP_LIMIT", 422)
                if state.tool_calls >= MAX_TOOL_CALLS:
                    self._turns_failed += 1
                    raise RuntimeBridgeError("TOOL_CALL_LIMIT", 422)
                candidate_messages = list(state.messages)
                try:
                    total_msg_bytes = sum(_message_utf8_bytes(m) for m in candidate_messages)
                except (TypeError, ValueError, UnicodeEncodeError, RecursionError):
                    self._turns_failed += 1
                    raise RuntimeBridgeError("INVALID_CONTINUE", 422) from None
                for expected_id, _ in state.pending_calls:
                    matched = results_by_id[expected_id]
                    try:
                        _assert_max_json_depth(matched.result)
                        serialized_result = json.dumps(
                            matched.result,
                            ensure_ascii=False,
                            separators=(",", ":"),
                            allow_nan=False,
                        )
                        encoded_result = serialized_result.encode("utf-8")
                        tool_msg = {
                            "role": "tool",
                            "tool_call_id": matched.callId,
                            "name": matched.name,
                            "content": serialized_result,
                        }
                        tool_msg_bytes = _message_utf8_bytes(tool_msg)
                    except (TypeError, ValueError, UnicodeEncodeError, RecursionError):
                        self._turns_failed += 1
                        raise RuntimeBridgeError("INVALID_CONTINUE", 422) from None
                    if len(encoded_result) > MAX_TOOL_RESULT_BYTES or total_msg_bytes + tool_msg_bytes > MAX_CONVERSATION_BYTES:
                        self._turns_failed += 1
                        raise RuntimeBridgeError("TOOL_RESULT_TOO_LARGE", 422)
                    total_msg_bytes += tool_msg_bytes
                    candidate_messages.append(tool_msg)
                tools = list(state.tools)
                continuation_id = request.continuationId
                prior_tool_calls = state.tool_calls
                next_rounds = state.rounds + 1
                expected_state = state
                self._inflight_requests.add(key)
                self._inflight_continuations.add(continuation_id)

        evidence_status = self._evidence_status()
        if deadline_seconds is None:
            turn_budget = self._max_turn_seconds
        else:
            if (
                isinstance(deadline_seconds, bool)
                or not isinstance(deadline_seconds, (int, float))
                or not math.isfinite(deadline_seconds)
                or not 0 < float(deadline_seconds) <= MAX_TURN_SECONDS_LIMIT
            ):
                with self._lock:
                    self._inflight_requests.discard(key)
                    self._inflight_starts.discard(key)
                    if request.phase == "CONTINUE":
                        self._inflight_continuations.discard(continuation_id)
                    self._turns_failed += 1
                raise ValueError("deadline_seconds must be a finite value in (0, 600]")
            turn_budget = float(deadline_seconds)
        remaining_lease = max(0.0, request.scope.turnExpiresAt - datetime.now(timezone.utc).timestamp())
        effective_budget = min(turn_budget, remaining_lease)
        deadline_mono = time.monotonic() + effective_budget
        model_metadata: dict[str, Any] = {
            "runId": request.runId,
            "phase": request.phase,
            "remainingSeconds": effective_budget,
            "deadlineMonotonic": deadline_mono,
        }
        if clean_tp:
            model_metadata["traceparent"] = clean_tp

        try:
            if cancel_event is not None and cancel_event.is_set():
                raise RuntimeBridgeError("RUN_CANCELLED", 499)
            if effective_budget <= 0:
                raise RuntimeBridgeError("TURN_LEASE_EXPIRED", 422)
            raw = self._call_model_with_budget(
                messages=candidate_messages,
                tools=tools,
                metadata=model_metadata,
                turn_expires_at=request.scope.turnExpiresAt,
                deadline_mono=deadline_mono,
                cancel_event=cancel_event,
                on_worker_detached=on_worker_detached,
            )
            if cancel_event is not None and cancel_event.is_set():
                raise RuntimeBridgeError("RUN_CANCELLED", 499)
            if request.scope.turnExpiresAt <= datetime.now(timezone.utc).timestamp():
                raise RuntimeBridgeError("TURN_LEASE_EXPIRED", 422)
            if time.monotonic() >= deadline_mono:
                raise RuntimeBridgeError("UPSTREAM_TIMEOUT", 503)
            choices = raw.get("choices") if isinstance(raw, Mapping) else None
            choice = choices[0] if isinstance(choices, list) and choices and isinstance(choices[0], Mapping) else {}
            if choice.get("finish_reason") == "length":
                raise RuntimeBridgeError("UPSTREAM_TRUNCATED", 502)
            message = choice.get("message", {}) if isinstance(choice.get("message"), Mapping) else {}
            raw_calls = message.get("tool_calls")
            if raw_calls is None:
                calls: list[Any] = []
            elif isinstance(raw_calls, list):
                calls = raw_calls
            else:
                raise RuntimeBridgeError("INVALID_MODEL_RESPONSE", 422)
            usage = raw.get("usage", {}) if isinstance(raw, Mapping) and isinstance(raw.get("usage"), Mapping) else {}
            safe_usage = {
                key_name: value
                for key_name, value in usage.items()
                if key_name in ("prompt_tokens", "completion_tokens", "total_tokens")
                and isinstance(value, int)
                and not isinstance(value, bool)
                and value >= 0
            }
            if calls:
                if prior_tool_calls + len(calls) > MAX_TOOL_CALLS:
                    raise RuntimeBridgeError("TOOL_CALL_LIMIT", 422)
                parsed: list[RuntimeToolCall] = []
                prior_call_ids: set[str] = {
                    tc.get("id")
                    for msg in candidate_messages
                    if msg.get("role") == "assistant"
                    for tc in (msg.get("tool_calls") or [])
                    if isinstance(tc, Mapping) and isinstance(tc.get("id"), str)
                }
                seen_call_ids: set[str] = set()
                for call in calls:
                    if not isinstance(call, Mapping) or call.get("type") != "function":
                        raise RuntimeBridgeError("INVALID_TOOL_CALL", 422)
                    fn = call.get("function")
                    if not isinstance(fn, Mapping):
                        raise RuntimeBridgeError("INVALID_TOOL_CALL", 422)
                    name, arguments, call_id = fn.get("name"), fn.get("arguments", {}), call.get("id")
                    if (
                        name not in ("search_products",)
                        or not isinstance(call_id, str)
                        or not call_id
                        or len(call_id) > 128
                        or has_control_chars(call_id)
                        or _SURROGATE_OR_NUL_RE.search(call_id)
                        or call_id in seen_call_ids
                        or call_id in prior_call_ids
                    ):
                        raise RuntimeBridgeError("INVALID_TOOL_CALL", 422)
                    seen_call_ids.add(call_id)
                    if isinstance(arguments, str):
                        try:
                            arg_bytes = arguments.encode("utf-8")
                        except UnicodeEncodeError:
                            raise RuntimeBridgeError("INVALID_TOOL_ARGUMENTS", 422) from None
                        if len(arg_bytes) > MAX_TOOL_ARGUMENTS_BYTES:
                            raise RuntimeBridgeError("INVALID_TOOL_ARGUMENTS", 422)
                        try:
                            arguments = json.loads(arguments, parse_constant=_reject_json_constant)
                        except (TypeError, ValueError, RecursionError):
                            raise RuntimeBridgeError("INVALID_TOOL_ARGUMENTS", 422) from None
                    if not isinstance(arguments, dict):
                        raise RuntimeBridgeError("INVALID_TOOL_ARGUMENTS", 422)
                    try:
                        _assert_max_json_depth(arguments)
                        dict_arg_bytes = json.dumps(
                            arguments, ensure_ascii=False, separators=(",", ":"), allow_nan=False
                        ).encode("utf-8")
                    except (TypeError, ValueError, UnicodeEncodeError, RecursionError):
                        raise RuntimeBridgeError("INVALID_TOOL_ARGUMENTS", 422) from None
                    if len(dict_arg_bytes) > MAX_TOOL_ARGUMENTS_BYTES:
                        raise RuntimeBridgeError("INVALID_TOOL_ARGUMENTS", 422)
                    try:
                        arguments = SearchProductsArguments.model_validate(arguments, strict=True).model_dump(by_alias=True, mode="json")
                    except Exception:
                        raise RuntimeBridgeError("INVALID_TOOL_ARGUMENTS", 422) from None
                    parsed.append(RuntimeToolCall(callId=call_id, name=name, arguments=arguments))
                if prior_tool_calls + len(parsed) > MAX_TOOL_CALLS:
                    raise RuntimeBridgeError("TOOL_CALL_LIMIT", 422)
                assistant_msg = {
                    "role": "assistant",
                    "tool_calls": [
                        {
                            "id": call.callId,
                            "type": "function",
                            "function": {
                                "name": call.name,
                                "arguments": json.dumps(call.arguments, ensure_ascii=False, separators=(",", ":")),
                            },
                        }
                        for call in parsed
                    ],
                }
                committed_messages = list(candidate_messages)
                committed_messages.append(assistant_msg)
                if sum(_message_utf8_bytes(m) for m in committed_messages) > MAX_CONVERSATION_BYTES:
                    raise RuntimeBridgeError("CONVERSATION_TOO_LARGE", 422)
                next_state = _Continuation(
                    run_id=request.runId,
                    scope_fingerprint=scope_fingerprint,
                    messages=committed_messages,
                    tools=tools,
                    expires_at=request.scope.turnExpiresAt,
                    tool_calls=prior_tool_calls + len(parsed),
                    rounds=next_rounds,
                    pending_calls=tuple((call.callId, call.name) for call in parsed),
                )
                response = self._response(request, status="TOOL_CALLS", continuationId=continuation_id, toolCalls=parsed, evidenceStatus=evidence_status, usage=safe_usage, durationMs=int((time.perf_counter()-started)*1000))
                with self._lock:
                    if expected_state is not None and self._continuations.get(continuation_id) is not expected_state:
                        raise RuntimeBridgeError("CONTINUATION_CONFLICT", 409)
                    self._continuations[continuation_id] = next_state
                    self._responses[key] = (request.scope.turnExpiresAt, fingerprint, response)
                    if signature is not None:
                        self._consumed_signatures[signature] = (request.scope.turnExpiresAt, key, fingerprint)
                    self._prune_locked(datetime.now(timezone.utc).timestamp())
            else:
                answer = message.get("content") if isinstance(message, Mapping) else None
                if not isinstance(answer, str) or not answer.strip():
                    raise RuntimeBridgeError("EMPTY_MODEL_ANSWER", 422)
                if _looks_like_plain_text_tool_call(answer):
                    raise RuntimeBridgeError("PLAIN_TEXT_TOOL_CALL_REJECTED", 422)
                clean_answer = _redact_bridge_answer(answer)
                if not clean_answer:
                    raise RuntimeBridgeError("EMPTY_MODEL_ANSWER", 422)
                if len(clean_answer) > MAX_BODY_TEXT:
                    raise RuntimeBridgeError("INVALID_MODEL_RESPONSE", 422)
                response = self._response(request, status="FINAL", continuationId=continuation_id, answer=clean_answer, evidenceStatus=evidence_status, usage=safe_usage, durationMs=int((time.perf_counter()-started)*1000))
                with self._lock:
                    if expected_state is not None and self._continuations.get(continuation_id) is not expected_state:
                        raise RuntimeBridgeError("CONTINUATION_CONFLICT", 409)
                    self._continuations.pop(continuation_id, None)
                    self._responses[key] = (request.scope.turnExpiresAt, fingerprint, response)
                    if signature is not None:
                        self._consumed_signatures[signature] = (request.scope.turnExpiresAt, key, fingerprint)
                    self._prune_locked(datetime.now(timezone.utc).timestamp())
            logger.info(
                "runtime_bridge_turn run_id=%s request_id=%s trace_id=%s span_id=%s phase=%s status=%s tool_calls=%d duration_ms=%d",
                _sanitize_log_field(request.runId),
                _sanitize_log_field(obs_request_id.get()),
                _sanitize_log_field(obs_trace_id.get()),
                _sanitize_log_field(obs_span_id.get()),
                request.phase,
                response.status,
                len(response.toolCalls),
                response.durationMs,
            )
        except RuntimeBridgeError as error:
            with self._lock:
                self._turns_failed += 1
            logger.warning(
                "runtime_bridge_failed run_id=%s request_id=%s trace_id=%s span_id=%s phase=%s error_code=%s http_status=%d",
                _sanitize_log_field(request.runId),
                _sanitize_log_field(obs_request_id.get()),
                _sanitize_log_field(obs_trace_id.get()),
                _sanitize_log_field(obs_span_id.get()),
                request.phase,
                _sanitize_error_code(error.code),
                error.status,
            )
            raise
        except AgentModelError as error:
            with self._lock:
                self._turns_failed += 1
            code = _sanitize_error_code(getattr(error, "code", "AI_UNAVAILABLE"), fallback="AI_UNAVAILABLE")
            status = (
                499
                if code == "RUN_CANCELLED"
                else 429
                if code == "UPSTREAM_429"
                else 503
                if code in ("UPSTREAM_5XX", "UPSTREAM_TIMEOUT", "UPSTREAM_CONNECTION", "UPSTREAM_CIRCUIT_OPEN", "RUN_DEADLINE_EXCEEDED")
                else 422
            )
            raise RuntimeBridgeError(code, status) from None
        except (httpx.TimeoutException, TimeoutError):
            with self._lock:
                self._turns_failed += 1
            raise RuntimeBridgeError("UPSTREAM_TIMEOUT", 503) from None
        except httpx.HTTPError:
            with self._lock:
                self._turns_failed += 1
            raise RuntimeBridgeError("UPSTREAM_CONNECTION", 503) from None
        except (ValueError, TypeError, KeyError, IndexError, json.JSONDecodeError):
            with self._lock:
                self._turns_failed += 1
            raise RuntimeBridgeError("INVALID_MODEL_RESPONSE", 422) from None
        except Exception as error:  # noqa: BLE001 - 严禁向下游透出未脱敏异常正文或凭据
            with self._lock:
                self._turns_failed += 1
            logger.warning(
                "runtime_bridge_failed run_id=%s request_id=%s trace_id=%s span_id=%s phase=%s error_code=%s error_type=%s http_status=503",
                _sanitize_log_field(request.runId),
                _sanitize_log_field(obs_request_id.get()),
                _sanitize_log_field(obs_trace_id.get()),
                _sanitize_log_field(obs_span_id.get()),
                request.phase,
                "AI_UNAVAILABLE",
                _sanitize_log_field(type(error).__name__, max_len=48),
            )
            raise RuntimeBridgeError("AI_UNAVAILABLE", 503) from None
        except BaseException:
            with self._lock:
                self._turns_failed += 1
            raise
        finally:
            with self._lock:
                self._inflight_requests.discard(key)
                self._inflight_starts.discard(key)
                if request.phase == "CONTINUE":
                    self._inflight_continuations.discard(continuation_id)
        return response
