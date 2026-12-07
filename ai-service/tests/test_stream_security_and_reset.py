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


def test_query_stream_v2_independent_reset_on_midstream_violation_and_crash(tmp_path, monkeypatch):
    settings = Settings(
        KEY,
        str(tmp_path / "sse_v2.db"),
        llm_url="http://localhost:9999",
        llm_key="fake-llm-key",
        llm_model="test-model",
    )
    app = create_app(settings)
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
    assert len(long_safe_prefix) > LOOKAHEAD_CHARS

    # 场景 A：超过 64 字安全前缀已流式下发后，中途出现虚假交易/密钥 -> 阻断未检草稿并发送独立 event: reset (schemaVersion=2)
    bad_json = json.dumps(
        {
            "answer": long_safe_prefix + "同时系统已下单并自动完成支付，取件码：998877。",
            "recommendations": [{"skuId": "sku-1", "reason": "三档护眼"}],
        },
        ensure_ascii=False,
    )
    monkeypatch.setattr(
        app.state.store.provider._core,
        "stream_complete",
        lambda system, payload: iter([bad_json[i : i + 16] for i in range(0, len(bad_json), 16)]),
    )
    with TestClient(app, headers={"X-Service-Key": KEY}) as client:
        resp = client.post(
            "/v1/query/stream",
            json={"question": "推荐一款宿舍护眼台灯", "allowedDocumentIds": [], "offers": offers, "streamText": True},
        )
    assert resp.status_code == 200
    rows = _parse_sse(resp.text)
    delta_frames = [p for n, p in rows if n == "delta"]
    reset_frames = [p for n, p in rows if n == "reset"]
    assert len(delta_frames) >= 1
    assert all(p.get("schemaVersion") == 2 and p.get("revision") == 1 for p in delta_frames)
    assert len(reset_frames) == 1
    reset_frame = reset_frames[0]
    assert reset_frame["schemaVersion"] == 2
    assert reset_frame["revision"] == 2
    assert reset_frame["clearPreview"] is True
    assert reset_frame["reason"] == "FAKE_EXECUTION_BLOCKED"
    assert reset_frame["replacementText"] == rows[-1][1]["answer"]
    for _, payload in rows:
        raw_str = json.dumps(payload, ensure_ascii=False)
        assert "998877" not in raw_str
        assert "已下单" not in raw_str
    assert _reconstruct_v2_stream(rows) == rows[-1][1]["answer"]

    # 场景 B：上游流式输出超过 64 字安全前缀后异常中断 -> 独立 event: reset 回滚到安全本地降级文案
    def crashing_stream(system, payload):
        yield '{"answer":"' + long_safe_prefix
        raise RuntimeError("upstream reset by peer")

    monkeypatch.setattr(app.state.store.provider._core, "stream_complete", crashing_stream)
    with TestClient(app, headers={"X-Service-Key": KEY}) as client:
        resp_crash = client.post(
            "/v1/query/stream",
            json={"question": "推荐一款宿舍护眼台灯", "allowedDocumentIds": [], "offers": offers, "streamText": True},
        )
    rows_crash = _parse_sse(resp_crash.text)
    reset_crash = [p for n, p in rows_crash if n == "reset"]
    assert len(reset_crash) == 1
    assert reset_crash[0]["schemaVersion"] == 2
    assert reset_crash[0]["revision"] == 2
    assert reset_crash[0]["clearPreview"] is True
    assert rows_crash[-1][1]["mode"] == "LOCAL_FALLBACK"
    assert _reconstruct_v2_stream(rows_crash) == rows_crash[-1][1]["answer"]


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
    # 1. retrieval.py:563 ON CONFLICT(id) DO UPDATE 必须同步写入 fingerprint=excluded.fingerprint
    settings = Settings(KEY, str(tmp_path / "fp.db"))
    store = KnowledgeStore(settings)
    try:
        store.index("doc-fp-1", "校园自提须知", "营业时间每日 8:00 至 22:00", version=1, external_allowed=False)
        row_v1 = store.db.execute("SELECT fingerprint, version FROM docs WHERE id=?", ("doc-fp-1",)).fetchone()
        assert row_v1["fingerprint"]
        # 模拟历史空/旧指纹行（内容不可变校验仍通过同一指纹覆盖或升级），重索引成功后 fingerprint 字段应保持最新值
        expected_fp = row_v1["fingerprint"]
        store.index("doc-fp-1", "校园自提须知", "营业时间每日 8:00 至 22:00", version=2, external_allowed=False)
        row_v2 = store.db.execute("SELECT fingerprint, version FROM docs WHERE id=?", ("doc-fp-1",)).fetchone()
        assert row_v2["fingerprint"] == expected_fp
        assert row_v2["version"] == 2
        # 验证 SQL 语句明确包含 fingerprint=excluded.fingerprint
        src = (tmp_path.parent if False else __import__("inspect").getsource(KnowledgeStore.index))
        assert "fingerprint=excluded.fingerprint" in src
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
