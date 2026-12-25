"""Agent v5 原生多轮 Tool-Calling 循环、缺货自愈、真相先锁与循环上限单测（Task 3.2）。"""
from __future__ import annotations

import json
import threading
from typing import Any

import pytest

from app.agent_loop import AgentTurnCancelled, run_agent_turn
from app.provider_stream import AgentStreamChunk


class _ScriptedAgentProvider:
    """按轮次脚本回放 AgentStreamChunk，模拟推理模型多步 tool_calls 与正文输出。"""

    def __init__(self, turns: list[list[AgentStreamChunk]]):
        self._turns = list(turns)
        self.received_messages: list[list[dict[str, Any]]] = []
        self.received_tools: list[Any] = []

    def stream_agent_messages(self, messages, *, tools=None, **kwargs):
        self.received_messages.append([dict(m) for m in messages])
        self.received_tools.append(tools)
        if not self._turns:
            return iter([AgentStreamChunk(kind="content", text="终态收口。"), AgentStreamChunk(kind="done", finish_reason="stop")])
        return iter(self._turns.pop(0))


def test_parallel_shopping_and_policy_with_out_of_stock_self_heal_and_truth_lock():
    provider = _ScriptedAgentProvider([
        # Round 1: 并行搜商品 + 查政策 + 实时 reasoning_content
        [
            AgentStreamChunk(kind="reasoning", text="用户既要买无糖饮品又问自提时间，并行查现货与公开规则。"),
            AgentStreamChunk(
                kind="tool_calls",
                finish_reason="tool_calls",
                tool_calls=[
                    {"id": "c1", "type": "function", "function": {"name": "search_catalog", "arguments": json.dumps({"query": "无糖乌龙茶", "priceMaxCent": 2000})}},
                    {"id": "c2", "type": "function", "function": {"name": "search_policy", "arguments": json.dumps({"query": "东区自提时间"})}},
                ],
            ),
        ],
        # Round 2: 尝试锁定 sku-oos 被拒绝 -> 自愈
        [
            AgentStreamChunk(kind="reasoning", text="锁定 sku-oos 试试。"),
            AgentStreamChunk(
                kind="tool_calls",
                finish_reason="tool_calls",
                tool_calls=[
                    {
                        "id": "c3",
                        "type": "function",
                        "function": {
                            "name": "commit_recommendation_draft",
                            "arguments": json.dumps({
                                "planTitle": "无糖饮品推荐",
                                "items": [{"skuId": "sku-oos", "quantity": 1, "reason": "0糖清爽"}],
                                "budgetCent": 2000,
                            }),
                        },
                    }
                ],
            ),
        ],
        # Round 3: 根据缺货反馈改锁 sku-tea -> LOCKED
        [
            AgentStreamChunk(kind="reasoning", text="sku-oos 刚售罄，改锁在售的 sku-tea。"),
            AgentStreamChunk(
                kind="tool_calls",
                finish_reason="tool_calls",
                tool_calls=[
                    {
                        "id": "c4",
                        "type": "function",
                        "function": {
                            "name": "commit_recommendation_draft",
                            "arguments": json.dumps({
                                "planTitle": "东区20元内无糖饮品",
                                "items": [{"skuId": "sku-tea", "quantity": 2, "badge": "0糖现货", "reason": "东区现货清爽解腻"}],
                                "budgetCent": 2000,
                                "citationDocumentIds": ["doc-pub-1"],
                            }),
                        },
                    }
                ],
            ),
        ],
        # Round 4: 锚定锁定槽位输出正文
        [
            AgentStreamChunk(kind="content", text="首选 **[#1] 东方树叶乌龙茶** ×2（¥4.50/瓶，合计 ¥9）；东区自提点营业至 22:30。"),
            AgentStreamChunk(kind="done", finish_reason="stop"),
        ],
    ])

    def fake_executor(tool_name: str, args: dict[str, Any]) -> dict[str, Any]:
        if tool_name == "search_catalog":
            return {"items": [{"skuId": "sku-oos", "priceCent": 500}, {"skuId": "sku-tea", "priceCent": 450}], "distinctMerchants": 1}
        if tool_name == "search_policy":
            return {
                "items": [{"docRef": "DOC#1", "documentId": "doc-pub-1", "visibility": "PUBLIC", "redacted": False, "title": "东区自提说明", "snippet": "每日07:30-22:30"}],
                "hasRedactedInternal": False,
            }
        if tool_name == "commit_recommendation_draft":
            if args["items"][0]["skuId"] == "sku-oos":
                return {
                    "status": "REJECTED_WITH_FEEDBACK",
                    "draft": None,
                    "rejections": [{"skuId": "sku-oos", "code": "OUT_OF_STOCK", "message": "商品当前已售罄"}],
                    "feedbackMessage": "sku-oos: 商品当前已售罄",
                }
            return {
                "status": "LOCKED",
                "draft": {
                    "draftId": "drf_locked_01",
                    "draftHash": "hash123",
                    "planTitle": args["planTitle"],
                    "renderMode": "native",
                    "totalCent": 900,
                    "totalYuan": "¥9",
                    "budgetCent": 2000,
                    "remainingBudgetCent": 1100,
                    "sameStore": True,
                    "items": [
                        {
                            "slot": 1,
                            "skuId": "sku-tea",
                            "title": "东方树叶乌龙茶",
                            "specKey": "500ml",
                            "priceCent": 450,
                            "priceYuan": "¥4.50",
                            "quantity": 2,
                            "available": 12,
                            "merchantName": "东区便利店",
                            "badge": "0糖现货",
                            "reason": "东区现货清爽解腻",
                        }
                    ],
                    "compareDims": [],
                    "citations": [{"docRef": "DOC#1", "documentId": "doc-pub-1", "title": "东区自提说明", "snippet": "每日07:30-22:30"}],
                    "signedPayload": "sig-ok",
                },
                "rejections": [],
                "feedbackMessage": None,
            }
        raise AssertionError(f"unexpected tool {tool_name}")

    events: list[tuple[str, dict[str, Any]]] = []
    res = run_agent_turn(
        provider=provider,
        tool_executor=fake_executor,
        question="20元买无糖饮品，顺便问东区自提几点关门",
        history=[
            {"role": "user", "content": "平时推荐点清淡的"},
            {"role": "assistant", "content": "好的，优先推荐清爽饮品。", "turnSummary": {"lockedSlots": [{"slot": 1, "skuId": "sku-old", "title": "旧款矿泉水"}]}},
        ],
        user_preferences={"dietaryExclusions": ["spicy"]},
        emit_event=lambda ev, payload: events.append((ev, payload)),
    )

    event_names = [ev for ev, _ in events]
    assert "thought_delta" in event_names
    assert "tool_call" in event_names
    assert "tool_result" in event_names
    # 真相先锁：artifact_locked 必须出现在首个 answer_delta 之前
    first_artifact = next(i for i, (ev, p) in enumerate(events) if ev == "artifact_locked" and p.get("draftId") == "drf_locked_01")
    first_answer = next(i for i, (ev, _) in enumerate(events) if ev == "answer_delta")
    assert first_artifact < first_answer
    # 验证真实保留了 assistant 历史与折叠账本
    sent_roles = [m["role"] for m in provider.received_messages[0]]
    assert sent_roles == ["system", "user", "assistant", "user"]
    assert "已核验轮次账本" in provider.received_messages[0][2]["content"]
    assert res.locked_draft is not None and res.locked_draft["draftId"] == "drf_locked_01"
    assert res.diagnostics["toolCallsCount"] == 4
    assert "确认后仅加入购物车" in res.answer
    # 验证 phaseTimingsMs 细粒度分阶段耗时与 phase_timings 事件
    pt = res.diagnostics.get("phaseTimingsMs")
    assert isinstance(pt, dict)
    for k in (
        "llmFirstRoundMs",
        "toolDbMs",
        "truthLockMs",
        "iuiCompileFirstFrameMs",
        "iuiCompileTotalMs",
        "finalProseMs",
        "agentTotalMs",
    ):
        assert k in pt
    assert isinstance(pt["llmFirstRoundMs"], int) and pt["llmFirstRoundMs"] >= 0
    assert isinstance(pt["toolDbMs"], int) and pt["toolDbMs"] >= 0
    assert isinstance(pt["truthLockMs"], int) and pt["truthLockMs"] >= 0
    assert isinstance(pt["finalProseMs"], int) and pt["finalProseMs"] >= 0
    assert isinstance(pt["agentTotalMs"], int) and pt["agentTotalMs"] >= 0
    assert any(ev == "phase_timings" and isinstance(p.get("phaseTimingsMs"), dict) for ev, p in events)
    # 原生模式回传给模型的锁定槽位提示应明确禁止提及滑块/步进器
    tool_msgs = [m for m in provider.received_messages[-1] if m.get("role") == "tool"]
    locked_tool_msg = json.loads(tool_msgs[-1]["content"])
    assert locked_tool_msg["renderMode"] == "native"
    assert "严禁提及拖动滑块" in locked_tool_msg["instruction"]


def test_loop_round_cap_and_cancellation():
    # 超过 max_rounds=2 时第 3 轮不再传入 tools，强制收口
    loop_call = AgentStreamChunk(
        kind="tool_calls",
        finish_reason="tool_calls",
        tool_calls=[{"id": "c_loop", "type": "function", "function": {"name": "search_catalog", "arguments": json.dumps({"query": "茶"})}}],
    )
    provider = _ScriptedAgentProvider([[loop_call], [loop_call], [AgentStreamChunk(kind="content", text="已按上限收口。"), AgentStreamChunk(kind="done", finish_reason="stop")]])
    res = run_agent_turn(
        provider=provider,
        tool_executor=lambda _n, _a: {"items": [], "distinctMerchants": 0},
        question="随便找点茶",
        max_rounds=2,
    )
    assert provider.received_tools[0] is not None
    assert provider.received_tools[1] is not None
    assert provider.received_tools[2] is None
    assert res.answer == "已按上限收口。"

    cancel = threading.Event()
    cancel.set()
    with pytest.raises(AgentTurnCancelled):
        run_agent_turn(
            provider=_ScriptedAgentProvider([]),
            tool_executor=lambda _n, _a: {},
            question="取消测试",
            cancel_event=cancel,
        )
