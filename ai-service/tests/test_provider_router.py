"""多 AI 供应商动态路由、四策略选路、精细错误冷却、流式首包前故障转移与内部热同步单测。"""
from __future__ import annotations

import base64
import json
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient
import httpx
import pytest

from app.config import Settings
from app.image_search import search_products_by_image
from app.main import create_app
from app.provider import Provider
from app.provider_http import LlmCircuitOpenError
from app.provider_router import (
    ERROR_AUTH_OR_BILLING,
    ERROR_CLIENT,
    ERROR_RATE_LIMIT,
    ERROR_TRANSIENT,
    ProviderRouter,
    classify_provider_error,
)
from app.reranker import CrossEncoderReranker, RerankCandidate

SERVICE_KEY = "unit-test-service-key-24-chars"
TINY_PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
)


def _make_settings(tmp_path: Path, **overrides) -> Settings:
    kwargs: dict[str, Any] = dict(api_key=SERVICE_KEY, db_path=str(tmp_path / "knowledge.sqlite3"))
    kwargs.update(overrides)
    return Settings(**kwargs)


def _http_status_error(status: int, body: str = "", headers: dict[str, str] | None = None) -> httpx.HTTPStatusError:
    req = httpx.Request("POST", "https://api.example.com/v1/chat/completions")
    resp = httpx.Response(status, text=body, headers=headers or {}, request=req)
    return httpx.HTTPStatusError(f"HTTP {status}", request=req, response=resp)


def _make_snapshot(
    *,
    revision: int = 1,
    strategy: str = "PRIORITY_FAILOVER",
    max_attempts: int = 4,
    fallback_to_env: bool = True,
    cb_threshold: int = 2,
    cb_cooldown: int = 20,
    providers: list[dict[str, Any]] | None = None,
    policies: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    if providers is None:
        providers = [
            {
                "providerId": "p1",
                "name": "DeepSeek 主力",
                "protocol": "OPENAI_COMPAT",
                "baseUrl": "https://p1.example.com/v1",
                "egressProxyUrl": "",
                "connectTimeoutMs": 5000,
                "readTimeoutMs": 30000,
                "enabled": True,
                "keys": [
                    {"keyId": "k1", "label": "主号", "apiKey": "sk-p1-secret-key-1", "keyMask": "sk-****ey-1", "weight": 100, "status": "ACTIVE"},
                    {"keyId": "k2", "label": "备号", "apiKey": "sk-p1-secret-key-2", "keyMask": "sk-****ey-2", "weight": 50, "status": "ACTIVE"},
                ],
            },
            {
                "providerId": "p2",
                "name": "Qwen 备用",
                "protocol": "OPENAI_COMPAT",
                "baseUrl": "https://p2.example.com/v1",
                "egressProxyUrl": "",
                "connectTimeoutMs": 5000,
                "readTimeoutMs": 30000,
                "enabled": True,
                "keys": [
                    {"keyId": "k3", "label": "备厂主号", "apiKey": "sk-p2-secret-key-3", "keyMask": "sk-****ey-3", "weight": 100, "status": "ACTIVE"},
                ],
            },
        ]
    if policies is None:
        policies = [
            {
                "capability": "CHAT_MAIN",
                "strategy": strategy,
                "maxAttempts": max_attempts,
                "firstTokenTimeoutMs": 15000,
                "fallbackToEnv": fallback_to_env,
                "cbFailureThreshold": cb_threshold,
                "cbCooldownSeconds": cb_cooldown,
                "targets": [
                    {"targetId": "t1", "providerId": "p1", "upstreamModel": "deepseek-chat", "priority": 10, "weight": 100, "enabled": True},
                    {"targetId": "t2", "providerId": "p2", "upstreamModel": "qwen-plus", "priority": 20, "weight": 100, "enabled": True},
                ],
            }
        ]
    return {"revision": revision, "providers": providers, "policies": policies}


class _FakeStreamResponse:
    def __init__(
        self,
        *,
        status_code: int = 200,
        chunks: list[bytes] | None = None,
        json_body: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        fail_after_chunks: int | None = None,
        fail_exc: BaseException | None = None,
        body_text: str = "",
    ):
        self.status_code = status_code
        self.headers = headers or {"content-type": "text/event-stream"}
        self._chunks = list(chunks or [])
        self._json_body = json_body
        self._fail_after_chunks = fail_after_chunks
        self._fail_exc = fail_exc
        self._body_text = body_text

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def raise_for_status(self):
        if self.status_code >= 400:
            req = httpx.Request("POST", "https://upstream.example.com/v1/chat/completions")
            resp = httpx.Response(self.status_code, text=self._body_text, headers=self.headers, request=req)
            raise httpx.HTTPStatusError(f"HTTP {self.status_code}", request=req, response=resp)

    def iter_bytes(self, chunk_size: int = 65536):
        if self._json_body is not None:
            yield json.dumps(self._json_body, ensure_ascii=False).encode("utf-8")
            return
        emitted = 0
        for part in self._chunks:
            yield part
            emitted += 1
            if self._fail_after_chunks is not None and emitted >= self._fail_after_chunks:
                raise self._fail_exc or httpx.RemoteProtocolError("mid-stream disconnect")

    def close(self):
        pass


def _sse_payload(content: str, *, finish_reason: str | None = None) -> bytes:
    chunk = {
        "choices": [
            {
                "delta": {"content": content} if content else {},
                "finish_reason": finish_reason,
            }
        ]
    }
    return f"data: {json.dumps(chunk, ensure_ascii=False)}\n\n".encode("utf-8")


# ---------------------------------------------------------------------------
# 1. 错误分类器单测
# ---------------------------------------------------------------------------

def test_classify_provider_error_semantics():
    assert classify_provider_error(_http_status_error(401)) == ERROR_AUTH_OR_BILLING
    assert classify_provider_error(_http_status_error(402)) == ERROR_AUTH_OR_BILLING
    assert classify_provider_error(_http_status_error(403)) == ERROR_AUTH_OR_BILLING
    assert classify_provider_error(_http_status_error(400, '{"error":"insufficient_quota for billing"}')) == ERROR_AUTH_OR_BILLING
    assert classify_provider_error(_http_status_error(422, '{"error":"账户余额不足"}')) == ERROR_AUTH_OR_BILLING

    assert classify_provider_error(_http_status_error(429)) == ERROR_RATE_LIMIT
    assert classify_provider_error(_http_status_error(400, '{"error":"rate_limit_exceeded"}')) == ERROR_RATE_LIMIT

    assert classify_provider_error(_http_status_error(408)) == ERROR_TRANSIENT
    assert classify_provider_error(_http_status_error(500)) == ERROR_TRANSIENT
    assert classify_provider_error(_http_status_error(502)) == ERROR_TRANSIENT
    assert classify_provider_error(_http_status_error(503)) == ERROR_TRANSIENT
    assert classify_provider_error(_http_status_error(504)) == ERROR_TRANSIENT
    assert classify_provider_error(httpx.ReadTimeout("timeout")) == ERROR_TRANSIENT
    assert classify_provider_error(httpx.ConnectError("conn failed")) == ERROR_TRANSIENT
    assert classify_provider_error(ValueError("上游返回非 JSON/SSE 的 HTML 页面")) == ERROR_TRANSIENT

    assert classify_provider_error(_http_status_error(400, '{"error":"invalid parameter: max_tokens"}')) == ERROR_CLIENT
    assert classify_provider_error(_http_status_error(422, '{"error":"context length exceeded"}')) == ERROR_CLIENT


# ---------------------------------------------------------------------------
# 2. 四种路由策略测试
# ---------------------------------------------------------------------------

def test_strategy_priority_failover_and_key_order(tmp_path: Path):
    router = ProviderRouter(_make_settings(tmp_path))
    router.apply_snapshot(_make_snapshot(strategy="PRIORITY_FAILOVER"))
    plan = router.resolve_plan("CHAT_MAIN")
    assert plan.mode == "ROUTED"
    assert [(c.provider_id, c.key_id) for c in plan.candidates] == [
        ("p1", "k1"),
        ("p1", "k2"),
        ("p2", "k3"),
    ]


def test_strategy_weighted_round_robin_distribution_and_tail(tmp_path: Path):
    router = ProviderRouter(_make_settings(tmp_path))
    snap = _make_snapshot(
        strategy="WEIGHTED_ROUND_ROBIN",
        policies=[
            {
                "capability": "CHAT_MAIN",
                "strategy": "WEIGHTED_ROUND_ROBIN",
                "maxAttempts": 3,
                "firstTokenTimeoutMs": 15000,
                "fallbackToEnv": True,
                "cbFailureThreshold": 3,
                "cbCooldownSeconds": 20,
                "targets": [
                    {"targetId": "t1", "providerId": "p1", "upstreamModel": "m1", "priority": 10, "weight": 3, "enabled": True},
                    {"targetId": "t2", "providerId": "p2", "upstreamModel": "m2", "priority": 10, "weight": 1, "enabled": True},
                ],
            }
        ],
    )
    router.apply_snapshot(snap)

    picks = []
    for _ in range(8):
        plan = router.resolve_plan("CHAT_MAIN")
        picks.append(plan.candidates[0].provider_id)
        # 其余健康候选保留为同请求故障转移尾部
        assert len(plan.candidates) == 3
    assert picks.count("p1") == 6
    assert picks.count("p2") == 2


def test_strategy_lowest_latency_explores_unmeasured_then_picks_fastest(tmp_path: Path):
    router = ProviderRouter(_make_settings(tmp_path))
    snap = _make_snapshot(
        strategy="LOWEST_LATENCY",
        providers=[
            {
                "providerId": "p1",
                "name": "Slow",
                "protocol": "OPENAI_COMPAT",
                "baseUrl": "https://p1.example.com/v1",
                "enabled": True,
                "keys": [{"keyId": "k1", "label": "k1", "apiKey": "sk-1", "keyMask": "sk-****1", "weight": 100, "status": "ACTIVE"}],
            },
            {
                "providerId": "p2",
                "name": "Fast",
                "protocol": "OPENAI_COMPAT",
                "baseUrl": "https://p2.example.com/v1",
                "enabled": True,
                "keys": [{"keyId": "k2", "label": "k2", "apiKey": "sk-2", "keyMask": "sk-****2", "weight": 100, "status": "ACTIVE"}],
            },
        ],
        policies=[
            {
                "capability": "CHAT_MAIN",
                "strategy": "LOWEST_LATENCY",
                "maxAttempts": 3,
                "firstTokenTimeoutMs": 15000,
                "fallbackToEnv": True,
                "cbFailureThreshold": 3,
                "cbCooldownSeconds": 20,
                "targets": [
                    {"targetId": "t1", "providerId": "p1", "upstreamModel": "slow-m", "priority": 10, "weight": 100, "enabled": True},
                    {"targetId": "t2", "providerId": "p2", "upstreamModel": "fast-m", "priority": 20, "weight": 100, "enabled": True},
                ],
            }
        ],
    )
    router.apply_snapshot(snap)

    # 1) 先给 p1 写入较慢延迟 600ms；此时 p2 尚未测量，应优先探索 p2 防止饿死
    p1_cand = [c for c in router.resolve_plan("CHAT_MAIN").candidates if c.provider_id == "p1"][0]
    router.record_success(p1_cand, is_probe=False, generation=0, ttft_ms=600.0)

    plan_explore = router.resolve_plan("CHAT_MAIN")
    assert plan_explore.candidates[0].provider_id == "p2"

    # 2) 记录 p2 更低延迟 120ms；此后稳定优先选择 p2
    p2_cand = plan_explore.candidates[0]
    router.record_success(p2_cand, is_probe=False, generation=0, ttft_ms=120.0)
    for _ in range(3):
        assert router.resolve_plan("CHAT_MAIN").candidates[0].provider_id == "p2"


def test_strategy_drain_quota_sticks_to_first_key_until_402_or_429(tmp_path: Path):
    clock = {"now": 1000.0}
    router = ProviderRouter(_make_settings(tmp_path), clock=lambda: clock["now"])
    router.apply_snapshot(_make_snapshot(strategy="DRAIN_QUOTA"))

    # 持续命中首个健康主池 Key (p1, k1)
    for _ in range(5):
        plan = router.resolve_plan("CHAT_MAIN")
        assert (plan.candidates[0].provider_id, plan.candidates[0].key_id) == ("p1", "k1")

    # k1 触发 429 冷却 -> 自动顺延到同供应商备用 Key (p1, k2)
    c_k1 = router.resolve_plan("CHAT_MAIN").candidates[0]
    router.record_failure(c_k1, _http_status_error(429, headers={"Retry-After": "10"}), is_probe=False, generation=0)
    plan2 = router.resolve_plan("CHAT_MAIN")
    assert (plan2.candidates[0].provider_id, plan2.candidates[0].key_id) == ("p1", "k2")

    # k2 触发 402 耗尽 -> 自动顺延到 P2 (p2, k3)
    router.record_failure(plan2.candidates[0], _http_status_error(402), is_probe=False, generation=0)
    plan3 = router.resolve_plan("CHAT_MAIN")
    assert (plan3.candidates[0].provider_id, plan3.candidates[0].key_id) == ("p2", "k3")

    # 11 秒后 k1 的 429 短冷却到期自动恢复，但 k2 仍处于 EXHAUSTED
    clock["now"] += 11.0
    plan4 = router.resolve_plan("CHAT_MAIN")
    assert [(c.provider_id, c.key_id) for c in plan4.candidates] == [("p1", "k1"), ("p2", "k3")]


# ---------------------------------------------------------------------------
# 3. 同供应商多 Key 402 故障转移 + 跨供应商溢出 + 429 退避恢复 + 400 不切换
# ---------------------------------------------------------------------------

def test_single_provider_two_keys_402_switches_same_request_and_spills_to_p2(tmp_path: Path, monkeypatch):
    clock = {"now": 500.0}
    provider = Provider(_make_settings(tmp_path))
    provider._core._clock = lambda: clock["now"]
    provider._core.router._clock = lambda: clock["now"]
    provider.router.apply_snapshot(_make_snapshot(strategy="PRIORITY_FAILOVER", max_attempts=4))

    called_auths: list[str] = []

    class FakeClient:
        def __init__(self, *args, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def stream(self, method, url, *, headers=None, json=None, **kwargs):
            auth = (headers or {}).get("Authorization", "")
            called_auths.append(auth)
            if auth == "Bearer sk-p1-secret-key-1":
                return _FakeStreamResponse(status_code=402, body_text='{"error":"balance depleted"}')
            if auth == "Bearer sk-p1-secret-key-2":
                return _FakeStreamResponse(
                    status_code=200,
                    json_body={"choices": [{"message": {"content": '{"answer":"来自备用Key2"}'}}]},
                )
            return _FakeStreamResponse(
                status_code=200,
                json_body={"choices": [{"message": {"content": '{"answer":"来自P2"}'}}]},
            )

    monkeypatch.setattr("app.provider.httpx.Client", FakeClient)

    # 第一次请求：k1 返回 402 -> 同请求立即切换至 k2 成功！
    res = provider.complete("sys", {"question": "推荐饮料"})
    assert res == {"answer": "来自备用Key2"}
    assert called_auths == ["Bearer sk-p1-secret-key-1", "Bearer sk-p1-secret-key-2"]

    health = {k["keyId"]: k for k in provider.router.health_snapshot()["keys"]}
    assert health["k1"]["state"] == "EXHAUSTED"
    assert health["k1"]["cooldownRemainingSec"] >= 1790
    assert health["k1"]["failoverCount"] == 1
    assert health["k2"]["state"] == "HEALTHY"
    assert health["k2"]["successCount"] == 1

    # 第二次请求：k1 已被跳过，直接打 k2；若 k2 也返回 402，同请求顺延到 P2 (k3)！
    called_auths.clear()

    class FakeClientKey2Exhausted(FakeClient):
        def stream(self, method, url, *, headers=None, json=None, **kwargs):
            auth = (headers or {}).get("Authorization", "")
            called_auths.append(auth)
            if auth == "Bearer sk-p1-secret-key-2":
                return _FakeStreamResponse(status_code=402, body_text='{"error":"no credit"}')
            return _FakeStreamResponse(
                status_code=200,
                json_body={"choices": [{"message": {"content": '{"answer":"来自P2备用厂"}'}}]},
            )

    monkeypatch.setattr("app.provider.httpx.Client", FakeClientKey2Exhausted)
    res2 = provider.complete("sys", {"question": "再来一瓶"})
    assert res2 == {"answer": "来自P2备用厂"}
    assert called_auths == ["Bearer sk-p1-secret-key-2", "Bearer sk-p2-secret-key-3"]


def test_429_honors_retry_after_and_recovers_without_permanent_disable(tmp_path: Path):
    clock = {"now": 2000.0}
    router = ProviderRouter(_make_settings(tmp_path), clock=lambda: clock["now"])
    router.apply_snapshot(_make_snapshot(strategy="PRIORITY_FAILOVER"))

    c_k1 = router.resolve_plan("CHAT_MAIN").candidates[0]
    decision = router.record_failure(
        c_k1,
        _http_status_error(429, headers={"Retry-After": "45"}),
        is_probe=False,
        generation=0,
    )
    assert decision.category == ERROR_RATE_LIMIT
    assert decision.should_failover is True
    assert decision.marked_exhausted is False
    assert decision.cooldown_seconds == 45.0

    health_during = {k["keyId"]: k for k in router.health_snapshot()["keys"]}
    assert health_during["k1"]["state"] == "COOLDOWN"
    assert health_during["k1"]["cooldownRemainingSec"] == 45

    # 冷却期内被跳过
    assert router.resolve_plan("CHAT_MAIN").candidates[0].key_id == "k2"

    # 46 秒后自动恢复 HEALTHY（绝不永久禁用）
    clock["now"] += 46.0
    health_after = {k["keyId"]: k for k in router.health_snapshot()["keys"]}
    assert health_after["k1"]["state"] == "HEALTHY"
    assert router.resolve_plan("CHAT_MAIN").candidates[0].key_id == "k1"

    # 无 Retry-After 头时走有界指数短退避 (15s -> 30s -> 60s -> 120s)，且上限 Retry-After 300s
    d_cap = router.record_failure(c_k1, _http_status_error(429, headers={"Retry-After": "9999"}), is_probe=False, generation=0)
    assert d_cap.cooldown_seconds == 300.0
    router.reset_health("CHAT_MAIN", "p1", "k1")
    steps = []
    for _ in range(5):
        d = router.record_failure(c_k1, _http_status_error(429), is_probe=False, generation=0)
        steps.append(d.cooldown_seconds)
    assert steps == [15.0, 30.0, 60.0, 120.0, 120.0]


def test_plain_400_client_error_does_not_failover_or_penalize_health(tmp_path: Path, monkeypatch):
    provider = Provider(_make_settings(tmp_path))
    provider.router.apply_snapshot(_make_snapshot(strategy="PRIORITY_FAILOVER", max_attempts=4))

    called_auths: list[str] = []

    class FakeClient400:
        def __init__(self, *args, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def stream(self, method, url, *, headers=None, json=None, **kwargs):
            called_auths.append((headers or {}).get("Authorization", ""))
            return _FakeStreamResponse(status_code=400, body_text='{"error":"invalid request param"}')

    monkeypatch.setattr("app.provider.httpx.Client", FakeClient400)

    with pytest.raises(httpx.HTTPStatusError) as exc_info:
        provider.complete("sys", {"question": "bad param"})
    assert exc_info.value.response.status_code == 400
    # 绝不切换至 k2 或 p2
    assert called_auths == ["Bearer sk-p1-secret-key-1"]

    health = {k["keyId"]: k for k in provider.router.health_snapshot()["keys"]}
    assert health["k1"]["state"] == "HEALTHY"
    assert health["k1"]["failureCount"] == 0
    assert health["k1"]["failoverCount"] == 0


# ---------------------------------------------------------------------------
# 4. 流式首包前 402 透明切换 & 首包后中断严禁切换供应商
# ---------------------------------------------------------------------------

def test_stream_complete_pre_first_chunk_402_failover_p1_to_p2(tmp_path: Path, monkeypatch):
    provider = Provider(_make_settings(tmp_path))
    snap = _make_snapshot(
        strategy="PRIORITY_FAILOVER",
        providers=[
            {
                "providerId": "p1",
                "name": "P1",
                "protocol": "OPENAI_COMPAT",
                "baseUrl": "https://p1.example.com/v1",
                "enabled": True,
                "keys": [{"keyId": "k1", "label": "k1", "apiKey": "sk-p1-only", "keyMask": "sk-****ly", "weight": 100, "status": "ACTIVE"}],
            },
            {
                "providerId": "p2",
                "name": "P2",
                "protocol": "OPENAI_COMPAT",
                "baseUrl": "https://p2.example.com/v1",
                "enabled": True,
                "keys": [{"keyId": "k2", "label": "k2", "apiKey": "sk-p2-only", "keyMask": "sk-****ly", "weight": 100, "status": "ACTIVE"}],
            },
        ],
        policies=[
            {
                "capability": "CHAT_MAIN",
                "strategy": "PRIORITY_FAILOVER",
                "maxAttempts": 3,
                "firstTokenTimeoutMs": 15000,
                "fallbackToEnv": True,
                "cbFailureThreshold": 3,
                "cbCooldownSeconds": 20,
                "targets": [
                    {"targetId": "t1", "providerId": "p1", "upstreamModel": "m1", "priority": 10, "weight": 100, "enabled": True},
                    {"targetId": "t2", "providerId": "p2", "upstreamModel": "m2", "priority": 20, "weight": 100, "enabled": True},
                ],
            }
        ],
    )
    provider.router.apply_snapshot(snap)
    visited_urls: list[str] = []

    class FakeStreamClient:
        def __init__(self, *args, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def stream(self, method, url, *, headers=None, json=None, **kwargs):
            visited_urls.append(url)
            if "p1.example.com" in url:
                return _FakeStreamResponse(status_code=402, body_text='{"error":"insufficient_balance"}')
            return _FakeStreamResponse(
                status_code=200,
                chunks=[
                    _sse_payload("透明切换"),
                    _sse_payload("成功", finish_reason="stop"),
                    b"data: [DONE]\n\n",
                ],
            )

    monkeypatch.setattr("app.provider.httpx.Client", FakeStreamClient)

    chunks = list(provider.stream_complete("sys", {"question": "hi"}, json_mode=False))
    assert "".join(chunks) == "透明切换成功"
    assert visited_urls == ["https://p1.example.com/v1/chat/completions", "https://p2.example.com/v1/chat/completions"]
    health = {k["keyId"]: k for k in provider.router.health_snapshot()["keys"]}
    assert health["k1"]["state"] == "EXHAUSTED"
    assert health["k1"]["failoverCount"] == 1
    assert health["k2"]["successCount"] == 1


def test_stream_complete_mid_stream_drop_after_first_chunk_never_switches(tmp_path: Path, monkeypatch):
    provider = Provider(_make_settings(tmp_path))
    snap = _make_snapshot(
        strategy="PRIORITY_FAILOVER",
        providers=[
            {
                "providerId": "p1",
                "name": "P1",
                "protocol": "OPENAI_COMPAT",
                "baseUrl": "https://p1.example.com/v1",
                "enabled": True,
                "keys": [{"keyId": "k1", "label": "k1", "apiKey": "sk-p1-only", "keyMask": "sk-****ly", "weight": 100, "status": "ACTIVE"}],
            },
            {
                "providerId": "p2",
                "name": "P2",
                "protocol": "OPENAI_COMPAT",
                "baseUrl": "https://p2.example.com/v1",
                "enabled": True,
                "keys": [{"keyId": "k2", "label": "k2", "apiKey": "sk-p2-only", "keyMask": "sk-****ly", "weight": 100, "status": "ACTIVE"}],
            },
        ],
        policies=[
            {
                "capability": "CHAT_MAIN",
                "strategy": "PRIORITY_FAILOVER",
                "maxAttempts": 3,
                "firstTokenTimeoutMs": 15000,
                "fallbackToEnv": True,
                "cbFailureThreshold": 3,
                "cbCooldownSeconds": 20,
                "targets": [
                    {"targetId": "t1", "providerId": "p1", "upstreamModel": "m1", "priority": 10, "weight": 100, "enabled": True},
                    {"targetId": "t2", "providerId": "p2", "upstreamModel": "m2", "priority": 20, "weight": 100, "enabled": True},
                ],
            }
        ],
    )
    provider.router.apply_snapshot(snap)
    visited_urls: list[str] = []

    class FakeMidDropClient:
        def __init__(self, *args, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def stream(self, method, url, *, headers=None, json=None, **kwargs):
            visited_urls.append(url)
            return _FakeStreamResponse(
                status_code=200,
                chunks=[_sse_payload("首包内容"), _sse_payload("后续内容")],
                fail_after_chunks=1,
                fail_exc=httpx.RemoteProtocolError("upstream reset mid-stream"),
            )

    monkeypatch.setattr("app.provider.httpx.Client", FakeMidDropClient)

    received: list[str] = []
    with pytest.raises(httpx.HTTPError):
        for piece in provider.stream_complete("sys", {"question": "hi"}, json_mode=False):
            received.append(piece)

    assert received == ["首包内容"]
    # 绝不切换至 P2 拼接回答！
    assert visited_urls == ["https://p1.example.com/v1/chat/completions"]


# ---------------------------------------------------------------------------
# 5. 版本单调性、CHAT_FAST 回退、能力槽位隔离与 .env 基线回退
# ---------------------------------------------------------------------------

def test_monotonic_revision_and_env_fallback_and_slot_isolation(tmp_path: Path):
    settings = _make_settings(
        tmp_path,
        llm_url="https://env-llm.example.com/v1",
        llm_key="env-secret-llm-key",
        llm_model="env-chat-model",
        embedding_url="https://env-emb.example.com/v1",
        embedding_key="env-secret-emb-key",
        embedding_model="env-emb-model",
    )
    router = ProviderRouter(settings)

    # 初始无 DB 快照 -> 平滑回退 .env 基线
    assert router.current_revision == 0
    assert router.resolve_plan("CHAT_MAIN").mode == "ENV_FALLBACK"
    assert router.resolve_plan("CHAT_FAST").mode == "ENV_FALLBACK"
    assert router.resolve_plan("EMBEDDING").mode == "ENV_FALLBACK"

    # 推送 revision=5：仅配置 CHAT_MAIN，CHAT_FAST 自动复用 CHAT_MAIN，EMBEDDING 保持 .env 回退
    res_apply = router.apply_snapshot(_make_snapshot(revision=5))
    assert res_apply["applied"] is True
    assert res_apply["currentRevision"] == 5
    assert router.resolve_plan("CHAT_FAST").effective_capability == "CHAT_MAIN"
    assert router.resolve_plan("CHAT_FAST").mode == "ROUTED"
    assert router.resolve_plan("EMBEDDING").mode == "ENV_FALLBACK"

    # 旧版本 revision=3 被拒绝，不覆盖内存快照
    res_stale = router.apply_snapshot(_make_snapshot(revision=3, providers=[], policies=[]))
    assert res_stale["applied"] is False
    assert res_stale["currentRevision"] == 5
    assert router.resolve_plan("CHAT_MAIN").mode == "ROUTED"

    # 推送 revision=6 空路线 + fallbackToEnv=True -> 退回 .env 基线
    res_empty_env = router.apply_snapshot(_make_snapshot(revision=6, providers=[], policies=[
        {"capability": "CHAT_MAIN", "strategy": "PRIORITY_FAILOVER", "fallbackToEnv": True, "targets": []}
    ]))
    assert res_empty_env["applied"] is True
    assert router.resolve_plan("CHAT_MAIN").mode == "ENV_FALLBACK"

    # 推送 revision=7 空路线 + fallbackToEnv=False -> 显式关闭 .env 回退
    router.apply_snapshot(_make_snapshot(revision=7, providers=[], policies=[
        {"capability": "CHAT_MAIN", "strategy": "PRIORITY_FAILOVER", "fallbackToEnv": False, "targets": []}
    ]))
    assert router.resolve_plan("CHAT_MAIN").mode == "UNCONFIGURED"
    assert router.is_capability_configured("CHAT_MAIN") is False


def test_capability_slot_isolation_embedding_failure_does_not_affect_chat(tmp_path: Path):
    router = ProviderRouter(_make_settings(tmp_path))
    snap = _make_snapshot(
        revision=2,
        providers=[
            {
                "providerId": "shared-p",
                "name": "Shared",
                "protocol": "OPENAI_COMPAT",
                "baseUrl": "https://shared.example.com/v1",
                "enabled": True,
                "keys": [{"keyId": "shared-k", "label": "k", "apiKey": "sk-shared", "keyMask": "sk-****ed", "weight": 100, "status": "ACTIVE"}],
            }
        ],
        policies=[
            {
                "capability": "CHAT_MAIN",
                "strategy": "PRIORITY_FAILOVER",
                "cbFailureThreshold": 1,
                "cbCooldownSeconds": 60,
                "targets": [{"targetId": "t-chat", "providerId": "shared-p", "upstreamModel": "chat-m", "priority": 10, "weight": 100, "enabled": True}],
            },
            {
                "capability": "EMBEDDING",
                "strategy": "PRIORITY_FAILOVER",
                "cbFailureThreshold": 1,
                "cbCooldownSeconds": 60,
                "targets": [{"targetId": "t-emb", "providerId": "shared-p", "upstreamModel": "emb-m", "priority": 10, "weight": 100, "enabled": True}],
            },
        ],
    )
    router.apply_snapshot(snap)

    emb_cand = router.resolve_plan("EMBEDDING").candidates[0]
    is_probe, gen = router.acquire_candidate(emb_cand, lambda: RuntimeError("open"))
    router.record_failure(emb_cand, httpx.ReadTimeout("emb timeout"), is_probe=is_probe, generation=gen)

    # EMBEDDING 已熔断，但 CHAT_MAIN 完全健康不受影响！
    assert router.resolve_plan("EMBEDDING").candidates == ()
    chat_plan = router.resolve_plan("CHAT_MAIN")
    assert len(chat_plan.candidates) == 1
    assert chat_plan.candidates[0].provider_id == "shared-p"


# ---------------------------------------------------------------------------
# 6. VISION 与 RERANKER 多供应商故障转移端到端验证
# ---------------------------------------------------------------------------

def test_vision_and_reranker_dynamic_failover(tmp_path: Path, monkeypatch):
    settings = _make_settings(tmp_path)
    provider = Provider(settings)
    snap = _make_snapshot(
        revision=1,
        providers=[
            {
                "providerId": "v1",
                "name": "V1",
                "protocol": "OPENAI_COMPAT",
                "baseUrl": "https://v1.example.com/v1",
                "enabled": True,
                "keys": [{"keyId": "vk1", "label": "vk1", "apiKey": "sk-v1", "keyMask": "sk-****v1", "weight": 100, "status": "ACTIVE"}],
            },
            {
                "providerId": "v2",
                "name": "V2",
                "protocol": "OPENAI_COMPAT",
                "baseUrl": "https://v2.example.com/v1",
                "enabled": True,
                "keys": [{"keyId": "vk2", "label": "vk2", "apiKey": "sk-v2", "keyMask": "sk-****v2", "weight": 100, "status": "ACTIVE"}],
            },
        ],
        policies=[
            {
                "capability": "VISION",
                "strategy": "PRIORITY_FAILOVER",
                "maxAttempts": 2,
                "targets": [
                    {"targetId": "tv1", "providerId": "v1", "upstreamModel": "vl-1", "priority": 10, "weight": 100, "enabled": True},
                    {"targetId": "tv2", "providerId": "v2", "upstreamModel": "vl-2", "priority": 20, "weight": 100, "enabled": True},
                ],
            },
            {
                "capability": "RERANKER",
                "strategy": "PRIORITY_FAILOVER",
                "maxAttempts": 2,
                "targets": [
                    {"targetId": "tr1", "providerId": "v1", "upstreamModel": "rerank-1", "priority": 10, "weight": 100, "enabled": True},
                    {"targetId": "tr2", "providerId": "v2", "upstreamModel": "rerank-2", "priority": 20, "weight": 100, "enabled": True},
                ],
            },
        ],
    )
    provider.router.apply_snapshot(snap)

    # Vision: v1 402 -> v2 成功
    class FakeVisionClient:
        def __init__(self, *args, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def stream(self, method, url, *, headers=None, json=None, **kwargs):
            if "v1.example.com" in url:
                return _FakeStreamResponse(status_code=402)
            return _FakeStreamResponse(
                status_code=200,
                json_body={
                    "choices": [
                        {
                            "message": {
                                "content": '{"itemName":"无糖乌龙茶","categoryCode":"drink","keywords":["乌龙茶","无糖"],"summary":"瓶装无糖茶"}'
                            }
                        }
                    ]
                },
            )

    monkeypatch.setattr("app.image_search.httpx.Client", FakeVisionClient)
    vis_res = search_products_by_image(
        settings=settings,
        provider=provider,
        product_index=None,
        image_base64=base64.b64encode(TINY_PNG).decode("ascii"),
        content_type="image/png",
        offers=[{"productId": "p-tea", "title": "无糖乌龙茶", "categoryCode": "drink", "totalAvailable": 10}],
    )
    assert vis_res["mode"] == "VISION_LLM"
    assert vis_res["recognizedName"] == "无糖乌龙茶"

    # Reranker: v1 503 -> v2 成功
    reranker = CrossEncoderReranker(settings, provider_router=provider.router)
    rerank_urls: list[str] = []

    class FakeRerankClient:
        def __init__(self, *args, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    def fake_bounded_json(client, method, url, *, limit, headers=None, json=None):
        rerank_urls.append(url)
        if "v1.example.com" in url:
            raise _http_status_error(503)
        return {"results": [{"index": 0, "relevance_score": 0.95}]}

    monkeypatch.setattr("app.reranker.httpx.Client", FakeRerankClient)
    monkeypatch.setattr("app.reranker.bounded_json", fake_bounded_json)

    cands = [RerankCandidate(item_id="pub-1", title="乌龙茶", spec_key="无糖", text="冰镇", external_allowed=True)]
    rr_out = reranker.rerank("无糖乌龙茶", cands)
    assert rr_out[0].source == "REMOTE_RERANKER"
    assert rerank_urls == ["https://v1.example.com/v1/rerank", "https://v2.example.com/v1/rerank"]


# ---------------------------------------------------------------------------
# 7. FastAPI 内部接口鉴权、SSRF 防护、零明文泄漏、探活隔离与健康复位
# ---------------------------------------------------------------------------

def test_internal_endpoints_auth_ssrf_no_secret_echo_probe_and_reset(tmp_path: Path, monkeypatch):
    app = create_app(_make_settings(tmp_path))
    client = TestClient(app)
    headers = {"X-Service-Key": SERVICE_KEY}

    # 1) 缺失或错误的 X-Service-Key 全部 401
    assert client.put("/v1/internal/providers/snapshot", json=_make_snapshot()).status_code == 401
    assert client.post("/v1/internal/providers/probe", json={
        "capability": "CHAT_MAIN", "protocol": "OPENAI_COMPAT",
        "baseUrl": "https://api.example.com/v1", "apiKey": "sk-secret", "model": "m1",
    }).status_code == 401
    assert client.get("/v1/internal/providers/health").status_code == 401
    assert client.post("/v1/internal/providers/reset-health", json={}).status_code == 401
    assert client.get("/v1/internal/providers/health", headers={"X-Service-Key": "wrong-key-12345678901234"}).status_code == 401

    # 2) SSRF 地址（云元数据 169.254.169.254 / 内网 IP）被 400 拒绝且不回显密钥
    secret_key = "sk-ultra-secret-must-never-echo-9999"
    bad_snap = _make_snapshot(
        revision=1,
        providers=[
            {
                "providerId": "evil",
                "name": "Evil",
                "protocol": "OPENAI_COMPAT",
                "baseUrl": "http://169.254.169.254/latest/meta-data",
                "enabled": True,
                "keys": [{"keyId": "ek", "label": "k", "apiKey": secret_key, "keyMask": "sk-****9999", "weight": 100, "status": "ACTIVE"}],
            }
        ],
    )
    ssrf_snap_resp = client.put("/v1/internal/providers/snapshot", headers=headers, json=bad_snap)
    assert ssrf_snap_resp.status_code == 400
    assert secret_key not in ssrf_snap_resp.text

    ssrf_probe_resp = client.post(
        "/v1/internal/providers/probe",
        headers=headers,
        json={
            "capability": "CHAT_MAIN",
            "protocol": "OPENAI_COMPAT",
            "baseUrl": "https://169.254.169.254/v1",
            "apiKey": secret_key,
            "model": "deepseek-chat",
        },
    )
    assert ssrf_probe_resp.status_code == 400
    assert secret_key not in ssrf_probe_resp.text

    # 3) 合法快照热生效，/health 返回 providerRevision 且 llmConfigured=True，绝不回显明文密钥
    good_snap = _make_snapshot(revision=7)
    snap_resp = client.put("/v1/internal/providers/snapshot", headers=headers, json=good_snap)
    assert snap_resp.status_code == 200
    snap_body = snap_resp.json()
    assert snap_body["applied"] is True
    assert snap_body["currentRevision"] == 7
    assert snap_body["providerCount"] == 2
    assert "CHAT_MAIN" in snap_body["activeCapabilities"]
    assert "sk-p1-secret-key-1" not in snap_resp.text

    health_pub = client.get("/health").json()
    assert health_pub["providerRevision"] == 7
    assert health_pub["llmConfigured"] is True

    # 4) /probe 测速成功（兼容 max_tokens=1 的 finish_reason=length），且失败探活绝不污染生产熔断器
    class FakeProbeClient:
        mode = "ok"

        def __init__(self, *args, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def stream(self, method, url, *, headers=None, json=None, **kwargs):
            if FakeProbeClient.mode == "fail":
                return _FakeStreamResponse(status_code=402, body_text=f"raw secret {secret_key} balance low")
            if url.endswith("/embeddings"):
                return _FakeStreamResponse(status_code=200, json_body={"data": [{"index": 0, "embedding": [0.1, 0.2]}]})
            if url.endswith("/rerank"):
                return _FakeStreamResponse(status_code=200, json_body={"results": [{"index": 0, "relevance_score": 0.9}]})
            return _FakeStreamResponse(
                status_code=200,
                chunks=[_sse_payload("h", finish_reason="length"), b"data: [DONE]\n\n"],
            )

    monkeypatch.setattr("app.provider_router.httpx.Client", FakeProbeClient)

    p_chat = client.post(
        "/v1/internal/providers/probe",
        headers=headers,
        json={"capability": "CHAT_MAIN", "protocol": "OPENAI_COMPAT", "baseUrl": "https://p1.example.com/v1", "apiKey": secret_key, "model": "deepseek-chat"},
    )
    assert p_chat.status_code == 200
    assert p_chat.json()["ok"] is True
    assert p_chat.json()["ttftMs"] >= 1
    assert secret_key not in p_chat.text

    p_emb = client.post(
        "/v1/internal/providers/probe",
        headers=headers,
        json={"capability": "EMBEDDING", "protocol": "OPENAI_COMPAT", "baseUrl": "https://p1.example.com/v1", "apiKey": secret_key, "model": "emb-v1"},
    )
    assert p_emb.status_code == 200 and p_emb.json()["ok"] is True

    p_rr = client.post(
        "/v1/internal/providers/probe",
        headers=headers,
        json={"capability": "RERANKER", "protocol": "OPENAI_COMPAT", "baseUrl": "https://p1.example.com/v1", "apiKey": secret_key, "model": "rr-v1"},
    )
    assert p_rr.status_code == 200 and p_rr.json()["ok"] is True

    # 探活失败多次，绝不污染生产健康态，且响应不泄露上游原文或密钥
    FakeProbeClient.mode = "fail"
    for _ in range(5):
        p_fail = client.post(
            "/v1/internal/providers/probe",
            headers=headers,
            json={"capability": "CHAT_MAIN", "protocol": "OPENAI_COMPAT", "baseUrl": "https://p1.example.com/v1", "apiKey": secret_key, "model": "deepseek-chat"},
        )
        assert p_fail.status_code == 200
        body = p_fail.json()
        assert body["ok"] is False
        assert body["httpStatus"] == 402
        assert body["errorCategory"] == ERROR_AUTH_OR_BILLING
        assert secret_key not in p_fail.text
        assert "raw secret" not in p_fail.text

    prod_health = client.get("/v1/internal/providers/health", headers=headers).json()
    assert prod_health["currentRevision"] == 7
    assert all(k["state"] == "HEALTHY" and k["failureCount"] == 0 for k in prod_health["keys"])

    # 5) 模拟生产 k1 耗尽，调用 /reset-health 立即恢复 HEALTHY
    k1_cand = app.state.provider_router.resolve_plan("CHAT_MAIN").candidates[0]
    app.state.provider_router.record_failure(k1_cand, _http_status_error(402), is_probe=False, generation=0)
    before_reset = {k["keyId"]: k for k in client.get("/v1/internal/providers/health", headers=headers).json()["keys"]}
    assert before_reset["k1"]["state"] == "EXHAUSTED"

    reset_resp = client.post(
        "/v1/internal/providers/reset-health",
        headers=headers,
        json={"capability": "CHAT_MAIN", "providerId": "p1", "keyId": "k1"},
    )
    assert reset_resp.status_code == 200
    assert reset_resp.json() == {"resetCount": 1, "currentRevision": 7}

    after_reset = {k["keyId"]: k for k in client.get("/v1/internal/providers/health", headers=headers).json()["keys"]}
    assert after_reset["k1"]["state"] == "HEALTHY"
    assert after_reset["k1"]["cooldownRemainingSec"] == 0


def test_embedding_routed_failover_and_dimensions_and_model_tag(tmp_path: Path, monkeypatch):
    provider = Provider(_make_settings(tmp_path))
    snap = _make_snapshot(
        revision=2,
        policies=[
            {
                "capability": "EMBEDDING",
                "strategy": "PRIORITY_FAILOVER",
                "maxAttempts": 3,
                "targets": [
                    {"targetId": "te1", "providerId": "p1", "upstreamModel": "bge-m3", "priority": 10, "weight": 100, "dimensions": 512, "enabled": True},
                    {"targetId": "te2", "providerId": "p2", "upstreamModel": "qwen-emb", "priority": 20, "weight": 100, "dimensions": 512, "enabled": True},
                ],
            }
        ],
    )
    provider.router.apply_snapshot(snap)
    assert provider.is_embedding_configured is True
    assert provider.vector_mode == "REMOTE_EMBEDDING"
    assert provider.active_model_tag == "bge-m3@512d"

    seen_auths: list[str] = []
    seen_dims: list[Any] = []

    class FakeEmbedClient:
        def __init__(self, *args, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def stream(self, method, url, *, headers=None, json=None, **kwargs):
            auth = (headers or {}).get("Authorization", "")
            seen_auths.append(auth)
            seen_dims.append((json or {}).get("dimensions"))
            if auth == "Bearer sk-p1-secret-key-1":
                return _FakeStreamResponse(status_code=402)
            return _FakeStreamResponse(
                status_code=200,
                json_body={"data": [{"index": 0, "embedding": [0.25, 0.75]}]},
            )

    monkeypatch.setattr("app.provider.httpx.Client", FakeEmbedClient)
    vecs = provider.embed(["无糖乌龙茶"], input_type="query")
    assert vecs == [[0.25, 0.75]]
    assert seen_auths == ["Bearer sk-p1-secret-key-1", "Bearer sk-p1-secret-key-2"]
    assert seen_dims == [512, 512]


def test_chat_fast_routes_through_engine_and_transient_circuit_open_resets(tmp_path: Path, monkeypatch):
    from app.engine import query_rewrite
    from app.retrieval import KnowledgeStore

    settings = _make_settings(tmp_path)  # 注意：.env 无 llm_key
    store = KnowledgeStore(settings)
    snap = _make_snapshot(
        revision=3,
        cb_threshold=2,
        cb_cooldown=30,
        policies=[
            {
                "capability": "CHAT_FAST",
                "strategy": "PRIORITY_FAILOVER",
                "maxAttempts": 2,
                "cbFailureThreshold": 2,
                "cbCooldownSeconds": 30,
                "targets": [
                    {"targetId": "tf1", "providerId": "p1", "upstreamModel": "fast-model-v1", "priority": 10, "weight": 100, "enabled": True},
                ],
            }
        ],
    )
    store.provider.router.apply_snapshot(snap)
    assert store.provider.is_fast_chat_configured is True

    used_models: list[str] = []

    class FakeFastClient:
        fail_mode = False

        def __init__(self, *args, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def stream(self, method, url, *, headers=None, json=None, **kwargs):
            used_models.append((json or {}).get("model", ""))
            if FakeFastClient.fail_mode:
                return _FakeStreamResponse(status_code=503)
            return _FakeStreamResponse(
                status_code=200,
                json_body={"choices": [{"message": {"content": '{"query":"无糖乌龙茶"}'}}]},
            )

    monkeypatch.setattr("app.provider.httpx.Client", FakeFastClient)
    rewritten = query_rewrite("再换个便宜点的", [{"role": "user", "content": "推荐无糖乌龙茶"}], store)
    assert rewritten == "无糖乌龙茶"
    assert used_models == ["fast-model-v1"]

    # 连续两次 503 触发 k1 的复用 EndpointCircuitBreaker 进入 CIRCUIT_OPEN
    c_k1 = store.provider.router.resolve_plan("CHAT_FAST").candidates[0]
    for _ in range(2):
        is_probe, gen = store.provider.router.acquire_candidate(c_k1, lambda: LlmCircuitOpenError("open"))
        store.provider.router.record_failure(c_k1, _http_status_error(503), is_probe=is_probe, generation=gen)
    health_open = {k["keyId"]: k for k in store.provider.router.health_snapshot()["keys"]}
    assert health_open["k1"]["state"] == "CIRCUIT_OPEN"
    assert health_open["k1"]["cooldownRemainingSec"] >= 1

    store.provider.router.reset_health("CHAT_FAST", "p1", "k1")
    health_fixed = {k["keyId"]: k for k in store.provider.router.health_snapshot()["keys"]}
    assert health_fixed["k1"]["state"] == "HEALTHY"


# ---------------------------------------------------------------------------
# 8. 架构适应度自检：确保 provider_router.py 未手写熔断状态机
# ---------------------------------------------------------------------------

def test_provider_router_has_no_hand_rolled_circuit_state_machine():
    router_src = (Path(__file__).resolve().parent.parent / "app" / "provider_router.py").read_text(encoding="utf-8")
    assert "EndpointCircuitBreaker" in router_src
    assert ("HALF" + "_OPEN") not in router_src.upper()


# ---------------------------------------------------------------------------
# 9. V2 控制面：统一校验边界、6 项运行时 Bug 修复、兼容适配、模型发现、演练与观测
# ---------------------------------------------------------------------------

def test_v2_validation_bounds_and_security_headers_paths(tmp_path: Path):
    app = create_app(_make_settings(tmp_path))
    client = TestClient(app)
    headers = {"X-Service-Key": SERVICE_KEY}

    # 1) 统一上界：readTimeoutMs=300000, firstTokenTimeoutMs=120000, cbCooldownSeconds=3600 全部通过且不被旧 120000/60000/600 截断
    snap = _make_snapshot(
        revision=10,
        providers=[
            {
                "providerId": "p-wide",
                "name": "WideTimeout",
                "protocol": "OPENAI_COMPAT",
                "baseUrl": "https://wide.example.com/v1",
                "connectTimeoutMs": 60000,
                "readTimeoutMs": 300000,
                "enabled": True,
                "extraHeaders": {"HTTP-Referer": "https://campus.edu", "X-Title": "CampusGuide"},
                "endpointPaths": {
                    "chatPath": "/custom/chat",
                    "embeddingPath": "/custom/embed",
                    "rerankPath": "/custom/rerank",
                    "modelsPath": "/custom/models",
                },
                "compatOptions": {
                    "rerankAdapter": "DASHSCOPE",
                    "tokenParam": "MAX_COMPLETION_TOKENS",
                    "supportsJsonMode": False,
                    "supportsStreamUsage": True,
                },
                "keys": [{"keyId": "kw1", "label": "k", "apiKey": "sk-wide-1", "keyMask": "sk-****de-1", "weight": 100, "status": "ACTIVE"}],
            }
        ],
        policies=[
            {
                "capability": "CHAT_MAIN",
                "strategy": "PRIORITY_FAILOVER",
                "maxAttempts": 10,
                "firstTokenTimeoutMs": 120000,
                "fallbackToEnv": True,
                "cbFailureThreshold": 20,
                "cbCooldownSeconds": 3600,
                "targets": [{"targetId": "tw1", "providerId": "p-wide", "upstreamModel": "o3-mini", "priority": 10, "weight": 100, "enabled": True}],
            }
        ],
    )
    resp = client.put("/v1/internal/providers/snapshot", headers=headers, json=snap)
    assert resp.status_code == 200
    assert resp.json()["applied"] is True
    plan = app.state.provider_router.resolve_plan("CHAT_MAIN")
    cand = plan.candidates[0]
    assert cand.read_timeout_ms == 300000
    assert cand.first_token_timeout_ms == 120000
    assert cand.cb_cooldown_seconds == 3600
    assert cand.extra_headers == {"HTTP-Referer": "https://campus.edu", "X-Title": "CampusGuide"}
    assert cand.endpoint_paths["chatPath"] == "/custom/chat"
    assert cand.compat_options["rerankAdapter"] == "DASHSCOPE"

    # 2) 严格拒绝受保护头名、CRLF 注入、超 16 项及非法 endpointPaths
    for bad_hdr in (
        {"Authorization": "Bearer evil"},
        {"Host": "evil.com"},
        {"Cookie": "a=b"},
        {"Set-Cookie": "a=b"},
        {"Content-Length": "10"},
        {"Transfer-Encoding": "chunked"},
        {"Connection": "keep-alive"},
        {"traceparent": "00-11111111111111111111111111111111-1111111111111111-01"},
        {"tracestate": "a=1"},
        {"X-Forwarded-For": "127.0.0.1"},
        {"X-Real-IP": "127.0.0.1"},
        {"Proxy-Authorization": "Basic abc"},
        {"X-Inject": "ok\r\nEvil: 1"},
        {"Bad Header": "v"},
        {f"X-H-{i}": "v" for i in range(17)},
    ):
        bad_snap = _make_snapshot(
            revision=11,
            providers=[{**snap["providers"][0], "extraHeaders": bad_hdr}],
            policies=snap["policies"],
        )
        assert client.put("/v1/internal/providers/snapshot", headers=headers, json=bad_snap).status_code == 400

    for bad_paths in (
        {"chatPath": "no-leading-slash"},
        {"chatPath": "/a/../b"},
        {"chatPath": "/has space"},
        {"chatPath": "/https://evil"},
        {"chatPath": "/chat?x=1"},
        {"chatPath": "/chat#frag"},
        {"chatPath": "/" + "a" * 165},
        {"unknownPath": "/x"},
    ):
        bad_snap = _make_snapshot(
            revision=11,
            providers=[{**snap["providers"][0], "endpointPaths": bad_paths}],
            policies=snap["policies"],
        )
        assert client.put("/v1/internal/providers/snapshot", headers=headers, json=bad_snap).status_code == 400


def test_v2_bug2_true_timeout_enforcement_and_first_token_timeout(tmp_path: Path, monkeypatch):
    # 1) Stream: first_token_timeout_ms 与 cand.read_timeout_ms 实际下发至 httpx.Timeout，不被 llm_timeout_seconds(30s) 截断
    provider = Provider(_make_settings(tmp_path, llm_timeout_seconds=30))
    snap = _make_snapshot(
        revision=2,
        providers=[
            {
                "providerId": "p1",
                "name": "P1",
                "protocol": "OPENAI_COMPAT",
                "baseUrl": "https://p1.example.com/v1",
                "connectTimeoutMs": 4000,
                "readTimeoutMs": 95000,
                "enabled": True,
                "keys": [{"keyId": "k1", "label": "k1", "apiKey": "sk-p1", "keyMask": "sk-****p1", "weight": 100, "status": "ACTIVE"}],
            },
            {
                "providerId": "p2",
                "name": "P2",
                "protocol": "OPENAI_COMPAT",
                "baseUrl": "https://p2.example.com/v1",
                "connectTimeoutMs": 3000,
                "readTimeoutMs": 45000,
                "enabled": True,
                "keys": [{"keyId": "k2", "label": "k2", "apiKey": "sk-p2", "keyMask": "sk-****p2", "weight": 100, "status": "ACTIVE"}],
            },
        ],
        policies=[
            {
                "capability": "CHAT_MAIN",
                "strategy": "PRIORITY_FAILOVER",
                "maxAttempts": 2,
                "firstTokenTimeoutMs": 5000,
                "targets": [
                    {"targetId": "t1", "providerId": "p1", "upstreamModel": "m1", "priority": 10, "weight": 100, "enabled": True},
                    {"targetId": "t2", "providerId": "p2", "upstreamModel": "m2", "priority": 20, "weight": 100, "enabled": True},
                ],
            },
            {
                "capability": "EMBEDDING",
                "strategy": "PRIORITY_FAILOVER",
                "maxAttempts": 1,
                "targets": [{"targetId": "te1", "providerId": "p1", "upstreamModel": "emb-1", "priority": 10, "weight": 100, "enabled": True}],
            },
            {
                "capability": "RERANKER",
                "strategy": "PRIORITY_FAILOVER",
                "maxAttempts": 1,
                "targets": [{"targetId": "tr1", "providerId": "p2", "upstreamModel": "rr-1", "priority": 10, "weight": 100, "enabled": True}],
            },
            {
                "capability": "VISION",
                "strategy": "PRIORITY_FAILOVER",
                "maxAttempts": 1,
                "targets": [{"targetId": "tv1", "providerId": "p2", "upstreamModel": "vl-1", "priority": 10, "weight": 100, "enabled": True}],
            },
        ],
    )
    provider.router.apply_snapshot(snap)

    seen_timeouts: list[httpx.Timeout] = []

    class CaptureTimeoutClient:
        def __init__(self, *args, timeout=None, **kwargs):
            if isinstance(timeout, httpx.Timeout):
                seen_timeouts.append(timeout)

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def stream(self, method, url, *, headers=None, json=None, **kwargs):
            if url.endswith("/embeddings"):
                return _FakeStreamResponse(status_code=200, json_body={"data": [{"index": 0, "embedding": [0.1, 0.2]}]})
            if url.endswith("/rerank"):
                return _FakeStreamResponse(status_code=200, json_body={"results": [{"index": 0, "relevance_score": 0.9}]})
            if json and isinstance(json.get("messages", [{}])[-1].get("content"), list):
                return _FakeStreamResponse(
                    status_code=200,
                    json_body={"choices": [{"message": {"content": '{"itemName":"台灯","categoryCode":"daily","keywords":["台灯"],"summary":"护眼台灯"}'}}]},
                )
            return _FakeStreamResponse(
                status_code=200,
                chunks=[_sse_payload("ok", finish_reason="stop"), b"data: [DONE]\n\n"],
            )

    monkeypatch.setattr("app.provider.httpx.Client", CaptureTimeoutClient)
    monkeypatch.setattr("app.reranker.httpx.Client", CaptureTimeoutClient)
    monkeypatch.setattr("app.image_search.httpx.Client", CaptureTimeoutClient)

    # Stream: init_read = min(first_token_timeout_ms=5s, cand_read=95s) == 5.0s
    assert "".join(provider.stream_complete("sys", {"q": "hi"}, json_mode=False)) == "ok"
    assert seen_timeouts[-1].read <= 5.1

    # Embed: respects cand read_timeout_ms=95s (NOT capped at 25s!)
    assert provider.embed(["测试"]) == [[0.1, 0.2]]
    assert seen_timeouts[-1].read >= 90.0

    # Reranker: respects cand read_timeout_ms=45s (NOT capped at 15s!)
    rr = CrossEncoderReranker(provider.settings, provider_router=provider.router)
    rr.rerank("台灯", [RerankCandidate(item_id="i1", title="台灯", spec_key="", text="护眼", external_allowed=True)])
    assert seen_timeouts[-1].read >= 40.0

    # Vision: respects cand read_timeout_ms=45s (NOT capped at 12s!)
    from app.image_search import vision_analyze_image
    vis = vision_analyze_image(provider.settings, TINY_PNG, "image/png", provider_router=provider.router)
    assert vis is not None and vis["recognizedName"] == "台灯"
    assert seen_timeouts[-1].read >= 40.0


def test_v2_bug3_embedding_failover_redis_cache_isolation_and_full_reembed(tmp_path: Path, monkeypatch):
    provider = Provider(_make_settings(tmp_path))
    snap = _make_snapshot(
        revision=3,
        policies=[
            {
                "capability": "EMBEDDING",
                "strategy": "PRIORITY_FAILOVER",
                "maxAttempts": 3,
                "targets": [
                    {"targetId": "te1", "providerId": "p1", "upstreamModel": "bge-m3", "priority": 10, "weight": 100, "dimensions": 512, "enabled": True},
                    {"targetId": "te2", "providerId": "p2", "upstreamModel": "qwen-emb-v3", "priority": 20, "weight": 100, "dimensions": 512, "enabled": True},
                ],
            }
        ],
    )
    provider.router.apply_snapshot(snap)

    # 预置主模型 bge-m3@512d 对文本 "A" 的 Redis 缓存命中
    primary_key_a = provider._core._embed_cache_key("A", "passage")
    fake_store: dict[str, Any] = {primary_key_a: [1.0, 0.0]}
    set_calls: list[list[tuple[str, list[float]]]] = []

    monkeypatch.setattr(provider._core.redis_cache, "get_json_many", lambda keys: {k: fake_store[k] for k in keys if k in fake_store})
    monkeypatch.setattr(provider._core.redis_cache, "set_json_many", lambda items, ttl_seconds=86400: set_calls.append(list(items)))
    monkeypatch.setattr("app.provider._is_real_httpx_client", lambda: True)

    sent_batches: list[tuple[str, list[str]]] = []

    class FakeEmbedFailoverClient:
        def __init__(self, *args, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def stream(self, method, url, *, headers=None, json=None, **kwargs):
            model = (json or {}).get("model", "")
            inputs = list((json or {}).get("input", []))
            sent_batches.append((model, inputs))
            if model == "bge-m3":
                return _FakeStreamResponse(status_code=402)
            # 备用模型 qwen-emb-v3 返回另一向量空间 [0.0, 9.0 + i]
            data = [{"index": i, "embedding": [0.0, 9.0 + i]} for i in range(len(inputs))]
            return _FakeStreamResponse(status_code=200, json_body={"data": data, "usage": {"prompt_tokens": 12, "total_tokens": 12}})

    monkeypatch.setattr("app.provider.httpx.Client", FakeEmbedFailoverClient)
    # p1 有 k1/k2 两个 key 都 402 -> 溢出到 p2 (qwen-emb-v3)
    vecs = provider.embed(["A", "B"], input_type="passage")

    # 1) 故障转移到不同模型时，必须对全量 ["A", "B"] 重算，绝不将 bge-m3 的缓存 [1.0, 0.0] 与 qwen-emb-v3 混拼！
    assert ("qwen-emb-v3", ["A", "B"]) in sent_batches
    assert vecs == [[0.0, 9.0], [0.0, 10.0]]
    # 2) 绝不把 qwen-emb-v3 的向量写入 bge-m3@512d 的 Redis 缓存键！
    assert set_calls == []


def test_v2_bug4_health_accuracy_disabled_ewma_none_tokens_and_midstream_telemetry(tmp_path: Path, monkeypatch):
    provider = Provider(_make_settings(tmp_path))
    snap = _make_snapshot(
        revision=4,
        providers=[
            {
                "providerId": "p1",
                "name": "Primary",
                "protocol": "OPENAI_COMPAT",
                "baseUrl": "https://p1.example.com/v1",
                "enabled": True,
                "keys": [
                    {"keyId": "k-active", "label": "active", "apiKey": "sk-act", "keyMask": "sk-****ct", "weight": 100, "status": "ACTIVE"},
                    {"keyId": "k-disabled", "label": "disabled", "apiKey": "sk-dis", "keyMask": "sk-****is", "weight": 100, "status": "DISABLED"},
                ],
            }
        ],
        policies=[
            {
                "capability": "CHAT_MAIN",
                "strategy": "PRIORITY_FAILOVER",
                "maxAttempts": 2,
                "targets": [{"targetId": "t1", "providerId": "p1", "upstreamModel": "m1", "priority": 10, "weight": 100, "enabled": True}],
            }
        ],
    )
    provider.router.apply_snapshot(snap)

    # 1) DISABLED 密钥上报 state="DISABLED" 且不在活跃候选链中；无样本时 ewmaTtftMs 为 None（绝非 0）
    plan = provider.router.resolve_plan("CHAT_MAIN")
    assert [c.key_id for c in plan.candidates] == ["k-active"]
    h0 = {k["keyId"]: k for k in provider.router.health_snapshot()["keys"]}
    assert h0["k-disabled"]["state"] == "DISABLED"
    assert h0["k-active"]["state"] == "HEALTHY"
    assert h0["k-active"]["ewmaTtftMs"] is None
    assert h0["k-active"]["circuitState"] == "CLOSED"
    assert h0["k-active"]["failuresInWindow"] == 0
    assert h0["k-active"]["promptTokens"] == 0
    assert h0["k-active"]["completionTokens"] == 0
    assert h0["k-active"]["totalTokens"] == 0
    assert h0["k-active"]["lastSuccessAt"] is None
    assert h0["k-active"]["lastFailureAt"] is None

    # 2) 首包后中断流式响应仍计入 failureCount、lastFailureAt 与 FAILED 观测事件
    class FakeMidBreakClient:
        def __init__(self, *args, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def stream(self, method, url, *, headers=None, json=None, **kwargs):
            return _FakeStreamResponse(
                status_code=200,
                chunks=[_sse_payload("第一段"), _sse_payload("第二段")],
                fail_after_chunks=1,
                fail_exc=httpx.RemoteProtocolError("drop"),
            )

    monkeypatch.setattr("app.provider.httpx.Client", FakeMidBreakClient)
    out: list[str] = []
    with pytest.raises(httpx.HTTPError):
        for piece in provider.stream_complete("sys", {"q": "hi"}, json_mode=False):
            out.append(piece)
    assert out == ["第一段"]
    h1 = {k["keyId"]: k for k in provider.router.health_snapshot()["keys"]}
    assert h1["k-active"]["failureCount"] == 1
    assert h1["k-active"]["lastFailureAt"] is not None
    obs = provider.router.observability_snapshot()
    assert obs["summary"]["failedRequests"] == 1
    assert obs["recentEvents"][0]["outcome"] == "FAILED"


def test_v2_bug5_probes_compat_dashscope_rerank_usage_and_reasoning_content(tmp_path: Path, monkeypatch):
    app = create_app(_make_settings(tmp_path))
    client = TestClient(app)
    headers = {"X-Service-Key": SERVICE_KEY}

    captured: list[dict[str, Any]] = []

    class FakeCompatClient:
        def __init__(self, *args, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def stream(self, method, url, *, headers=None, json=None, **kwargs):
            captured.append({"method": method, "url": url, "headers": dict(headers or {}), "json": json})
            if "/embeddings" in url:
                return _FakeStreamResponse(
                    status_code=200,
                    json_body={"data": [{"index": 0, "embedding": [0.1, 0.2, 0.3, 0.4]}]},
                )
            if "text-rerank" in url:
                return _FakeStreamResponse(
                    status_code=200,
                    json_body={"output": {"results": [{"index": 0, "relevance_score": 0.92}]}, "usage": {"total_tokens": 15}},
                )
            # Chat/Vision SSE: 先发 reasoning_content，再发 content 与 usage
            reasoning_chunk = f'data: {json_dumps({"choices": [{"delta": {"reasoning_content": "先思考一下"}, "finish_reason": None}]})}\n\n'.encode("utf-8")
            answer_chunk = f'data: {json_dumps({"choices": [{"delta": {"content": "正式回答"}, "finish_reason": "stop"}]})}\n\n'.encode("utf-8")
            usage_chunk = f'data: {json_dumps({"choices": [], "usage": {"prompt_tokens": 21, "completion_tokens": 14, "total_tokens": 35}})}\n\n'.encode("utf-8")
            return _FakeStreamResponse(status_code=200, chunks=[reasoning_chunk, answer_chunk, usage_chunk, b"data: [DONE]\n\n"])

    json_dumps = lambda obj: json.dumps(obj, ensure_ascii=False)
    monkeypatch.setattr("app.provider_router.httpx.Client", FakeCompatClient)
    monkeypatch.setattr("app.provider.httpx.Client", FakeCompatClient)
    monkeypatch.setattr("app.reranker.httpx.Client", FakeCompatClient)

    # 1) VISION probe 发送真实 1x1 PNG data URI 并透传 extraHeaders
    r_vis = client.post(
        "/v1/internal/providers/probe",
        headers=headers,
        json={
            "capability": "VISION",
            "protocol": "OPENAI_COMPAT",
            "baseUrl": "https://vis.example.com/v1",
            "apiKey": "sk-vis-key",
            "model": "qwen-vl-max",
            "extraHeaders": {"X-App-Source": "campus-v2"},
        },
    )
    assert r_vis.status_code == 200 and r_vis.json()["ok"] is True
    assert r_vis.json()["detectedDimensions"] is None
    vis_req = captured[-1]
    assert vis_req["headers"]["X-App-Source"] == "campus-v2"
    img_part = vis_req["json"]["messages"][0]["content"][1]
    assert img_part["type"] == "image_url"
    assert img_part["image_url"]["url"].startswith("data:image/png;base64,iVBORw0KGgo")

    # 2) EMBEDDING probe 发送 dimensions + nvidia 字段并返回 detectedDimensions
    r_emb = client.post(
        "/v1/internal/providers/probe",
        headers=headers,
        json={
            "capability": "EMBEDDING",
            "protocol": "OPENAI_COMPAT",
            "baseUrl": "https://nv.example.com/v1",
            "apiKey": "sk-nv-key",
            "model": "nvidia/nv-embedqa-e5-v5",
            "dimensions": 512,
        },
    )
    assert r_emb.status_code == 200
    assert r_emb.json()["ok"] is True
    assert r_emb.json()["detectedDimensions"] == 4
    assert captured[-1]["json"]["dimensions"] == 512
    assert captured[-1]["json"]["input_type"] == "query"
    assert captured[-1]["json"]["truncate"] == "END"

    # 3) RERANKER probe + 实时 CrossEncoderReranker 均支持 DashScope 适配器与 output.results 解析
    r_rr = client.post(
        "/v1/internal/providers/probe",
        headers=headers,
        json={
            "capability": "RERANKER",
            "protocol": "OPENAI_COMPAT",
            "baseUrl": "https://dashscope.aliyuncs.com/compatible-mode/v1",
            "apiKey": "sk-dash-key",
            "model": "gte-rerank",
            "extraHeaders": {"X-DashScope-Test": "1"},
            "compatOptions": {"rerankAdapter": "DASHSCOPE"},
        },
    )
    assert r_rr.status_code == 200 and r_rr.json()["ok"] is True
    assert captured[-1]["url"] == "https://dashscope.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank"
    assert captured[-1]["json"]["input"]["query"] == "ping"
    assert captured[-1]["json"]["parameters"]["return_documents"] is False

    # 4) Chat 流式：supportsStreamUsage -> stream_options.include_usage, tokenParam, reasoning_content 不泄露到回答流但记入用量
    snap = _make_snapshot(
        revision=5,
        providers=[
            {
                "providerId": "p-ds",
                "name": "DeepSeek",
                "protocol": "OPENAI_COMPAT",
                "baseUrl": "https://ds.example.com/v1",
                "enabled": True,
                "extraHeaders": {"X-Title": "CampusShop"},
                "compatOptions": {
                    "rerankAdapter": "DASHSCOPE",
                    "tokenParam": "AUTO",
                    "supportsJsonMode": False,
                    "supportsStreamUsage": True,
                },
                "keys": [{"keyId": "kds1", "label": "main", "apiKey": "sk-ds-1", "keyMask": "sk-****ds-1", "weight": 100, "status": "ACTIVE"}],
            }
        ],
        policies=[
            {
                "capability": "CHAT_MAIN",
                "strategy": "PRIORITY_FAILOVER",
                "targets": [{"targetId": "tc1", "providerId": "p-ds", "upstreamModel": "o3-mini", "priority": 10, "weight": 100, "enabled": True}],
            },
            {
                "capability": "RERANKER",
                "strategy": "PRIORITY_FAILOVER",
                "targets": [{"targetId": "tr1", "providerId": "p-ds", "upstreamModel": "gte-rerank", "priority": 10, "weight": 100, "enabled": True}],
            },
        ],
    )
    assert client.put("/v1/internal/providers/snapshot", headers=headers, json=snap).status_code == 200

    chunks = list(app.state.store.provider.stream_complete("sys", {"q": "推荐台灯"}, json_mode=True))
    assert chunks == ["正式回答"]
    chat_req = captured[-1]
    assert chat_req["headers"]["X-Title"] == "CampusShop"
    assert "max_completion_tokens" in chat_req["json"]
    assert "response_format" not in chat_req["json"]
    assert chat_req["json"]["stream_options"] == {"include_usage": True}

    h_after = {(k["capability"], k["keyId"]): k for k in app.state.provider_router.health_snapshot()["keys"]}
    assert h_after[("CHAT_MAIN", "kds1")]["promptTokens"] == 21
    assert h_after[("CHAT_MAIN", "kds1")]["completionTokens"] == 14
    assert h_after[("CHAT_MAIN", "kds1")]["totalTokens"] == 35

    rr_out = app.state.store.reranker.rerank(
        "台灯",
        [RerankCandidate(item_id="d1", title="护眼台灯", spec_key="充电", text="宿舍", external_allowed=True)],
    )
    assert rr_out[0].source == "REMOTE_RERANKER"
    assert captured[-1]["url"].endswith("/api/v1/services/rerank/text-rerank/text-rerank")


def test_v2_bug6_db_routed_milvus_without_static_env_embedding(tmp_path: Path):
    from app.retrieval import KnowledgeStore

    s = _make_settings(
        tmp_path,
        milvus_uri="https://milvus.example.test",
        milvus_token="milvus-token",
    )
    s.validate()
    store = KnowledgeStore(s)
    try:
        # 启动时无静态 EMBEDDING_* -> vector_backend 为 local
        assert store.vector_backend == "local"
        # 推送 DB EMBEDDING 路由快照后实时切换为 milvus
        store.provider.router.apply_snapshot(
            _make_snapshot(
                revision=1,
                policies=[
                    {
                        "capability": "EMBEDDING",
                        "strategy": "PRIORITY_FAILOVER",
                        "targets": [{"targetId": "te1", "providerId": "p1", "upstreamModel": "bge-m3", "priority": 10, "weight": 100, "dimensions": 1024, "enabled": True}],
                    }
                ],
            )
        )
        assert store.provider.is_embedding_configured is True
        assert store.vector_backend == "milvus"
    finally:
        store.close()


def test_v2_discover_models_3tier_classification_and_safety(tmp_path: Path, monkeypatch):
    app = create_app(_make_settings(tmp_path))
    client = TestClient(app)
    headers = {"X-Service-Key": SERVICE_KEY}
    secret = "sk-discover-super-secret-8888"

    # 1) 401 & SSRF 400
    assert client.post("/v1/internal/providers/discover-models", json={"baseUrl": "https://api.example.com/v1", "apiKey": secret}).status_code == 401
    bad_ssrf = client.post(
        "/v1/internal/providers/discover-models",
        headers=headers,
        json={"baseUrl": "http://169.254.169.254/v1", "apiKey": secret},
    )
    assert bad_ssrf.status_code == 400
    assert secret not in bad_ssrf.text

    # 2) 3 层分类器完整覆盖
    seen_req: dict[str, Any] = {}

    class FakeDiscoverClient:
        mode = "ok"

        def __init__(self, *args, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def stream(self, method, url, *, headers=None, **kwargs):
            seen_req["method"] = method
            seen_req["url"] = url
            seen_req["headers"] = dict(headers or {})
            if FakeDiscoverClient.mode == "404":
                return _FakeStreamResponse(status_code=404, body_text=f"raw error {secret} not found")
            if FakeDiscoverClient.mode == "bad_json":
                return _FakeStreamResponse(status_code=200, json_body={"unexpected": "object"})
            return _FakeStreamResponse(
                status_code=200,
                json_body={
                    "data": [
                        {"id": "deepseek-chat", "owned_by": "deepseek", "context_length": 65536},
                        {"id": "deepseek-reasoner", "owned_by": "deepseek", "context_window": 131072},
                        {"id": "openai/gpt-4o-mini", "owned_by": "openai", "architecture": {"input_modalities": ["text", "image"]}, "context_length": 128000},
                        {"id": "BAAI/bge-m3", "owned_by": "baai"},
                        {"id": "text-embedding-3-large", "owned_by": "openai"},
                        {"id": "BAAI/bge-reranker-v2-m3", "owned_by": "baai"},
                        {"id": "qwen2.5-7b-instruct", "owned_by": "qwen"},
                    ]
                },
            )

    monkeypatch.setattr("app.provider_router.httpx.Client", FakeDiscoverClient)

    r_ok = client.post(
        "/v1/internal/providers/discover-models",
        headers=headers,
        json={
            "baseUrl": "https://openrouter.ai/api/v1",
            "apiKey": secret,
            "extraHeaders": {"HTTP-Referer": "https://campus.edu"},
            "endpointPaths": {"modelsPath": "/custom/models"},
        },
    )
    assert r_ok.status_code == 200
    assert secret not in r_ok.text
    assert seen_req["method"] == "GET"
    assert seen_req["url"] == "https://openrouter.ai/api/v1/custom/models"
    assert seen_req["headers"]["HTTP-Referer"] == "https://campus.edu"
    body = r_ok.json()
    assert body["ok"] is True
    by_id = {m["modelId"]: m for m in body["models"]}
    assert by_id["deepseek-chat"]["capabilities"] == ["CHAT_MAIN"]
    assert by_id["deepseek-chat"]["contextLength"] == 65536
    assert "REASONING" in by_id["deepseek-reasoner"]["capabilities"]
    assert set(by_id["openai/gpt-4o-mini"]["capabilities"]) >= {"CHAT_MAIN", "CHAT_FAST", "VISION"}
    assert by_id["BAAI/bge-m3"]["capabilities"] == ["EMBEDDING"]
    assert by_id["BAAI/bge-m3"]["suggestedDimensions"] == 1024
    assert by_id["text-embedding-3-large"]["suggestedDimensions"] == 3072
    assert by_id["BAAI/bge-reranker-v2-m3"]["capabilities"] == ["RERANKER"]
    assert "CHAT_FAST" in by_id["qwen2.5-7b-instruct"]["capabilities"]

    # 3) 上游 404 与非列表畸形响应安全兜底且零泄露
    FakeDiscoverClient.mode = "404"
    r_404 = client.post("/v1/internal/providers/discover-models", headers=headers, json={"baseUrl": "https://api.example.com/v1", "apiKey": secret})
    assert r_404.status_code == 200
    assert r_404.json()["ok"] is False and r_404.json()["httpStatus"] == 404
    assert secret not in r_404.text and "raw error" not in r_404.text

    FakeDiscoverClient.mode = "bad_json"
    r_bad = client.post("/v1/internal/providers/discover-models", headers=headers, json={"baseUrl": "https://api.example.com/v1", "apiKey": secret})
    assert r_bad.status_code == 200 and r_bad.json()["ok"] is False and r_bad.json()["models"] == []


def test_v2_playground_dry_fail_and_all_capabilities(tmp_path: Path, monkeypatch):
    app = create_app(_make_settings(tmp_path))
    client = TestClient(app)
    headers = {"X-Service-Key": SERVICE_KEY}

    assert client.post("/v1/internal/providers/playground", json={"capability": "CHAT_MAIN"}).status_code == 401

    snap = _make_snapshot(
        revision=6,
        policies=[
            {
                "capability": "CHAT_MAIN",
                "strategy": "PRIORITY_FAILOVER",
                "maxAttempts": 3,
                "targets": [
                    {"targetId": "t1", "providerId": "p1", "upstreamModel": "deepseek-chat", "priority": 10, "weight": 100, "enabled": True},
                    {"targetId": "t2", "providerId": "p2", "upstreamModel": "qwen-plus", "priority": 20, "weight": 100, "enabled": True},
                ],
            },
            {
                "capability": "EMBEDDING",
                "strategy": "PRIORITY_FAILOVER",
                "targets": [{"targetId": "te1", "providerId": "p1", "upstreamModel": "bge-m3", "priority": 10, "weight": 100, "dimensions": 512, "enabled": True}],
            },
            {
                "capability": "VISION",
                "strategy": "PRIORITY_FAILOVER",
                "targets": [{"targetId": "tv1", "providerId": "p1", "upstreamModel": "qwen-vl", "priority": 10, "weight": 100, "enabled": True}],
            },
            {
                "capability": "RERANKER",
                "strategy": "PRIORITY_FAILOVER",
                "targets": [{"targetId": "tr1", "providerId": "p1", "upstreamModel": "bge-reranker", "priority": 10, "weight": 100, "enabled": True}],
            },
        ],
    )
    assert client.put("/v1/internal/providers/snapshot", headers=headers, json=snap).status_code == 200

    json_dumps = json.dumps

    class FakePlaygroundClient:
        def __init__(self, *args, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def stream(self, method, url, *, headers=None, json=None, **kwargs):
            if url.endswith("/embeddings"):
                return _FakeStreamResponse(
                    status_code=200,
                    json_body={
                        "data": [
                            {"index": 0, "embedding": [1.0, 0.0, 0.0]},
                            {"index": 1, "embedding": [0.6, 0.8, 0.0]},
                        ],
                        "usage": {"prompt_tokens": 8, "total_tokens": 8},
                    },
                )
            if url.endswith("/rerank"):
                return _FakeStreamResponse(
                    status_code=200,
                    json_body={
                        "results": [
                            {"index": 1, "relevance_score": 0.4},
                            {"index": 0, "relevance_score": 0.95},
                            {"index": 2, "relevance_score": 0.1},
                        ]
                    },
                )
            if json and isinstance(json.get("messages", [{}])[0].get("content"), list):
                return _FakeStreamResponse(
                    status_code=200,
                    json_body={
                        "choices": [{"message": {"content": "图片为 1x1 像素示例图"}}],
                        "usage": {"prompt_tokens": 12, "completion_tokens": 9, "total_tokens": 21},
                    },
                )
            # CHAT_MAIN stream
            long_text = "推荐护眼台灯" * 300
            c1 = f'data: {json_dumps({"choices": [{"delta": {"content": long_text}, "finish_reason": "stop"}]}, ensure_ascii=False)}\n\n'.encode("utf-8")
            c2 = f'data: {json_dumps({"choices": [], "usage": {"prompt_tokens": 15, "completion_tokens": 40, "total_tokens": 55}})}\n\n'.encode("utf-8")
            return _FakeStreamResponse(status_code=200, chunks=[c1, c2, b"data: [DONE]\n\n"])

    monkeypatch.setattr("app.provider_router.httpx.Client", FakePlaygroundClient)

    # 1) CHAT_MAIN + simulatePrimaryFailure=True: hop1 模拟故障不污染生产熔断器，hop2 落到 P1 备号或 P2 成功
    # 注意：p1 有 2 个 key，因此 hop1 是 p1/k1 模拟失败，hop2 是 p1/k2 成功！
    pg_chat = client.post(
        "/v1/internal/providers/playground",
        headers=headers,
        json={"capability": "CHAT_MAIN", "prompt": "推荐台灯", "simulatePrimaryFailure": True},
    )
    assert pg_chat.status_code == 200
    body_chat = pg_chat.json()
    assert body_chat["ok"] is True
    assert len(body_chat["hops"]) == 2
    assert body_chat["hops"][0]["simulated"] is True
    assert body_chat["hops"][0]["errorCategory"] == "SIMULATED_FAILURE"
    assert body_chat["hops"][0]["httpStatus"] == 503
    assert body_chat["hops"][1]["ok"] is True
    assert len(body_chat["outputPreview"]) <= 1200
    assert body_chat["promptTokens"] == 15 and body_chat["completionTokens"] == 40
    assert body_chat["tokensPerSec"] is not None and body_chat["tokensPerSec"] > 0

    # 确认模拟首跳故障完全未污染生产健康度！
    h_prod = {k["keyId"]: k for k in client.get("/v1/internal/providers/health", headers=headers).json()["keys"]}
    assert h_prod["k1"]["state"] == "HEALTHY" and h_prod["k1"]["failureCount"] == 0

    # 2) EMBEDDING 余弦相似度与维度检测
    pg_emb = client.post(
        "/v1/internal/providers/playground",
        headers=headers,
        json={"capability": "EMBEDDING", "prompt": "无糖茶", "secondText": "乌龙茶"},
    )
    assert pg_emb.status_code == 200
    b_emb = pg_emb.json()
    assert b_emb["ok"] is True
    assert b_emb["detectedDimensions"] == 3
    assert b_emb["embeddingSimilarity"] == 0.6

    # 3) VISION 默认内置 PNG
    pg_vis = client.post("/v1/internal/providers/playground", headers=headers, json={"capability": "VISION"})
    assert pg_vis.status_code == 200 and pg_vis.json()["ok"] is True
    assert "示例图" in pg_vis.json()["outputPreview"]

    # 4) RERANKER 默认 3 条校园商品文档按得分降序返回
    pg_rr = client.post("/v1/internal/providers/playground", headers=headers, json={"capability": "RERANKER"})
    assert pg_rr.status_code == 200
    b_rr = pg_rr.json()
    assert b_rr["ok"] is True
    assert [item["index"] for item in b_rr["rerankResults"]] == [0, 1, 2]
    assert b_rr["rerankResults"][0]["score"] == 0.95


def test_v2_observability_ring_buffer_and_prometheus_provider_metrics(tmp_path: Path, monkeypatch):
    app = create_app(_make_settings(tmp_path))
    client = TestClient(app)
    headers = {"X-Service-Key": SERVICE_KEY}

    assert client.get("/v1/internal/providers/observability").status_code == 401

    assert client.put("/v1/internal/providers/snapshot", headers=headers, json=_make_snapshot(revision=9)).status_code == 200
    secret_prompt = "SUPER_SECRET_USER_PROMPT_999"

    class FakeObsClient:
        call_idx = 0

        def __init__(self, *args, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def stream(self, method, url, *, headers=None, json=None, **kwargs):
            FakeObsClient.call_idx += 1
            if FakeObsClient.call_idx == 1:
                return _FakeStreamResponse(status_code=402, body_text="secret raw upstream billing body")
            return _FakeStreamResponse(
                status_code=200,
                json_body={
                    "choices": [{"message": {"content": '{"answer":"ok"}'}}],
                    "usage": {"prompt_tokens": 100, "completion_tokens": 50, "total_tokens": 150},
                },
            )

    monkeypatch.setattr("app.provider.httpx.Client", FakeObsClient)
    # 触发一次 402 故障转移成功（FAILOVER_OK）和一次直接成功（OK）
    assert app.state.store.provider.complete("sys", {"question": secret_prompt}) == {"answer": "ok"}
    assert app.state.store.provider.complete("sys", {"question": secret_prompt}) == {"answer": "ok"}

    obs_resp = client.get("/v1/internal/providers/observability", headers=headers)
    assert obs_resp.status_code == 200
    assert secret_prompt not in obs_resp.text
    assert "sk-p1-secret-key-1" not in obs_resp.text
    assert "secret raw upstream" not in obs_resp.text

    obs = obs_resp.json()
    assert obs["revision"] == 9
    assert obs["windowSeconds"] == 3600
    assert obs["summary"]["totalRequests"] == 2
    assert obs["summary"]["successRequests"] == 2
    assert obs["summary"]["failoverSuccessCount"] == 1
    assert obs["summary"]["successRate"] == 100.0
    assert obs["summary"]["promptTokens"] == 200
    assert obs["summary"]["completionTokens"] == 100
    assert obs["summary"]["totalTokens"] == 300
    assert obs["summary"]["exhaustedKeyCount"] == 1
    assert obs["summary"]["p50TtftMs"] is not None
    assert obs["summary"]["p95TtftMs"] is not None
    assert obs["errorBreakdown"] == [{"category": "AUTH_OR_BILLING", "count": 1}]
    assert len(obs["degradedItems"]) == 1
    assert obs["degradedItems"][0]["keyId"] == "k1"
    assert obs["degradedItems"][0]["state"] == "EXHAUSTED"
    assert len(obs["recentEvents"]) == 2
    assert obs["recentEvents"][0]["outcome"] == "OK"
    assert obs["recentEvents"][1]["outcome"] == "FAILOVER_OK"
    assert "(402) → " in obs["recentEvents"][1]["hopsSummary"]

    # 验证 /metrics 导出 4 个新 Prometheus 指标且无敏感信息
    prom_resp = client.get("/metrics", headers=headers)
    assert prom_resp.status_code == 200
    prom_txt = prom_resp.text
    assert "campus_ai_provider_requests_total" in prom_txt
    assert "campus_ai_provider_failovers_total" in prom_txt
    assert "campus_ai_provider_tokens_total" in prom_txt
    assert "campus_ai_provider_degraded_keys" in prom_txt
    assert secret_prompt not in prom_txt
    assert "sk-p1-secret-key-1" not in prom_txt
