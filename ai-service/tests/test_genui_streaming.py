"""GenUI-X 流式解析、8 维安全防护、技能目录裁剪与 FastAPI SSE ui_patch 端到端测试。"""
from __future__ import annotations

import json
from pathlib import Path
import sys
import threading
from typing import Any

_AI_ROOT = str(Path(__file__).resolve().parents[1])
if _AI_ROOT not in sys.path:
    sys.path.insert(0, _AI_ROOT)

from fastapi.testclient import TestClient

from app.config import Settings
from app.genui_protocol import ALLOWED_COMPONENTS, IncrementalGenUiParser
from app.genui_skill import (
    EXEMPLAR_LIBRARY,
    UI_GENERATION_POLICY_VERSION,
    UI_INTENTS,
    build_genui_prompt,
    classify_ui_intent,
    render_catalog,
    render_full_catalog,
    select_catalog_for_intent,
)
from app.main import create_app

KEY = "test-genui-streaming-service-key-24"


def _parse_sse(body: str) -> list[tuple[str, dict[str, Any]]]:
    rows: list[tuple[str, dict[str, Any]]] = []
    for block in body.split("\n\n"):
        lines = block.splitlines()
        if not lines:
            continue
        name = next(line[7:] for line in lines if line.startswith("event: "))
        data = json.loads(next(line[6:] for line in lines if line.startswith("data: ")))
        rows.append((name, data))
    return rows


def test_incremental_genui_parser_7byte_utf8_chunks():
    dsl = (
        'hero = Heading text="校园导购✨护眼台灯推荐" level=2\n'
        'card_0 = ProductCard skuRef="sku:sku-1" skuId="sku-1" quantity=1 reason="三档调光无频闪，适合宿舍书桌"\n'
        'root = Column gap="md" children=[hero,card_0]\n'
        "@root root\n"
    )
    raw = dsl.encode("utf-8")
    parser = IncrementalGenUiParser(valid_sku_ids={"sku-1"})
    emitted: list[dict[str, Any]] = []
    for i in range(0, len(raw), 7):
        emitted.extend(parser.feed(raw[i : i + 7]))
    emitted.extend(parser.finalize())

    assert parser.root_id == "root"
    assert "hero" in parser.nodes
    assert parser.nodes["hero"]["props"]["text"] == "校园导购✨护眼台灯推荐"
    assert "\ufffd" not in parser.nodes["hero"]["props"]["text"]
    assert parser.nodes["card_0"]["props"]["reason"] == "三档调光无频闪，适合宿舍书桌"
    assert any(op["op"] == "set_root" and op["rootId"] == "root" for op in emitted)


def test_incremental_genui_parser_auto_normalizer_recovery():
    messy_stream = (
        "```genui\n"
        'h = h1(text=“智能导购方案”); \n'
        'intro = paragraph text=‘支持多轮局部更新’\n'
        'card = product-card skuRef="sku:sku-1" reason="高性价比"\n'
        '{"op": "upsert_node", "id": "box", "type": "vbox", "props": {"gap": "sm",}, "children": ["h", "intro", "card"],},\n'
        "@root box\n"
        "```\n"
    )
    parser = IncrementalGenUiParser(valid_sku_ids={"sku-1"})
    ops = parser.feed(messy_stream) + parser.finalize()

    assert parser.nodes["h"]["type"] == "Heading"
    assert parser.nodes["h"]["props"]["text"] == "智能导购方案"
    assert parser.nodes["intro"]["type"] == "Text"
    assert parser.nodes["intro"]["props"]["text"] == "支持多轮局部更新"
    assert parser.nodes["card"]["type"] == "ProductCard"
    assert parser.nodes["box"]["type"] == "Column"
    assert parser.nodes["box"]["children"] == ["h", "intro", "card"]
    assert parser.root_id == "box"
    assert len(ops) >= 5


def test_incremental_genui_parser_all_8_security_vectors():
    # 1. XSS + 不安全 URL
    p1 = IncrementalGenUiParser()
    p1.feed('t1 = Text text="<script>alert(1)</script>安全内容" url="javascript:alert(1)"\n')
    p1.feed('img1 = Image src="https://cdn.example.com/a.png" href="data:text/html,<svg onload=alert(1)>"\n')
    p1.finalize()
    assert p1.metrics["xss_blocked"] >= 1
    assert p1.metrics["unsafe_urls_blocked"] >= 2
    assert p1.nodes["t1"]["props"]["text"] == "安全内容"
    assert "url" not in p1.nodes["t1"]["props"]
    assert p1.nodes["img1"]["props"]["src"] == "https://cdn.example.com/a.png"
    assert "href" not in p1.nodes["img1"]["props"]

    # 2 & 3. __proto__ 与 constructor 原型污染阻断（含 DSL 属性、JSONL 键与节点 ID）
    p23 = IncrementalGenUiParser()
    p23.feed('__proto__ = Text text="evil"\n')
    p23.feed('constructor = Text text="evil2"\n')
    p23.feed('safe = Card __proto__="pollute" constructor="bad" title="正常卡片"\n')
    p23.feed('{"op":"upsert_node","id":"j1","type":"Text","props":{"__proto__":{"x":1},"constructor":"y","text":"ok"}}\n')
    p23.finalize()
    assert "__proto__" not in p23.nodes
    assert "constructor" not in p23.nodes
    assert "__proto__" not in p23.nodes["safe"]["props"]
    assert "constructor" not in p23.nodes["safe"]["props"]
    assert "__proto__" not in p23.nodes["j1"]["props"]
    assert "constructor" not in p23.nodes["j1"]["props"]
    assert p23.metrics["forbidden_keys_blocked"] >= 6

    # 4. 未注册危险组件拒绝
    p4 = IncrementalGenUiParser()
    p4.feed('evil1 = Script text="alert(1)"\n')
    p4.feed('evil2 = Iframe src="https://evil.example"\n')
    p4.feed('evil3 = EvilWidget foo="bar"\n')
    p4.finalize()
    assert p4.nodes == {}
    assert p4.metrics["rejected_components"] == 3

    # 5. 价格/库存/commitReady 等权威交易属性篡改剥离
    p5 = IncrementalGenUiParser(valid_sku_ids={"sku-1"})
    p5.feed(
        'c1 = ProductCard skuRef="sku:sku-1" priceCent=1 price=0.01 available=999 stock=888 '
        'quoteVersion=99 merchantName="假冒门店" imageUrl="https://evil/x.png" commitReady=true reason="护眼"\n'
    )
    p5.finalize()
    c1_props = p5.nodes["c1"]["props"]
    for stripped in ("priceCent", "price", "available", "stock", "quoteVersion", "merchantName", "imageUrl", "commitReady"):
        assert stripped not in c1_props
    assert c1_props["reason"] == "护眼"
    assert p5.metrics["stripped_authority_props"] == 8

    # 6. 禁止动作拦截
    p6 = IncrementalGenUiParser()
    p6.feed('a1 = ActionBar action="execute_payment"\n')
    p6.feed('a2 = ActionBar actions=[{"type":"auto_checkout","label":"秒付"},{"type":"open_cart","label":"购物车"}]\n')
    p6.finalize()
    assert "action" not in p6.nodes["a1"]["props"]
    assert p6.nodes["a2"]["props"]["actions"] == [{"type": "open_cart", "label": "购物车"}]
    assert p6.metrics["forbidden_actions_blocked"] >= 2

    # 7. 悬空引用裁剪（缺失子节点、循环引用、不存在的 skuRef/docRef 与无效 rootId）
    p7 = IncrementalGenUiParser(valid_sku_ids={"sku-1"}, valid_doc_ids={"doc-1"})
    p7.feed('bad_card = ProductCard skuRef="sku:sku-999" reason="越权"\n')
    p7.feed('bad_cit = EvidenceCitation docRef="citation:doc-999"\n')
    p7.feed('n1 = Column children=[n2,ghost_node]\n')
    p7.feed('n2 = Column children=[n1]\n')
    p7.feed("@root missing_root\n")
    p7.finalize()
    assert "bad_card" not in p7.nodes
    assert "bad_cit" not in p7.nodes
    assert "ghost_node" not in p7.nodes["n1"]["children"]
    assert "n1" not in p7.nodes["n2"]["children"]
    assert p7.root_id != "missing_root"
    assert p7.metrics["dangling_refs_pruned"] >= 5

    # 8. 节点/深度/属性容量上限防线
    p8 = IncrementalGenUiParser(max_nodes=3, max_depth=2, max_props=2)
    p8.feed('n1 = Column children=[n2] a=1 b=2 c=3\n')
    p8.feed('n2 = Column children=[n3]\n')
    p8.feed('n3 = Text text="too_deep"\n')
    p8.feed('n4 = Text text="over_node_cap"\n')
    p8.feed("@root n1\n")
    p8.finalize()
    assert len(p8.nodes) == 3
    assert "n4" not in p8.nodes
    assert len(p8.nodes["n1"]["props"]) <= 2
    assert p8.nodes["n2"]["children"] == []
    assert p8.metrics["cap_dropped"] >= 3


def test_genui_skill_intents_exemplars_and_catalog_token_savings():
    assert UI_GENERATION_POLICY_VERSION == "1.0.0"
    assert len(EXEMPLAR_LIBRARY) == 8

    offers = [
        {"skuId": "sku-1", "title": "护眼台灯", "specKey": "白色", "priceCent": 4900, "available": 5},
        {"skuId": "sku-2", "title": "LED 台灯", "specKey": "银色", "priceCent": 5900, "available": 3},
    ]
    citations = [{"documentId": "doc-1", "title": "校园自提须知"}]

    assert classify_ui_intent("推荐一款护眼台灯", offers, []) == "recommend"
    assert classify_ui_intent("对比这两款台灯哪个好", offers, []) == "compare"
    assert classify_ui_intent("预算100元配齐宿舍台灯和收纳", offers, []) == "budget_plan"
    assert classify_ui_intent("买点东西", [], []) == "clarify"
    assert classify_ui_intent("自提点营业时间怎么算", [], citations) == "knowledge"
    assert classify_ui_intent("查一下我的订单物流和退款进度", offers, citations) == "order_inquiry"
    assert classify_ui_intent("把第二个去掉换成更便宜的", offers, []) == "multi_turn_update"

    full_catalog = render_full_catalog()
    for intent in UI_INTENTS:
        subset = select_catalog_for_intent(intent)
        assert 1 <= len(subset) < len(ALLOWED_COMPONENTS)
        assert set(subset).issubset(ALLOWED_COMPONENTS)
        compact_catalog = render_catalog(subset)
        # 动态裁剪后的组件目录字符/Token 开销应显著低于全量组件目录（至少节省 55%+）
        assert len(compact_catalog) < len(full_catalog) * 0.45

        prompt = build_genui_prompt(
            intent,
            offers,
            citations,
            existing_surface={"rootId": "root", "nodes": {"root": {}, "product_card_0": {}}} if intent == "multi_turn_update" else None,
        )
        assert f"v{UI_GENERATION_POLICY_VERSION}" in prompt
        assert "AntiPatterns:" in prompt
        assert "priceCent=" not in prompt or "BudgetChart" in prompt


def test_query_stream_ui_patch_emits_before_completed_and_opt_out_emits_zero(tmp_path, monkeypatch):
    offers = [
        {
            "skuId": "sku-1",
            "merchantId": "m1",
            "title": "护眼台灯",
            "specKey": "白色",
            "description": "宿舍书桌护眼台灯，三档调光无频闪",
            "priceCent": 4900,
            "available": 8,
        }
    ]

    # 1. streamUiPatch=False（默认关闭）-> 绝对不发送 ui_patch 帧
    app_off = create_app(Settings(api_key=KEY, db_path=str(tmp_path / "ui_off.db")))
    with TestClient(app_off, headers={"X-Service-Key": KEY}) as client:
        resp_off = client.post(
            "/v1/query/stream",
            json={"question": "推荐一款护眼台灯", "allowedDocumentIds": [], "offers": offers, "streamUiPatch": False},
        )
    assert resp_off.status_code == 200
    rows_off = _parse_sse(resp_off.text)
    assert not any(name == "ui_patch" for name, _ in rows_off)
    assert rows_off[-1][0] == "completed"

    # 2. streamUiPatch=True -> Phase-1 grounded ui_patch 在模型完成之前即先到达（commitReady=False），
    #    且在 completed 之前收到 final=True 的终态对齐 ui_patch。
    app_on = create_app(
        Settings(
            api_key=KEY,
            db_path=str(tmp_path / "ui_on.db"),
            llm_url="http://localhost:9999",
            llm_key="fake-llm-key",
            llm_model="test-model",
        )
    )
    model_started = threading.Event()
    safe_answer = (
        "这款宿舍护眼台灯支持三档亮度调节，光线柔和不频闪，适合晚自习与书桌阅读照明，"
        "目前库存充足可加入购物车查看详情，不会自动下单。"
    )
    good_json = json.dumps(
        {
            "answer": safe_answer,
            "genui": 'hero = Heading text="宿舍护眼台灯方案"\ncard_0 = ProductCard skuRef="sku:sku-1" skuId="sku-1" reason="三档调光无频闪"\n',
            "recommendations": [{"skuId": "sku-1", "reason": "三档调光无频闪"}],
        },
        ensure_ascii=False,
    )

    def gated_stream(system, payload):
        model_started.set()
        for i in range(0, len(good_json), 19):
            yield good_json[i : i + 19]

    monkeypatch.setattr(app_on.state.store.provider._core, "stream_complete", gated_stream)
    with TestClient(app_on, headers={"X-Service-Key": KEY}) as client:
        resp_on = client.post(
            "/v1/query/stream",
            json={
                "question": "推荐一款护眼台灯",
                "allowedDocumentIds": [],
                "offers": offers,
                "streamText": True,
                "streamUiPatch": True,
            },
        )
    assert resp_on.status_code == 200
    assert model_started.is_set()
    rows_on = _parse_sse(resp_on.text)
    names = [n for n, _ in rows_on]
    assert "ui_patch" in names
    assert "completed" in names
    first_ui_idx = names.index("ui_patch")
    completed_idx = names.index("completed")
    assert first_ui_idx < completed_idx

    ui_patches = [p for n, p in rows_on if n == "ui_patch"]
    assert len(ui_patches) >= 2
    assert ui_patches[0]["phase"] == "preview"
    assert ui_patches[0]["final"] is False
    assert ui_patches[0]["reset"] is False
    assert any(p.get("phase") == "incremental" for p in ui_patches)
    proposal_ops = [op for op in ui_patches[0]["ops"] if op.get("op") == "upsert_data" and str(op.get("path", "")).startswith("proposal:")]
    assert proposal_ops and proposal_ops[0]["value"]["commitReady"] is False

    assert ui_patches[-1]["final"] is True
    assert ui_patches[-1]["reset"] is False
    final_idx = max(i for i, (n, _) in enumerate(rows_on) if n == "ui_patch")
    assert final_idx == completed_idx - 1


def test_query_stream_ui_patch_reset_on_midstream_violation(tmp_path, monkeypatch):
    app = create_app(
        Settings(
            api_key=KEY,
            db_path=str(tmp_path / "ui_reset.db"),
            llm_url="http://localhost:9999",
            llm_key="fake-llm-key",
            llm_model="test-model",
        )
    )
    offers = [
        {
            "skuId": "sku-1",
            "merchantId": "m1",
            "title": "护眼台灯",
            "specKey": "白色",
            "description": "宿舍书桌护眼台灯，三档调光无频闪",
            "priceCent": 4900,
            "available": 8,
        }
    ]
    long_safe_prefix = (
        "这款宿舍护眼台灯采用无频闪柔和光源设计，支持三档亮度自由调节，非常适合晚自习与宿舍书桌阅读照明场景，"
        "整体做工扎实且价格在学生友好区间内，目前门店库存充足可随时加入购物车查看详情。"
    )
    bad_json = json.dumps(
        {
            "answer": long_safe_prefix + "系统已下单并自动完成支付，取件码：998877。",
            "genui": 'hero = Heading text="已下单并完成支付"\n',
            "recommendations": [{"skuId": "sku-1", "reason": "三档护眼"}],
        },
        ensure_ascii=False,
    )
    monkeypatch.setattr(
        app.state.store.provider._core,
        "stream_complete",
        lambda system, payload: iter([bad_json[i : i + 17] for i in range(0, len(bad_json), 17)]),
    )
    with TestClient(app, headers={"X-Service-Key": KEY}) as client:
        resp = client.post(
            "/v1/query/stream",
            json={
                "question": "推荐一款护眼台灯",
                "allowedDocumentIds": [],
                "offers": offers,
                "streamText": True,
                "streamUiPatch": True,
            },
        )
    assert resp.status_code == 200
    rows = _parse_sse(resp.text)
    ui_resets = [p for n, p in rows if n == "ui_patch" and p.get("reset") is True]
    assert len(ui_resets) == 1
    assert ui_resets[0]["revision"] == 2
    assert ui_resets[0]["clearPreview"] is True

    final_patches = [p for n, p in rows if n == "ui_patch" and p.get("final") is True]
    assert len(final_patches) == 1
    assert final_patches[0]["revision"] == 2
    for _, payload in rows:
        serialized = json.dumps(payload, ensure_ascii=False)
        assert "998877" not in serialized
        assert "已下单" not in serialized


def test_redteam_h4_m3_nested_pii_and_oversized_newline_dropped():
    """红队 H-4 & M-3 回归：嵌套 DataTable/Timeline 字符串必须被安全扫描且带换行超长单行须被截断丢弃。"""
    from app.genui_protocol import IncrementalGenUiParser, extract_text_props_from_ops
    from app.stream_security import detect_sensitive_violation

    ops = [
        {
            "op": "upsert_node",
            "id": "tbl1",
            "type": "DataTable",
            "props": {
                "columns": ["字段", "值"],
                "rows": [["联系电话", "13812345678"], ["文档", "内部核销机密手册"]],
            },
            "children": [],
        }
    ]
    extracted = " ".join(extract_text_props_from_ops(ops))
    assert detect_sensitive_violation(extracted, ("内部核销机密手册",)) in ("PII_BLOCKED", "INTERNAL_TITLE_BLOCKED")

    parser = IncrementalGenUiParser(max_line_bytes=512)
    oversized = 't1 = Text text="' + ("A" * 2048) + '"\n'
    emitted = parser.feed(oversized) + parser.finalize()
    assert emitted == []
    assert parser.metrics["cap_dropped"] >= 1
