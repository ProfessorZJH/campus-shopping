"""StreamSecurityBuffer、SSE v2 独立 reset 契约、非公开引用防透传与 CR-08 回归测试。"""
from __future__ import annotations

import json
from pathlib import Path
import sys
from typing import Any

_AI_ROOT = str(Path(__file__).resolve().parents[1])
if _AI_ROOT not in sys.path:
    sys.path.insert(0, _AI_ROOT)

from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app
from app.observability import counts
from app.retrieval import INTERNAL_TITLE, KnowledgeStore
from app.stream_security import (
    HOLD_CAP_CHARS,
    LOOKAHEAD_CHARS,
    LOOKAHEAD_MAX_BYTES,
    MAX_HOLD_SECONDS,
    StreamSecurityBuffer,
)

KEY = "test-p0-1-stream-service-key-24chars"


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


def _reconstruct_v2_stream(rows: list[tuple[str, dict[str, Any]]]) -> str:
    acc = ""
    active_rev = 1
    for name, payload in rows:
        if name == "reset":
            rev = payload.get("revision", active_rev + 1)
            if rev >= active_rev:
                active_rev = rev
                acc = payload.get("replacementText", "")
        elif name == "delta":
            rev = payload.get("revision", active_rev)
            if rev < active_rev:
                continue
            if payload.get("reset") is True:
                acc = payload.get("text", "")
            else:
                acc += payload.get("text", "")
    return acc


def test_stream_security_buffer_constants_and_cross_chunk_detection():
    assert LOOKAHEAD_CHARS == 64
    assert LOOKAHEAD_MAX_BYTES == 256
    assert HOLD_CAP_CHARS == 128
    assert MAX_HOLD_SECONDS == 1.5

    # 1. 短于 64 字符的正常文本不会提前刷出，直到超过前瞻窗口或 finalize
    buf = StreamSecurityBuffer()
    short = "这是一款适合宿舍书桌使用的护眼台灯，光线柔和不频闪。"
    assert len(short) < LOOKAHEAD_CHARS
    assert buf.feed(short) == ""
    assert not buf.aborted
    assert buf.finalize() == short

    # 2. 跨分片 PII（手机号、身份证、邮箱）在落入已发区之前被拦截并立即 abort
    for secret_chunks in (
        ["安全前言" * 20, "请联系 138", "1234", "5678 获取详情"],
        ["安全前言" * 20, "账号邮箱 campus_user", "@example.edu.cn 联系"],
        ["安全前言" * 20, "证件号 1101011999", "01011234 核对"],
        ["安全前言" * 20, "认证头 Bear", "er secret-token-9988"],
        ["安全前言" * 20, "凭据 sk", "-prodkey1234567890"],
        ["安全前言" * 20, "数据库 mysql://root:pwd", "@10.0.0.1:3306/db"],
        ["安全前言" * 20, "缓存 redis://:pass", "@127.0.0.1:6379/0"],
        ["安全前言" * 20, "接口 http://internal.local", "/secret"],
        ["安全前言" * 20, "您的取件码", "：889900 请保管"],
        ["安全前言" * 20, "短信验证码", ": 654321 勿泄露"],
        ["安全前言" * 20, "系统已", "下单并完成", "支付"],
    ):
        b = StreamSecurityBuffer()
        emitted = []
        for ch in secret_chunks:
            piece = b.feed(ch)
            if piece:
                emitted.append(piece)
        joined = "".join(emitted)
        assert b.aborted is True, f"should abort for {secret_chunks}"
        assert b.feed("后续未检草稿" * 30) == ""
        for forbidden in ("13812345678", "@example.edu.cn", "110101199901011234", "Bearer", "sk-", "mysql://", "redis://", "http://", "889900", "654321", "已下单", "完成支付"):
            assert forbidden not in joined

    # 3. 动态传入的非公开文档标题跨分片出现时必须拦截
    title_buf = StreamSecurityBuffer(non_public_titles={"校园财务内部审批白皮书"})
    emitted_title = []
    for part in ("这是一段完全公开的校园商品选购说明文案" * 5, "参考内部文件校园财务内部", "审批白皮书第3章"):
        piece = title_buf.feed(part)
        if piece:
            emitted_title.append(piece)
    assert title_buf.aborted is True
    assert title_buf.abort_reason == "INTERNAL_TITLE_BLOCKED"
    assert "校园财务内部审批白皮书" not in "".join(emitted_title)

    # 4. 敏感前缀持续超过 MAX_HOLD_SECONDS 时安全中止，不泄露半截敏感词
    now = [100.0]
    timed_buf = StreamSecurityBuffer(clock=lambda: now[0])
    assert timed_buf.feed("这里包含可疑前缀 Bearer") == ""
    assert not timed_buf.aborted
    now[0] += MAX_HOLD_SECONDS + 0.1
    assert timed_buf.feed(" ") == ""
    assert timed_buf.aborted is True


def test_non_public_citation_forbids_live_passthrough_until_full_verification(tmp_path, monkeypatch):
    settings = Settings(
        KEY,
        str(tmp_path / "non_public_stream.db"),
        llm_url="http://localhost:9999",
        llm_key="fake-llm-key",
        llm_model="test-model",
    )
    app = create_app(settings)
    app.state.store.index("doc-internal", "内部审计专用手册", "仅限管理员核查的退款内部审批阈值规则说明", version=1, external_allowed=False)

    events_seen_during_stream: list[str] = []
    long_leak_answer = (
        "这是一段很长的模型回答，试图在实时流式阶段先发出去前面这一大段超过六十四字的常规说明文字然后再提及"
        "内部审计专用手册中的保密流程细节，如果实时透传就会先漏出未全检草稿。"
    )
    leaking_json = json.dumps({"answer": long_leak_answer, "recommendations": []}, ensure_ascii=False)

    def stream_gen(system, payload):
        for i in range(0, len(leaking_json), 15):
            events_seen_during_stream.append("chunk")
            yield leaking_json[i : i + 15]

    monkeypatch.setattr(app.state.store.provider._core, "stream_complete", stream_gen)
    with TestClient(app, headers={"X-Service-Key": KEY}) as client:
        resp = client.post(
            "/v1/query/stream",
            json={
                "question": "退款内部审批流程怎么走",
                "allowedDocumentIds": ["doc-internal"],
                "externalDocumentIds": [],
                "offers": [],
                "streamText": True,
            },
        )
    assert resp.status_code == 200
    rows = _parse_sse(resp.text)
    # 存在非公开引用时禁止实时透传草稿，因此不触发半途 reset，且任何帧不得泄漏内部标题或未全检草稿。
    assert not any(n == "reset" for n, _ in rows)
    for _, payload in rows:
        serialized = json.dumps(payload, ensure_ascii=False)
        assert "内部审计专用手册" not in serialized
        assert "保密流程细节" not in serialized
    completed = rows[-1][1]
    assert completed["citations"] and completed["citations"][0]["title"] == INTERNAL_TITLE
    assert _reconstruct_v2_stream(rows) == completed["answer"]


def test_cr08_retrieval_upsert_updates_fingerprint_and_index_route_records_failure(tmp_path, monkeypatch):
    # 1. 无状态向量投影源重索引必须同步更新 (fingerprint, model, version)
    settings = Settings(KEY)
    store = KnowledgeStore(settings)
    try:
        store.index("doc-fp-1", "校园自提须知", "营业时间每日 8:00 至 22:00", version=1, external_allowed=False)
        fp_v1 = store.vector_source.get_doc_fingerprint("doc-fp-1")
        assert fp_v1 is not None and fp_v1[0] and fp_v1[2] == 1
        expected_fp = fp_v1[0]
        store.index("doc-fp-1", "校园自提须知", "营业时间每日 8:00 至 22:00", version=2, external_allowed=False)
        fp_v2 = store.vector_source.get_doc_fingerprint("doc-fp-1")
        assert fp_v2 is not None
        assert fp_v2[0] == expected_fp
        assert fp_v2[2] == 2
    finally:
        store.close()

    # 2. main.py /v1/index 未知异常记录脱敏 failure("knowledge.index", error)，绝不回显正文或密钥
    app = create_app(Settings(KEY, str(tmp_path / "idx_err.db")))

    def broken_index(*args, **kwargs):
        raise RuntimeError("secret-doc-body Bearer sk-never-leak-12345")

    monkeypatch.setattr(app.state.store, "index", broken_index)
    before = counts.get("knowledge.index.failures", 0)
    with TestClient(app, headers={"X-Service-Key": KEY}) as client:
        resp = client.post(
            "/v1/index",
            json={
                "documentId": "doc-fail-1",
                "title": "保密标题",
                "content": "保密正文",
                "documentVersion": 1,
                "externalAllowed": False,
            },
        )
    assert resp.status_code == 503
    assert counts.get("knowledge.index.failures", 0) >= before + 1
    assert "sk-never-leak" not in resp.text
    assert "secret-doc-body" not in resp.text
