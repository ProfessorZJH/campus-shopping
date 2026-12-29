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
from app.main import create_app
from app.observability import (
    ExecutionGate,
    diagnostics,
    parse_or_create_traceparent,
    record_latency,
    render_prometheus_metrics,
)
from app.ranking import mmr_category_rerank, reciprocal_rank_fusion
from app.hybrid_retriever import (
    CrossEncoderReranker,
    LocalCrossFeatureReranker,
    RerankCandidate,
)
from app.retrieval import INTERNAL_SNIPPET, INTERNAL_TITLE, KnowledgeStore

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

    monkeypatch.setattr("app.hybrid_retriever.httpx.Client", FakeClient)
    monkeypatch.setattr("app.hybrid_retriever.bounded_json", fake_bounded_json)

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

    monkeypatch.setattr("app.hybrid_retriever.bounded_json", failing_bounded_json)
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


def test_in_process_execution_gate_enforces_capacity_and_safe_release():
    gate = ExecutionGate(2)
    assert gate.acquire(blocking=False) is True
    assert gate.acquire(blocking=False) is True
    assert gate.acquire(blocking=False) is False
    assert gate.snapshot() == {"capacity": 2, "active": 2, "queued": 0, "rejected": 1}

    gate.release()
    assert gate.snapshot()["active"] == 1
    assert gate.acquire(blocking=False) is True
    gate.release()
    gate.release()
    gate.release()  # 重复释放安全 no-op
    assert gate.snapshot()["active"] == 0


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


def test_reranker_circuit_breaker_trips_on_malformed_json(monkeypatch):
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

    monkeypatch.setattr("app.hybrid_retriever.httpx.Client", FakeClient)
    monkeypatch.setattr("app.hybrid_retriever.bounded_json", malformed_bounded_json)
    cand = RerankCandidate(item_id="p1", title="燕麦奶", spec_key="无糖", external_allowed=True)
    for _ in range(3):
        assert reranker.rerank("燕麦奶", [cand])[0].source == "LOCAL_FALLBACK"
    assert calls == 3
    assert reranker.circuit_open is True
    assert reranker.rerank("燕麦奶", [cand])[0].source == "LOCAL_FALLBACK"
    assert calls == 3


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

    # 2) 流式端点跨线程结束时仅释放自身本地信号量，不影响并发在飞占用的另一条许可。
    app = create_app(Settings(KEY, str(tmp_path / "local_stream.db"), max_concurrent_requests=2))
    assert app.state.gate.acquire(blocking=False) is True
    try:
        with TestClient(app, headers={"X-Service-Key": KEY}) as client:
            resp = client.post(
                "/v1/query/stream",
                json={"question": "推荐护眼台灯", "allowedDocumentIds": [], "offers": [], "streamText": True},
            )
        assert resp.status_code == 200
        assert app.state.gate.snapshot()["active"] == 1
    finally:
        app.state.gate.release()
        assert app.state.gate.snapshot()["active"] == 0
