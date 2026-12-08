"""无状态有界只读工具循环（Phase 3.2 BoundedReadOnlyToolLoop，≤250行）：原生 tool_calls、权限租约复核与墙钟截止熔断。"""
from __future__ import annotations

from dataclasses import dataclass, field
import json, math, re, threading, time, uuid
from typing import Any, Mapping, Protocol

from .agent_contract import AgentContractError, AgentScope, ToolRegistry
from .agent_evidence import EvidenceRecorder, safe_exception_code
from .observability import redact_sensitive_text

_SAFE_CODE_RE = re.compile(r"^[A-Z0-9_]{1,64}$")
_CTRL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
_VALID_TOOL_FINISH = frozenset({None, "", "stop", "tool_calls"})
_VALID_FINAL_FINISH = frozenset({None, "", "stop"})
MAX_TOTAL_MESSAGES_BYTES = 262_144


def _reject_const(token: str) -> Any:
    raise ValueError(f"non-finite JSON constant: {token}")


def _assert_depth(val: Any, max_depth: int, depth: int = 0) -> None:
    if depth > max_depth: raise ValueError("JSON nesting depth exceeded")
    if isinstance(val, dict):
        for k, v in val.items():
            if not isinstance(k, str): raise ValueError("JSON key must be str")
            _assert_depth(v, max_depth, depth + 1)
    elif isinstance(val, list):
        for item in val: _assert_depth(item, max_depth, depth + 1)
    elif isinstance(val, float) and not math.isfinite(val): raise ValueError("non-finite float")


class AgentModelError(RuntimeError):
    def __init__(self, code: str) -> None:
        raw = code.strip().upper() if isinstance(code, str) else ""
        self.code = raw if _SAFE_CODE_RE.fullmatch(raw) else "MODEL_ERROR"
        super().__init__(self.code)


class AgentModelClient(Protocol):
    def complete(self, *, messages: list[dict[str, Any]], tools: list[dict[str, Any]], metadata: dict[str, Any]) -> Mapping[str, Any]: ...


@dataclass(frozen=True)
class ToolCall:
    call_id: str; name: str; arguments: dict[str, Any]


@dataclass(frozen=True)
class ToolCallRecord:
    call_id: str; name: str; status: str; error_code: str | None = None; output: dict[str, Any] | None = None


@dataclass(frozen=True)
class AgentRunResult:
    status: str; answer: str; tool_calls: list[ToolCallRecord]; evidence_status: str
    error_code: str | None = None; usage: dict[str, int] = field(default_factory=dict); run_id: str = ""; duration_ms: int = 0

    def as_dict(self) -> dict[str, Any]:
        return {
            "runId": self.run_id, "status": self.status, "answer": self.answer, "durationMs": self.duration_ms,
            "toolCalls": [{"callId": c.call_id, "name": c.name, "status": c.status, "errorCode": c.error_code} for c in self.tool_calls],
            "evidenceStatus": self.evidence_status, "errorCode": self.error_code, "usage": dict(self.usage),
        }


def _extract_choice(resp: Any) -> tuple[Mapping[str, Any], Any] | None:
    if not isinstance(resp, Mapping): return None
    if isinstance(resp.get("message"), Mapping): return resp["message"], resp.get("finish_reason")
    choices = resp.get("choices")
    if isinstance(choices, list) and choices and isinstance(choices[0], Mapping) and isinstance(choices[0].get("message"), Mapping):
        return choices[0]["message"], choices[0].get("finish_reason")
    return None


def _parse_tool_calls(msg: Mapping[str, Any], max_arg_bytes: int, max_depth: int) -> list[ToolCall]:
    raw = msg.get("tool_calls") or []
    if not isinstance(raw, list): raise AgentContractError("INVALID_MODEL_TOOL_CALL")
    calls: list[ToolCall] = []
    for item in raw:
        if not isinstance(item, Mapping): raise AgentContractError("INVALID_MODEL_TOOL_CALL")
        call_id = item.get("id")
        if not isinstance(call_id, str) or not call_id.strip() or len(call_id) > 128 or _CTRL_RE.search(call_id): raise AgentContractError("INVALID_MODEL_TOOL_CALL")
        if item.get("type") not in (None, "function"): raise AgentContractError("INVALID_MODEL_TOOL_CALL")
        fn = item.get("function")
        if not isinstance(fn, Mapping) or not isinstance(fn.get("name"), str) or not fn["name"].strip(): raise AgentContractError("INVALID_MODEL_TOOL_CALL")
        raw_args = fn.get("arguments", "{}")
        try:
            if isinstance(raw_args, str):
                if len(raw_args.encode("utf-8")) > max_arg_bytes: raise ValueError("arguments too large")
                parsed = json.loads(raw_args or "{}", parse_constant=_reject_const)
            elif isinstance(raw_args, Mapping):
                parsed = dict(raw_args)
                if len(json.dumps(parsed, ensure_ascii=False, allow_nan=False).encode("utf-8")) > max_arg_bytes: raise ValueError("arguments too large")
            else: raise ValueError("arguments must be JSON string or object")
            if not isinstance(parsed, dict): raise ValueError("arguments must be JSON object")
            _assert_depth(parsed, max_depth)
        except Exception as err: raise AgentContractError("INVALID_MODEL_TOOL_ARGUMENTS") from err
        calls.append(ToolCall(call_id=call_id.strip(), name=fn["name"].strip(), arguments=parsed))
    return calls


def _looks_like_fake_tool_text(text: str, names: set[str]) -> bool:
    low = text.lower()
    return any(tok in low for tok in ('"tool_calls"', "<tool_call>", "function_call", '"arguments"')) or (
        any(n.lower() in low for n in names) and any(c in low for c in ("调用", "call ", "executing ", "invoke ", "{"))
    )


def _run_bounded(fn, remaining: float, scope: AgentScope, cancel_event: threading.Event | None = None):
    if cancel_event is not None and cancel_event.is_set(): raise AgentContractError("RUN_CANCELLED")
    done, box = threading.Event(), {}
    def _target():
        try: box["ok"] = fn()
        except BaseException as exc: box["err"] = exc
        finally: done.set()
    threading.Thread(target=_target, daemon=True, name="agent-bounded-step").start()
    lease_rem = (scope.turn_expires_at - time.time()) if scope.turn_expires_at is not None else remaining
    lease_bound = scope.turn_expires_at is not None and lease_rem < remaining
    end = time.monotonic() + max(0.0, min(remaining, lease_rem))
    while not done.is_set():
        if cancel_event is not None and cancel_event.is_set(): raise AgentContractError("RUN_CANCELLED")
        slice_wait = end - time.monotonic()
        if slice_wait <= 0:
            scope.assert_active()
            raise AgentContractError("TURN_LEASE_EXPIRED" if lease_bound else "RUN_DEADLINE_EXCEEDED")
        done.wait(timeout=min(0.05, slice_wait))
    if "err" in box: raise box["err"]
    return box.get("ok")


class BoundedReadOnlyToolLoop:
    """无状态有界只读工具循环（默认最多 2 轮工具调用 + 1 轮综合回答，全程复核 Scope/租约与墙钟截止）。"""

    def __init__(
        self, model: AgentModelClient, registry: ToolRegistry, *, max_tool_calls: int = 6, max_steps: int = 3,
        max_run_seconds: float = 25.0, max_tool_arguments_bytes: int = 65_536, max_tool_result_bytes: int = 65_536,
        max_json_depth: int = 16, max_question_chars: int = 4_000, model_name: str = "", first_tool_name: str | None = None,
        evidence_status: str = "STUB", evidence: EvidenceRecorder | None = None, clock: Any = time.monotonic,
    ) -> None:
        self.model, self.registry, self.model_name = model, registry, redact_sensitive_text(model_name or "")[:64]
        self.max_tool_calls, self.max_steps = max(1, int(max_tool_calls)), max(1, int(max_steps))
        self.max_run_seconds, self.max_tool_arguments_bytes = max(0.05, float(max_run_seconds)), max(64, int(max_tool_arguments_bytes))
        self.max_tool_result_bytes, self.max_json_depth, self.max_question_chars = max(64, int(max_tool_result_bytes)), max(2, int(max_json_depth)), max(16, int(max_question_chars))
        self.first_tool_name, self.evidence_status, self.evidence, self.clock = first_tool_name, evidence_status, evidence, clock
        self._lock = threading.Lock()
        self._active = self._completed = self._failed = self._cancelled = self._deadline_exceeded = 0

    def diagnostics(self) -> dict[str, Any]:
        with self._lock:
            return {
                "model": self.model_name, "maxSteps": self.max_steps, "maxToolCalls": self.max_tool_calls, "maxRunSeconds": self.max_run_seconds,
                "activeRuns": self._active, "completed": self._completed, "failed": self._failed, "cancelled": self._cancelled, "deadlineExceeded": self._deadline_exceeded, "stateless": True,
            }

    def _finish(self, run_id: str, started: float, status: str, answer: str, records: list[ToolCallRecord], usage: dict[str, int], error_code: str | None = None) -> AgentRunResult:
        with self._lock:
            if status == "COMPLETED": self._completed += 1
            else:
                self._failed += 1
                if error_code == "RUN_CANCELLED": self._cancelled += 1
                elif error_code == "RUN_DEADLINE_EXCEEDED": self._deadline_exceeded += 1
        ev = "DEGRADED" if (error_code is not None and self.evidence_status == "REAL") else self.evidence_status
        dur_ms = max(0, int((self.clock() - started) * 1000))
        if self.evidence is not None:
            self.evidence.add("agent.runtime.run", status="PASSED" if status == "COMPLETED" else "FAILED",
                              evidence_status=ev, metadata={"errorCode": error_code, "toolCount": len(records), "model": self.model_name})
        return AgentRunResult(status, answer, records, ev, error_code, usage, run_id, dur_ms)

    def run(self, question: str, scope: AgentScope, *, deadline_seconds: float | None = None, cancel_event: threading.Event | None = None) -> AgentRunResult:
        run_id, started, records, usage = uuid.uuid4().hex, self.clock(), [], {}
        with self._lock: self._active += 1
        try:
            fail = lambda code: self._finish(run_id, started, "FAILED", "", records, usage, code)
            if not isinstance(question, str) or not question.strip() or "\x00" in question: return fail("INVALID_QUESTION")
            clean_q = question.strip()
            if len(clean_q) > self.max_question_chars: return fail("QUESTION_TOO_LARGE")
            try: scope.assert_active()
            except AgentContractError as err: return fail(err.code)
            budget = self.max_run_seconds if deadline_seconds is None else min(self.max_run_seconds, max(0.01, float(deadline_seconds)))
            deadline, tools = started + budget, self.registry.definitions()
            tool_names = {t["function"]["name"] for t in tools if isinstance(t.get("function"), Mapping)}
            messages: list[dict[str, Any]] = [{"role": "user", "content": clean_q}]
            total_bytes, seen_ids, succeeded = len(clean_q.encode("utf-8")), set(), 0
            for step in range(self.max_steps):
                rem = deadline - self.clock()
                if rem <= 0: return fail("RUN_DEADLINE_EXCEEDED")
                try:
                    scope.assert_active()
                    meta = {"runId": run_id, "step": step, "remainingSeconds": round(rem, 4)}
                    if step == 0 and self.first_tool_name: meta["toolChoice"] = {"type": "function", "function": {"name": self.first_tool_name}}
                    resp = _run_bounded(lambda m=list(messages), md=meta: self.model.complete(messages=m, tools=tools, metadata=md), rem, scope, cancel_event)
                    scope.assert_active()
                except (AgentContractError, AgentModelError) as err: return fail(err.code)
                except Exception as err: return fail(safe_exception_code(err))
                extracted = _extract_choice(resp)
                if extracted is None: return fail("INVALID_MODEL_RESPONSE")
                raw_usage = resp.get("usage")
                if isinstance(raw_usage, Mapping):
                    for k in ("prompt_tokens", "completion_tokens", "total_tokens"):
                        if isinstance(raw_usage.get(k), int) and not isinstance(raw_usage.get(k), bool) and raw_usage[k] >= 0: usage[k] = usage.get(k, 0) + raw_usage[k]
                msg, finish_reason = extracted
                try: calls = _parse_tool_calls(msg, self.max_tool_arguments_bytes, self.max_json_depth)
                except AgentContractError as err: return fail(err.code)
                if not calls:
                    if finish_reason not in _VALID_FINAL_FINISH: return fail("MODEL_NOT_NORMALLY_TERMINATED")
                    content = msg.get("content")
                    if not isinstance(content, str) or not content.strip(): return fail("EMPTY_MODEL_ANSWER")
                    if succeeded == 0 and _looks_like_fake_tool_text(content, tool_names): return fail("PLAIN_TEXT_TOOL_CALL_REJECTED")
                    return self._finish(run_id, started, "COMPLETED", content.strip(), records, usage)
                if finish_reason not in _VALID_TOOL_FINISH: return fail("MODEL_NOT_NORMALLY_TERMINATED")
                if len(records) + len(calls) > self.max_tool_calls: return fail("TOOL_CALL_LIMIT")
                batch_ids = {c.call_id for c in calls}
                if len(batch_ids) != len(calls) or (batch_ids & seen_ids): return fail("DUPLICATE_TOOL_CALL")
                seen_ids.update(batch_ids)
                asst_msg = {"role": "assistant", "content": msg.get("content") or "", "tool_calls": [
                    {"id": c.call_id, "type": "function", "function": {"name": c.name, "arguments": json.dumps(c.arguments, ensure_ascii=False, allow_nan=False)}} for c in calls
                ]}
                total_bytes += len(json.dumps(asst_msg, ensure_ascii=False, allow_nan=False).encode("utf-8"))
                if total_bytes > MAX_TOTAL_MESSAGES_BYTES: return fail("CONVERSATION_TOO_LARGE")
                messages.append(asst_msg)
                for call in calls:
                    rem = deadline - self.clock()
                    if rem <= 0: return fail("RUN_DEADLINE_EXCEEDED")
                    try:
                        scope.assert_active()
                        out = _run_bounded(lambda c=call: self.registry.invoke(c.name, c.arguments, scope), rem, scope, cancel_event)
                        scope.assert_active()
                        encoded = json.dumps(out, ensure_ascii=False, allow_nan=False)
                        if len(encoded.encode("utf-8")) > self.max_tool_result_bytes:
                            records.append(ToolCallRecord(call.call_id, call.name, "REJECTED", "TOOL_RESULT_TOO_LARGE"))
                            return fail("TOOL_RESULT_TOO_LARGE")
                    except AgentContractError as err:
                        records.append(ToolCallRecord(call.call_id, call.name, "REJECTED", err.code)); return fail(err.code)
                    except Exception as err:
                        code = safe_exception_code(err); records.append(ToolCallRecord(call.call_id, call.name, "FAILED", code)); return fail(code)
                    total_bytes += len(encoded.encode("utf-8"))
                    if total_bytes > MAX_TOTAL_MESSAGES_BYTES: return fail("CONVERSATION_TOO_LARGE")
                    records.append(ToolCallRecord(call.call_id, call.name, "SUCCEEDED", output=out))
                    succeeded += 1
                    messages.append({"role": "tool", "tool_call_id": call.call_id, "name": call.name, "content": encoded})
            return fail("MAX_STEPS_EXCEEDED")
        finally:
            with self._lock: self._active -= 1


AgentRuntime = BoundedReadOnlyToolLoop
