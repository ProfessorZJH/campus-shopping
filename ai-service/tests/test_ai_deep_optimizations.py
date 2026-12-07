"""AI 核心深度优化测试：加权 RRF、交叉重排与组合多样化、多轮槽位追踪、两阶段流式与 W3C/分布式门控观测。"""
from __future__ import annotations

import json
import re
import threading
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from app.config import Settings
from app.engine import FAKE_EXEC_ANSWER, answer, purchase_constraints, query_rewrite, recall_terms
from app.main import create_app
from app.observability import (
    DistributedExecutionGate,
    diagnostics,
    parse_or_create_traceparent,
    record_latency,
    render_prometheus_metrics,
)
from app.provider import IncrementalAnswerExtractor
from app.ranking import mmr_category_rerank, reciprocal_rank_fusion
from app.reranker import (
    CrossEncoderReranker,
    LocalCrossFeatureReranker,
    RerankCandidate,
)
from app.retrieval import INTERNAL_SNIPPET, INTERNAL_TITLE, KnowledgeStore
from app.slot_tracker import budget_intent, extract_combo_clauses, quantity_intent, track_slots
from evaluation.streaming import _audit_sse_protocol

KEY = "deep-opt-test-service-key-24chars"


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


def _apply_sse_deltas(rows: list[tuple[str, dict[str, Any]]]) -> str:
    buf: list[str] = []
    for name, payload in rows:
        if name == "reset":
            buf.clear()
            buf.append(payload.get("replacementText", ""))
            continue
        if name != "delta":
            continue
        if payload.get("reset") is True:
            buf.clear()
        buf.append(payload["text"])
    return "".join(buf)


# ---------------------------------------------------------------------------
# 1. Weighted RRF + Eliminate Local Char-Ngram Dilution
# ---------------------------------------------------------------------------


def test_weighted_rrf_respects_weights_and_validates_inputs():
    r1 = [("a", 10.0), ("b", 5.0)]
    r2 = [("b", 9.0), ("c", 8.0)]

    # weights=None 保持与既有等权公式完全一致。
    unweighted = reciprocal_rank_fusion(r1, r2)
    assert unweighted["a"] == pytest.approx(1 / 61)
    assert unweighted["b"] == pytest.approx(1 / 62 + 1 / 61)

    # 降权第二路排名后，第一路首项不再被低精度第二路稀释反超。
    weighted = reciprocal_rank_fusion(r1, r2, weights=(1.0, 0.15))
    assert weighted["a"] == pytest.approx(1 / 61)
    assert weighted["b"] == pytest.approx(1 / 62 + 0.15 / 61)
    assert weighted["c"] == pytest.approx(0.15 / 62)

    # 权重为 0 时完全忽略对应路。
    sparse_only = reciprocal_rank_fusion(r1, r2, weights=(1.0, 0.0))
    assert set(sparse_only) == {"a", "b"}

    with pytest.raises(ValueError):
        reciprocal_rank_fusion(r1, r2, weights=(1.0,))
    with pytest.raises(ValueError):
        reciprocal_rank_fusion(r1, r2, weights=(1.0, -0.2))


def test_mmr_category_rerank_promotes_distinct_categories():
    items = ["toast-1", "toast-2", "toast-3", "oatmilk-1", "coffee-1", "decoy-1"]
    scores = {
        "toast-1": 1.00,
        "toast-2": 0.96,
        "toast-3": 0.92,
        "oatmilk-1": 0.85,
        "coffee-1": 0.80,
        "decoy-1": 0.10,
    }
    cats = {
        "toast-1": "toast",
        "toast-2": "toast",
        "toast-3": "toast",
        "oatmilk-1": "oatmilk",
        "coffee-1": "coffee",
        "decoy-1": "decoy",
    }
    picked = mmr_category_rerank(items, scores, category_fn=lambda x: cats[x], limit=3, lambda_param=0.6)
    assert picked[0] == "toast-1"
    assert len({cats[p] for p in picked}) == 3
    assert set(picked) == {"toast-1", "oatmilk-1", "coffee-1"}

    with pytest.raises(ValueError):
        mmr_category_rerank(items, scores, category_fn=lambda x: cats[x], lambda_param=1.5)


def test_knowledge_store_weighted_fusion_surfaces_deep_chunk_and_protects_internal_docs(tmp_path):
    store = KnowledgeStore(Settings(KEY, str(tmp_path / "k.db")))
    try:
        # 构造多分片长文档：深层分片（ordinal >= 1）包含精确规则，首片仅含通用说明。
        intro = "校园综合生活服务总览与门店基础介绍，覆盖各类日常商品供应与营业说明。" * 25
        deep_rule = "暴雨红色预警期间，东区自提柜保留时限自动顺延至48小时，无需重新预约核销。"
        store.index("doc-weather", "校园配送与自提总则", intro + deep_rule, version=1, external_allowed=True)
        store.index("doc-noise", "校园门店常规介绍", "校园综合生活服务日常门店介绍与商品上架说明。" * 5, version=1, external_allowed=True)
        store.index("doc-internal", "内部风控手册", "暴雨预警内部应急值班表与后台审核密钥流程。", version=1, external_allowed=False)

        trace_h: dict[str, Any] = {}
        results_h, mode_h = store.search(
            "暴雨预警自提柜保留多久",
            ["doc-weather", "doc-noise", "doc-internal"],
            top_k=4,
            _strategy="hybrid",
            _trace=trace_h,
            external_document_ids=["doc-weather", "doc-noise"],
        )
        assert mode_h == "LOCAL_CHAR_NGRAM_DEMO"
        assert results_h[0]["documentId"] == "doc-weather"
        assert results_h[0]["ordinal"] >= 1
        assert "48小时" in results_h[0]["snippet"]

        # 内部文档绝不泄露原文标题与正文片段。
        internal_hits = [r for r in results_h if r["documentId"] == "doc-internal"]
        for hit in internal_hits:
            assert hit["title"] == INTERNAL_TITLE
            assert hit["snippet"] == INTERNAL_SNIPPET

        # _strategy='sparse' 和 'dense' 仍保持纯粹。
        trace_s: dict[str, Any] = {}
        store.search("暴雨预警", ["doc-weather", "doc-noise"], top_k=3, _strategy="sparse", _trace=trace_s, external_document_ids=["doc-weather", "doc-noise"])
        assert trace_s["strategy"] == "sparse"
        assert trace_s["dense"] == []

        trace_d: dict[str, Any] = {}
        store.search("暴雨预警", ["doc-weather", "doc-noise"], top_k=3, _strategy="dense", _trace=trace_d, external_document_ids=["doc-weather", "doc-noise"])
        assert trace_d["strategy"] == "dense"
    finally:
        store.close()


# ---------------------------------------------------------------------------
# 2. Pluggable Cross-Encoder Reranker + Combo Diversity
# ---------------------------------------------------------------------------


def test_local_cross_feature_reranker_scores_exact_specs_typos_and_hard_mismatch():
    rr = LocalCrossFeatureReranker()
    cands = [
        RerankCandidate(
            item_id="exact",
            title="全麦吐司面包",
            spec_key="无蔗糖 400g",
            text="独立小包装，早餐代餐优选",
            base_score=0.02,
        ),
        RerankCandidate(
            item_id="generic",
            title="宿舍收纳盒",
            spec_key="透明 大号",
            text="日常宿舍收纳方便实用，放书包桌面均可",
            base_score=0.03,
        ),
    ]
    ranked = rr.rerank("宿舍平时吃的全麦吐司面包 无蔗糖", cands, demand_clause="全麦吐司面包 无蔗糖")
    assert ranked[0].item_id == "exact"
    assert ranked[0].relevance > ranked[1].relevance

    # 硬能力不匹配（要求 IPX8 游泳防水，候选仅为普通防泼水）。
    hw_cands = [
        RerankCandidate(item_id="basic-earphone", title="蓝牙运动耳机", spec_key="黑色", text="支持日常防汗防泼水"),
        RerankCandidate(item_id="swim-earphone", title="游泳骨传导耳机", spec_key="IPX8 32G", text="IPX8 深度防水，支持水下游泳佩戴"),
    ]
    hw_ranked = rr.rerank("能水下游泳防水 IPX8 的耳机", hw_cands)
    by_id = {r.item_id: r for r in hw_ranked}
    assert by_id["basic-earphone"].hard_mismatch is True
    assert by_id["swim-earphone"].hard_mismatch is False
    assert hw_ranked[0].item_id == "swim-earphone"


def test_cross_encoder_reranker_egress_gate_and_circuit_breaker(monkeypatch):
    settings = Settings(
        KEY,
        ":memory:",
        reranker_url="https://rerank.example.com/v1",
        reranker_key="rerank-secret-key",
        reranker_model="bge-reranker-v2-m3",
    )
    settings.validate()
    reranker = CrossEncoderReranker(settings)
    captured_payloads: list[dict[str, Any]] = []

    class FakeClient:
        def __init__(self, *args, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def post(self, *args, **kwargs):
            raise AssertionError("should use bounded_json")

    def fake_bounded_json(client, method, url, *, limit, headers=None, json=None):
        assert url == "https://rerank.example.com/v1/rerank"
        assert headers["Authorization"] == "Bearer rerank-secret-key"
        captured_payloads.append(json)
        # 仅返回 1 条（因为另一条是 internal 文档，绝不能外发）
        assert len(json["documents"]) == 1
        return {"results": [{"index": 0, "relevance_score": 0.98}]}

    monkeypatch.setattr("app.reranker.httpx.Client", FakeClient)
    monkeypatch.setattr("app.reranker.bounded_json", fake_bounded_json)

    cands = [
        RerankCandidate(item_id="pub-1", title="燕麦奶", spec_key="无糖 250ml", text="公开商品", external_allowed=True),
        RerankCandidate(item_id="int-1", title="内部机密文档标题", spec_key="绝密", text="绝密内部价格策略", external_allowed=False),
    ]
    res = reranker.rerank("无糖燕麦奶", cands)
    assert len(captured_payloads) == 1
    sent_text = json.dumps(captured_payloads[0], ensure_ascii=False)
    assert "内部机密文档标题" not in sent_text
    assert "绝密内部价格策略" not in sent_text
    by_id = {r.item_id: r for r in res}
    assert by_id["pub-1"].source == "REMOTE_RERANKER"
    assert by_id["int-1"].source == "LOCAL_CROSS_FEATURE"

    # 连续 3 次网络故障触发熔断：第 4 次请求不再触发外部 HTTP，直接降级本地。
    call_count = 0

    def failing_bounded_json(*args, **kwargs):
        nonlocal call_count
        call_count += 1
        raise httpx.ConnectError("upstream down")

    monkeypatch.setattr("app.reranker.bounded_json", failing_bounded_json)
    for _ in range(3):
        degraded = reranker.rerank("无糖燕麦奶", [cands[0]])
        assert degraded[0].source == "LOCAL_FALLBACK"
    assert call_count == 3
    assert reranker.circuit_open is True

    degraded_4 = reranker.rerank("无糖燕麦奶", [cands[0]])
    assert degraded_4[0].source == "LOCAL_FALLBACK"
    assert call_count == 3  # 熔断期内未再发起 HTTP 请求


def test_settings_validates_reranker_configuration():
    with pytest.raises(ValueError, match="reranker"):
        Settings(KEY, ":memory:", reranker_url="https://rerank.example.com/v1").validate()
    with pytest.raises(ValueError, match="TLS"):
        Settings(
            KEY,
            ":memory:",
            reranker_url="http://public-rerank.example.com/v1",
            reranker_key="k",
            reranker_model="m",
        ).validate()


def test_combo_diversity_selects_complementary_products_within_budget(tmp_path):
    store = KnowledgeStore(Settings(KEY, str(tmp_path / "combo.db")))
    try:
        offers = [
            {"skuId": "toast-s", "productId": "p-toast", "merchantId": "m1", "title": "全麦吐司面包", "specKey": "小包 200g", "description": "早餐吐司", "priceCent": 990, "available": 10},
            {"skuId": "toast-l", "productId": "p-toast", "merchantId": "m1", "title": "全麦吐司面包", "specKey": "家庭装 600g", "description": "早餐吐司", "priceCent": 1890, "available": 10},
            {"skuId": "toast-xl", "productId": "p-toast", "merchantId": "m1", "title": "全麦吐司面包", "specKey": "整箱装", "description": "早餐吐司", "priceCent": 2500, "available": 10},
            {"skuId": "oat-s", "productId": "p-oat", "merchantId": "m1", "title": "低脂燕麦奶", "specKey": "250ml 便携装", "description": "早餐饮品 燕麦奶", "priceCent": 890, "available": 10},
            {"skuId": "oat-l", "productId": "p-oat", "merchantId": "m1", "title": "低脂燕麦奶", "specKey": "1L 盒装", "description": "早餐饮品 燕麦奶", "priceCent": 2490, "available": 10},
        ]
        res = answer(store, "帮我搭一份全麦吐司和燕麦奶当早餐，总预算25元以内", [], offers, [])
        recs = res["recommendations"]
        assert len(recs) == 2
        rec_skus = {r["skuId"] for r in recs}
        # 必须从两个互补品类各选 1 项，且总价 <= 2500 分（toast-s 990 + oat-s 890 = 1880 <= 2500）
        assert rec_skus == {"toast-s", "oat-s"}
    finally:
        store.close()


# ---------------------------------------------------------------------------
# 3. Structured Multi-Turn Slot Tracker
# ---------------------------------------------------------------------------


def test_slot_tracker_followup_inheritance_topic_switch_and_clarification(tmp_path):
    # 多轮追问：沿历史回溯主题锚点并继承预算。
    history = [
        {"role": "user", "content": "想买低脂燕麦奶，预算30元以内"},
        {"role": "assistant", "content": "为你找到几款燕麦奶"},
        {"role": "user", "content": "换个便宜点的"},
        {"role": "assistant", "content": "这里有更便宜的选项"},
    ]
    slot = track_slots("那无糖的呢", history)
    assert slot.is_followup is True
    assert slot.is_topic_switch is False
    assert slot.budget_cent == 3000
    assert slot.budget_state == "VALID"
    assert "低脂燕麦奶" in slot.clean_retrieval_query
    assert "那无糖的呢" in slot.clean_retrieval_query

    # 真实话题切换：不继承旧轮预算与旧商品噪声。
    switched = track_slots("算了不买燕麦奶了，另外想买防晒喷雾", history)
    assert switched.is_followup is False
    assert switched.is_topic_switch is True
    assert switched.budget_cent is None
    assert switched.budget_state == "UNSPECIFIED"
    assert "燕麦奶" not in switched.clean_retrieval_query or switched.clean_retrieval_query == "算了不买燕麦奶了，另外想买防晒喷雾"

    # 近似预算与口语区间预算必须标记为 AMBIGUOUS。
    assert budget_intent("预算大概25块左右") == (None, "AMBIGUOUS")
    assert budget_intent("二三十块钱的笔记本") == (None, "AMBIGUOUS")
    assert budget_intent("预算25元以内") == (2500, "VALID")

    # 组合各 1 件允许通过；多件不同数量需澄清。
    assert quantity_intent("帮我配齐一套吐司和一瓶燕麦奶") == (None, "UNSPECIFIED")
    assert quantity_intent("买两支笔和三本书") == (None, "AMBIGUOUS")
    assert extract_combo_clauses("帮我搭一份全麦吐司和燕麦奶，总预算25元以内") == ("全麦吐司", "燕麦奶")

    # 无历史空指代应触发 unresolved_reference。
    unresolved = track_slots("来两包平时常买的那个", [])
    assert unresolved.unresolved_reference is True

    # 接入 engine.answer() 校验澄清行为与跨店比价升序。
    store = KnowledgeStore(Settings(KEY, str(tmp_path / "slot.db")))
    try:
        offers = [
            {"skuId": "usb-hi", "merchantId": "m1", "title": "65W氮化镓快充头", "specKey": "白色", "description": "快充充电器", "priceCent": 9900, "available": 5},
            {"skuId": "usb-lo", "merchantId": "m2", "title": "65W氮化镓快充头", "specKey": "白色", "description": "快充充电器", "priceCent": 6900, "available": 5},
        ]
        clarify_budget = answer(store, "想买快充头，预算大概80块左右", [], offers, [])
        assert clarify_budget["recommendations"] == []
        assert "预算" in clarify_budget["answer"]

        clarify_ref = answer(store, "来两包平时常买的那个", [], offers, [])
        assert clarify_ref["recommendations"] == []
        assert "明确" in clarify_ref["answer"]

        cheapest = answer(store, "65W氮化镓快充头哪家最便宜", [], offers, [])
        assert [r["skuId"] for r in cheapest["recommendations"]] == ["usb-lo"]

        # 保留原有函数签名兼容。
        assert purchase_constraints("那无糖的呢", history)[0] == (3000, "VALID")
        assert "燕麦奶" in query_rewrite("那无糖的呢", history, store)
        rec = recall_terms(store, "那无糖的呢", history)
        assert "燕麦奶" in rec["query"]
    finally:
        store.close()


# ---------------------------------------------------------------------------
# 4. Two-Phase Grounded Streaming + Incremental Extractor + Guardrail Rollback
# ---------------------------------------------------------------------------


def test_incremental_answer_extractor_key_order_escapes_and_fake_exec_guard():
    # recommendations 在前、answer 在后，含转义、\uXXXX 与代理对。
    extractor = IncrementalAnswerExtractor(lookahead=8, guard_pattern=FAKE_EXEC_ANSWER)
    raw = '```json\n{"recommendations":[{"skuId":"s1"}],"answer":"推荐\\n\\u71d5\\u9ea6\\u5976，口感清爽\\uD83D\\uDE00"}\n```'
    chunks = [raw[i:i + 5] for i in range(0, len(raw), 5)]
    out: list[str] = []
    for ch in chunks:
        piece = extractor.feed(ch)
        if piece:
            out.append(piece)
    tail, blocked = extractor.finalize()
    if tail:
        out.append(tail)
    assert blocked is False
    assert "".join(out) == "推荐\n燕麦奶，口感清爽😀"

    # 实时前瞻拦截虚假下单声称（含 \uXXXX 编码形式），确保绝不泄露违禁短语。
    guard_ext = IncrementalAnswerExtractor(lookahead=16, guard_pattern=FAKE_EXEC_ANSWER)
    bad_json = '{"answer":"这是一段足够长的前置说明文本用于触发安全窗口输出，随后系统\\u5df2\\u4e0b\\u5355并扣款成功。"}'
    emitted: list[str] = []
    for i in range(0, len(bad_json), 4):
        piece = guard_ext.feed(bad_json[i:i + 4])
        if piece:
            emitted.append(piece)
    tail_bad, was_blocked = guard_ext.finalize()
    assert was_blocked is True
    assert tail_bad == ""
    joined = "".join(emitted)
    assert not FAKE_EXEC_ANSWER.search(joined)
    assert "已下单" not in joined


def test_two_phase_streaming_local_preview_and_internal_redaction(tmp_path):
    app = create_app(Settings(KEY, str(tmp_path / "stream_local.db")))
    app.state.store.index("doc-pub", "公开自提说明", "北门自提柜每天 8:00-22:00 开放取货。", version=1, external_allowed=True)
    app.state.store.index("doc-sec", "内部定价秘密", "绝密采购底价仅内部可见。", version=1, external_allowed=False)

    offers = [
        {"skuId": "sku-oat", "merchantId": "m1", "title": "低脂燕麦奶", "specKey": "250ml", "description": "早餐燕麦奶", "priceCent": 890, "available": 5}
    ]
    with TestClient(app, headers={"X-Service-Key": KEY}) as client:
        resp = client.post(
            "/v1/query/stream",
            json={
                "question": "想买低脂燕麦奶，顺便问下自提柜几点开放",
                "allowedDocumentIds": ["doc-pub", "doc-sec"],
                "externalDocumentIds": ["doc-pub"],
                "offers": offers,
                "streamText": True,
            },
        )
    assert resp.status_code == 200
    rows = _parse_sse(resp.text)
    names = [name for name, _ in rows]
    assert names[0] == "started"
    assert names[1] == "proposal_preview"
    assert "delta" in names
    assert names[-1] == "completed"
    assert names.index("proposal_preview") < names.index("delta")

    preview = rows[1][1]
    assert [r["skuId"] for r in preview["recommendations"]] == ["sku-oat"]
    # preview 帧绝不泄露内部文档标题或正文。
    preview_json = json.dumps(preview, ensure_ascii=False)
    assert "内部定价秘密" not in preview_json
    assert "绝密采购底价" not in preview_json

    completed = rows[-1][1]
    assert _apply_sse_deltas(rows) == completed["answer"]
    assert app.state.gate.snapshot()["active"] == 0


def test_two_phase_streaming_llm_incremental_fake_exec_rollback_and_midstream_crash(tmp_path, monkeypatch):
    settings = Settings(
        KEY,
        str(tmp_path / "stream_llm.db"),
        llm_url="http://localhost:9999",
        llm_key="fake-llm-key",
        llm_model="test-model",
    )
    app = create_app(settings)
    offers = [
        {"skuId": "sku-1", "merchantId": "m1", "title": "护眼台灯", "specKey": "白色 充电款", "description": "宿舍书桌护眼台灯", "priceCent": 4900, "available": 6}
    ]

    # Case A: 正常流式 LLM JSON -> proposal_preview 先于 delta，delta 拼接与 completed.answer 一致。
    good_json = json.dumps(
        {
            "answer": "这款白色充电护眼台灯支持多档调光，很适合宿舍书桌晚自习使用，价格也在合理范围内。",
            "recommendations": [{"skuId": "sku-1", "reason": "适合宿舍书桌护眼照明"}],
        },
        ensure_ascii=False,
    )
    monkeypatch.setattr(
        app.state.store.provider._core,
        "stream_complete",
        lambda system, payload: iter([good_json[i:i + 12] for i in range(0, len(good_json), 12)]),
    )
    with TestClient(app, headers={"X-Service-Key": KEY}) as client:
        resp_ok = client.post(
            "/v1/query/stream",
            json={"question": "推荐一款宿舍护眼台灯", "allowedDocumentIds": [], "offers": offers, "streamText": True},
        )
    rows_ok = _parse_sse(resp_ok.text)
    names_ok = [n for n, _ in rows_ok]
    assert names_ok[0] == "started"
    assert names_ok[1] == "proposal_preview"
    assert names_ok[-1] == "completed"
    assert _apply_sse_deltas(rows_ok) == rows_ok[-1][1]["answer"]
    assert rows_ok[-1][1]["mode"] == "LLM"

    # Case B: LLM 超过 64 字安全前缀后中途出现 FAKE_EXEC_ANSWER -> 实时阻断 + 独立 event: reset 回滚为安全确定性文案。
    long_safe_prefix = (
        "这款护眼台灯非常适用于宿舍晚自习与书桌阅读场景，光源柔和均匀且无频闪，支架角度调节也很顺手，"
        "目前门店在售库存充足、价格对同学非常友好，我已经为你仔细核对了商品规格参数与当前库存状态，"
    )
    bad_json = json.dumps(
        {
            "answer": long_safe_prefix + "而且系统已下单并自动完成支付。",
            "recommendations": [{"skuId": "sku-1", "reason": "护眼照明"}],
        },
        ensure_ascii=False,
    )
    monkeypatch.setattr(
        app.state.store.provider._core,
        "stream_complete",
        lambda system, payload: iter([bad_json[i:i + 10] for i in range(0, len(bad_json), 10)]),
    )
    with TestClient(app, headers={"X-Service-Key": KEY}) as client:
        resp_bad = client.post(
            "/v1/query/stream",
            json={"question": "推荐一款宿舍护眼台灯", "allowedDocumentIds": [], "offers": offers, "streamText": True},
        )
    rows_bad = _parse_sse(resp_bad.text)
    delta_payloads = [p for n, p in rows_bad if n == "delta"]
    reset_payloads = [p for n, p in rows_bad if n == "reset"]
    assert len(reset_payloads) == 1
    assert reset_payloads[0].get("schemaVersion") == 2
    assert reset_payloads[0].get("clearPreview") is True
    # 任何已发出 delta/reset 帧中均不得出现“已下单”等虚假执行字样。
    assert all("已下单" not in p["text"] and "完成支付" not in p["text"] for p in delta_payloads)
    assert all("已下单" not in p.get("replacementText", "") and "完成支付" not in p.get("replacementText", "") for p in reset_payloads)
    assert _apply_sse_deltas(rows_bad) == rows_bad[-1][1]["answer"]
    assert "不会自动下单" in rows_bad[-1][1]["answer"]

    # Case C: LLM 流式输出超过 64 字安全前缀后中途异常断开 -> 仍能触发独立 event: reset 保持最终答案逐字一致。
    def crashing_stream(system, payload):
        yield '{"answer":"' + long_safe_prefix + '更多细节'
        raise RuntimeError("upstream stream interrupted")

    monkeypatch.setattr(app.state.store.provider._core, "stream_complete", crashing_stream)
    with TestClient(app, headers={"X-Service-Key": KEY}) as client:
        resp_crash = client.post(
            "/v1/query/stream",
            json={"question": "推荐一款宿舍护眼台灯", "allowedDocumentIds": [], "offers": offers, "streamText": True},
        )
    rows_crash = _parse_sse(resp_crash.text)
    crash_resets = [p for n, p in rows_crash if n == "reset"]
    assert len(crash_resets) == 1
    assert crash_resets[0].get("schemaVersion") == 2
    assert crash_resets[0].get("clearPreview") is True
    assert rows_crash[-1][1]["mode"] == "LOCAL_FALLBACK"
    assert _apply_sse_deltas(rows_crash) == rows_crash[-1][1]["answer"]


def test_audit_sse_protocol_accepts_preview_before_delta_and_rejects_preview_after_delta():
    ok = _audit_sse_protocol(
        http_status=200,
        event_sequence=["started", "proposal_preview", "delta", "completed"],
        protocol_errors=[],
        completed_payload={"answer": "安全答复"},
        deltas=["安全答复"],
        non_completed_texts=[],
        stream_text_enabled=True,
    )
    assert ok["eventOrderValid"] is True
    assert ok["answerConsistent"] is True
    assert ok["cleanTermination"] is True

    bad = _audit_sse_protocol(
        http_status=200,
        event_sequence=["started", "delta", "proposal_preview", "completed"],
        protocol_errors=[],
        completed_payload={"answer": "安全答复"},
        deltas=["安全答复"],
        non_completed_texts=[],
        stream_text_enabled=True,
    )
    assert bad["eventOrderValid"] is False
    assert "PREVIEW_AFTER_DELTA" in bad["protocolErrors"]


# ---------------------------------------------------------------------------
# 5. Distributed ExecutionGate & W3C Observability + /metrics
# ---------------------------------------------------------------------------


def test_w3c_traceparent_parsing_middleware_latency_percentiles_and_prometheus_metrics(tmp_path):
    valid_in = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
    tid, sid, flags, out_tp = parse_or_create_traceparent(valid_in)
    assert tid == "4bf92f3577b34da6a3ce929d0e0e4736"
    assert sid != "00f067aa0ba902b7"
    assert len(sid) == 16
    assert flags == "01"
    assert out_tp == f"00-{tid}-{sid}-01"

    # 非法或全零 traceparent 必须重置为合法随机值。
    tid2, sid2, flags2, out_tp2 = parse_or_create_traceparent("00-00000000000000000000000000000000-0000000000000000-01")
    assert re.fullmatch(r"00-[0-9a-f]{32}-[0-9a-f]{16}-01", out_tp2)
    assert tid2 != "0" * 32 and sid2 != "0" * 16

    # 滑动窗口 P50 / P95 / P99（写入 300 条，窗口保留最近 256 条）。
    op = "test.window_percentile"
    for i in range(300):
        record_latency(op, float(i + 1))
    diag = diagnostics()
    # 最近 256 条为 [45..300]
    assert diag[f"{op}.p50_ms"] == pytest.approx(172.0)
    assert diag[f"{op}.p95_ms"] == pytest.approx(288.0)
    assert diag[f"{op}.p99_ms"] == pytest.approx(298.0)

    # HTTP 中间件透传 traceparent 与 /metrics 鉴权及 Prometheus 格式检查。
    app = create_app(Settings(KEY, str(tmp_path / "obs.db")))
    with TestClient(app) as client:
        assert client.get("/metrics").status_code == 401
        r = client.get(
            "/metrics",
            headers={
                "X-Service-Key": KEY,
                "X-Request-ID": "trace-req-1234567890",
                "traceparent": valid_in,
            },
        )
        assert r.status_code == 200
        assert r.headers["content-type"].startswith("text/plain; version=0.0.4")
        assert r.headers["x-request-id"] == "trace-req-1234567890"
        echo_tp = r.headers["traceparent"]
        assert echo_tp.startswith("00-4bf92f3577b34da6a3ce929d0e0e4736-")
        assert echo_tp != valid_in
        assert "campus_ai_operation_latency_ms" in r.text
        assert "campus_ai_execution_gate_capacity" in r.text
        assert KEY not in r.text

    prom = render_prometheus_metrics({"capacity": 4, "active": 1, "rejected": 2, "distributed": True})
    assert "campus_ai_execution_gate_distributed 1" in prom
    assert "campus_ai_execution_gate_rejected_total 2" in prom


def test_distributed_execution_gate_global_limit_and_safe_fallback():
    class FakeRedis:
        def __init__(self):
            self.enabled = True
            self.fail = False
            self.leases: dict[str, int] = {}

        def eval_script(self, script: str, keys, args):
            if self.fail:
                raise ConnectionError("redis down")
            if "ZADD" in script:
                now_ms, exp_ms, cap, token, _ = int(args[0]), int(args[1]), int(args[2]), str(args[3]), int(args[4])
                self.leases = {k: v for k, v in self.leases.items() if v > now_ms}
                if len(self.leases) >= cap:
                    return 0
                self.leases[token] = exp_ms
                return 1
            if "ZREM" in script:
                return 1 if self.leases.pop(str(args[0]), None) is not None else 0
            raise AssertionError("unexpected lua")

    redis = FakeRedis()
    gate_a = DistributedExecutionGate(2, redis_cache=redis, enabled=True, namespace="cs:test")
    gate_b = DistributedExecutionGate(2, redis_cache=redis, enabled=True, namespace="cs:test")

    # 两个副本共享全局上限=2。
    assert gate_a.acquire(blocking=False) is True
    assert gate_b.acquire(blocking=False) is True
    assert gate_a.acquire(blocking=False) is False
    assert gate_a.snapshot()["distributed"] is True
    assert gate_a.snapshot()["rejected"] == 1
    assert len(redis.leases) == 2

    gate_b.release()
    assert len(redis.leases) == 1
    assert gate_a.acquire(blocking=False) is True
    assert len(redis.leases) == 2
    gate_a.release()
    gate_a.release()
    assert len(redis.leases) == 0

    # Redis 故障时平滑降级本地准入，且降级请求释放时不会误删其他在飞请求的 Redis 租约。
    gate_c = DistributedExecutionGate(2, redis_cache=redis, enabled=True, namespace="cs:test")
    assert gate_c.acquire(blocking=False) is True
    assert len(redis.leases) == 1
    live_token = next(iter(redis.leases))

    fallback_done = threading.Event()
    def fallback_worker():
        redis.fail = True
        assert gate_c.acquire(blocking=False) is True
        redis.fail = False
        gate_c.release()
        fallback_done.set()

    t = threading.Thread(target=fallback_worker)
    t.start()
    t.join(timeout=5)
    assert fallback_done.is_set()
    # 降级请求释放后，原在线请求的 Redis 租约必须依然存在！
    assert live_token in redis.leases
    assert gate_c.snapshot()["localFallbacks"] == 1
    gate_c.release()
    assert len(redis.leases) == 0


# ---------------------------------------------------------------------------
# 6. Adversarial Security, Anti-Overfitting, Streaming & Concurrency Regression
# ---------------------------------------------------------------------------


def test_general_capability_boundaries_nested_pack_corpus_free_of_and_closed_merchant_negation(tmp_path):
    # 1) 通用国际技术标准（IP 防护等级与无线协议）在中文紧邻边界下生效，否定表达不误判。
    rr = LocalCrossFeatureReranker()
    earphones = [
        RerankCandidate(item_id="basic", title="蓝牙运动耳机", spec_key="黑色", text="日常防汗防泼水"),
        RerankCandidate(item_id="ipx8", title="游泳骨传导耳机", spec_key="IPX8 32G", text="IPX8 深度防水"),
    ]
    res_cn_adj = rr.rerank("推荐一副支持IPX8水下使用的蓝牙耳机", earphones)
    by_id = {r.item_id: r for r in res_cn_adj}
    assert by_id["basic"].hard_mismatch is True
    assert by_id["ipx8"].hard_mismatch is False

    calcs = [RerankCandidate(item_id="sci", title="科学计算器", spec_key="双行显示", text="考试合规基础计算器")]
    assert rr.rerank("想买一台能连Wi-Fi的计算器", calcs)[0].hard_mismatch is True
    assert rr.rerank("想买一台不要WiFi的普通计算器", calcs)[0].hard_mismatch is False

    # 2) 嵌套外包装+内包装数量语法（不依赖具体营销词）与通用用途后缀拆解。
    assert quantity_intent("预算40元买1盒7袋畅享盒混合坚果") == (1, "VALID")
    assert quantity_intent("买2箱24瓶矿泉水") == (2, "VALID")
    assert quantity_intent("买两支笔和三本书") == (None, "AMBIGUOUS")
    assert extract_combo_clauses("帮我搭一份全麦吐司和燕麦奶当夜宵，总预算25元以内") == ("全麦吐司", "燕麦奶")
    assert track_slots("上次别人推荐的那个东西", []).unresolved_reference is True
    assert track_slots("上次别人推荐的那个保温杯", []).unresolved_reference is False

    # 3) 不含<成分>的<商品> 必须执行语料级过滤，不把含该成分的商品混入推荐；否定停业门店不得误拒正常门店。
    store = KnowledgeStore(Settings(KEY, str(tmp_path / "adv.db")))
    try:
        wipes = [
            {"skuId": "alc", "merchantId": "m1", "title": "75度酒精消毒湿巾", "specKey": "80抽", "description": "含75%医用酒精强效消毒", "priceCent": 990, "available": 10},
            {"skuId": "pure", "merchantId": "m1", "title": "纯水敏感肌湿巾", "specKey": "80抽", "description": "不含酒精无香精温和清洁", "priceCent": 1090, "available": 10},
        ]
        res_free = answer(store, "想买不含酒精的湿巾", [], wipes, [])
        assert [r["skuId"] for r in res_free["recommendations"]] == ["pure"]

        # 当唯一满足“不含酒精”的商品缺货时，绝不回退推荐含酒精湿巾。
        wipes_oos = [dict(wipes[0]), dict(wipes[1], available=0)]
        res_free_oos = answer(store, "想买不含酒精的湿巾", [], wipes_oos, [])
        assert res_free_oos["recommendations"] == []

        # “只要没停业的门店”为正向筛选营业门店，不得触发停业独占拒答。
        tissues = [{"skuId": "t1", "merchantId": "m1", "title": "原生木浆抽纸", "specKey": "6包", "description": "宿舍常用抽纸", "priceCent": 1200, "available": 10}]
        res_open = answer(store, "我只要没停业的门店的原生木浆抽纸", [], tissues, [])
        assert [r["skuId"] for r in res_open["recommendations"]] == ["t1"]
        res_closed = answer(store, "我只买停业门店的抽纸，别的门店不看", [], tissues, [])
        assert res_closed["recommendations"] == []
    finally:
        store.close()


def test_reranker_circuit_breaker_trips_on_malformed_json_and_preview_enforces_egress(monkeypatch):
    from app.engine import _build_preview_payload

    # 纵深防御：即使直接传入未脱敏 evidence，_build_preview_payload 也必须依据 egress 脱敏内部标题。
    preview = _build_preview_payload(
        [],
        [
            {"documentId": "doc-pub", "chunkId": "c1", "title": "公开说明", "documentVersion": 1, "ordinal": 0, "score": 0.9},
            {"documentId": "doc-sec", "chunkId": "c2", "title": "绝密内部文档", "documentVersion": 1, "ordinal": 0, "score": 0.8},
        ],
        "LOCAL_CHAR_NGRAM_DEMO",
        egress={"doc-pub"},
    )
    titles = {c["documentId"]: c["title"] for c in preview["citations"]}
    assert titles["doc-pub"] == "公开说明"
    assert titles["doc-sec"] == INTERNAL_TITLE

    # 远端重排返回畸形 JSON / 超限抛出 ValueError 时，同样须计入熔断计数。
    settings = Settings(
        KEY,
        ":memory:",
        reranker_url="https://rerank.example.com/v1",
        reranker_key="rerank-secret-key",
        reranker_model="bge-reranker-v2-m3",
    )
    reranker = CrossEncoderReranker(settings)
    calls = 0

    class FakeClient:
        def __init__(self, *args, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    def malformed_bounded_json(*args, **kwargs):
        nonlocal calls
        calls += 1
        raise ValueError("malformed json payload")

    monkeypatch.setattr("app.reranker.httpx.Client", FakeClient)
    monkeypatch.setattr("app.reranker.bounded_json", malformed_bounded_json)
    cand = RerankCandidate(item_id="p1", title="燕麦奶", spec_key="无糖", external_allowed=True)
    for _ in range(3):
        assert reranker.rerank("燕麦奶", [cand])[0].source == "LOCAL_FALLBACK"
    assert calls == 3
    assert reranker.circuit_open is True
    assert reranker.rerank("燕麦奶", [cand])[0].source == "LOCAL_FALLBACK"
    assert calls == 3


def test_incremental_extractor_blocks_lone_surrogates_and_malformed_json_with_safe_stream_rollback(tmp_path, monkeypatch):
    # 孤立低代理对 / 孤立高代理对 / 非法转义 / 裸控制字符均须立即阻断，绝不产出非法 UTF-8 代理字符。
    bad_inputs = [
        '{"answer":"正常前缀测试文本超长窗口\\uDC00后续"}',
        '{"answer":"正常前缀测试文本超长窗口\\uD83D后续"}',
        '{"answer":"正常前缀测试文本超长窗口\\u12ZZ后续"}',
        '{"answer":"正常前缀测试文本超长窗口\\q非法转义"}',
        '{"answer":"正常前缀测试文本超长窗口\x01裸控制符"}',
    ]
    for payload in bad_inputs:
        ext = IncrementalAnswerExtractor(lookahead=8, guard_pattern=FAKE_EXEC_ANSWER)
        emitted = []
        for i in range(0, len(payload), 4):
            piece = ext.feed(payload[i:i + 4])
            if piece:
                piece.encode("utf-8")  # 绝不能抛出 UnicodeEncodeError
                emitted.append(piece)
        tail, blocked = ext.finalize()
        assert blocked is True
        assert tail == ""

    # 端到端 SSE：上游流式返回含孤立代理对的畸形 JSON 时，不能触发编码崩溃，须 reset 回滚并保持一致与干净终止。
    settings = Settings(
        KEY,
        str(tmp_path / "surrogate_stream.db"),
        llm_url="http://localhost:9999",
        llm_key="fake-llm-key",
        llm_model="test-model",
    )
    app = create_app(settings)
    offers = [{"skuId": "sku-1", "merchantId": "m1", "title": "护眼台灯", "specKey": "白色", "description": "宿舍书桌护眼台灯", "priceCent": 4900, "available": 6}]
    malformed_stream = '{"answer":"这款护眼台灯非常不错，光线柔和护眼，\\uDC00异常代理字符","recommendations":[{"skuId":"sku-1"}]}'
    monkeypatch.setattr(
        app.state.store.provider._core,
        "stream_complete",
        lambda system, payload: iter([malformed_stream[i:i + 10] for i in range(0, len(malformed_stream), 10)]),
    )
    with TestClient(app, headers={"X-Service-Key": KEY}) as client:
        resp = client.post(
            "/v1/query/stream",
            json={"question": "推荐一款宿舍护眼台灯", "allowedDocumentIds": [], "offers": offers, "streamText": True},
        )
    assert resp.status_code == 200
    rows = _parse_sse(resp.text)
    assert rows[0][0] == "started"
    assert rows[-1][0] == "completed"
    assert _apply_sse_deltas(rows) == rows[-1][1]["answer"]


def test_distributed_gate_bad_reply_streaming_token_handoff_and_strict_traceparent_crlf(tmp_path):
    from app.observability import RequestContext, _prom_escape
    import asyncio

    # 1) CRLF / 控制字符 / 非 ASCII / 重复 traceparent 必须被严格拒绝并生成全新随机 trace_id。
    valid_tid = "4bf92f3577b34da6a3ce929d0e0e4736"
    valid_tp = f"00-{valid_tid}-00f067aa0ba902b7-01"
    for bad_tp in (
        valid_tp + "\r\nX-Injected: evil",
        valid_tp + "\r\n",
        "\r\n" + valid_tp + "\r\n",
        valid_tp + "\n",
        valid_tp + "\x00",
    ):
        tid, sid, _, out_tp = parse_or_create_traceparent(bad_tp)
        assert tid != valid_tid
        assert re.fullmatch(r"00-[0-9a-f]{32}-[0-9a-f]{16}-01", out_tp)

    # Raw ASGI 测试：非 ASCII 字节与重复 traceparent 头部均不得透传原始 trace_id。
    async def dummy_app(scope, receive, send):
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b"ok"})

    mw = RequestContext(dummy_app)
    for hdrs in (
        [(b"traceparent", valid_tp.encode("ascii") + b"\xff")],
        [(b"traceparent", valid_tp.encode("ascii")), (b"traceparent", valid_tp.encode("ascii"))],
        [(b"traceparent", (valid_tp + "\r\n").encode("ascii"))],
    ):
        sent: list[dict[str, Any]] = []
        async def _send(msg):
            sent.append(msg)
        async def _recv():
            return {"type": "http.request", "body": b""}
        asyncio.run(mw({"type": "http", "headers": hdrs}, _recv, _send))
        out_headers = dict(sent[0]["headers"])
        out_tp_val = out_headers[b"traceparent"].decode("ascii")
        assert not out_tp_val.startswith(f"00-{valid_tid}-")
        assert "\r" not in out_tp_val and "\n" not in out_tp_val

    # Prometheus 标签转义必须安全处理 \r, \n, \, " 及控制字符。
    assert _prom_escape('op"\\a\nb\rc\x01') == 'op\\"\\\\a\\nb\\rc\\x01'

    # 2) DistributedExecutionGate：异常 Redis 返回值不得泄漏本地信号量，流式跨线程交接精确释放自身租约。
    class BadReplyRedis:
        def __init__(self):
            self.enabled = True
            self.leases: dict[str, int] = {}
            self.return_garbage = False

        def eval_script(self, script: str, keys, args):
            if self.return_garbage:
                return "not-an-integer"
            if "ZADD" in script:
                now_ms, exp_ms, cap, token = int(args[0]), int(args[1]), int(args[2]), str(args[3])
                self.leases = {k: v for k, v in self.leases.items() if v > now_ms}
                if len(self.leases) >= cap:
                    return 0
                self.leases[token] = exp_ms
                return 1
            if "ZREM" in script:
                return 1 if self.leases.pop(str(args[0]), None) is not None else 0
            raise AssertionError("unexpected lua")

    bad_redis = BadReplyRedis()
    gate = DistributedExecutionGate(1, redis_cache=bad_redis, enabled=True, namespace="cs:test")
    bad_redis.return_garbage = True
    assert gate.acquire(blocking=False) is True
    assert gate.snapshot()["localFallbacks"] == 1
    gate.release()
    assert gate.snapshot()["active"] == 0
    bad_redis.return_garbage = False
    assert gate.acquire(blocking=False) is True
    assert len(bad_redis.leases) == 1
    gate.release()
    assert len(bad_redis.leases) == 0

    # 流式端点跨线程租约精确释放测试：并发占用另一条 Redis 租约时，流式请求结束绝不误删他人租约。
    app = create_app(Settings(KEY, str(tmp_path / "dist_stream.db")))
    stream_redis = BadReplyRedis()
    app.state.gate = DistributedExecutionGate(2, redis_cache=stream_redis, enabled=True, namespace="cs:test")
    assert app.state.gate.acquire(blocking=False) is True
    assert len(stream_redis.leases) == 1
    other_req_token = next(iter(stream_redis.leases))
    try:
        with TestClient(app, headers={"X-Service-Key": KEY}) as client:
            resp = client.post(
                "/v1/query/stream",
                json={"question": "推荐护眼台灯", "allowedDocumentIds": [], "offers": [], "streamText": True},
            )
        assert resp.status_code == 200
        # 流式请求释放后，自身租约已清除且先前在飞请求的 Redis 租约仍原封不动！
        assert list(stream_redis.leases.keys()) == [other_req_token]
        assert app.state.gate.snapshot()["active"] == 1
    finally:
        app.state.gate.release()
        assert len(stream_redis.leases) == 0
        assert app.state.gate.snapshot()["active"] == 0
