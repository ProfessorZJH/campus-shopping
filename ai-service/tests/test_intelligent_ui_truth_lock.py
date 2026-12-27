"""验证单引擎 OpenUI Lang Intelligent UI 严格绑定 LockedDraftSnapshot 真相锁与异常时优雅回退。"""
from __future__ import annotations

import json
from typing import Any

from app import intelligent_ui as iui
from app.agent_loop import run_agent_turn
from app.provider_stream import AgentStreamChunk


def _sample_locked_draft():
    return {
        "draftId": "drf_iui_1",
        "draftHash": "hash-xyz",
        "planTitle": "无糖饮品糖度价格对比",
        "renderMode": "intelligent_ui",
        "totalCent": 1350,
        "totalYuan": "¥13.50",
        "budgetCent": 2000,
        "items": [
            {
                "slot": 1,
                "skuId": "sku-1",
                "title": "东方树叶乌龙茶",
                "specKey": "500ml",
                "priceCent": 450,
                "priceYuan": "¥4.50",
                "quantity": 1,
                "available": 10,
                "merchantName": "东区便利店",
                "attributes": {"sugarLevel": "sugar_free", "caffeine": "none", "flavor": "tea"},
            },
            {
                "slot": 2,
                "skuId": "sku-2",
                "title": "元气森林白桃气泡水",
                "specKey": "480ml",
                "priceCent": 900,
                "priceYuan": "¥9.00",
                "quantity": 1,
                "available": 6,
                "merchantName": "东区便利店",
                "attributes": {"sugarLevel": "sugar_free", "caffeine": "none", "flavor": "peach"},
            },
        ],
    }


def test_authority_preserves_locked_slot_order_and_prices():
    auth = iui.build_authority_from_locked_draft(_sample_locked_draft())
    assert auth["draftId"] == "drf_iui_1"
    assert [it["skuId"] for it in auth["items"]] == ["sku-1", "sku-2"]
    assert [it["slot"] for it in auth["items"]] == [1, 2]
    assert [it["priceCent"] for it in auth["items"]] == [450, 900]
    assert auth["budgetMaxCent"] == 2000
    assert auth["items"][0]["sugarLabel"] == "无糖"
    assert auth["items"][0]["caffeineLabel"] == "无咖啡因"


def test_openui_turn_falls_back_to_native_when_iui_disabled(monkeypatch):
    monkeypatch.setenv("INTELLIGENT_UI_ENABLED", "false")

    class _Provider:
        def __init__(self):
            self.calls = 0

        def stream_agent_messages(self, messages, *, tools=None, **kwargs):
            self.calls += 1
            if self.calls == 1:
                return iter([
                    AgentStreamChunk(
                        kind="tool_calls",
                        finish_reason="tool_calls",
                        tool_calls=[
                            {
                                "id": "c1",
                                "type": "function",
                                "function": {
                                    "name": "commit_recommendation_draft",
                                    "arguments": json.dumps({
                                        "planTitle": "无糖饮品糖度价格对比",
                                        "items": [{"skuId": "sku-1", "quantity": 1, "reason": "无糖乌龙"}],
                                        "budgetCent": 2000,
                                        "renderMode": "intelligent_ui",
                                    }),
                                },
                            }
                        ],
                    )
                ])
            return iter([
                AgentStreamChunk(kind="content", text="已锁定 **[#1] 东方树叶乌龙茶**（¥4.50）与 **[#2] 元气森林白桃气泡水**（¥9.00）。"),
                AgentStreamChunk(kind="done", finish_reason="stop"),
            ])

    res = run_agent_turn(
        provider=_Provider(),
        tool_executor=lambda _n, _a: {"status": "LOCKED", "draft": _sample_locked_draft()},
        question="对比两款饮品",
        enable_intelligent_ui=True,
    )
    assert len(res.artifacts) == 1
    assert res.artifacts[0]["artifactType"] == "recommendation"
    assert res.diagnostics["iuiFallback"] is True


def test_openui_turn_falls_back_gracefully_when_openui_root_invalid(monkeypatch):
    monkeypatch.setenv("INTELLIGENT_UI_ENABLED", "true")

    class _InvalidOpenUiProvider:
        def __init__(self):
            self.calls = 0

        def stream_agent_messages(self, messages, *, tools=None, **kwargs):
            self.calls += 1
            if self.calls == 1:
                return iter([
                    AgentStreamChunk(
                        kind="tool_calls",
                        finish_reason="tool_calls",
                        tool_calls=[
                            {
                                "id": "c1",
                                "type": "function",
                                "function": {
                                    "name": "commit_recommendation_draft",
                                    "arguments": json.dumps({
                                        "planTitle": "无糖饮品糖度价格对比",
                                        "items": [
                                            {"skuId": "sku-1", "quantity": 1, "reason": "无糖乌龙"},
                                            {"skuId": "sku-2", "quantity": 1, "reason": "清爽气泡"},
                                        ],
                                        "budgetCent": 2000,
                                        "renderMode": "intelligent_ui",
                                    }),
                                },
                            }
                        ],
                    )
                ])
            return iter([
                AgentStreamChunk(kind="content", text="先看推荐方案：\n:::iui\nnot valid openui program\n:::end\n两款均为无糖饮品，按需选择即可。"),
                AgentStreamChunk(kind="done", finish_reason="stop"),
            ])

    emitted: list[tuple[str, dict[str, Any]]] = []
    res = run_agent_turn(
        provider=_InvalidOpenUiProvider(),
        tool_executor=lambda _n, _a: {"status": "LOCKED", "draft": _sample_locked_draft()},
        question="对比两款饮品",
        emit_event=lambda ev, p: emitted.append((ev, p)),
        enable_intelligent_ui=True,
    )
    assert len(res.artifacts) == 1
    assert res.artifacts[0]["artifactType"] == "recommendation"
    assert res.diagnostics["iuiFirstCompileOk"] is False
    assert res.diagnostics["iuiFallback"] is True
    assert any(ev == "artifact_locked" and p["artifactType"] == "recommendation" for ev, p in emitted)
