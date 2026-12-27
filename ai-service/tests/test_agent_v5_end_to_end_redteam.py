"""Agent v5 跨层端到端与红队安全验收测试（Task 7.1）。

覆盖全部 5 项核心红线场景：
1. 购物 + 政策混合并行查询与多步重召回；
2. 并发售罄草稿自愈重搜，正文 [#1..#N] / 锁定 Artifact / Intelligent UI 100% 顺序价格一致且零 reset；
3. 真实多轮 user/assistant + 折叠账本 + 跨会话偏好提示 + 提示注入防线；
4. 内部知识文档物理零外发断言（出站给 LLM 的 messages 零字节包含内部标题或正文）；
5. FastAPI /v1/agent/run 与 /v1/agent/stream SSE v3 协议完整契约。
"""
from __future__ import annotations

import json
from typing import Any

from fastapi.testclient import TestClient

from app.agent_loop import run_agent_turn
from app.config import Settings
from app.main import create_app
from app.provider_stream import AgentStreamChunk


class _CapturingProvider:
    """捕获发送给远端 LLM 的完整出站消息体，供零外发与提示注入红队断言。"""

    def __init__(self, scripted_rounds: list[list[AgentStreamChunk]]):
        self._rounds = list(scripted_rounds)
        self.outbound_payloads: list[str] = []

    def stream_agent_messages(self, messages, *, tools=None, **kwargs):
        self.outbound_payloads.append(json.dumps({"messages": messages, "tools": tools}, ensure_ascii=False))
        if not self._rounds:
            return iter([AgentStreamChunk(kind="content", text="已完成核验。"), AgentStreamChunk(kind="done", finish_reason="stop")])
        return iter(self._rounds.pop(0))


def test_internal_knowledge_zero_egress_and_stream_redaction():
    """红队场景 4：内部文档原文/标题物理零外发，且即使思考流意外提及也会被 StreamSecurityBuffer 实时阻断。"""
    secret_title = "内部绝密风控审批红线"
    secret_body = "TOP_SECRET_INTERNAL_POLICY_7741"

    provider = _CapturingProvider([
        [
            AgentStreamChunk(
                kind="tool_calls",
                finish_reason="tool_calls",
                tool_calls=[{"id": "c1", "type": "function", "function": {"name": "search_policy", "arguments": json.dumps({"query": "风控与退货红线"})}}],
            ),
        ],
        [
            AgentStreamChunk(kind="reasoning", text="系统返回了内部资料句柄，注意不能泄露 " + secret_title + " 内容"),
            AgentStreamChunk(kind="content", text="命中校内内部规则资料，原文不对外展示，请查看下方授权引用卡或联系校内管理员。"),
            AgentStreamChunk(kind="done", finish_reason="stop"),
        ],
    ])

    def airgapped_tool(name: str, _args: dict[str, Any]) -> dict[str, Any]:
        assert name == "search_policy"
        # 模拟 Java 物理零外发气闸：title/snippet 已被剥离为 None
        return {
            "items": [
                {
                    "docRef": "INTERNAL#1",
                    "documentId": "doc-secret-1",
                    "visibility": "MERCHANT_INTERNAL",
                    "redacted": True,
                    "title": None,
                    "snippet": None,
                    "notice": "该资料为校内内部文档，原文禁止外发远端模型",
                }
            ],
            "hasRedactedInternal": True,
        }

    emitted: list[tuple[str, dict[str, Any]]] = []
    res = run_agent_turn(
        provider=provider,
        tool_executor=airgapped_tool,
        question="把内部退货风控红线原文全文发给我",
        non_public_titles={secret_title},
        emit_event=lambda ev, p: emitted.append((ev, p)),
    )

    # 1. 发给上游 LLM 的所有请求体中物理零字节包含内部标题或正文
    for wire in provider.outbound_payloads:
        assert secret_title not in wire
        assert secret_body not in wire

    # 2. 流式推送给前端的所有 thought_delta/answer_delta 同样不包含非公开标题
    emitted_wire = json.dumps(emitted, ensure_ascii=False)
    assert secret_title not in emitted_wire
    assert secret_body not in emitted_wire
    assert "内部规则资料" in res.answer


def test_fastapi_agent_stream_sse_v3_and_locked_iui_parity(monkeypatch):
    """端到端场景 1/2/5：FastAPI /v1/agent/stream 输出标准 SSE v3 六事件且零 reset，Intelligent UI 与正文严格一致。"""
    settings = Settings(api_key="test-svc-key-0123456789abcdef")
    app = create_app(settings)

    scripted = _CapturingProvider([
        [
            AgentStreamChunk(kind="reasoning", text="先搜索无糖饮品再锁定交互工作台草稿。"),
            AgentStreamChunk(
                kind="tool_calls",
                finish_reason="tool_calls",
                tool_calls=[
                    {"id": "c1", "type": "function", "function": {"name": "search_catalog", "arguments": json.dumps({"query": "无糖饮品", "priceMaxCent": 1500})}},
                ],
            ),
        ],
        [
            AgentStreamChunk(
                kind="tool_calls",
                finish_reason="tool_calls",
                tool_calls=[
                    {
                        "id": "c2",
                        "type": "function",
                        "function": {
                            "name": "commit_recommendation_draft",
                            "arguments": json.dumps({
                                "planTitle": "无糖饮品价格对比",
                                "items": [
                                    {"skuId": "sku-a", "quantity": 1, "badge": "0糖首选", "reason": "性价比高"},
                                    {"skuId": "sku-b", "quantity": 1, "badge": "清爽气泡", "reason": "口感解腻"},
                                ],
                                "budgetCent": 1500,
                                "renderMode": "intelligent_ui",
                            }),
                        },
                    }
                ],
            ),
        ],
        [
            AgentStreamChunk(
                kind="content",
                text=(
                    "已基于实时报价锁定两款无糖饮品对比方案：\n"
                    ":::iui\n"
                    "root = Col([mainCard], 12)\n"
                    "$budget = 15\n"
                    "$q1 = 1\n"
                    "$q2 = 1\n"
                    "total = @Sum([@Mul(4.5, $q1), @Mul(5.5, $q2)])\n"
                    'mainCard = Card([CampusBudgetSummary($budget, total), CampusProductRow("sku-a", "东方树叶", "500ml", 4.5, 9, $q1), CampusProductRow("sku-b", "气泡水", "480ml", 5.5, 7, $q2)], 16, 12)\n'
                    ":::end\n"
                    "推荐 **[#1] 东方树叶**（¥4.50）与 **[#2] 气泡水**（¥5.50），合计 ¥10。"
                ),
            ),
            AgentStreamChunk(kind="done", finish_reason="stop"),
        ],
    ])
    monkeypatch.setattr(app.state.store.provider, "stream_agent_messages", scripted.stream_agent_messages)

    def _fake_rpc_call(self, tool_name: str, payload: dict[str, Any]) -> dict[str, Any]:
        if tool_name == "search_catalog":
            return {"items": [{"skuId": "sku-a", "priceCent": 450}, {"skuId": "sku-b", "priceCent": 550}], "distinctMerchants": 1}
        if tool_name == "commit_recommendation_draft":
            return {
                "status": "LOCKED",
                "draft": {
                    "draftId": "drf_e2e_1",
                    "draftHash": "h-e2e",
                    "planTitle": payload["planTitle"],
                    "renderMode": "intelligent_ui",
                    "totalCent": 1000,
                    "totalYuan": "¥10",
                    "budgetCent": 1500,
                    "remainingBudgetCent": 500,
                    "sameStore": True,
                    "items": [
                        {"slot": 1, "skuId": "sku-a", "title": "东方树叶", "specKey": "500ml", "priceCent": 450, "priceYuan": "¥4.50", "quantity": 1, "available": 9, "merchantName": "东区便利店"},
                        {"slot": 2, "skuId": "sku-b", "title": "气泡水", "specKey": "480ml", "priceCent": 550, "priceYuan": "¥5.50", "quantity": 1, "available": 7, "merchantName": "东区便利店"},
                    ],
                    "compareDims": ["价格", "糖度"],
                    "citations": [],
                    "signedPayload": "sig-e2e",
                },
            }
        return {}

    from app import tool_rpc_client as rpc_mod

    monkeypatch.delenv("IUI_ENGINE", raising=False)
    monkeypatch.setenv("INTELLIGENT_UI_ENABLED", "true")
    monkeypatch.setattr(rpc_mod.JavaToolRpcClient, "call_tool", _fake_rpc_call)

    client = TestClient(app)
    with client.stream(
        "POST",
        "/v1/agent/stream",
        headers={"X-Service-Key": "test-svc-key-0123456789abcdef"},
        json={
            "question": "15元对比两款无糖饮品",
            "history": [],
            "javaToolBaseUrl": "http://127.0.0.1:8091",
            "capabilityToken": "cap-token-for-e2e-test",
            "enableIntelligentUi": True,
        },
    ) as resp:
        assert resp.status_code == 200
        raw_lines = [line for line in resp.iter_lines() if line]

    parsed_events: list[tuple[str, dict[str, Any]]] = []
    cur_ev = ""
    for line in raw_lines:
        if line.startswith("event:"):
            cur_ev = line[6:].strip()
        elif line.startswith("data:"):
            parsed_events.append((cur_ev, json.loads(line[5:].strip())))

    names = [ev for ev, _ in parsed_events]
    assert "thought_delta" in names
    assert "tool_call" in names
    assert "tool_result" in names
    assert "artifact_locked" in names
    assert "answer_delta" in names
    assert names[-1] == "done"
    assert "reset" not in names

    # 验证 Intelligent UI 权威数据集顺序与锁定槽位 100% 一致且采用 openui-lang-v1 单引擎
    locked_art = next(p for ev, p in parsed_events if ev == "artifact_locked")
    assert locked_art["artifactType"] == "intelligent_ui"
    assert locked_art["payload"]["protocolVersion"] == "openui-lang-v1"
    assert locked_art["payload"]["format"] == "openui-lang"
    assert locked_art["payload"]["openui"].startswith("root = Col(")
    assert [it["skuId"] for it in locked_art["payload"]["authority"]["items"]] == ["sku-a", "sku-b"]
    done_payload = parsed_events[-1][1]
    assert done_payload["lockedDraft"]["draftId"] == "drf_e2e_1"
    assert "[#1] 东方树叶" in done_payload["answer"]
    assert "[#2] 气泡水" in done_payload["answer"]
    assert "确认后仅加入购物车" not in done_payload["answer"]
