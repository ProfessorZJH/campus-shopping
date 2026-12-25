"""Agent v5 原生流式 reasoning_content + 并行 tool_calls 组装单元测试（Task 3.1）。"""
from __future__ import annotations

import json
import time

import pytest

from app.provider_http import build_agent_messages_payload
from app.provider_stream import AgentStreamChunk, iter_openai_agent_stream
from app.tool_schemas import OPENAI_TOOL_DEFINITIONS


class _FakeStreamResponse:
    def __init__(self, lines: list[str]):
        self._payload = ("\n".join(lines) + "\n").encode("utf-8")

    def iter_bytes(self):
        for i in range(0, len(self._payload), 17):
            yield self._payload[i : i + 17]

    def close(self):
        pass


def test_build_agent_messages_payload_preserves_native_messages_and_tools():
    msgs = [
        {"role": "system", "content": "宪法"},
        {"role": "user", "content": "买无糖茶"},
        {"role": "assistant", "content": "推荐 [#1] 东方树叶"},
        {"role": "user", "content": "把第一个换成气泡水"},
    ]
    body = build_agent_messages_payload(
        "deepseek-reasoner",
        msgs,
        tools=OPENAI_TOOL_DEFINITIONS,
        tool_choice="auto",
        stream=True,
        supports_stream_usage=True,
    )
    assert body["messages"] == msgs
    assert len(body["tools"]) == 6
    assert "response_format" not in body
    assert body["stream_options"] == {"include_usage": True}


def test_iter_openai_agent_stream_preserves_reasoning_and_parallel_tool_calls():
    sse_lines = [
        'data: {"model":"deepseek-reasoner","choices":[{"delta":{"reasoning_content":"先并行查饮料和自提时间"},"finish_reason":null}]}',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_a","type":"function","function":{"name":"search_catalog","arguments":"{\\"query\\":\\""}}]},"finish_reason":null}]}',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"无糖茶\\"}"}},{"index":1,"id":"call_b","type":"function","function":{"name":"search_policy","arguments":"{\\"query\\":\\"自提时间\\"}"}}]},"finish_reason":null}]}',
        'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":120,"completion_tokens":45,"total_tokens":165,"completion_tokens_details":{"reasoning_tokens":20}}}',
        "data: [DONE]",
    ]
    usage: dict = {}
    meta: dict = {}
    chunks = list(
        iter_openai_agent_stream(
            _FakeStreamResponse(sse_lines),
            deadline=time.monotonic() + 5.0,
            clock=time.monotonic,
            timeout_error=lambda: TimeoutError("timeout"),
            usage_sink=usage,
            meta_sink=meta,
        )
    )
    assert chunks[0] == AgentStreamChunk(kind="reasoning", text="先并行查饮料和自提时间")
    assert chunks[-1].kind == "tool_calls"
    assert chunks[-1].finish_reason == "tool_calls"
    assert len(chunks[-1].tool_calls or []) == 2
    assert chunks[-1].tool_calls[0]["function"]["name"] == "search_catalog"
    assert json.loads(chunks[-1].tool_calls[0]["function"]["arguments"]) == {"query": "无糖茶"}
    assert chunks[-1].tool_calls[1]["function"]["name"] == "search_policy"
    assert usage["total_tokens"] == 165
    assert meta["model"] == "deepseek-reasoner"


def test_iter_openai_agent_stream_rejects_truncated_length():
    sse_lines = [
        'data: {"choices":[{"delta":{"content":"半截"},"finish_reason":"length"}]}',
        "data: [DONE]",
    ]
    with pytest.raises(ValueError, match="模型流式未正常结束"):
        list(
            iter_openai_agent_stream(
                _FakeStreamResponse(sse_lines),
                deadline=time.monotonic() + 5.0,
                clock=time.monotonic,
                timeout_error=lambda: TimeoutError("timeout"),
            )
        )
