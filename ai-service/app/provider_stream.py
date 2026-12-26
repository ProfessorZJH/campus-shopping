"""有界流式传输解析与 OpenAI 原生 Agent 流式解析。

职责边界：
1. 增量 UTF-8 与 CRLF/CR/LF 规范化行解码（跨任意 1/2 字节分块拆分 CJK/Emoji 零损坏）。
2. 单行、单事件与总字节三重有界防护，彻底阻断无换行恶意大流触发的 OOM。
3. SSE 与 NDJSON 事件解析、OpenAI 兼容 delta/reasoning_content/tool_calls/usage 提取及 JSON 正文容错解析。
"""
from __future__ import annotations

import codecs
from dataclasses import dataclass
import json
import re
import time
from typing import Any, Callable, Iterator

from .provider_http import abort_response_stream, arm_deadline_watchdog, tighten_response_read_timeout


MAX_STREAM_LINE_BYTES = 65_536
MAX_STREAM_EVENT_BYTES = 256 * 1024
MAX_STREAM_RESPONSE_BYTES = 4 * 1024 * 1024
MAX_STREAM_CONTENT_BYTES = 20_000
MAX_AGENT_STREAM_CONTENT_BYTES = 64_000

_LONE_SURROGATE_RE = re.compile(r"[\ud800-\udfff]")


@dataclass(frozen=True)
class StreamEvent:
    """从 SSE 或 NDJSON 流解析出的单个完整事件。"""

    data: str
    event: str | None = None
    event_id: str | None = None
    retry_ms: int | None = None
    format: str = "sse"
    raw_bytes: int = 0


@dataclass(frozen=True)
class StreamDelta:
    """从单条 OpenAI 兼容流式事件提取的增量内容、结束状态与用量。"""

    content: str = ""
    finish_reason: str | None = None
    usage: dict[str, Any] | None = None
    done: bool = False
    tool_calls: list[dict[str, Any]] | None = None
    reasoning_content: str = ""
    model: str | None = None


@dataclass(frozen=True)
class AgentStreamChunk:
    """Agent v5 原生流式输出单元：完整保留 reasoning_content、content 与增量拼接后的 tool_calls。"""

    kind: str  # "reasoning" | "content" | "tool_calls" | "done"
    text: str = ""
    tool_calls: list[dict[str, Any]] | None = None
    finish_reason: str | None = None


class ToolCallAccumulator:
    """按 OpenAI 流式 chunk.index 增量组装并行 tool_calls，严格限制数量与参数字节数。"""

    def __init__(self, *, max_calls: int = 12, max_args_bytes: int = 32_768):
        self._max_calls = max(1, int(max_calls))
        self._max_args_bytes = max(512, int(max_args_bytes))
        self._slots: dict[int, dict[str, Any]] = {}
        self._args_bytes: dict[int, int] = {}

    def feed(self, deltas: list[dict[str, Any]]) -> None:
        for raw in deltas:
            if not isinstance(raw, dict):
                continue
            idx = raw.get("index", 0)
            if isinstance(idx, bool) or not isinstance(idx, int) or idx < 0 or idx >= self._max_calls:
                raise ValueError("模型工具调用索引非法或超限")
            slot = self._slots.get(idx)
            if slot is None:
                if len(self._slots) >= self._max_calls:
                    raise ValueError("单轮模型工具调用数超限")
                slot = {"id": "", "type": "function", "function": {"name": "", "arguments": ""}}
                self._slots[idx] = slot
                self._args_bytes[idx] = 0
            if isinstance(raw.get("id"), str) and raw["id"]:
                slot["id"] = raw["id"]
            if isinstance(raw.get("type"), str) and raw["type"]:
                slot["type"] = raw["type"]
            fn = raw.get("function")
            if isinstance(fn, dict):
                if isinstance(fn.get("name"), str) and fn["name"]:
                    slot["function"]["name"] += fn["name"]
                if isinstance(fn.get("arguments"), str) and fn["arguments"]:
                    part = fn["arguments"]
                    self._args_bytes[idx] += len(part.encode("utf-8"))
                    if self._args_bytes[idx] > self._max_args_bytes:
                        raise ValueError("模型工具调用参数字节超限")
                    slot["function"]["arguments"] += part

    def has_calls(self) -> bool:
        return bool(self._slots)

    def build(self) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for idx in sorted(self._slots):
            slot = self._slots[idx]
            call_id = slot["id"] or f"call_{idx}"
            name = (slot["function"]["name"] or "").strip()
            if not name:
                raise ValueError("模型工具调用缺少函数名")
            out.append({
                "id": call_id,
                "type": slot.get("type") or "function",
                "function": {"name": name, "arguments": slot["function"]["arguments"] or "{}"},
            })
        return out


def _contains_surrogate(obj: Any) -> bool:
    """递归检查 JSON 解码结果中是否残留孤立 UTF-16 代理字符（UTF-8 编码非法）。"""
    if isinstance(obj, str):
        return bool(_LONE_SURROGATE_RE.search(obj))
    if isinstance(obj, dict):
        return any(_contains_surrogate(k) or _contains_surrogate(v) for k, v in obj.items())
    if isinstance(obj, list):
        return any(_contains_surrogate(item) for item in obj)
    return False


class BoundedUtf8LineDecoder:
    """有界增量 UTF-8 行解码器：规范化 \\r\\n / \\r / \\n，跨块拆分多字节字符零乱码，并严格限制单行与总字节。"""

    def __init__(
        self,
        *,
        max_line_bytes: int = MAX_STREAM_LINE_BYTES,
        max_total_bytes: int = MAX_STREAM_RESPONSE_BYTES,
        errors: str = "replace",
        line_error: Callable[[], BaseException] | None = None,
        total_error: Callable[[], BaseException] | None = None,
    ):
        if max_line_bytes <= 0 or max_total_bytes <= 0:
            raise ValueError("流式字节上限必须为正整数")
        self.max_line_bytes = int(max_line_bytes)
        self.max_total_bytes = int(max_total_bytes)
        self._errors = errors
        self._line_error = line_error or (lambda: ValueError("模型流式行超限"))
        self._total_error = total_error or (lambda: ValueError("供应商响应超过容量限制"))
        self._utf8 = codecs.getincrementaldecoder("utf-8")(errors=errors)
        self._line_buf = bytearray()
        self._skip_next_lf = False
        self._emitted_first_line = False
        self.total_bytes = 0

    def _flush_line(self) -> str:
        self._utf8.reset()
        line = self._utf8.decode(bytes(self._line_buf), final=True)
        self._line_buf.clear()
        if not self._emitted_first_line:
            self._emitted_first_line = True
            if line.startswith("\ufeff"):
                line = line[1:]
        return line

    def feed(self, chunk: bytes | bytearray | memoryview) -> list[str]:
        """喂入原始字节块，立即执行总字节与单行字节硬限制，返回本次切分出的完整行。"""
        if not chunk:
            return []
        raw = chunk if isinstance(chunk, (bytes, bytearray)) else bytes(chunk)
        self.total_bytes += len(raw)
        if self.total_bytes > self.max_total_bytes:
            raise self._total_error()

        lines: list[str] = []
        pos = 0
        chunk_len = len(raw)
        while pos < chunk_len:
            if self._skip_next_lf:
                self._skip_next_lf = False
                if raw[pos] == 0x0A:
                    pos += 1
                    continue
            nl = raw.find(b"\n", pos)
            cr = raw.find(b"\r", pos)
            if nl == -1 and cr == -1:
                rem = chunk_len - pos
                if len(self._line_buf) + rem > self.max_line_bytes:
                    raise self._line_error()
                self._line_buf.extend(raw[pos:])
                break
            if nl == -1:
                delim = cr
            elif cr == -1:
                delim = nl
            else:
                delim = cr if cr < nl else nl
            seg_len = delim - pos
            if len(self._line_buf) + seg_len > self.max_line_bytes:
                raise self._line_error()
            if seg_len:
                self._line_buf.extend(raw[pos:delim])
            lines.append(self._flush_line())
            if raw[delim] == 0x0D:
                self._skip_next_lf = True
            pos = delim + 1
        return lines

    def finish(self) -> list[str]:
        """冲刷流末尾尚未带换行符的残余行。"""
        self._skip_next_lf = False
        if not self._line_buf:
            return []
        if len(self._line_buf) > self.max_line_bytes:
            raise self._line_error()
        return [self._flush_line()]


def _close_stream_response(response: Any) -> None:
    abort_response_stream(response)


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
) -> Iterator[str]:
    """按有界原始字节块读取 SSE/NDJSON 文本行，彻底阻断无换行超大单行 OOM 与慢滴流/响应头延迟后卡死续命。"""
    if clock is time.monotonic:
        if clock() >= deadline:
            abort_response_stream(response)
            raise timeout_error() from None
        tighten_response_read_timeout(response, deadline, clock=clock)
    timer, watchdog_fired = arm_deadline_watchdog(response, deadline, clock=clock)

    try:
        iter_bytes_fn = getattr(response, "iter_bytes", None)
        if callable(iter_bytes_fn):
            decoder = BoundedUtf8LineDecoder(
                max_line_bytes=max_line_bytes,
                max_total_bytes=max_total_bytes,
                line_error=line_error,
                total_error=total_error,
            )
            for chunk in iter_bytes_fn():
                if clock() >= deadline:
                    abort_response_stream(response)
                    raise timeout_error() from None
                if not chunk:
                    tighten_response_read_timeout(response, deadline, clock=clock)
                    continue
                for line in decoder.feed(chunk):
                    yield line
                    if clock() >= deadline:
                        abort_response_stream(response)
                        raise timeout_error() from None
                tighten_response_read_timeout(response, deadline, clock=clock)
            for line in decoder.finish():
                yield line
                if clock() >= deadline:
                    abort_response_stream(response)
                    raise timeout_error() from None
            return

        total_raw_bytes = 0
        for line in response.iter_lines():
            if clock() >= deadline:
                abort_response_stream(response)
                raise timeout_error() from None
            if isinstance(line, bytes):
                raw_wire_len = len(line) + 1
                raw_content = line[:-1] if line.endswith(b"\r") else line
                total_raw_bytes += raw_wire_len
                if total_raw_bytes > max_total_bytes:
                    raise total_error()
                if len(raw_content) > max_line_bytes:
                    raise line_error()
                line = raw_content.decode("utf-8", "replace")
            else:
                if line.endswith("\r"):
                    line = line[:-1]
                line_bytes = len(line.encode("utf-8"))
                total_raw_bytes += line_bytes + 1
                if total_raw_bytes > max_total_bytes:
                    raise total_error()
                if line_bytes > max_line_bytes:
                    raise line_error()
            yield line
            tighten_response_read_timeout(response, deadline, clock=clock)
    except BaseException as exc:
        if watchdog_fired.is_set() or (
            clock is time.monotonic
            and (clock() >= deadline or (exc.__class__.__name__ == "ReadTimeout" and clock() >= deadline - 0.05))
        ):
            abort_response_stream(response)
            raise timeout_error() from None
        raise
    finally:
        if timer is not None:
            timer.cancel()


class IncrementalStreamParser:
    """增量 SSE 与 NDJSON 事件解析器，严格执行单行、单事件与总流字节上限。"""

    def __init__(
        self,
        *,
        mode: str = "auto",
        max_line_bytes: int = MAX_STREAM_LINE_BYTES,
        max_event_bytes: int = MAX_STREAM_EVENT_BYTES,
        max_total_bytes: int = MAX_STREAM_RESPONSE_BYTES,
        errors: str = "replace",
    ):
        if mode not in ("auto", "sse", "ndjson"):
            raise ValueError("不支持的流式解析模式")
        if max_event_bytes <= 0:
            raise ValueError("单事件字节上限必须为正整数")
        self.mode = mode
        self.max_event_bytes = int(max_event_bytes)
        self._decoder = BoundedUtf8LineDecoder(
            max_line_bytes=max_line_bytes,
            max_total_bytes=max_total_bytes,
            errors=errors,
        )
        self._event_name: str | None = None
        self._event_id: str | None = None
        self._retry_ms: int | None = None
        self._data_lines: list[str] = []
        self._event_bytes = 0
        self.done = False

    def _dispatch_sse_event(self) -> StreamEvent | None:
        if not self._data_lines:
            self._event_name = None
            self._retry_ms = None
            return None
        event = StreamEvent(
            data="\n".join(self._data_lines),
            event=self._event_name,
            event_id=self._event_id,
            retry_ms=self._retry_ms,
            format="sse",
            raw_bytes=self._event_bytes,
        )
        self._data_lines.clear()
        self._event_bytes = 0
        self._event_name = None
        self._retry_ms = None
        return event

    def feed_line_events(self, line: str) -> list[StreamEvent]:
        if self.done:
            return []
        if line == "":
            ev = self._dispatch_sse_event() if self.mode != "ndjson" else None
            return [ev] if ev is not None else []

        if self.mode in ("auto", "sse"):
            if line.startswith(":"):
                return []
            field, sep, value = line.partition(":")
            if sep and field in ("data", "event", "id", "retry"):
                if value.startswith(" "):
                    value = value[1:]
                if field == "data":
                    if value.strip() == "[DONE]":
                        emitted: list[StreamEvent] = []
                        if self._data_lines:
                            pending = self._dispatch_sse_event()
                            if pending is not None:
                                emitted.append(pending)
                        self.done = True
                        ev_name = self._event_name
                        self._event_name = None
                        self._retry_ms = None
                        emitted.append(
                            StreamEvent(
                                data="[DONE]",
                                event=ev_name,
                                event_id=self._event_id,
                                format="sse",
                                raw_bytes=len(value.encode("utf-8")),
                            )
                        )
                        return emitted
                    added = len(value.encode("utf-8")) + (1 if self._data_lines else 0)
                    if self._event_bytes + added > self.max_event_bytes:
                        raise ValueError("模型流式事件超限")
                    self._data_lines.append(value)
                    self._event_bytes += added
                    return []
                if field == "event":
                    self._event_name = value
                    return []
                if field == "id":
                    if "\x00" not in value:
                        self._event_id = value
                    return []
                if field == "retry":
                    if value.isascii() and value.isdigit() and len(value) <= 18:
                        self._retry_ms = int(value)
                    return []
            if self.mode == "sse":
                return []

        stripped = line.strip()
        if not stripped:
            return []
        if self.mode == "auto" and self._data_lines:
            return []
        if self.mode == "auto" and not (stripped.startswith("{") or stripped.startswith("[") or stripped == "[DONE]"):
            return []
        raw_len = len(stripped.encode("utf-8"))
        if raw_len > self.max_event_bytes:
            raise ValueError("模型流式事件超限")
        if stripped == "[DONE]":
            self.done = True
        return [StreamEvent(data=stripped, format="ndjson", raw_bytes=raw_len)]

    def feed_line(self, line: str) -> StreamEvent | None:
        emitted = self.feed_line_events(line)
        return emitted[-1] if emitted else None

    def feed_bytes(self, chunk: bytes | bytearray | memoryview) -> list[StreamEvent]:
        if self.done or not chunk:
            return []
        events: list[StreamEvent] = []
        for line in self._decoder.feed(chunk):
            events.extend(self.feed_line_events(line))
            if self.done:
                break
        return events

    def finish(self) -> list[StreamEvent]:
        if self.done:
            return []
        events: list[StreamEvent] = []
        for line in self._decoder.finish():
            events.extend(self.feed_line_events(line))
            if self.done:
                return events
        trailing = self._dispatch_sse_event()
        if trailing is not None:
            events.append(trailing)
        return events


def extract_openai_chat_delta(raw_data: str, *, strict: bool = True) -> StreamDelta:
    """解析单条 OpenAI 兼容 SSE/NDJSON 数据载荷，提取文本增量、结束原因、工具调用与用量。"""
    body = raw_data.strip()
    if body == "[DONE]":
        return StreamDelta(done=True)
    try:
        chunk = json.loads(body)
    except (TypeError, ValueError):
        if strict:
            raise ValueError("模型流式数据无效") from None
        return StreamDelta()
    if not isinstance(chunk, dict):
        if strict:
            raise ValueError("模型流式数据无效")
        return StreamDelta()

    usage = chunk.get("usage") if isinstance(chunk.get("usage"), dict) else None
    raw_model = chunk.get("model")
    model = raw_model.strip() if isinstance(raw_model, str) and raw_model.strip() else None
    choices = chunk.get("choices")
    if not isinstance(choices, list) or not choices:
        return StreamDelta(usage=usage, model=model)
    choice = choices[0]
    if not isinstance(choice, dict):
        if strict:
            raise ValueError("模型流式数据无效")
        return StreamDelta(usage=usage, model=model)

    raw_reason = choice.get("finish_reason")
    finish_reason = None if raw_reason in (None, "") else str(raw_reason)
    raw_delta = choice.get("delta")
    if raw_delta is not None and not isinstance(raw_delta, dict):
        if strict:
            raise ValueError("模型流式数据无效")
        return StreamDelta(finish_reason=finish_reason, usage=usage, model=model)
    delta_map = raw_delta or {}
    raw_content = delta_map.get("content")
    content = "" if raw_content is None else raw_content
    if not isinstance(content, str):
        if strict:
            raise ValueError("模型流式内容无效")
        content = ""
    raw_reasoning = delta_map.get("reasoning_content")
    reasoning_content = "" if raw_reasoning is None else raw_reasoning
    if not isinstance(reasoning_content, str):
        if strict:
            raise ValueError("模型流式内容无效")
        reasoning_content = ""
    raw_tool_calls = delta_map.get("tool_calls")
    tool_calls = raw_tool_calls if isinstance(raw_tool_calls, list) else None
    return StreamDelta(
        content=content,
        finish_reason=finish_reason,
        usage=usage,
        done=False,
        tool_calls=tool_calls,
        reasoning_content=reasoning_content,
        model=model,
    )


def iter_openai_chat_stream(
    response: Any,
    *,
    deadline: float,
    clock: Callable[[], float],
    timeout_error: Callable[[], BaseException],
    max_line_bytes: int = MAX_STREAM_LINE_BYTES,
    max_event_bytes: int = MAX_STREAM_EVENT_BYTES,
    max_total_bytes: int = MAX_STREAM_RESPONSE_BYTES,
    max_content_bytes: int = MAX_STREAM_CONTENT_BYTES,
    usage_sink: dict[str, Any] | None = None,
    meta_sink: dict[str, Any] | None = None,
    on_first_activity: Callable[[], None] | None = None,
    on_reasoning_activity: Callable[[int], None] | None = None,
    cancel_check: Callable[[], bool] | None = None,
) -> Iterator[str]:
    """消费 OpenAI 兼容 SSE 流，产出有界内容增量并强制校验 finish_reason=='stop' 与 [DONE]。"""
    total = 0
    finish_reason: str | None = None
    saw_done = False
    saw_activity = False

    for line in iter_bounded_sse_lines(
        response,
        max_line_bytes=max_line_bytes,
        max_total_bytes=max_total_bytes,
        deadline=deadline,
        clock=clock,
        line_error=lambda: ValueError("模型流式行超限"),
        total_error=lambda: ValueError("供应商响应超过容量限制"),
        timeout_error=timeout_error,
    ):
        if cancel_check is not None and cancel_check():
            _close_stream_response(response)
            return
        if not line or line.startswith(":"):
            continue
        if not line.startswith("data:"):
            continue
        body = line[5:].strip()
        if len(body.encode("utf-8")) > max_event_bytes:
            raise ValueError("模型流式事件超限")
        delta = extract_openai_chat_delta(body, strict=True)
        if delta.done:
            saw_done = True
            break
        if delta.model and meta_sink is not None:
            meta_sink["model"] = delta.model
        if delta.usage is not None and usage_sink is not None:
            usage_sink.clear()
            usage_sink.update(delta.usage)
        if delta.finish_reason is not None:
            if meta_sink is not None:
                meta_sink["finishReason"] = delta.finish_reason
            if delta.finish_reason != "stop":
                raise ValueError(f"模型流式未正常结束:{delta.finish_reason}")
            finish_reason = delta.finish_reason
        if delta.reasoning_content:
            if not saw_activity:
                saw_activity = True
                if on_first_activity is not None:
                    on_first_activity()
            if on_reasoning_activity is not None:
                on_reasoning_activity(len(delta.reasoning_content.encode("utf-8", errors="replace")))
        if delta.content:
            if not saw_activity:
                saw_activity = True
                if on_first_activity is not None:
                    on_first_activity()
            total += len(delta.content.encode("utf-8"))
            if total > max_content_bytes:
                raise ValueError("模型输出无效或超限")
            yield delta.content

    if finish_reason != "stop" or not saw_done:
        raise ValueError("模型流式未正常结束")


def iter_openai_agent_stream(
    response: Any,
    *,
    deadline: float,
    clock: Callable[[], float],
    timeout_error: Callable[[], BaseException],
    max_line_bytes: int = MAX_STREAM_LINE_BYTES,
    max_event_bytes: int = MAX_STREAM_EVENT_BYTES,
    max_total_bytes: int = MAX_STREAM_RESPONSE_BYTES,
    max_content_bytes: int = MAX_AGENT_STREAM_CONTENT_BYTES,
    max_reasoning_bytes: int = MAX_AGENT_STREAM_CONTENT_BYTES,
    usage_sink: dict[str, Any] | None = None,
    meta_sink: dict[str, Any] | None = None,
    on_first_activity: Callable[[], None] | None = None,
    cancel_check: Callable[[], bool] | None = None,
) -> Iterator[AgentStreamChunk]:
    """消费原生多轮 Agent SSE 流：实时透传 reasoning_content、content，并增量组装 tool_calls。"""
    total_content = 0
    total_reasoning = 0
    finish_reason: str | None = None
    saw_done = False
    saw_activity = False
    tool_acc = ToolCallAccumulator()

    for line in iter_bounded_sse_lines(
        response,
        max_line_bytes=max_line_bytes,
        max_total_bytes=max_total_bytes,
        deadline=deadline,
        clock=clock,
        line_error=lambda: ValueError("模型流式行超限"),
        total_error=lambda: ValueError("供应商响应超过容量限制"),
        timeout_error=timeout_error,
    ):
        if cancel_check is not None and cancel_check():
            _close_stream_response(response)
            return
        if not line or line.startswith(":") or not line.startswith("data:"):
            continue
        body = line[5:].strip()
        if len(body.encode("utf-8")) > max_event_bytes:
            raise ValueError("模型流式事件超限")
        delta = extract_openai_chat_delta(body, strict=True)
        if delta.done:
            saw_done = True
            break
        if delta.model and meta_sink is not None:
            meta_sink["model"] = delta.model
        if delta.usage is not None and usage_sink is not None:
            usage_sink.clear()
            usage_sink.update(delta.usage)
        if delta.reasoning_content:
            if not saw_activity:
                saw_activity = True
                if on_first_activity is not None:
                    on_first_activity()
            total_reasoning += len(delta.reasoning_content.encode("utf-8", errors="replace"))
            if total_reasoning <= max_reasoning_bytes:
                yield AgentStreamChunk(kind="reasoning", text=delta.reasoning_content)
        if delta.tool_calls:
            if not saw_activity:
                saw_activity = True
                if on_first_activity is not None:
                    on_first_activity()
            tool_acc.feed(delta.tool_calls)
        if delta.content:
            if not saw_activity:
                saw_activity = True
                if on_first_activity is not None:
                    on_first_activity()
            total_content += len(delta.content.encode("utf-8"))
            if total_content > max_content_bytes:
                raise ValueError("模型输出无效或超限")
            yield AgentStreamChunk(kind="content", text=delta.content)
        if delta.finish_reason is not None:
            if meta_sink is not None:
                meta_sink["finishReason"] = delta.finish_reason
            if delta.finish_reason not in ("stop", "tool_calls"):
                raise ValueError(f"模型流式未正常结束:{delta.finish_reason}")
            finish_reason = delta.finish_reason

    if finish_reason not in ("stop", "tool_calls") or not saw_done:
        raise ValueError("模型流式未正常结束")
    if finish_reason == "tool_calls" or tool_acc.has_calls():
        yield AgentStreamChunk(kind="tool_calls", tool_calls=tool_acc.build(), finish_reason=finish_reason)
    else:
        yield AgentStreamChunk(kind="done", finish_reason=finish_reason)


def parse_json_content(content: str) -> dict[str, Any]:
    """容错提取模型返回的单个 JSON 对象，拒绝多对象、截断、非对象与孤立代理字符。"""
    content = content.strip()
    if content.startswith("```"):
        content = re.sub(r"^```(?:json)?\s*|\s*```$", "", content, flags=re.IGNORECASE).strip()
    try:
        result = json.loads(content)
    except json.JSONDecodeError:
        decoder = json.JSONDecoder()
        fence_match = re.search(r"```(?:json)?\s*(?=\{)", content, re.IGNORECASE)
        if fence_match is not None:
            try:
                result, end = decoder.raw_decode(content, fence_match.end())
            except json.JSONDecodeError:
                raise ValueError("模型输出不是合法 JSON") from None
            after = content[end:].lstrip()
            if not after.startswith("```"):
                raise ValueError("模型输出不是合法 JSON") from None
            trailing = after[3:].strip()
            if trailing and ("{" in trailing or "}" in trailing):
                raise ValueError("模型返回多个或残缺 JSON 对象")
        else:
            start = content.find("{")
            if start < 0:
                raise ValueError("模型输出不是合法 JSON") from None
            try:
                result, end = decoder.raw_decode(content, start)
            except json.JSONDecodeError:
                raise ValueError("模型输出不是合法 JSON") from None
            trailing = content[end:].strip()
            if trailing and ("{" in trailing or "}" in trailing):
                raise ValueError("模型返回多个或残缺 JSON 对象")
    if not isinstance(result, dict):
        raise ValueError("模型应返回 JSON 对象")
    if _contains_surrogate(result):
        raise ValueError("模型返回包含非法 Unicode 代理字符")
    return result
