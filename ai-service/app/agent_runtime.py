"""Agent v1.1 的最小 Tool Calling 运行时。

运行时只依赖一个注入的模型客户端和受控 ToolRegistry。它不访问数据库、Redis、
购物车或交易 Port；Java/MySQL 事实复验由调用方提供的只读 searcher 完成。
"""
from __future__ import annotations

import contextvars
from dataclasses import dataclass, field
from datetime import datetime, timezone
import json
import math
import queue
import re
import threading
import time
from typing import Any, Callable, Iterable, Iterator, Mapping, Protocol, TypeVar
import uuid

from .agent_contract import AgentContractError, AgentScope, ToolRegistry
from .agent_evidence import EVIDENCE_STATUSES, safe_exception_code
from .observability import (
    logger,
    redact_sensitive_text,
    request_id as obs_request_id,
    span_id as obs_span_id,
    trace_id as obs_trace_id,
)


MAX_STREAM_TOOL_CALLS = 16
MAX_STREAM_ARGUMENTS_BYTES = 65_536
MAX_TOOL_ARGUMENTS_BYTES = MAX_STREAM_ARGUMENTS_BYTES
MAX_TOOL_RESULT_BYTES = 65_536
MAX_TOTAL_MESSAGES_BYTES = 262_144
MAX_STREAM_CONTENT_BYTES = 262_144
MAX_QUESTION_BYTES = 16_384
MAX_SEEN_EVENT_IDS = 4096
MAX_STREAM_CHUNKS = 8192
MAX_TOOL_CALL_ID_LEN = 128
MAX_TOOL_NAME_LEN = 64
MAX_STEPS_LIMIT = 16
DEFAULT_MAX_RUN_SECONDS = 60.0
MAX_RUN_SECONDS_LIMIT = 600.0
_CONTROL_CHAR_RE = re.compile(r"[\x00-\x1f\x7f\ud800-\udfff]")
_SURROGATE_OR_NUL_RE = re.compile(r"[\x00\ud800-\udfff]")
_SAFE_ERROR_CODE_RE = re.compile(r"^[A-Z][A-Z0-9_]{0,63}$")
_PICKUP_PIN_RE = re.compile(
    r"""(?i)(?:["']?(?:pickup[_-]?pin|pin[_-]?code|pickup[_-]?code)["']?\s*(?:[:=]\s*["']?[A-Za-z0-9-]{4,16}["']?|\s+\d{6}\b)"""
    r"""|(?:取件码|自提码|核销码)\s*(?:[:：=]\s*[A-Za-z0-9-]{4,16}|\s+\d{6}\b))"""
)
_PREF_KEY_TOKEN_RE = re.compile(r"(?<![A-Za-z0-9])(?:sk|rk|pk|nvapi)-[A-Za-z0-9._-]{4,}")

MAX_JSON_DEPTH = 64
_T = TypeVar("_T")


def _reject_json_constant(token: str) -> Any:
    raise ValueError(f"forbidden json constant: {token}")


def _assert_max_json_depth(value: Any, *, max_depth: int = MAX_JSON_DEPTH) -> None:
    """迭代校验 JSON 容器嵌套深度，避免深层嵌套字典/列表绕过字节校验或触发递归栈溢出。"""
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
    encoded = json.dumps(
        message, ensure_ascii=False, separators=(",", ":"), allow_nan=False
    ).encode("utf-8")
    return len(encoded)


def _sanitize_error_code(code: Any, fallback: str = "MODEL_ERROR") -> str:
    """只允许稳定大写错误码，阻断凭据、取件码或下游异常正文进入结果与日志。"""
    if isinstance(code, str) and _SAFE_ERROR_CODE_RE.fullmatch(code):
        return code
    return fallback


class AgentModelError(RuntimeError):
    """模型适配器可抛出的安全错误；正文不会进入结果或日志。"""

    def __init__(self, code: str):
        safe_code = _sanitize_error_code(code, fallback="MODEL_ERROR")
        super().__init__(safe_code)
        self.code = safe_code


class AgentModelClient(Protocol):
    def complete(self, *, messages: list[dict[str, Any]], tools: list[dict[str, Any]], metadata: dict[str, Any]) -> Mapping[str, Any]: ...

    def stream(self, *, messages: list[dict[str, Any]], tools: list[dict[str, Any]], metadata: dict[str, Any]) -> Iterable[Mapping[str, Any]]: ...


@dataclass(frozen=True)
class ToolCall:
    call_id: str
    name: str
    arguments: dict[str, Any]


@dataclass(frozen=True)
class ToolCallRecord:
    call_id: str
    name: str
    status: str
    error_code: str | None = None


@dataclass
class AgentRunResult:
    run_id: str
    answer: str
    status: str
    evidence_status: str
    tool_calls: list[ToolCallRecord] = field(default_factory=list)
    error_code: str | None = None
    duration_ms: int = 0
    usage: dict[str, int] = field(default_factory=dict)

    def as_dict(self) -> dict[str, Any]:
        return {
            "runId": self.run_id,
            "answer": self.answer,
            "status": self.status,
            "evidenceStatus": self.evidence_status,
            "toolCalls": [record.__dict__.copy() for record in self.tool_calls],
            "errorCode": self.error_code,
            "durationMs": self.duration_ms,
            "usage": dict(self.usage),
        }


@dataclass
class _PartialToolCall:
    call_id: str = ""
    name: str = ""
    arguments: list[str] = field(default_factory=list)
    argument_bytes: int = 0

    def build(self, index: int, *, max_arguments_bytes: int = MAX_STREAM_ARGUMENTS_BYTES) -> ToolCall:
        try:
            payload = json.loads("".join(self.arguments), parse_constant=_reject_json_constant)
        except (TypeError, ValueError, RecursionError):
            raise AgentContractError("INVALID_STREAM_TOOL_ARGUMENTS") from None
        if (
            not isinstance(payload, dict)
            or not self.name
            or len(self.name) > MAX_TOOL_NAME_LEN
            or _CONTROL_CHAR_RE.search(self.name)
            or not self.call_id
            or len(self.call_id) > MAX_TOOL_CALL_ID_LEN
            or _CONTROL_CHAR_RE.search(self.call_id)
        ):
            raise AgentContractError("INVALID_STREAM_TOOL_CALL")
        try:
            _assert_max_json_depth(payload)
            encoded = json.dumps(
                payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False
            ).encode("utf-8")
        except (TypeError, ValueError, UnicodeEncodeError, RecursionError):
            raise AgentContractError("INVALID_STREAM_TOOL_ARGUMENTS") from None
        if len(encoded) > max(64, int(max_arguments_bytes)):
            raise AgentContractError("STREAM_TOOL_ARGUMENTS_TOO_LARGE")
        return ToolCall(self.call_id, self.name, payload)


class ToolCallAccumulator:
    """合并 OpenAI 兼容流式 tool_calls，保留供应商原始分片顺序。"""

    def __init__(
        self,
        *,
        max_arguments_bytes: int = MAX_STREAM_ARGUMENTS_BYTES,
        max_content_bytes: int = MAX_STREAM_CONTENT_BYTES,
        max_chunks: int = MAX_STREAM_CHUNKS,
    ) -> None:
        self.content: list[str] = []
        self._content_bytes: int = 0
        self._max_arguments_bytes: int = max(64, int(max_arguments_bytes))
        self._max_content_bytes: int = max(64, int(max_content_bytes))
        self._max_chunks: int = max(1, int(max_chunks))
        self._chunk_count: int = 0
        self.calls: dict[int, _PartialToolCall] = {}
        self._seen_event_ids: set[str] = set()
        self.finish_reason: str | None = None
        self.usage: dict[str, int] = {}

    def accept(self, chunk: Mapping[str, Any]) -> None:
        if not isinstance(chunk, Mapping):
            raise AgentContractError("INVALID_STREAM_CHUNK")
        self._chunk_count += 1
        if self._chunk_count > self._max_chunks:
            raise AgentContractError("STREAM_CHUNK_LIMIT")
        event_id = chunk.get("_event_id")
        if event_id is not None:
            if not isinstance(event_id, str) or not event_id or len(event_id) > 256 or _CONTROL_CHAR_RE.search(event_id):
                raise AgentContractError("INVALID_STREAM_EVENT_ID")
            if event_id in self._seen_event_ids:
                return
            if len(self._seen_event_ids) >= MAX_SEEN_EVENT_IDS:
                raise AgentContractError("STREAM_EVENT_LIMIT")
            self._seen_event_ids.add(event_id)
        if isinstance(chunk.get("usage"), Mapping):
            self._merge_usage(chunk["usage"])
        choices = chunk.get("choices")
        if not isinstance(choices, list) or not choices:
            return
        choice = choices[0]
        if not isinstance(choice, Mapping):
            raise AgentContractError("INVALID_STREAM_CHUNK")
        reason = choice.get("finish_reason")
        if reason is not None:
            self.finish_reason = str(reason)
        delta = choice.get("delta") or {}
        if not isinstance(delta, Mapping):
            raise AgentContractError("INVALID_STREAM_DELTA")
        content = delta.get("content")
        if content:
            if not isinstance(content, str) or _SURROGATE_OR_NUL_RE.search(content):
                raise AgentContractError("INVALID_STREAM_CONTENT")
            try:
                content_bytes = len(content.encode("utf-8"))
            except UnicodeEncodeError:
                raise AgentContractError("INVALID_STREAM_CONTENT") from None
            self._content_bytes += content_bytes
            if self._content_bytes > self._max_content_bytes:
                raise AgentContractError("STREAM_CONTENT_TOO_LARGE")
            self.content.append(content)
        calls = delta.get("tool_calls") or []
        if not isinstance(calls, list):
            raise AgentContractError("INVALID_STREAM_TOOL_CALL")
        for position, call in enumerate(calls):
            if not isinstance(call, Mapping):
                raise AgentContractError("INVALID_STREAM_TOOL_CALL")
            raw_index = call.get("index", position)
            if isinstance(raw_index, bool) or not isinstance(raw_index, int) or raw_index < 0:
                raise AgentContractError("INVALID_STREAM_TOOL_CALL")
            index = raw_index
            function = call.get("function") or {}
            if not isinstance(function, Mapping):
                raise AgentContractError("INVALID_STREAM_TOOL_CALL")
            call_type = call.get("type")
            if call_type is not None and call_type != "function":
                raise AgentContractError("INVALID_STREAM_TOOL_CALL")
            call_id = call.get("id")
            name = function.get("name")
            fragment = function.get("arguments", "")
            if call_id is not None and (
                not isinstance(call_id, str) or len(call_id) > MAX_TOOL_CALL_ID_LEN or _CONTROL_CHAR_RE.search(call_id)
            ):
                raise AgentContractError("INVALID_STREAM_TOOL_CALL")
            if name is not None and (
                not isinstance(name, str) or len(name) > MAX_TOOL_NAME_LEN or _CONTROL_CHAR_RE.search(name)
            ):
                raise AgentContractError("INVALID_STREAM_TOOL_CALL")
            if not isinstance(fragment, str) or _SURROGATE_OR_NUL_RE.search(fragment):
                raise AgentContractError("INVALID_STREAM_TOOL_ARGUMENTS")
            if index not in self.calls:
                if len(self.calls) >= MAX_STREAM_TOOL_CALLS:
                    raise AgentContractError("STREAM_TOOL_CALL_LIMIT")
                self.calls[index] = _PartialToolCall()
            target = self.calls[index]
            if call_id:
                if target.call_id and target.call_id != call_id:
                    raise AgentContractError("STREAM_TOOL_CALL_CONFLICT")
                target.call_id = call_id
            if name:
                if target.name and target.name != name:
                    raise AgentContractError("STREAM_TOOL_CALL_CONFLICT")
                target.name = name
            try:
                frag_bytes = len(fragment.encode("utf-8"))
            except UnicodeEncodeError:
                raise AgentContractError("INVALID_STREAM_TOOL_ARGUMENTS") from None
            if target.argument_bytes + frag_bytes > self._max_arguments_bytes:
                raise AgentContractError("STREAM_TOOL_ARGUMENTS_TOO_LARGE")
            target.argument_bytes += frag_bytes
            target.arguments.append(fragment)

    def _merge_usage(self, usage: Mapping[str, Any]) -> None:
        for key in ("prompt_tokens", "completion_tokens", "total_tokens"):
            value = usage.get(key)
            if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
                self.usage[key] = max(self.usage.get(key, 0), value)

    def finish(self) -> tuple[str, list[ToolCall], dict[str, int]]:
        if self.finish_reason not in ("stop", "tool_calls"):
            raise AgentContractError("STREAM_NOT_NORMALLY_TERMINATED")
        calls = [
            self.calls[index].build(index, max_arguments_bytes=self._max_arguments_bytes)
            for index in sorted(self.calls)
        ]
        if self.finish_reason == "tool_calls" and not calls:
            raise AgentContractError("STREAM_TOOL_CALL_FINISH_MISMATCH")
        if calls and self.finish_reason != "tool_calls":
            raise AgentContractError("STREAM_TOOL_CALL_FINISH_MISMATCH")
        return "".join(self.content), calls, dict(self.usage)


def _message(response: Mapping[str, Any]) -> Mapping[str, Any]:
    if not isinstance(response, Mapping):
        raise AgentModelError("INVALID_MODEL_RESPONSE")
    choices = response.get("choices")
    if isinstance(choices, list) and choices and isinstance(choices[0], Mapping):
        candidate = choices[0].get("message")
        if isinstance(candidate, Mapping):
            return candidate
    candidate = response.get("message")
    if isinstance(candidate, Mapping):
        return candidate
    raise AgentModelError("INVALID_MODEL_RESPONSE")


def _finish_reason(response: Mapping[str, Any]) -> str | None:
    choices = response.get("choices")
    if isinstance(choices, list) and choices and isinstance(choices[0], Mapping):
        reason = choices[0].get("finish_reason")
        return reason if isinstance(reason, str) else None
    reason = response.get("finish_reason")
    return reason if isinstance(reason, str) else None


def _tool_calls(
    message: Mapping[str, Any],
    *,
    max_arguments_bytes: int = MAX_TOOL_ARGUMENTS_BYTES,
) -> list[ToolCall]:
    raw_calls = message.get("tool_calls") or []
    if not isinstance(raw_calls, list):
        raise AgentModelError("INVALID_MODEL_TOOL_CALLS")
    if len(raw_calls) > MAX_STREAM_TOOL_CALLS:
        raise AgentModelError("TOOL_CALL_LIMIT")
    arg_cap = max(64, int(max_arguments_bytes))
    result = []
    for index, raw in enumerate(raw_calls):
        if not isinstance(raw, Mapping):
            raise AgentModelError("INVALID_MODEL_TOOL_CALL")
        if raw.get("type") != "function":
            raise AgentModelError("INVALID_MODEL_TOOL_CALL")
        function = raw.get("function") or {}
        fn_name = function.get("name") if isinstance(function, Mapping) else None
        if not isinstance(fn_name, str) or not fn_name or len(fn_name) > MAX_TOOL_NAME_LEN or _CONTROL_CHAR_RE.search(fn_name):
            raise AgentModelError("INVALID_MODEL_TOOL_CALL")
        arguments = function.get("arguments", {})
        if isinstance(arguments, str):
            try:
                raw_bytes = arguments.encode("utf-8")
            except UnicodeEncodeError:
                raise AgentModelError("INVALID_MODEL_TOOL_ARGUMENTS") from None
            if len(raw_bytes) > arg_cap:
                raise AgentModelError("INVALID_MODEL_TOOL_ARGUMENTS")
            try:
                arguments = json.loads(arguments, parse_constant=_reject_json_constant)
            except (TypeError, ValueError, RecursionError):
                raise AgentModelError("INVALID_MODEL_TOOL_ARGUMENTS") from None
        if not isinstance(arguments, dict):
            raise AgentModelError("INVALID_MODEL_TOOL_ARGUMENTS")
        try:
            _assert_max_json_depth(arguments)
            encoded_args = json.dumps(arguments, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
        except (TypeError, ValueError, UnicodeEncodeError, RecursionError):
            raise AgentModelError("INVALID_MODEL_TOOL_ARGUMENTS") from None
        if len(encoded_args) > arg_cap:
            raise AgentModelError("INVALID_MODEL_TOOL_ARGUMENTS")
        call_id = raw.get("id")
        if not isinstance(call_id, str) or not call_id or len(call_id) > MAX_TOOL_CALL_ID_LEN or _CONTROL_CHAR_RE.search(call_id):
            raise AgentModelError("INVALID_MODEL_TOOL_CALL")
        result.append(ToolCall(call_id, fn_name, arguments))
    return result


def _usage(response: Mapping[str, Any]) -> dict[str, int]:
    raw = response.get("usage")
    if not isinstance(raw, Mapping):
        return {}
    return {
        key: value
        for key, value in ((key, raw.get(key)) for key in ("prompt_tokens", "completion_tokens", "total_tokens"))
        if isinstance(value, int) and not isinstance(value, bool) and value >= 0
    }


def _merge_usage(total: dict[str, int], current: Mapping[str, int]) -> dict[str, int]:
    merged = dict(total)
    for key in ("prompt_tokens", "completion_tokens", "total_tokens"):
        value = current.get(key)
        if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
            merged[key] = merged.get(key, 0) + value
    return merged


def _looks_like_plain_text_tool_call(answer: str) -> bool:
    return bool(
        re.search(
            r"(?:调用|执行|call|invoke)\s*[`'\"]?(?:search_products|knowledge_qa|get_my_orders)",
            answer,
            flags=re.IGNORECASE,
        )
    )


def _sanitize_log_token(value: Any, max_len: int = 80) -> str:
    if value is None:
        return ""
    masked = _PICKUP_PIN_RE.sub("[REDACTED]", str(value))
    masked = _PREF_KEY_TOKEN_RE.sub("[REDACTED]", masked)
    cleaned = redact_sensitive_text(masked, max_len=max_len)
    return _CONTROL_CHAR_RE.sub(" ", cleaned)[:max_len]


class AgentRuntime:
    def __init__(
        self,
        model: AgentModelClient,
        registry: ToolRegistry,
        *,
        model_name: str = "unknown",
        evidence_status: str = "STUB",
        max_tool_calls: int = 3,
        max_steps: int | None = None,
        first_tool_name: str | None = None,
        max_run_seconds: float = DEFAULT_MAX_RUN_SECONDS,
        max_tool_arguments_bytes: int = MAX_TOOL_ARGUMENTS_BYTES,
        max_tool_result_bytes: int = MAX_TOOL_RESULT_BYTES,
        clock: Callable[[], float] | None = None,
    ):
        if evidence_status not in EVIDENCE_STATUSES:
            raise ValueError("非法 Agent 证据状态")
        if isinstance(max_tool_calls, bool) or not isinstance(max_tool_calls, int) or not 1 <= max_tool_calls <= 8:
            raise ValueError("max_tool_calls 必须为 1 至 8")
        resolved_steps = (max_tool_calls + 1) if max_steps is None else max_steps
        if isinstance(resolved_steps, bool) or not isinstance(resolved_steps, int) or not 1 <= resolved_steps <= MAX_STEPS_LIMIT:
            raise ValueError(f"max_steps 必须为 1 至 {MAX_STEPS_LIMIT}")
        if (
            isinstance(max_run_seconds, bool)
            or not isinstance(max_run_seconds, (int, float))
            or not math.isfinite(max_run_seconds)
            or not 0 < float(max_run_seconds) <= MAX_RUN_SECONDS_LIMIT
        ):
            raise ValueError("max_run_seconds 必须为 (0, 600] 秒内的有限数值")
        if (
            isinstance(max_tool_arguments_bytes, bool)
            or not isinstance(max_tool_arguments_bytes, int)
            or not 64 <= max_tool_arguments_bytes <= MAX_TOOL_ARGUMENTS_BYTES
        ):
            raise ValueError("max_tool_arguments_bytes 越界")
        if (
            isinstance(max_tool_result_bytes, bool)
            or not isinstance(max_tool_result_bytes, int)
            or not 64 <= max_tool_result_bytes <= MAX_TOOL_RESULT_BYTES * 4
        ):
            raise ValueError("max_tool_result_bytes 越界")
        self.model = model
        self.registry = registry
        self.model_name = model_name
        self.evidence_status = evidence_status
        self.max_tool_calls = max_tool_calls
        self.max_steps = resolved_steps
        self.first_tool_name = first_tool_name
        self.max_run_seconds = float(max_run_seconds)
        self.max_tool_arguments_bytes = max_tool_arguments_bytes
        self.max_tool_result_bytes = max_tool_result_bytes
        self._clock = clock or time.monotonic
        self._diag_lock = threading.Lock()
        self._diag: dict[str, int] = {
            "runs": 0,
            "activeRuns": 0,
            "completed": 0,
            "failed": 0,
            "cancelled": 0,
            "deadlineExceeded": 0,
            "toolCallsExecuted": 0,
        }

    def diagnostics(self) -> dict[str, Any]:
        """返回脱敏后的运行时计数快照，不含任何提示词、凭据或业务载荷。"""
        with self._diag_lock:
            return {
                "model": _sanitize_log_token(self.model_name),
                "evidenceStatus": self.evidence_status,
                "maxToolCalls": self.max_tool_calls,
                "maxSteps": self.max_steps,
                "maxRunSeconds": self.max_run_seconds,
                **self._diag,
            }

    @staticmethod
    def _normalize_question(question: Any) -> tuple[str, int]:
        if not isinstance(question, str):
            raise AgentContractError("INVALID_QUESTION")
        cleaned = _SURROGATE_OR_NUL_RE.sub("", question)
        size = len(cleaned.encode("utf-8"))
        if size > MAX_QUESTION_BYTES:
            raise AgentContractError("QUESTION_TOO_LARGE")
        return cleaned, size

    def _serialize_tool_result(
        self,
        payload: Any,
        *,
        call_id: str = "",
        name: str = "",
        current_messages_bytes: int,
    ) -> tuple[str, int]:
        try:
            _assert_max_json_depth(payload)
            serialized = json.dumps(payload, ensure_ascii=False, allow_nan=False)
            encoded = serialized.encode("utf-8")
            tool_msg = {"role": "tool", "tool_call_id": call_id, "name": name, "content": serialized}
            msg_bytes = _message_utf8_bytes(tool_msg)
        except (TypeError, ValueError, UnicodeEncodeError, RecursionError):
            raise AgentContractError("INVALID_TOOL_RESULT") from None
        size = len(encoded)
        if size > self.max_tool_result_bytes or current_messages_bytes + msg_bytes > MAX_TOTAL_MESSAGES_BYTES:
            raise AgentContractError("TOOL_RESULT_TOO_LARGE")
        return serialized, current_messages_bytes + msg_bytes

    @staticmethod
    def _append_assistant_tool_calls(
        messages: list[dict[str, Any]],
        requested: list[ToolCall],
        *,
        current_messages_bytes: int,
    ) -> int:
        assistant_msg = {"role": "assistant", "tool_calls": [AgentRuntime._wire_call(call) for call in requested]}
        try:
            msg_bytes = _message_utf8_bytes(assistant_msg)
        except (TypeError, ValueError, UnicodeEncodeError, RecursionError):
            raise AgentModelError("INVALID_MODEL_TOOL_ARGUMENTS") from None
        if current_messages_bytes + msg_bytes > MAX_TOTAL_MESSAGES_BYTES:
            raise AgentModelError("CONVERSATION_TOO_LARGE")
        messages.append(assistant_msg)
        return current_messages_bytes + msg_bytes

    def _resolve_deadline(self, deadline_seconds: float | None) -> float:
        budget = self.max_run_seconds if deadline_seconds is None else deadline_seconds
        if (
            isinstance(budget, bool)
            or not isinstance(budget, (int, float))
            or not math.isfinite(budget)
            or not 0 < float(budget) <= MAX_RUN_SECONDS_LIMIT
        ):
            raise ValueError("deadline_seconds 必须为 (0, 600] 秒内的有限数值")
        return self._clock() + float(budget)

    def _assert_budget(
        self,
        scope: AgentScope,
        deadline_mono: float,
        cancel_event: threading.Event | None,
    ) -> None:
        if cancel_event is not None and cancel_event.is_set():
            raise AgentModelError("RUN_CANCELLED")
        scope.assert_active()
        if self._clock() >= deadline_mono:
            raise AgentModelError("RUN_DEADLINE_EXCEEDED")

    def _call_with_budget(
        self,
        func: Callable[[], _T],
        *,
        scope: AgentScope,
        deadline_mono: float,
        cancel_event: threading.Event | None,
    ) -> _T:
        """在独立守护线程内执行可能阻塞的模型/工具步骤，防止失控阻塞突破运行截止时间或忽略取消信号。"""
        self._assert_budget(scope, deadline_mono, cancel_event)
        done = threading.Event()
        outcome: dict[str, Any] = {}
        ctx = contextvars.copy_context()

        def _worker() -> None:
            try:
                outcome["value"] = ctx.run(func)
            except BaseException as exc:  # noqa: BLE001
                outcome["error"] = exc
            finally:
                done.set()

        thread = threading.Thread(target=_worker, name="agent-runtime-step", daemon=True)
        thread.start()
        while True:
            remaining = deadline_mono - self._clock()
            if cancel_event is not None and cancel_event.is_set():
                raise AgentModelError("RUN_CANCELLED")
            if scope.turn_expires_at is not None and datetime.now(timezone.utc).timestamp() >= float(scope.turn_expires_at):
                scope.assert_active()
            if remaining <= 0:
                scope.assert_active()
                raise AgentModelError("RUN_DEADLINE_EXCEEDED")
            wait_slice = min(remaining, 0.02)
            if done.wait(timeout=wait_slice):
                thread.join(timeout=0.05)
                break
        if cancel_event is not None and cancel_event.is_set():
            raise AgentModelError("RUN_CANCELLED")
        if "error" in outcome:
            raise outcome["error"]
        return outcome["value"]

    def _stream_model_step(
        self,
        *,
        step_messages: list[dict[str, Any]],
        step_tools: list[dict[str, Any]],
        step_meta: dict[str, Any],
        scope: AgentScope,
        deadline_mono: float,
        cancel_event: threading.Event | None,
        accumulator: ToolCallAccumulator,
    ) -> Iterator[str]:
        """在独立守护线程内消费模型流，并在提前关闭、超时或 BaseException 时安全排空队列并关闭上游生成器。"""
        chunk_queue: queue.Queue[tuple[str, Any]] = queue.Queue(maxsize=64)
        stop_event = threading.Event()
        closed_event = threading.Event()
        worker_state: dict[str, Any] = {"error": None, "done": False}
        ctx = contextvars.copy_context()

        def _stream_worker(
            _msgs=step_messages,
            _tools=step_tools,
            _meta=step_meta,
            _queue=chunk_queue,
            _stop=stop_event,
            _closed=closed_event,
            _state=worker_state,
        ) -> None:
            raw_stream = None
            stream_iter = None
            try:
                raw_stream = self.model.stream(
                    messages=_msgs,
                    tools=_tools,
                    metadata=_meta,
                )
                stream_iter = iter(raw_stream)
                for item in stream_iter:
                    if _stop.is_set() or (cancel_event is not None and cancel_event.is_set()):
                        break
                    while not _stop.is_set():
                        if cancel_event is not None and cancel_event.is_set():
                            break
                        try:
                            _queue.put(("chunk", item), timeout=0.02)
                            break
                        except queue.Full:
                            continue
                    if _stop.is_set() or (cancel_event is not None and cancel_event.is_set()):
                        break
                if not _stop.is_set() and not (cancel_event is not None and cancel_event.is_set()):
                    _state["done"] = True
                    while not _stop.is_set():
                        if cancel_event is not None and cancel_event.is_set():
                            break
                        try:
                            _queue.put(("done", None), timeout=0.02)
                            break
                        except queue.Full:
                            continue
            except BaseException as exc:  # noqa: BLE001
                _state["error"] = exc
                if not _stop.is_set():
                    for _ in range(5):
                        if _stop.is_set():
                            break
                        try:
                            _queue.put(("error", exc), timeout=0.02)
                            break
                        except queue.Full:
                            continue
            finally:
                targets = (stream_iter, raw_stream) if raw_stream is not stream_iter else (stream_iter,)
                for obj in targets:
                    if obj is not None:
                        close_fn = getattr(obj, "close", None)
                        if callable(close_fn):
                            try:
                                close_fn()
                            except BaseException:
                                pass
                _closed.set()

        reader = threading.Thread(target=ctx.run, args=(_stream_worker,), name="agent-runtime-stream", daemon=True)
        reader.start()
        try:
            while True:
                if cancel_event is not None and cancel_event.is_set():
                    raise AgentModelError("RUN_CANCELLED")
                if scope.turn_expires_at is not None and datetime.now(timezone.utc).timestamp() >= float(scope.turn_expires_at):
                    scope.assert_active()
                remaining = deadline_mono - self._clock()
                if remaining <= 0:
                    scope.assert_active()
                    raise AgentModelError("RUN_DEADLINE_EXCEEDED")
                try:
                    kind, item = chunk_queue.get(timeout=min(remaining, 0.02))
                except queue.Empty:
                    if closed_event.is_set() and chunk_queue.empty():
                        if worker_state["error"] is not None:
                            raise worker_state["error"]
                        if worker_state["done"]:
                            break
                        raise AgentModelError("STREAM_NOT_NORMALLY_TERMINATED")
                    continue
                if kind == "done":
                    break
                if kind == "error":
                    raise item
                prev_len = len(accumulator.content)
                accumulator.accept(item)
                self._assert_budget(scope, deadline_mono, cancel_event)
                if len(accumulator.content) > prev_len:
                    yield accumulator.content[-1]
        finally:
            stop_event.set()
            while True:
                try:
                    chunk_queue.get_nowait()
                except queue.Empty:
                    break
            if closed_event.wait(timeout=0.2):
                reader.join(timeout=0.2)
            while True:
                try:
                    chunk_queue.get_nowait()
                except queue.Empty:
                    break

    def run(
        self,
        question: str,
        scope: AgentScope,
        *,
        deadline_seconds: float | None = None,
        cancel_event: threading.Event | None = None,
    ) -> AgentRunResult:
        run_id = uuid.uuid4().hex
        started = time.perf_counter()
        deadline_mono = self._resolve_deadline(deadline_seconds)
        calls: list[ToolCallRecord] = []
        usage: dict[str, int] = {}
        with self._diag_lock:
            self._diag["runs"] += 1
            self._diag["activeRuns"] += 1
        try:
            clean_question, _ = self._normalize_question(question)
            user_msg: dict[str, Any] = {"role": "user", "content": clean_question}
            messages: list[dict[str, Any]] = [user_msg]
            messages_bytes = _message_utf8_bytes(user_msg)
            self._assert_budget(scope, deadline_mono, cancel_event)
            for step in range(self.max_steps):
                self._assert_budget(scope, deadline_mono, cancel_event)
                step_meta = self._metadata(run_id, step, deadline_mono, scope)
                response = self._call_with_budget(
                    lambda msgs=list(messages), defs=self.registry.definitions(), meta=step_meta: self.model.complete(
                        messages=msgs,
                        tools=defs,
                        metadata=meta,
                    ),
                    scope=scope,
                    deadline_mono=deadline_mono,
                    cancel_event=cancel_event,
                )
                self._assert_budget(scope, deadline_mono, cancel_event)
                usage = _merge_usage(usage, _usage(response))
                message = _message(response)
                finish_reason = _finish_reason(response)
                requested = _tool_calls(message, max_arguments_bytes=self.max_tool_arguments_bytes)
                if finish_reason not in ("stop", "tool_calls"):
                    raise AgentModelError("MODEL_NOT_NORMALLY_TERMINATED")
                if requested and finish_reason != "tool_calls":
                    raise AgentModelError("MODEL_TOOL_CALL_FINISH_MISMATCH")
                if not requested:
                    if finish_reason != "stop":
                        raise AgentModelError("MODEL_FINISH_REASON_MISMATCH")
                    answer = message.get("content", "")
                    if not isinstance(answer, str) or not answer.strip():
                        raise AgentModelError("EMPTY_MODEL_ANSWER")
                    if _SURROGATE_OR_NUL_RE.search(answer):
                        raise AgentModelError("INVALID_MODEL_RESPONSE")
                    try:
                        answer_bytes = len(answer.encode("utf-8"))
                    except UnicodeEncodeError:
                        raise AgentModelError("INVALID_MODEL_RESPONSE") from None
                    if answer_bytes > MAX_STREAM_CONTENT_BYTES:
                        raise AgentModelError("MODEL_ANSWER_TOO_LARGE")
                    if not calls and _looks_like_plain_text_tool_call(answer):
                        raise AgentModelError("PLAIN_TEXT_TOOL_CALL_REJECTED")
                    result = AgentRunResult(run_id, answer.strip(), "COMPLETED", self.evidence_status, calls, None, 0, usage)
                    return self._finish(result, started)
                if len(calls) + len(requested) > self.max_tool_calls:
                    raise AgentModelError("TOOL_CALL_LIMIT")
                requested_ids = [call.call_id for call in requested]
                if len(set(requested_ids)) != len(requested_ids) or any(item.call_id in requested_ids for item in calls):
                    raise AgentModelError("DUPLICATE_TOOL_CALL")
                messages_bytes = self._append_assistant_tool_calls(
                    messages, requested, current_messages_bytes=messages_bytes
                )
                for call in requested:
                    self._assert_budget(scope, deadline_mono, cancel_event)
                    if any(item.call_id == call.call_id for item in calls):
                        raise AgentModelError("DUPLICATE_TOOL_CALL")
                    try:
                        payload = self._call_with_budget(
                            lambda c=call: self.registry.invoke(c.name, c.arguments, scope),
                            scope=scope,
                            deadline_mono=deadline_mono,
                            cancel_event=cancel_event,
                        )
                        self._assert_budget(scope, deadline_mono, cancel_event)
                        serialized_payload, messages_bytes = self._serialize_tool_result(
                            payload,
                            call_id=call.call_id,
                            name=call.name,
                            current_messages_bytes=messages_bytes,
                        )
                    except AgentContractError as error:
                        calls.append(ToolCallRecord(call.call_id, call.name, "REJECTED", error.code))
                        raise
                    except Exception as error:  # noqa: BLE001 - 对外只保留稳定错误码
                        calls.append(ToolCallRecord(call.call_id, call.name, "FAILED", safe_exception_code(error)))
                        raise
                    calls.append(ToolCallRecord(call.call_id, call.name, "SUCCEEDED"))
                    messages.append({"role": "tool", "tool_call_id": call.call_id, "name": call.name, "content": serialized_payload})
            raise AgentModelError("TOOL_CALL_LIMIT" if len(calls) >= self.max_tool_calls else "MAX_STEPS_EXCEEDED")
        except AgentContractError as error:
            evidence_status = "DEGRADED" if self.evidence_status == "REAL" else self.evidence_status
            result = AgentRunResult(run_id, "", "FAILED", evidence_status, calls, error.code, 0, usage)
            return self._finish(result, started)
        except AgentModelError as error:
            result = AgentRunResult(run_id, "", "FAILED", "DEGRADED" if self.evidence_status == "REAL" else self.evidence_status, calls, error.code, 0, usage)
            return self._finish(result, started)
        except Exception as error:  # noqa: BLE001 - 对外只保留安全错误类型
            code = safe_exception_code(error)
            evidence_status = "DEGRADED" if self.evidence_status == "REAL" else self.evidence_status
            result = AgentRunResult(run_id, "", "FAILED", evidence_status, calls, code, 0, usage)
            return self._finish(result, started)
        except BaseException:
            with self._diag_lock:
                self._diag["failed"] += 1
            raise
        finally:
            with self._diag_lock:
                self._diag["activeRuns"] = max(0, self._diag["activeRuns"] - 1)

    def iter_stream(
        self,
        question: str,
        scope: AgentScope,
        *,
        deadline_seconds: float | None = None,
        cancel_event: threading.Event | None = None,
    ) -> Iterator[dict[str, Any]]:
        """增量事件流式运行；支持调用方提前 gen.close() 优雅释放后台线程、队列与上游生成器。"""
        run_id = uuid.uuid4().hex
        started = time.perf_counter()
        deadline_mono = self._resolve_deadline(deadline_seconds)
        calls: list[ToolCallRecord] = []
        usage: dict[str, int] = {}
        finished = False
        with self._diag_lock:
            self._diag["runs"] += 1
            self._diag["activeRuns"] += 1
        try:
            clean_question, _ = self._normalize_question(question)
            user_msg: dict[str, Any] = {"role": "user", "content": clean_question}
            messages: list[dict[str, Any]] = [user_msg]
            messages_bytes = _message_utf8_bytes(user_msg)
            self._assert_budget(scope, deadline_mono, cancel_event)
            for step in range(self.max_steps):
                self._assert_budget(scope, deadline_mono, cancel_event)
                accumulator = ToolCallAccumulator(max_arguments_bytes=self.max_tool_arguments_bytes)
                step_meta = self._metadata(run_id, step, deadline_mono, scope)
                step_gen = self._stream_model_step(
                    step_messages=list(messages),
                    step_tools=self.registry.definitions(),
                    step_meta=step_meta,
                    scope=scope,
                    deadline_mono=deadline_mono,
                    cancel_event=cancel_event,
                    accumulator=accumulator,
                )
                try:
                    for delta_text in step_gen:
                        yield {"type": "delta", "runId": run_id, "text": delta_text}
                finally:
                    step_gen.close()
                self._assert_budget(scope, deadline_mono, cancel_event)
                answer, requested, stream_usage = accumulator.finish()
                usage = _merge_usage(usage, stream_usage)
                if not requested:
                    if not answer.strip():
                        raise AgentModelError("EMPTY_MODEL_ANSWER")
                    if not calls and _looks_like_plain_text_tool_call(answer):
                        raise AgentModelError("PLAIN_TEXT_TOOL_CALL_REJECTED")
                    result = self._finish(
                        AgentRunResult(run_id, answer.strip(), "COMPLETED", self.evidence_status, calls, None, 0, usage),
                        started,
                    )
                    finished = True
                    yield {"type": "result", "result": result.as_dict()}
                    return
                if len(calls) + len(requested) > self.max_tool_calls:
                    raise AgentModelError("TOOL_CALL_LIMIT")
                requested_ids = [call.call_id for call in requested]
                if len(set(requested_ids)) != len(requested_ids) or any(item.call_id in requested_ids for item in calls):
                    raise AgentModelError("DUPLICATE_TOOL_CALL")
                messages_bytes = self._append_assistant_tool_calls(
                    messages, requested, current_messages_bytes=messages_bytes
                )
                for call in requested:
                    self._assert_budget(scope, deadline_mono, cancel_event)
                    if any(item.call_id == call.call_id for item in calls):
                        raise AgentModelError("DUPLICATE_TOOL_CALL")
                    try:
                        payload = self._call_with_budget(
                            lambda c=call: self.registry.invoke(c.name, c.arguments, scope),
                            scope=scope,
                            deadline_mono=deadline_mono,
                            cancel_event=cancel_event,
                        )
                        self._assert_budget(scope, deadline_mono, cancel_event)
                        serialized_payload, messages_bytes = self._serialize_tool_result(
                            payload,
                            call_id=call.call_id,
                            name=call.name,
                            current_messages_bytes=messages_bytes,
                        )
                    except AgentContractError as error:
                        calls.append(ToolCallRecord(call.call_id, call.name, "REJECTED", error.code))
                        raise
                    except Exception as error:  # noqa: BLE001 - 对外只保留稳定错误码
                        calls.append(ToolCallRecord(call.call_id, call.name, "FAILED", safe_exception_code(error)))
                        raise
                    calls.append(ToolCallRecord(call.call_id, call.name, "SUCCEEDED"))
                    messages.append({"role": "tool", "tool_call_id": call.call_id, "name": call.name, "content": serialized_payload})
                    yield {"type": "tool_call", "runId": run_id, "callId": call.call_id, "name": call.name, "status": "SUCCEEDED"}
            raise AgentModelError("TOOL_CALL_LIMIT" if len(calls) >= self.max_tool_calls else "MAX_STEPS_EXCEEDED")
        except GeneratorExit:
            if not finished:
                finished = True
                self._finish(
                    AgentRunResult(
                        run_id,
                        "",
                        "FAILED",
                        "DEGRADED" if self.evidence_status == "REAL" else self.evidence_status,
                        calls,
                        "RUN_CANCELLED",
                        0,
                        usage,
                    ),
                    started,
                )
            raise
        except AgentContractError as error:
            evidence_status = "DEGRADED" if self.evidence_status == "REAL" else self.evidence_status
            result = self._finish(AgentRunResult(run_id, "", "FAILED", evidence_status, calls, error.code, 0, usage), started)
            finished = True
            yield {"type": "result", "result": result.as_dict()}
        except AgentModelError as error:
            result = self._finish(
                AgentRunResult(run_id, "", "FAILED", "DEGRADED" if self.evidence_status == "REAL" else self.evidence_status, calls, error.code, 0, usage),
                started,
            )
            finished = True
            yield {"type": "result", "result": result.as_dict()}
        except Exception as error:  # noqa: BLE001
            evidence_status = "DEGRADED" if self.evidence_status == "REAL" else self.evidence_status
            result = self._finish(
                AgentRunResult(run_id, "", "FAILED", evidence_status, calls, safe_exception_code(error), 0, usage),
                started,
            )
            finished = True
            yield {"type": "result", "result": result.as_dict()}
        except BaseException:
            if not finished:
                finished = True
                with self._diag_lock:
                    self._diag["failed"] += 1
            raise
        finally:
            with self._diag_lock:
                self._diag["activeRuns"] = max(0, self._diag["activeRuns"] - 1)

    def run_stream(
        self,
        question: str,
        scope: AgentScope,
        *,
        deadline_seconds: float | None = None,
        cancel_event: threading.Event | None = None,
    ) -> AgentRunResult:
        run_id = uuid.uuid4().hex
        started = time.perf_counter()
        deadline_mono = self._resolve_deadline(deadline_seconds)
        calls: list[ToolCallRecord] = []
        usage: dict[str, int] = {}
        with self._diag_lock:
            self._diag["runs"] += 1
            self._diag["activeRuns"] += 1
        try:
            clean_question, _ = self._normalize_question(question)
            user_msg: dict[str, Any] = {"role": "user", "content": clean_question}
            messages: list[dict[str, Any]] = [user_msg]
            messages_bytes = _message_utf8_bytes(user_msg)
            self._assert_budget(scope, deadline_mono, cancel_event)
            for step in range(self.max_steps):
                self._assert_budget(scope, deadline_mono, cancel_event)
                accumulator = ToolCallAccumulator(max_arguments_bytes=self.max_tool_arguments_bytes)
                step_meta = self._metadata(run_id, step, deadline_mono, scope)
                step_gen = self._stream_model_step(
                    step_messages=list(messages),
                    step_tools=self.registry.definitions(),
                    step_meta=step_meta,
                    scope=scope,
                    deadline_mono=deadline_mono,
                    cancel_event=cancel_event,
                    accumulator=accumulator,
                )
                try:
                    for _ in step_gen:
                        pass
                finally:
                    step_gen.close()
                self._assert_budget(scope, deadline_mono, cancel_event)
                answer, requested, stream_usage = accumulator.finish()
                usage = _merge_usage(usage, stream_usage)
                if not requested:
                    if not answer.strip():
                        raise AgentModelError("EMPTY_MODEL_ANSWER")
                    if not calls and _looks_like_plain_text_tool_call(answer):
                        raise AgentModelError("PLAIN_TEXT_TOOL_CALL_REJECTED")
                    return self._finish(AgentRunResult(run_id, answer.strip(), "COMPLETED", self.evidence_status, calls, None, 0, usage), started)
                if len(calls) + len(requested) > self.max_tool_calls:
                    raise AgentModelError("TOOL_CALL_LIMIT")
                requested_ids = [call.call_id for call in requested]
                if len(set(requested_ids)) != len(requested_ids) or any(item.call_id in requested_ids for item in calls):
                    raise AgentModelError("DUPLICATE_TOOL_CALL")
                messages_bytes = self._append_assistant_tool_calls(
                    messages, requested, current_messages_bytes=messages_bytes
                )
                for call in requested:
                    self._assert_budget(scope, deadline_mono, cancel_event)
                    if any(item.call_id == call.call_id for item in calls):
                        raise AgentModelError("DUPLICATE_TOOL_CALL")
                    try:
                        payload = self._call_with_budget(
                            lambda c=call: self.registry.invoke(c.name, c.arguments, scope),
                            scope=scope,
                            deadline_mono=deadline_mono,
                            cancel_event=cancel_event,
                        )
                        self._assert_budget(scope, deadline_mono, cancel_event)
                        serialized_payload, messages_bytes = self._serialize_tool_result(
                            payload,
                            call_id=call.call_id,
                            name=call.name,
                            current_messages_bytes=messages_bytes,
                        )
                    except AgentContractError as error:
                        calls.append(ToolCallRecord(call.call_id, call.name, "REJECTED", error.code))
                        raise
                    except Exception as error:  # noqa: BLE001 - 对外只保留稳定错误码
                        calls.append(ToolCallRecord(call.call_id, call.name, "FAILED", safe_exception_code(error)))
                        raise
                    calls.append(ToolCallRecord(call.call_id, call.name, "SUCCEEDED"))
                    messages.append({"role": "tool", "tool_call_id": call.call_id, "name": call.name, "content": serialized_payload})
            raise AgentModelError("TOOL_CALL_LIMIT" if len(calls) >= self.max_tool_calls else "MAX_STEPS_EXCEEDED")
        except AgentContractError as error:
            evidence_status = "DEGRADED" if self.evidence_status == "REAL" else self.evidence_status
            return self._finish(AgentRunResult(run_id, "", "FAILED", evidence_status, calls, error.code, 0, usage), started)
        except AgentModelError as error:
            return self._finish(AgentRunResult(run_id, "", "FAILED", "DEGRADED" if self.evidence_status == "REAL" else self.evidence_status, calls, error.code, 0, usage), started)
        except Exception as error:  # noqa: BLE001
            evidence_status = "DEGRADED" if self.evidence_status == "REAL" else self.evidence_status
            return self._finish(AgentRunResult(run_id, "", "FAILED", evidence_status, calls, safe_exception_code(error), 0, usage), started)
        except BaseException:
            with self._diag_lock:
                self._diag["failed"] += 1
            raise
        finally:
            with self._diag_lock:
                self._diag["activeRuns"] = max(0, self._diag["activeRuns"] - 1)

    @staticmethod
    def _wire_call(call: ToolCall) -> dict[str, Any]:
        return {"id": call.call_id, "type": "function", "function": {"name": call.name, "arguments": json.dumps(call.arguments, ensure_ascii=False, separators=(",", ":"))}}

    def _metadata(self, run_id: str, step: int, deadline_mono: float, scope: AgentScope | None = None) -> dict[str, Any]:
        remaining = max(0.0, deadline_mono - self._clock())
        if scope is not None and scope.turn_expires_at is not None:
            lease_remaining = max(0.0, float(scope.turn_expires_at) - datetime.now(timezone.utc).timestamp())
            remaining = min(remaining, lease_remaining)
        metadata: dict[str, Any] = {
            "runId": run_id,
            "remainingSeconds": remaining,
            "deadlineMonotonic": deadline_mono,
        }
        if step == 0 and self.first_tool_name:
            metadata["toolChoice"] = {
                "type": "function",
                "function": {"name": self.first_tool_name},
            }
        else:
            metadata["toolChoice"] = "auto"
        return metadata

    def _finish(self, result: AgentRunResult, started: float) -> AgentRunResult:
        result.duration_ms = round((time.perf_counter() - started) * 1000)
        with self._diag_lock:
            self._diag["toolCallsExecuted"] += len(result.tool_calls)
            if result.status == "COMPLETED":
                self._diag["completed"] += 1
            else:
                self._diag["failed"] += 1
                if result.error_code == "RUN_CANCELLED":
                    self._diag["cancelled"] += 1
                elif result.error_code == "RUN_DEADLINE_EXCEEDED":
                    self._diag["deadlineExceeded"] += 1
        logger.info(
            "agent_run_finished run_id=%s request_id=%s trace_id=%s span_id=%s model=%s status=%s evidence_status=%s tool_calls=%d duration_ms=%d error_code=%s",
            _sanitize_log_token(result.run_id),
            _sanitize_log_token(obs_request_id.get()),
            _sanitize_log_token(obs_trace_id.get()),
            _sanitize_log_token(obs_span_id.get()),
            _sanitize_log_token(self.model_name),
            result.status,
            result.evidence_status,
            len(result.tool_calls),
            result.duration_ms,
            _sanitize_log_token(result.error_code or ""),
        )
        return result
