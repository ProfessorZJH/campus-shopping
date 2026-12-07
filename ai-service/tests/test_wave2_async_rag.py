"""Wave 2 Track B 回归与安全不变量测试：
1. 授权安全且代际失效的检索结果缓存（LRU + TTL + 深拷贝 + 零跨租户/跨外发泄漏 + Prometheus 指标）
2. 混合检索多文档覆盖阻尼（防止单篇 5 分片长文档挤占全部 Top-6，兼顾深层分片召回）
3. 非阻塞异步 SSE 流式推送（asyncio.Queue 零轮询抖动、背压保序、客户端断开立即取消与 gate 归零）
4. 分阶段耗时遥测（retrievalMs / rerankMs / llmMs / totalMs 直方图与内部 trace，外部 HTTP 契约零漂移）
5. PDF 提取结构化诊断元数据（pageCount / charCount）、空白规范化与严格安全边界
"""
from __future__ import annotations

import asyncio
import base64
import io
import json
from pathlib import Path
import subprocess
import sys
import threading
import time
from typing import Any

from fastapi.testclient import TestClient
import httpx
from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject
import pytest

from app.config import Settings
from app.engine import answer
import app.main as main
from app.observability import (
    diagnostics,
    last_stage_timings,
    recent_stage_traces,
    render_prometheus_metrics,
    retrieval_cache_stats,
    stage_timings_snapshot,
)
from app.pdf_extract import (
    MAX_EXTRACTED_CHARS,
    MAX_PDF_BYTES,
    extract_pdf_bytes,
    normalize_extracted_text,
)
from app.retrieval import INTERNAL_SNIPPET, INTERNAL_TITLE, KnowledgeStore, _apply_doc_diversity_damping
from app.retrieval_cache import RetrievalCache, hash_doc_ids, normalize_query
from evaluation.streaming import _LiveASGITransport

KEY = "wave2-async-rag-test-key-at-least-24"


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
    acc = ""
    for name, payload in rows:
        if name == "delta":
            if payload.get("reset"):
                acc = payload["text"]
            else:
                acc += payload["text"]
    return acc


def _build_text_pdf(page_texts: list[str], *, encrypt_password: str | None = None) -> bytes:
    """使用 pypdf 构造合法文本 PDF（内置 Type1 Helvetica 字体，不依赖外部工具）。"""
    writer = PdfWriter()
    for text in page_texts:
        page = writer.add_blank_page(width=612, height=792)
        font = DictionaryObject(
            {
                NameObject("/Type"): NameObject("/Font"),
                NameObject("/Subtype"): NameObject("/Type1"),
                NameObject("/BaseFont"): NameObject("/Helvetica"),
            }
        )
        font_ref = writer._add_object(font)
        page[NameObject("/Resources")] = DictionaryObject(
            {NameObject("/Font"): DictionaryObject({NameObject("/F1"): font_ref})}
        )
        escaped = text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
        stream = DecodedStreamObject()
        stream.set_data(f"BT /F1 12 Tf 72 720 Td ({escaped}) Tj ET".encode("latin-1"))
        stream_ref = writer._add_object(stream)
        page[NameObject("/Contents")] = stream_ref
    if encrypt_password:
        writer.encrypt(encrypt_password)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


# ---------------------------------------------------------------------------
# 1. Authorization-Safe, Epoch-Invalidated Retrieval Cache
# ---------------------------------------------------------------------------


def test_retrieval_cache_lru_ttl_deep_copy_epoch_guard_and_hash_injectivity():
    now = [100.0]
    cache = RetrievalCache(max_entries=2, ttl_seconds=60.0, clock=lambda: now[0])

    # 文档集合哈希必须是无碰撞规范编码，不能受逗号分隔歧义影响。
    assert hash_doc_ids(["a,b", "c"]) != hash_doc_ids(["a", "b,c"])
    assert hash_doc_ids(["b", "a", "a"]) == hash_doc_ids(["a", "b"])
    assert normalize_query("  自提柜\t几点 \n 开放  ") == "自提柜 几点 开放"

    k1 = cache.make_key(
        mutation_epoch=0,
        query="q1",
        allowed_doc_ids=["d1"],
        egress_doc_ids=["d1"],
        top_k=6,
        strategy="hybrid",
        vector_mode="LOCAL_CHAR_NGRAM_DEMO",
        model_tag="local-char-ngram-v1",
    )
    k2 = cache.make_key(
        mutation_epoch=0,
        query="q2",
        allowed_doc_ids=["d1"],
        egress_doc_ids=["d1"],
        top_k=6,
        strategy="hybrid",
        vector_mode="LOCAL_CHAR_NGRAM_DEMO",
        model_tag="local-char-ngram-v1",
    )
    k3 = cache.make_key(
        mutation_epoch=0,
        query="q3",
        allowed_doc_ids=["d1"],
        egress_doc_ids=["d1"],
        top_k=6,
        strategy="hybrid",
        vector_mode="LOCAL_CHAR_NGRAM_DEMO",
        model_tag="local-char-ngram-v1",
    )

    payload1 = [{"documentId": "d1", "snippet": "原文片段1", "score": 0.9}]
    assert cache.put(k1, payload1, "LOCAL_CHAR_NGRAM_DEMO") is True
    # 写入后修改调用方入参不得污染缓存。
    payload1[0]["snippet"] = "MUTATED_AFTER_PUT"

    got1 = cache.get(k1)
    assert got1 is not None
    assert got1[0][0]["snippet"] == "原文片段1"
    # 读取后修改返回值不得污染缓存。
    got1[0][0]["snippet"] = "MUTATED_AFTER_GET"
    got1_again = cache.get(k1)
    assert got1_again is not None
    assert got1_again[0][0]["snippet"] == "原文片段1"

    # LRU 驱逐：k2 写入后访问 k1，使 k2 成为最久未使用项，写入 k3 应淘汰 k2 保留 k1。
    assert cache.put(k2, [{"documentId": "d1", "snippet": "2"}], "LOCAL_CHAR_NGRAM_DEMO") is True
    assert cache.get(k1) is not None
    assert cache.put(k3, [{"documentId": "d1", "snippet": "3"}], "LOCAL_CHAR_NGRAM_DEMO") is True
    assert cache.get(k1) is not None
    assert cache.get(k2) is None
    assert cache.get(k3) is not None

    # TTL 过期验证。
    now[0] += 60.1
    assert cache.get(k1) is None

    # 代际失效与过期代际写入拒绝。
    new_epoch = cache.invalidate("d1")
    assert new_epoch == 1
    assert cache.put(k1, [{"documentId": "d1"}], "LOCAL_CHAR_NGRAM_DEMO") is False


def test_retrieval_cache_zero_cross_tenant_and_cross_egress_leakage(tmp_path):
    store = KnowledgeStore(Settings(KEY, str(tmp_path / "acl_cache.db")))
    try:
        store.index("docA", "公开自提说明", "北门自提柜每天八点至二十二点开放取货。", version=1, external_allowed=True)
        store.index("docB", "商户内部底价", "机密暗号ALPHA9988：自提柜内部维护密钥。", version=1, external_allowed=False)

        before_stats = retrieval_cache_stats()

        # 租户1：允许访问 docA + docB 且允许两者外发。
        r_both, mode_both = store.search(
            "自提柜开放与维护",
            ["docA", "docB"],
            external_document_ids=["docA", "docB"],
        )
        assert mode_both == "LOCAL_CHAR_NGRAM_DEMO"
        assert {c["documentId"] for c in r_both} == {"docA", "docB"}
        assert any("ALPHA9988" in c["snippet"] for c in r_both)

        # 租户2：仅允许访问 docA，绝不能命中租户1的缓存拿到 docB！
        r_only_a, _ = store.search(
            "自提柜开放与维护",
            ["docA"],
            external_document_ids=["docA"],
        )
        assert [c["documentId"] for c in r_only_a] == ["docA"]
        assert "ALPHA9988" not in json.dumps(r_only_a, ensure_ascii=False)

        # 调用方3：允许 docA + docB 但无外发许可（external_document_ids=[]），绝不能拿到任何原文！
        r_no_egress, _ = store.search(
            "自提柜开放与维护",
            ["docA", "docB"],
            external_document_ids=[],
        )
        assert r_no_egress
        assert all(c["title"] == INTERNAL_TITLE and c["snippet"] == INTERNAL_SNIPPET for c in r_no_egress)
        assert "ALPHA9988" not in json.dumps(r_no_egress, ensure_ascii=False)
        assert "北门自提柜" not in json.dumps(r_no_egress, ensure_ascii=False)

        # 调用方4：仅允许 docA 外发，docB 必须脱敏。
        r_partial_egress, _ = store.search(
            "自提柜开放与维护",
            ["docA", "docB"],
            external_document_ids=["docA"],
        )
        by_doc = {c["documentId"]: c for c in r_partial_egress}
        assert "北门自提柜" in by_doc["docA"]["snippet"]
        assert by_doc["docB"]["title"] == INTERNAL_TITLE
        assert by_doc["docB"]["snippet"] == INTERNAL_SNIPPET

        # 再次重复调用方4查询（不同 allowed 顺序与额外空白）-> 稳定命中缓存且深拷贝安全。
        r_partial_hit, _ = store.search(
            "  自提柜开放与维护  ",
            ["docB", "docA"],
            external_document_ids=["docA"],
        )
        assert r_partial_hit == r_partial_egress
        r_partial_hit[0]["snippet"] = "LOCAL_MUTATION"
        r_partial_hit2, _ = store.search(
            "自提柜开放与维护",
            ["docA", "docB"],
            external_document_ids=["docA"],
        )
        assert r_partial_hit2 == r_partial_egress

        after_stats = retrieval_cache_stats()
        assert after_stats["hits"] >= before_stats["hits"] + 2
        assert after_stats["misses"] >= before_stats["misses"] + 4

        prom = render_prometheus_metrics()
        assert "campus_ai_retrieval_cache_hits_total" in prom
        assert "campus_ai_retrieval_cache_misses_total" in prom
    finally:
        store.close()


def test_retrieval_cache_hit_fast_path_epoch_invalidation_and_trace_seam(tmp_path, monkeypatch):
    store = KnowledgeStore(Settings(KEY, str(tmp_path / "epoch_cache.db")))
    try:
        store.index("d1", "校园退款指南", "未核销自提订单支持全额模拟退款，即时退回。", version=1, external_allowed=True)
        epoch0 = store._retrieval_cache.mutation_epoch

        # 首次查询未命中缓存，二次查询直接命中缓存且不再触发底层分片特征计算。
        first, _ = store.search("未核销退款", ["d1"], external_document_ids=["d1"])
        assert first and first[0]["documentId"] == "d1"

        feature_calls = {"n": 0}
        orig_features = store._chunk_features

        def counted_features(*args, **kwargs):
            feature_calls["n"] += 1
            return orig_features(*args, **kwargs)

        monkeypatch.setattr(store, "_chunk_features", counted_features)

        t0 = time.perf_counter()
        second, _ = store.search("未核销退款", ["d1"], external_document_ids=["d1"])
        hit_ms = (time.perf_counter() - t0) * 1000.0
        assert second == first
        assert feature_calls["n"] == 0
        assert hit_ms < 50.0

        # 带 _trace 的评测查询必须跳过缓存并完整填充 trace 字段。
        trace: dict[str, Any] = {}
        traced, _ = store.search("未核销退款", ["d1"], _trace=trace, external_document_ids=["d1"])
        assert traced == first
        assert feature_calls["n"] > 0
        assert trace["selected"] == [c["chunkId"] for c in first]
        assert "authorized" in trace and "sparse" in trace and "scores" in trace

        # index() 立即递增 epoch 并清空缓存。
        store.index("d2", "校园加急退款补充", "未核销订单退款审核后秒级模拟原路退回。", version=1, external_allowed=True)
        epoch1 = store._retrieval_cache.mutation_epoch
        assert epoch1 > epoch0
        after_index, _ = store.search("未核销退款", ["d1", "d2"], external_document_ids=["d1", "d2"])
        assert {c["documentId"] for c in after_index} == {"d1", "d2"}

        # delete() 立即递增 epoch 并清空缓存。
        store.delete("d2")
        epoch2 = store._retrieval_cache.mutation_epoch
        assert epoch2 > epoch1
        after_delete, _ = store.search("未核销退款", ["d1", "d2"], external_document_ids=["d1", "d2"])
        assert [c["documentId"] for c in after_delete] == ["d1"]
    finally:
        store.close()


def test_retrieval_cache_does_not_pin_bm25_degraded_responses(tmp_path, monkeypatch):
    settings = Settings(
        KEY,
        str(tmp_path / "degraded_cache.db"),
        embedding_url="https://embed.example.test/v1",
        embedding_key="fake-embed-key",
        embedding_model="embed-v1",
    )
    store = KnowledgeStore(settings)
    try:
        fail_embed = {"down": False}

        def fake_embed(texts, **kwargs):
            if fail_embed["down"]:
                raise httpx.ConnectError("simulated outage")
            return [[1.0, 0.0] for _ in texts]

        monkeypatch.setattr(store.provider, "embed", fake_embed)
        store.index("d-pub", "自提说明", "北门自提柜 8 点开放。", version=1, external_allowed=True)

        # 远端嵌入故障 -> 降级为 BM25_DEGRADED，绝不缓存该降级结果。
        fail_embed["down"] = True
        c_deg, m_deg = store.search("自提柜开放", ["d-pub"], external_document_ids=["d-pub"])
        assert m_deg == "BM25_DEGRADED"
        assert c_deg and c_deg[0]["documentId"] == "d-pub"

        # 远端恢复后立即重新拿到 REMOTE_EMBEDDING，不被旧降级结果粘住。
        fail_embed["down"] = False
        c_ok, m_ok = store.search("自提柜开放", ["d-pub"], external_document_ids=["d-pub"])
        assert m_ok == "REMOTE_EMBEDDING"
        assert c_ok and c_ok[0]["documentId"] == "d-pub"
    finally:
        store.close()


# ---------------------------------------------------------------------------
# 2. Multi-Document Coverage Diversity in Hybrid Search
# ---------------------------------------------------------------------------


def test_multi_doc_diversity_retains_two_distinct_relevant_docs_against_five_chunk_doc(tmp_path):
    store = KnowledgeStore(Settings(KEY, str(tmp_path / "diversity.db")))
    try:
        # 构造一篇含 6 个高度相关分片的长平台总则，以及一篇独立门店具体细则。
        chunk_body = (
            "校园平台售后退货退款总则说明：支持未核销自提订单申请退款与售后凭证核验，"
            "并在校园交易平台订单详情页跟踪退款售后处理进度与服务标准。"
        )
        long_platform_doc = "\n".join(
            f"第{idx}节 {chunk_body} " + ("校园售后退货退款保障条款细则核验说明。" * 24)
            for idx in range(1, 8)
        )
        store_specific_doc = (
            "门店售后退货补充细则：生鲜冷饮类商品需在自提核销现场当面查验，"
            "如有破损可在东区服务台凭凭证即时登记退款售后。"
        )
        n_chunks = store.index("doc-platform", "平台售后退货退款总则", long_platform_doc, version=1, external_allowed=True)
        assert n_chunks >= 5
        store.index("doc-store", "门店售后退货补充", store_specific_doc, version=1, external_allowed=True)

        # 对照：纯 sparse 不做多文档阻尼时，单篇长文档可能占满全部前 6 槽位；
        # 混合检索启用多文档覆盖阻尼后，2 篇独立相关文档均必须进入 Top-6。
        hits, mode = store.search(
            "校园平台售后退货退款总则与自提核销细则说明",
            ["doc-platform", "doc-store"],
            top_k=6,
            _strategy="hybrid",
            external_document_ids=["doc-platform", "doc-store"],
        )
        assert mode == "LOCAL_CHAR_NGRAM_DEMO"
        assert len(hits) == 6
        doc_ids = [h["documentId"] for h in hits]
        assert "doc-platform" in doc_ids
        assert "doc-store" in doc_ids
        assert doc_ids.index("doc-store") < 6

        # 单文档深层分片（ordinal>=1）场景：前 2 个分片保留全额得分，不损害深层精确规则召回。
        intro = "校园综合生活服务导览与门店常规开放信息总览，涵盖文具饮品日用品供应。" * 24
        deep_clause = "极端暴雪橙色预警时，南区自提柜保留时限统一延长至72小时，无需重新预约。"
        store.index("doc-deep", "校园自提服务手册", intro + deep_clause, version=1, external_allowed=True)
        deep_hits, _ = store.search(
            "暴雪橙色预警南区自提柜保留多久",
            ["doc-deep", "doc-platform"],
            top_k=4,
            _strategy="hybrid",
            external_document_ids=["doc-deep", "doc-platform"],
        )
        assert deep_hits[0]["documentId"] == "doc-deep"
        assert deep_hits[0]["ordinal"] >= 1
        assert "72小时" in deep_hits[0]["snippet"]
    finally:
        store.close()


# ---------------------------------------------------------------------------
# 3. Non-Blocking Async SSE Streaming & Stage Timing Telemetry
# ---------------------------------------------------------------------------


def test_async_sse_stream_zero_jitter_ordering_and_backpressure(tmp_path, monkeypatch):
    app = main.create_app(Settings(KEY, str(tmp_path / "async_sse.db")))
    app.state.store.index("d-pub", "自提说明", "北门自提柜每天 8:00-22:00 开放。", version=1, external_allowed=True)
    offers = [
        {
            "skuId": "sku-tea",
            "merchantId": "m1",
            "title": "无糖乌龙茶",
            "specKey": "500ml",
            "description": "校园冷柜无糖茶饮",
            "priceCent": 450,
            "available": 10,
        }
    ]

    # 1) 验证标准顺序：started -> proposal_preview -> delta... -> completed 且零 250ms 轮询抖动。
    async def _run_live_timing() -> tuple[list[tuple[str, dict[str, Any]]], float]:
        transport = _LiveASGITransport(app)
        event_times: list[tuple[str, float]] = []
        parsed: list[tuple[str, dict[str, Any]]] = []
        buf = ""
        async with httpx.AsyncClient(transport=transport, base_url="http://ai.local") as client:
            t_req = time.perf_counter()
            async with client.stream(
                "POST",
                "/v1/query/stream",
                headers={"X-Service-Key": KEY},
                json={
                    "question": "想买无糖乌龙茶，顺便问自提柜几点开放",
                    "allowedDocumentIds": ["d-pub"],
                    "externalDocumentIds": ["d-pub"],
                    "offers": offers,
                    "streamText": True,
                },
            ) as resp:
                assert resp.status_code == 200
                async for chunk in resp.aiter_text():
                    buf += chunk
                    while "\n\n" in buf:
                        block, buf = buf.split("\n\n", 1)
                        lines = block.splitlines()
                        if not lines:
                            continue
                        ev_name = next(line[7:] for line in lines if line.startswith("event: "))
                        ev_data = json.loads(next(line[6:] for line in lines if line.startswith("data: ")))
                        event_times.append((ev_name, (time.perf_counter() - t_req) * 1000.0))
                        parsed.append((ev_name, ev_data))
        return parsed, event_times[-1][1]

    rows, total_elapsed_ms = asyncio.run(_run_live_timing())
    names = [n for n, _ in rows]
    assert names[0] == "started"
    assert names[1] == "proposal_preview"
    assert "delta" in names
    assert names[-1] == "completed"
    assert names.index("proposal_preview") < names.index("delta")
    assert _apply_sse_deltas(rows) == rows[-1][1]["answer"]
    # 无 250ms 轮询等待：本地端到端流式响应应迅速完成。
    assert total_elapsed_ms < 220.0
    assert app.state.gate.snapshot()["active"] == 0

    # 2) 验证背压（>40 个 delta 帧超出 max_buffered=32）仍保持零丢帧、严格保序与 gate 归零。
    long_answer = "校园导购安全校验回答段落。" * 60  # ~720 字 -> 45 个 delta 块

    def burst_delta_answer(*args, **kwargs):
        preview_cb = kwargs.get("_stream_preview")
        delta_cb = kwargs.get("_stream_delta")
        if preview_cb:
            assert preview_cb({"recommendations": [], "citations": [], "retrievalMode": "LOCAL_CHAR_NGRAM_DEMO"}) is False
        if delta_cb:
            for i in range(0, len(long_answer), 16):
                assert delta_cb(long_answer[i : i + 16], False) is False
        return {
            "answer": long_answer,
            "mode": "LOCAL_RETRIEVAL_DEMO",
            "retrievalMode": "LOCAL_CHAR_NGRAM_DEMO",
            "rewrittenQuery": "测试",
            "warning": "",
            "citations": [],
            "recommendations": [],
            "latencyMs": 1,
        }

    monkeypatch.setattr(main, "answer", burst_delta_answer)
    with TestClient(app, headers={"X-Service-Key": KEY}) as client:
        resp_bp = client.post(
            "/v1/query/stream",
            json={"question": "测试背压", "allowedDocumentIds": [], "offers": [], "streamText": True},
        )
    assert resp_bp.status_code == 200
    rows_bp = _parse_sse(resp_bp.text)
    delta_count = sum(1 for n, _ in rows_bp if n == "delta")
    assert delta_count >= 40
    assert [rows_bp[0][0], rows_bp[1][0], rows_bp[-1][0]] == ["started", "proposal_preview", "completed"]
    assert _apply_sse_deltas(rows_bp) == long_answer
    assert app.state.gate.snapshot()["active"] == 0


def test_async_sse_client_disconnect_cancels_worker_and_restores_gate(tmp_path, monkeypatch):
    settings = Settings(
        KEY,
        str(tmp_path / "cancel_sse.db"),
        llm_url="http://localhost:9999",
        llm_key="fake-llm-key",
        llm_model="test-model",
    )
    app = main.create_app(settings)
    worker_cancelled = threading.Event()
    worker_exited = threading.Event()

    def slow_cancellable_answer(*args, **kwargs):
        delta_cb = kwargs.get("_stream_delta")
        preview_cb = kwargs.get("_stream_preview")
        try:
            if preview_cb and preview_cb({"recommendations": [], "citations": [], "retrievalMode": "LOCAL_CHAR_NGRAM_DEMO"}):
                raise main.StreamCancelled()
            for idx in range(200):
                if delta_cb and delta_cb(f"块{idx}-", False):
                    raise main.StreamCancelled()
                time.sleep(0.015)
            return {"answer": "done", "mode": "LLM"}
        except main.StreamCancelled:
            worker_cancelled.set()
            raise
        finally:
            worker_exited.set()

    monkeypatch.setattr(main, "answer", slow_cancellable_answer)

    async def _disconnect_mid_stream() -> float:
        transport = _LiveASGITransport(app)
        async with httpx.AsyncClient(transport=transport, base_url="http://ai.local") as client:
            async with client.stream(
                "POST",
                "/v1/query/stream",
                headers={"X-Service-Key": KEY},
                json={"question": "慢速流式中断测试", "allowedDocumentIds": [], "offers": [], "streamText": True},
            ) as resp:
                assert resp.status_code == 200
                received = ""
                async for chunk in resp.aiter_text():
                    received += chunk
                    if "event: delta" in received:
                        t_close = time.perf_counter()
                        await resp.aclose()
                        return t_close
        raise AssertionError("expected at least one delta before disconnect")

    t_closed = asyncio.run(_disconnect_mid_stream())
    assert worker_exited.wait(timeout=1.5), "worker thread did not terminate promptly on client disconnect"
    cancel_latency_ms = (time.perf_counter() - t_closed) * 1000.0
    assert worker_cancelled.is_set()
    assert cancel_latency_ms < 500.0
    # 必须归还执行门控许可，不得泄漏 active 计数。
    assert app.state.gate.snapshot()["active"] == 0


def test_stage_timing_telemetry_in_trace_diagnostics_and_prometheus_metrics(tmp_path, monkeypatch):
    settings = Settings(
        KEY,
        str(tmp_path / "stage_telemetry.db"),
        llm_url="http://localhost:9999",
        llm_key="fake-llm-key",
        llm_model="test-model",
    )
    app = main.create_app(settings)
    app.state.store.index("d-guide", "自提说明", "西门自提点全天开放。", version=1, external_allowed=True)
    offers = [
        {
            "skuId": "sku-pen",
            "merchantId": "m1",
            "title": "黑色中性笔",
            "specKey": "0.5mm 10支装",
            "description": "速干签字笔",
            "priceCent": 1200,
            "available": 20,
        }
    ]
    monkeypatch.setattr(
        app.state.store.provider,
        "complete",
        lambda system, payload: {
            "answer": "推荐这款黑色中性笔，书写顺滑适合日常记录。",
            "recommendations": [{"skuId": "sku-pen", "reason": "速干顺滑"}],
        },
    )

    before_snap = stage_timings_snapshot()
    trace: dict[str, Any] = {}
    timings: dict[str, Any] = {}
    res = answer(
        app.state.store,
        "预算20元推荐黑色中性笔",
        ["d-guide"],
        offers,
        [],
        _trace=trace,
        _timings=timings,
        external_document_ids=["d-guide"],
    )
    # 外部返回结构保持 100% 向后兼容（不新增未契约化的顶层字段），且评测 _trace 保持完全确定性（不含墙钟耗时）。
    expected_keys = {
        "answer",
        "mode",
        "retrievalMode",
        "rewrittenQuery",
        "warning",
        "citations",
        "recommendations",
        "latencyMs",
    }
    assert set(res.keys()) == expected_keys
    assert "stageTimings" not in trace
    for field in ("retrievalMs", "rerankMs", "llmMs", "totalMs"):
        assert field in timings
        assert isinstance(timings[field], (int, float))
        assert timings[field] >= 0.0
    assert timings["totalMs"] >= timings["retrievalMs"]
    assert last_stage_timings() == timings
    traces = recent_stage_traces()
    assert traces and all(k in traces[-1] for k in ("requestId", "traceId", "spanId", "retrievalMs", "rerankMs", "llmMs", "totalMs"))

    # 校验早退路径同样记录阶段耗时与内部调试轨迹。
    early_timings: dict[str, Any] = {}
    early_res = answer(app.state.store, "预算大概几十块买笔", ["d-guide"], offers, [], _timings=early_timings)
    assert set(early_res.keys()) == expected_keys
    assert set(early_timings.keys()) == {"retrievalMs", "rerankMs", "llmMs", "totalMs"}
    assert last_stage_timings() == early_timings

    after_snap = stage_timings_snapshot()
    for stage in ("retrievalMs", "rerankMs", "llmMs", "totalMs"):
        assert after_snap[stage]["count"] >= before_snap[stage]["count"] + 2

    with TestClient(app, headers={"X-Service-Key": KEY}) as client:
        diag = client.get("/v1/diagnostics").json()
        for stage in ("retrievalMs", "rerankMs", "llmMs", "totalMs"):
            assert f"stage.{stage}.p50_ms" in diag
            assert f"stage.{stage}.p95_ms" in diag
        metrics_resp = client.get("/metrics")
        assert metrics_resp.status_code == 200
        body = metrics_resp.text
        assert "campus_ai_stage_duration_ms_bucket" in body
        assert 'campus_ai_stage_duration_ms_count{stage="retrievalMs"}' in body
        assert 'campus_ai_stage_duration_ms_count{stage="rerankMs"}' in body
        assert 'campus_ai_stage_duration_ms_count{stage="llmMs"}' in body
        assert 'campus_ai_stage_duration_ms_count{stage="totalMs"}' in body
        assert "campus_ai_retrieval_cache_hits_total" in body
        assert "campus_ai_retrieval_cache_misses_total" in body


# ---------------------------------------------------------------------------
# 4. PDF Extraction Diagnostics & Boundary Hardening
# ---------------------------------------------------------------------------


def test_pdf_extract_metadata_whitespace_normalization_and_http_compat(tmp_path):
    # 1) 空白与控制字符规整单元测试。
    dirty = "\ufeff  First\t\tLine\u00a0\u3000Here \x00\x07\r\n\r\n\r\n\r\n  Second\u200bParagraph   \r"
    assert normalize_extracted_text(dirty) == "First Line Here\n\nSecondParagraph"

    # 2) 多页合法文本 PDF：同时验证模块直调与独立子进程 CLI 协议。
    pdf_bytes = _build_text_pdf(
        [
            "Campus   Policy   Page   One",
            "Store   Pickup   Rules   Page   Two",
        ]
    )
    direct = extract_pdf_bytes(pdf_bytes)
    assert direct["pageCount"] == 2
    assert direct["charCount"] == len(direct["text"])
    assert direct["text"] == "Campus Policy Page One\nStore Pickup Rules Page Two"

    script_path = Path(__file__).resolve().parents[1] / "app" / "pdf_extract.py"
    proc = subprocess.run(
        [sys.executable, str(script_path)],
        input=pdf_bytes,
        capture_output=True,
        timeout=8,
        check=False,
    )
    assert proc.returncode == 0
    cli_data = json.loads(proc.stdout.decode("utf-8"))
    assert cli_data == direct

    # 3) HTTP /v1/extract 保持完全向后兼容，正确返回 {'text': ...}。
    app = main.create_app(Settings(KEY, str(tmp_path / "pdf_http.db")))
    with TestClient(app, headers={"X-Service-Key": KEY}) as client:
        r = client.post(
            "/v1/extract",
            json={"filename": "rules.pdf", "base64": base64.b64encode(pdf_bytes).decode("ascii")},
        )
    assert r.status_code == 200
    assert r.json() == {"text": direct["text"]}


def test_pdf_extract_enforces_strict_security_and_size_boundaries():
    script_path = Path(__file__).resolve().parents[1] / "app" / "pdf_extract.py"

    # 1) 空输入与超过 2MB 上限。
    with pytest.raises(ValueError):
        extract_pdf_bytes(b"")
    with pytest.raises(ValueError):
        extract_pdf_bytes(b"%PDF-1.4\n" + b"0" * MAX_PDF_BYTES)

    # 2) 加密 PDF 必须拒绝。
    encrypted_pdf = _build_text_pdf(["Secret Page"], encrypt_password="pw123")
    with pytest.raises(ValueError):
        extract_pdf_bytes(encrypted_pdf)

    # 3) 超过 50 页的 PDF 必须拒绝。
    too_many_pages_pdf = _build_text_pdf([f"Page {i}" for i in range(51)])
    with pytest.raises(ValueError):
        extract_pdf_bytes(too_many_pages_pdf)

    # 4) 空白扫描件（无可提取文本，禁止 OCR）必须拒绝。
    blank_writer = PdfWriter()
    blank_writer.add_blank_page(width=200, height=200)
    blank_buf = io.BytesIO()
    blank_writer.write(blank_buf)
    with pytest.raises(ValueError):
        extract_pdf_bytes(blank_buf.getvalue())

    # 5) 超过 100,000 提取字符必须拒绝。
    oversized_pages = ["A" * 5000 for _ in range(21)]  # 105,000 chars across 21 pages (<50 pages, <2MB)
    oversized_text_pdf = _build_text_pdf(oversized_pages)
    assert len(oversized_text_pdf) < MAX_PDF_BYTES
    assert sum(len(p) for p in oversized_pages) > MAX_EXTRACTED_CHARS
    with pytest.raises(ValueError):
        extract_pdf_bytes(oversized_text_pdf)

    # 6) 独立子进程拒绝畸形/越界输入时返回非零状态码与脱敏错误 JSON。
    for bad_input in (b"not-a-pdf-at-all", encrypted_pdf, too_many_pages_pdf, oversized_text_pdf):
        proc = subprocess.run(
            [sys.executable, str(script_path)],
            input=bad_input,
            capture_output=True,
            timeout=8,
            check=False,
        )
        assert proc.returncode == 1
        err_json = json.loads(proc.stdout.decode("utf-8"))
        assert "error" in err_json and "text" not in err_json


# ---------------------------------------------------------------------------
# 5. Concurrency, Diversity Unit & Error-Path Gate Invariants
# ---------------------------------------------------------------------------


def test_retrieval_cache_thread_safety_under_concurrent_search_and_mutation(tmp_path):
    store = KnowledgeStore(Settings(KEY, str(tmp_path / "concurrent_cache.db")))
    try:
        store.index("base-doc", "校园配送说明", "校园东区和西区自提柜每天正常开放取货。", version=1, external_allowed=True)
        errors: list[BaseException] = []
        stop_readers = threading.Event()

        def reader(tid: int) -> None:
            try:
                while not stop_readers.is_set():
                    res, _ = store.search(
                        "自提柜开放取货",
                        ["base-doc", "temp-doc"],
                        external_document_ids=["base-doc", "temp-doc"],
                    )
                    # 校验返回副本隔离性，就地改写不得影响并发线程。
                    if res:
                        res[0]["snippet"] = f"mutated-{tid}"
            except BaseException as exc:
                errors.append(exc)

        threads = [threading.Thread(target=reader, args=(i,), daemon=True) for i in range(4)]
        for t in threads:
            t.start()

        epoch_start = store._retrieval_cache.mutation_epoch
        for cycle in range(5):
            store.index(
                "temp-doc",
                f"临时自提公告{cycle}",
                "东区自提柜临时加开夜间取货窗口。",
                version=cycle + 1,
                external_allowed=True,
            )
            store.delete("temp-doc")

        stop_readers.set()
        for t in threads:
            t.join(timeout=3.0)
            assert not t.is_alive()

        assert not errors
        assert store._retrieval_cache.mutation_epoch >= epoch_start + 10
        final_hits, _ = store.search(
            "自提柜开放取货",
            ["base-doc", "temp-doc"],
            external_document_ids=["base-doc", "temp-doc"],
        )
        assert final_hits
        assert all(c["documentId"] == "base-doc" for c in final_hits)
        assert all("mutated-" not in c["snippet"] for c in final_hits)
    finally:
        store.close()


def test_doc_diversity_damping_preserves_top2_and_promotes_distinct_doc_over_tail(tmp_path):
    rows = [
        {"id": f"docA:{i}", "doc_id": "docA"} for i in range(5)
    ] + [{"id": "docB:0", "doc_id": "docB"}]
    raw_scores = {0: 0.055, 1: 0.053, 2: 0.051, 3: 0.049, 4: 0.047, 5: 0.044}
    damped = _apply_doc_diversity_damping(raw_scores, rows)

    # 同文档第 1、2 片保留 100% 原始分数。
    assert damped[0] == pytest.approx(0.055)
    assert damped[1] == pytest.approx(0.053)
    # 第 3+ 片逐片递减阻尼，使强相关独立文档 docB 超越 docA 的尾部冗余分片。
    assert damped[2] < raw_scores[2]
    assert damped[3] < damped[2]
    assert damped[4] < damped[3]
    assert damped[5] == pytest.approx(0.044)
    assert damped[5] > damped[3]
    assert damped[5] > damped[4]

    # sparse 与 dense 评测接缝策略不受混合多文档阻尼影响。
    store = KnowledgeStore(Settings(KEY, str(tmp_path / "pure_strategies.db")))
    try:
        store.index("d1", "退款总则", "未核销订单退款申请说明与流程。", version=1, external_allowed=True)
        tr_s: dict[str, Any] = {}
        store.search("退款流程", ["d1"], _strategy="sparse", _trace=tr_s, external_document_ids=["d1"])
        assert tr_s["strategy"] == "sparse"
        assert tr_s["dense"] == []
    finally:
        store.close()


def test_async_sse_stream_worker_error_and_predisconnect_always_release_gate(tmp_path, monkeypatch):
    app = main.create_app(Settings(KEY, str(tmp_path / "err_sse.db")))

    # Case A: worker 抛出未预期异常 -> 输出脱敏 failed 事件且 gate 立即归零。
    def exploding_answer(*args, **kwargs):
        raise RuntimeError("secret-internal-stack-token-999")

    monkeypatch.setattr(main, "answer", exploding_answer)
    with TestClient(app, headers={"X-Service-Key": KEY}) as client:
        resp = client.post(
            "/v1/query/stream",
            json={"question": "触发异常", "allowedDocumentIds": [], "offers": [], "streamText": True},
        )
    assert resp.status_code == 200
    rows = _parse_sse(resp.text)
    assert [n for n, _ in rows] == ["started", "failed"]
    assert rows[-1][1] == {"errorCode": "AI_UNAVAILABLE"}
    assert "secret-internal-stack-token-999" not in resp.text
    assert app.state.gate.snapshot()["active"] == 0

    # Case B: 客户端在流启动前即已断开 -> 直接退出不执行 worker 且 gate 立即归零。
    called = {"n": 0}

    def should_not_run(*args, **kwargs):
        called["n"] += 1
        return {"answer": "never"}

    monkeypatch.setattr(main, "answer", should_not_run)

    async def _run_predisconnected() -> None:
        body = json.dumps({"question": "预断开", "allowedDocumentIds": [], "offers": []}).encode("utf-8")
        sent_req = False

        async def receive():
            nonlocal sent_req
            if not sent_req:
                sent_req = True
                return {"type": "http.request", "body": body, "more_body": False}
            return {"type": "http.disconnect"}

        async def send(message):
            pass

        scope = {
            "type": "http",
            "asgi": {"version": "3.0", "spec_version": "2.4"},
            "http_version": "1.1",
            "method": "POST",
            "scheme": "http",
            "path": "/v1/query/stream",
            "raw_path": b"/v1/query/stream",
            "query_string": b"",
            "headers": [
                (b"x-service-key", KEY.encode("ascii")),
                (b"content-type", b"application/json"),
            ],
            "client": ("127.0.0.1", 12345),
            "server": ("127.0.0.1", 8000),
        }
        await app(scope, receive, send)

    asyncio.run(_run_predisconnected())
    assert called["n"] == 0
    assert app.state.gate.snapshot()["active"] == 0

    # Case C: 发送 http.response.start 时客户端套接字立即断开（尚未进入 generate() 迭代器）-> 兜底释放门控，零泄漏。
    async def _run_oserror_on_response_start() -> None:
        body = json.dumps({"question": "响应头即断开", "allowedDocumentIds": [], "offers": []}).encode("utf-8")
        sent_req = False

        async def receive():
            nonlocal sent_req
            if not sent_req:
                sent_req = True
                return {"type": "http.request", "body": body, "more_body": False}
            await asyncio.sleep(5)
            return {"type": "http.disconnect"}

        async def send(message):
            raise OSError("simulated client disconnect before response start")

        scope = {
            "type": "http",
            "asgi": {"version": "3.0", "spec_version": "2.4"},
            "http_version": "1.1",
            "method": "POST",
            "scheme": "http",
            "path": "/v1/query/stream",
            "raw_path": b"/v1/query/stream",
            "query_string": b"",
            "headers": [
                (b"x-service-key", KEY.encode("ascii")),
                (b"content-type", b"application/json"),
            ],
            "client": ("127.0.0.1", 12345),
            "server": ("127.0.0.1", 8000),
        }
        try:
            await app(scope, receive, send)
        except Exception:
            pass

    asyncio.run(_run_oserror_on_response_start())
    assert called["n"] == 0
    assert app.state.gate.snapshot()["active"] == 0


def test_async_sse_asgi24_silent_wait_disconnect_cancels_worker_and_releases_gate(tmp_path, monkeypatch):
    app = main.create_app(Settings(KEY, str(tmp_path / "asgi24_silent.db")))
    worker_started = threading.Event()
    worker_cancelled = threading.Event()
    worker_exited = threading.Event()

    def silent_slow_answer(*args, **kwargs):
        delta_cb = kwargs.get("_stream_delta")
        worker_started.set()
        try:
            # 模拟慢速上游阻塞期间无任何事件推送，直到收到取消后下一次回调立即感知退出。
            for _ in range(100):
                time.sleep(0.03)
                if delta_cb and delta_cb("", False):
                    raise main.StreamCancelled()
            return {"answer": "too-late", "mode": "LOCAL_RETRIEVAL_DEMO"}
        except main.StreamCancelled:
            worker_cancelled.set()
            raise
        finally:
            worker_exited.set()

    monkeypatch.setattr(main, "answer", silent_slow_answer)

    async def _run_asgi24_disconnect_during_silent_wait() -> None:
        body = json.dumps(
            {"question": "静默等待断开", "allowedDocumentIds": [], "offers": [], "streamText": True}
        ).encode("utf-8")
        sent_req = False
        disconnected = False

        async def receive():
            nonlocal sent_req
            if not sent_req:
                sent_req = True
                return {"type": "http.request", "body": body, "more_body": False}
            if disconnected:
                return {"type": "http.disconnect"}
            await asyncio.sleep(5)
            return {"type": "http.disconnect"}

        async def send(message):
            nonlocal disconnected
            if message["type"] == "http.response.body" and b"event: started" in message.get("body", b""):
                # 收到 started 后模拟客户端在静默等待期间断开。
                disconnected = True

        scope = {
            "type": "http",
            "asgi": {"version": "3.0", "spec_version": "2.4"},
            "http_version": "1.1",
            "method": "POST",
            "scheme": "http",
            "path": "/v1/query/stream",
            "raw_path": b"/v1/query/stream",
            "query_string": b"",
            "headers": [
                (b"x-service-key", KEY.encode("ascii")),
                (b"content-type", b"application/json"),
            ],
            "client": ("127.0.0.1", 12345),
            "server": ("127.0.0.1", 8000),
        }
        await app(scope, receive, send)

    asyncio.run(_run_asgi24_disconnect_during_silent_wait())
    assert worker_started.is_set()
    assert worker_exited.wait(timeout=1.5)
    assert worker_cancelled.is_set()
    assert app.state.gate.snapshot()["active"] == 0


