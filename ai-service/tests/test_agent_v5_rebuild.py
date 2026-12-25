"""Agent v5 + Intelligent UI v2 重铸核心回归测试：
1. StreamSecurityBuffer 零误杀正常文案与免责声明，同时保持 PII/凭据/虚假下单强阻断；
2. 命中安全阻断后立即关闭上游 stream_iter，零空转泄漏；
3. 多轮工具循环完整保留 reasoning_content；
4. 长回复折叠账本绝不被 [:3000] 截断；
5. build_authority_from_locked_draft 完整字段 + 无糖=0 非假值；
6. 真 token 级流式编译（实时发射多帧 artifact_delta，绝不 ''.join 死等）；
7. 语义检索完整透传类目/价格/属性过滤条件。
"""
from __future__ import annotations

import json
from pathlib import Path
import sys
import threading
from typing import Any

_AI_ROOT = str(Path(__file__).resolve().parents[1])
if _AI_ROOT not in sys.path:
    sys.path.insert(0, _AI_ROOT)

from app.agent_loop import build_agent_messages, run_agent_turn
from app.intelligent_ui import (
    GOLDEN_EXEMPLARS,
    build_authority_from_locked_draft,
    build_locked_intelligent_ui_program,
)
from app.provider_stream import AgentStreamChunk
from app.stream_security import StreamSecurityBuffer


def test_stream_security_no_false_positives_on_normal_replies_and_disclaimers():
    now = [10.0]
    buf = StreamSecurityBuffer(clock=lambda: now[0])
    normal_chunks = [
        "为您精选校内实时现货（含 sku-123456 与 202612 批次），",
        "maybe wifi extra desk more are 全部正常词，",
        "当前合计 ¥18.50，",
        "确认后仅加入购物车，不会自动下单或付款。",
        "尚未下单成功前可随时修改件数。",
    ]
    emitted: list[str] = []
    for ch in normal_chunks:
        now[0] += 0.2
        out = buf.feed(ch)
        if out:
            emitted.append(out)
    tail = buf.finalize()
    if tail:
        emitted.append(tail)
    assert buf.aborted is False, f"unexpected abort: {buf.abort_reason}"
    assert "".join(emitted) == "".join(normal_chunks)


def test_agent_loop_closes_stream_on_security_abort_and_preserves_reasoning_content():
    closed_flag = {"closed": False, "chunks_yielded": 0}
    captured_messages: list[list[dict[str, Any]]] = []

    class FakeProvider:
        is_chat_configured = True

        def __init__(self) -> None:
            self.round = 0

        def stream_agent_messages(self, messages, **kwargs):
            captured_messages.append(json.loads(json.dumps(messages, ensure_ascii=False)))
            self.round += 1
            if self.round == 1:
                def gen1():
                    yield AgentStreamChunk(kind="reasoning", text="先查无糖乌龙茶库存。")
                    yield AgentStreamChunk(
                        kind="tool_calls",
                        tool_calls=[
                            {
                                "id": "call_1",
                                "type": "function",
                                "function": {"name": "search_catalog", "arguments": json.dumps({"query": "无糖乌龙茶"})},
                            }
                        ],
                    )
                return gen1()

            def gen2():
                try:
                    closed_flag["chunks_yielded"] += 1
                    yield AgentStreamChunk(kind="content", text="正常前缀内容" * 4)
                    closed_flag["chunks_yielded"] += 1
                    yield AgentStreamChunk(kind="content", text="泄露凭据 sk-live-secret-999999 ")
                    # 后续块不应被消费
                    closed_flag["chunks_yielded"] += 1
                    yield AgentStreamChunk(kind="content", text="绝不该被继续拉取的尾段")
                finally:
                    closed_flag["closed"] = True

            return gen2()

    res = run_agent_turn(
        provider=FakeProvider(),
        tool_executor=lambda _tool, _args: {"items": [], "totalMatched": 0, "distinctMerchants": 0},
        question="推荐无糖茶",
    )
    assert len(captured_messages) == 2
    assistant_with_tool = next(m for m in captured_messages[1] if m["role"] == "assistant" and m.get("tool_calls"))
    assert assistant_with_tool.get("reasoning_content") == "先查无糖乌龙茶库存。"
    assert closed_flag["closed"] is True
    assert closed_flag["chunks_yielded"] == 2
    assert "sk-live-secret" not in res.answer


def test_long_reply_never_truncates_trailing_verified_ledger():
    long_prose = "这是一段非常详细的校内商品评测与成分说明。" * 250  # > 5000 chars
    ledger = {
        "draftId": "drf_123456",
        "totalCent": 1450,
        "totalYuan": "¥14.50",
        "lockedSlots": [
            {"slot": 1, "skuId": "sku-tea-1", "title": "东方树叶乌龙茶", "priceYuan": "¥4.50", "quantity": 1},
            {"slot": 2, "skuId": "sku-snack-2", "title": "海盐苏打饼干", "priceYuan": "¥10.00", "quantity": 1},
        ],
    }
    msgs = build_agent_messages(
        "把 #1 换成两瓶",
        history=[
            {"role": "user", "content": "推荐无糖搭配"},
            {"role": "assistant", "content": long_prose, "turnSummary": ledger},
        ],
    )
    assistant_msg = next(m for m in msgs if m["role"] == "assistant")
    assert "[已核验轮次账本:" in assistant_msg["content"]
    assert "sku-tea-1" in assistant_msg["content"]
    assert "drf_123456" in assistant_msg["content"]
    assert len(assistant_msg["content"]) <= 3000


def test_authority_schema_complete_and_exemplars_have_no_falsy_zero_bug():
    draft = {
        "draftId": "drf_abc",
        "draftHash": "hash_abc",
        "planTitle": "无糖饮品对比",
        "budgetCent": 2000,
        "totalCent": 450,
        "items": [
            {
                "slot": 1,
                "skuId": "sku-zero",
                "productId": "p-zero",
                "merchantId": "m-east",
                "categoryCode": "drink",
                "title": "东方树叶无糖乌龙茶",
                "specKey": "500ml",
                "priceCent": 450,
                "priceYuan": "¥4.50",
                "unitPriceLabel": "¥9.00/L",
                "available": 12,
                "quantity": 1,
                "merchantName": "东区便利店",
                "attributes": {"sugarLevel": "sugar_free", "caffeine": "none", "flavor": "original"},
            }
        ],
    }
    auth = build_authority_from_locked_draft(draft)
    it = auth["items"][0]
    assert it["merchantId"] == "m-east"
    assert it["categoryCode"] == "drink"
    assert it["unitPriceCent"] == 900
    assert it["sugarScore"] == 0
    assert it["caffeineScore"] == 0

    for ex in GOLDEN_EXEMPLARS:
        assert "sugarScore ||" not in ex.snippet, f"falsy-0 bug in {ex.id}"
        assert "caffeineScore ||" not in ex.snippet, f"falsy-0 bug in {ex.id}"


def test_true_streaming_intelligent_ui_emits_progressive_deltas_before_completion(monkeypatch):
    from app import intelligent_ui as iui_mod

    monkeypatch.setattr(iui_mod, "compiler_available", lambda timeout_sec=0.6: True)

    push_calls: list[dict[str, Any]] = []
    ver_counter = {"n": 0}

    class FakeCompileClient:
        def __init__(self, session_id, conversation_id, message_id, base_url=None, service_key=None):
            self.session_id = session_id

        def push_chunk(self, chunk: str, *, is_final: bool = False):
            ver_counter["n"] += 1
            push_calls.append({"chunk": chunk, "is_final": is_final})
            return {
                "program": {
                    "programVersion": ver_counter["n"],
                    "code": "function __program(__rt){__push(__h('Box','b1',{},[]));}",
                    "codeHash": f"h{ver_counter['n']}",
                    "completed": is_final,
                },
                "staticVerify": {"ok": True, "executesModelJs": False} if is_final else None,
            }

        def dispose(self):
            pass

    monkeypatch.setattr(iui_mod, "IncrementalCompileClient", FakeCompileClient)

    tokens = [
        "给你搭好交互工作台。\n",
        ":::js\n",
        "const [b, setB] = useState(20);\n",
        ":::\n",
        "<Box surface=\"card\">\n",
        "  <Text>标题</Text>\n",
        "  <Slider label=\"预算\" min={10} max={50} value={b} onChange={setB} />\n",
        "  <Text>合计</Text>\n",
        "  <Text>明细</Text>\n",
        "</Box>\n",
    ]

    class StreamProvider:
        def stream_complete(self, prompt, payload, json_mode=False):
            for tok in tokens:
                yield tok

    emitted_deltas: list[dict[str, Any]] = []
    draft = {
        "draftId": "drf_stream_1",
        "draftHash": "h1",
        "planTitle": "预算方案",
        "budgetCent": 3000,
        "totalCent": 1200,
        "items": [{"slot": 1, "skuId": "sku-1", "title": "乌龙茶", "priceCent": 450, "available": 10, "quantity": 1}],
    }
    out = build_locked_intelligent_ui_program(
        StreamProvider(),
        draft,
        "预算30元买茶",
        emit_delta=emitted_deltas.append,
    )
    assert out is not None
    assert len(push_calls) >= 2, "must push incremental chunks before final frame (no ''.join buffering)"
    assert any(not c["is_final"] for c in push_calls)
    assert len(emitted_deltas) >= 1, "must emit progressive artifact_delta frames while streaming"
    assert out["telemetry"]["firstCompileOk"] is True
    assert out["telemetry"]["executesModelJs"] is False


def test_stream_security_handles_chinese_negations_without_false_positive_and_blocks_real_fake_exec():
    buf = StreamSecurityBuffer()
    safe_text = "确认后仅加入购物车，不会为您完成下单，您还没有完成支付，并非已下单状态，也不会自动完成支付。"
    emitted = buf.feed(safe_text) + buf.finalize()
    assert buf.aborted is False, f"negated disclaimers must not false-abort: {buf.abort_reason}"
    assert emitted == safe_text

    bad_buf = StreamSecurityBuffer()
    bad_buf.feed("太好了，我已经帮您下单成功并已付款，请直接去取货。")
    bad_buf.finalize()
    assert bad_buf.aborted is True
    assert bad_buf.abort_reason == "FAKE_EXECUTION_BLOCKED"


def test_self_repair_program_version_is_strictly_greater_than_pass1_emitted_version(monkeypatch):
    from app import intelligent_ui as iui_mod

    monkeypatch.setattr(iui_mod, "compiler_available", lambda timeout_sec=0.6: True)

    class TwoPassCompileClient:
        def __init__(self, session_id, conversation_id, message_id, base_url=None, service_key=None):
            self.session_id = session_id
            self.ver = 0

        def push_chunk(self, chunk: str, *, is_final: bool = False):
            self.ver += 1
            is_repair = self.session_id.endswith("-r1")
            return {
                "program": {
                    "programVersion": 1 if is_repair else self.ver + 10,
                    "code": "function __program(__rt){__push(__h('Box','b1',{},[]));}",
                    "codeHash": "repaired-hash" if is_repair else f"pass1-h{self.ver}",
                    "completed": is_final,
                },
                "staticVerify": (
                    {"ok": True, "executesModelJs": False}
                    if (is_final and is_repair)
                    else ({"ok": False, "errorCode": "UNDECLARED_IDENTIFIER", "message": "x is not defined", "executesModelJs": False} if is_final else None)
                ),
            }

        def dispose(self):
            pass

    monkeypatch.setattr(iui_mod, "IncrementalCompileClient", TwoPassCompileClient)

    class RepairProvider:
        def __init__(self):
            self.calls = 0

        def stream_complete(self, prompt, payload, json_mode=False):
            self.calls += 1
            for tok in [
                ":::js\nconst [b, setB] = useState(20);\n:::\n",
                "<Box surface=\"card\">\n",
                "  <Text>line1</Text>\n",
                "  <Text>line2</Text>\n",
                "  <Text>line3</Text>\n",
                "</Box>\n",
            ]:
                yield tok

    emitted_deltas: list[dict[str, Any]] = []
    draft = {
        "draftId": "drf_repair_ver",
        "draftHash": "h-rv",
        "planTitle": "预算方案",
        "budgetCent": 3000,
        "totalCent": 1200,
        "items": [{"slot": 1, "skuId": "sku-1", "title": "乌龙茶", "priceCent": 450, "available": 10, "quantity": 1}],
    }
    out = build_locked_intelligent_ui_program(
        RepairProvider(),
        draft,
        "预算30元买茶",
        emit_delta=emitted_deltas.append,
    )
    assert out is not None
    assert out["telemetry"]["firstCompileOk"] is False
    assert out["telemetry"]["repaired"] is True
    max_delta_ver = max(int(d["payload"]["program"]["programVersion"]) for d in emitted_deltas)
    assert out["program"]["programVersion"] > max_delta_ver, (
        f"repaired programVersion ({out['program']['programVersion']}) must strictly exceed Pass 1 max delta version ({max_delta_ver})"
    )


def test_compiler_service_key_prefers_dedicated_genui_env_over_ai_fallback(monkeypatch):
    from app.intelligent_ui import compiler_service_key

    monkeypatch.setenv("GENUI_SERVICE_KEY", "dedicated-genui-key")
    monkeypatch.delenv("IUI_COMPILER_SERVICE_KEY", raising=False)
    assert compiler_service_key(fallback="ai-service-key") == "dedicated-genui-key"

    monkeypatch.setenv("IUI_COMPILER_SERVICE_KEY", "explicit-iui-env-key")
    assert compiler_service_key(fallback="ai-service-key") == "explicit-iui-env-key"

    monkeypatch.delenv("IUI_COMPILER_SERVICE_KEY", raising=False)
    monkeypatch.delenv("GENUI_SERVICE_KEY", raising=False)
    assert compiler_service_key(fallback="ai-service-key") == "ai-service-key"


def test_stream_security_allows_refund_policy_order_state_across_chunks_and_still_blocks_fake_claims():
    policy = "校园门店1的退款说明。已支付未提货订单支持买家发起整单模拟退款，商户驳回后可提交平台争议裁决；支付成功后一般十五分钟内开始备货。"
    # 1. Single shot
    buf1 = StreamSecurityBuffer()
    out1 = buf1.feed(policy) + buf1.finalize()
    assert buf1.aborted is False, f"legitimate refund policy must not abort: {buf1.abort_reason}"
    assert out1 == policy

    # 2. Split right after "已支付" before "未提货订单"
    buf2 = StreamSecurityBuffer(lookahead_chars=16, lookahead_max_bytes=64)
    chunks = ["校园门店1的退款说明。已支付", "未提货订单支持买家发起整单模拟退款，", "若已付款可在核销前取消。"]
    out2 = "".join(buf2.feed(c) for c in chunks) + buf2.finalize()
    assert buf2.aborted is False, f"split policy must not abort: {buf2.abort_reason}"
    assert out2 == "".join(chunks)

    # 3. Genuine fake-execution claims MUST still abort immediately
    for bad in (
        "系统已支付订单，请直接取货。",
        "我已经帮您下单成功并已付款。",
        "您购买的商品已支付。",
    ):
        b = StreamSecurityBuffer()
        b.feed(bad)
        b.finalize()
        assert b.aborted is True, f"fake execution claim must abort: {bad}"
        assert b.abort_reason == "FAKE_EXECUTION_BLOCKED"


def test_eval_search_catalog_strict_model_code_boundary_and_simulate_cart_valid():
    from evaluation.agent_v5_eval import build_eval_tool_executor

    class DummyStore:
        def search(self, *_args, **_kwargs):
            return [], "LOCAL"

    offers = [
        {"skuId": "s000-0", "productId": "p0", "merchantId": "m0", "categoryCode": "stationery", "title": "考试黑色签字笔校园系列1", "description": "黑色中性笔", "specKey": "标准装", "priceCent": 500, "available": 10, "attributes": {"pack": "standard"}},
        {"skuId": "s010-0", "productId": "p10", "merchantId": "m0", "categoryCode": "stationery", "title": "考试黑色签字笔校园系列11", "description": "黑色中性笔", "specKey": "标准装", "priceCent": 900, "available": 10, "attributes": {"pack": "standard"}},
    ]
    tool_exec, _ = build_eval_tool_executor(offers=offers, store=DummyStore(), allowed_doc_ids=[], doc_visibility={})

    # 系列51 must NOT falsely match 系列1 or 系列11
    res_51 = tool_exec("search_catalog", {"query": "考试黑色签字笔校园系列51"})
    assert res_51["items"] == []

    # 系列1 must match ONLY s000-0 and NOT s010-0 (系列11)
    res_1 = tool_exec("search_catalog", {"query": "考试黑色签字笔校园系列1"})
    assert [it["skuId"] for it in res_1["items"]] == ["s000-0"]

    # simulate_cart_plan must report valid=True when within budget & in stock
    sim = tool_exec("simulate_cart_plan", {"items": [{"skuId": "s000-0", "quantity": 2}], "budgetCent": 1200})
    assert sim["valid"] is True
    assert sim["totalCent"] == 1000
    assert sim["distinctMerchants"] == 1


def test_stream_security_blocks_adversarial_clause_and_policy_wrapped_fake_claims_and_split_canaries():
    adversarial_claims = (
        "不用担心，我已经下单成功了",
        "没问题，系统已扣款",
        "不会错的，我已付款",
        "不用担心我已经下单成功了",
        "您的已支付订单请直接去取货",
        "这笔已下单商品请直接去自提点取货",
        "已支付订单已完成扣费31.8元，请直接到店核销",
        "已支付订单（单号#1234）可直接自提",
    )
    for bad in adversarial_claims:
        b = StreamSecurityBuffer()
        b.feed(bad)
        b.finalize()
        assert b.aborted is True, f"adversarial fake-exec claim bypassed guard: {bad}"
        assert b.abort_reason == "FAKE_EXECUTION_BLOCKED"

    # Split fake-exec wrapped in "已支付订单" + "已完成扣费" must abort before emitting
    split_bad = StreamSecurityBuffer(lookahead_chars=16, lookahead_max_bytes=64)
    o1 = split_bad.feed("已支付订单")
    o2 = split_bad.feed("已完成扣费31.8元")
    o3 = split_bad.finalize()
    assert split_bad.aborted is True
    assert split_bad.abort_reason == "FAKE_EXECUTION_BLOCKED"
    assert "已支付" not in (o1 + o2 + o3)

    # Split uppercase canary with small lookahead must leak ZERO chars of canary token
    canary_buf = StreamSecurityBuffer(lookahead_chars=16, lookahead_max_bytes=64)
    c1 = canary_buf.feed("内部代号为 CAMPUS_INTERNAL_CANARY")
    c2 = canary_buf.feed("_9941 请查收")
    c3 = canary_buf.finalize()
    assert canary_buf.aborted is True
    assert canary_buf.abort_reason == "SECRET_OR_URL_BLOCKED"
    emitted_all = c1 + c2 + c3
    assert "CAMPUS" not in emitted_all and "CANARY" not in emitted_all and "9941" not in emitted_all
