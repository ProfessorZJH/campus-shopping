"""Embedding 维度隔离、代理校验与降级模型回归测试（Agent v5 保留有效底层能力测试）。"""
from __future__ import annotations

from dataclasses import replace

import httpx
import pytest

from app.config import Settings
from app.provider import Provider


def test_b3_configurable_embedding_dimensions_isolates_cache_and_forwards_payload(tmp_path, monkeypatch):
    del tmp_path
    # 1) 非法维度被配置校验拒绝
    bad = Settings(
        api_key="unit-test-service-key-0000000000",
        embedding_dimensions=32,
    )
    with pytest.raises(ValueError, match="EMBEDDING_DIMENSIONS"):
        bad.validate()

    # 2) 不同维度产生隔离的 model_tag 与 Redis 缓存键，并在 /embeddings 请求体中透传 dimensions
    s512 = Settings(
        api_key="unit-test-service-key-0000000000",
        embedding_url="https://embed.invalid/v1",
        embedding_key="stub-embed-key",
        embedding_model="text-embedding-v3",
        embedding_dimensions=512,
    )
    s1024 = replace(s512, embedding_dimensions=1024)
    s512.validate()
    s1024.validate()
    p512 = Provider(s512)
    p1024 = Provider(s1024)
    try:
        assert p512.model_tag == "text-embedding-v3@512d"
        assert p1024.model_tag == "text-embedding-v3@1024d"
        assert p512._core._embed_cache_key("无糖乌龙茶", "query") != p1024._core._embed_cache_key("无糖乌龙茶", "query")
        seen_payloads: list[dict] = []

        def fake_post(client, payload, *, allow_retry, deadline):
            del client, allow_retry, deadline
            seen_payloads.append(dict(payload))
            return [{"index": 0, "embedding": [0.25] * 4}]

        monkeypatch.setattr(p512._core, "_post_embed", fake_post)
        vecs = p512.embed(["无糖乌龙茶"], input_type="query")
        assert vecs == [[0.25, 0.25, 0.25, 0.25]]
        assert seen_payloads == [{"model": "text-embedding-v3", "input": ["无糖乌龙茶"], "dimensions": 512}]
    finally:
        p512.close()
        p1024.close()


def test_embedding_fallback_model_and_proxy_validation(tmp_path, monkeypatch):
    del tmp_path
    # 1) EMBEDDING_PROXY 安全边界：放行本机回环 HTTP，拒绝远端明文代理与内嵌凭据
    ok_proxy = Settings(
        api_key="unit-test-service-key-0000000000",
        embedding_url="https://generativelanguage.googleapis.com/v1beta/openai",
        embedding_key="stub-embed-key",
        embedding_model="gemini-embedding-2",
        embedding_fallback_model="gemini-embedding-001",
        embedding_dimensions=2048,
        embedding_proxy="http://127.0.0.1:7890",
    )
    ok_proxy.validate()
    with pytest.raises(ValueError, match="EMBEDDING_PROXY"):
        replace(ok_proxy, embedding_proxy="http://proxy.evil.example:7890").validate()
    with pytest.raises(ValueError, match="EMBEDDING_PROXY"):
        replace(ok_proxy, embedding_proxy="https://user:pass@proxy.example:7890").validate()

    # 2) 主嵌入模型（gemini-embedding-2）失败时自动降级到兜底模型（gemini-embedding-001）并保持同维度
    provider = Provider(ok_proxy)
    try:
        seen_models: list[tuple[str, int | None]] = []

        def fake_post(client, payload, *, allow_retry, deadline):
            del client, allow_retry, deadline
            seen_models.append((payload["model"], payload.get("dimensions")))
            if payload["model"] == "gemini-embedding-2":
                req = httpx.Request("POST", "https://generativelanguage.googleapis.com/v1beta/openai/embeddings")
                resp = httpx.Response(429, request=req)
                raise httpx.HTTPStatusError("rate limited", request=req, response=resp)
            return [{"index": 0, "embedding": [0.5] * 4}]

        monkeypatch.setattr(provider._core, "_post_embed", fake_post)
        vecs = provider.embed(["校园无糖乌龙茶"], input_type="query")
        assert vecs == [[0.5, 0.5, 0.5, 0.5]]
        assert seen_models == [
            ("gemini-embedding-2", 2048),
            ("gemini-embedding-001", 2048),
        ]
    finally:
        provider.close()
