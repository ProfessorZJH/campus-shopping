"""Provider Keep-Alive 与知识库标题缓存失效回归测试（Agent v5 保留有效基础设施测试）。"""
from __future__ import annotations

from pathlib import Path

from app.config import Settings
from app.provider import Provider
from app.retrieval import KnowledgeStore


def _make_store(tmp_path: Path) -> KnowledgeStore:
    return KnowledgeStore(Settings(api_key="test-key-0123456789abcdef", db_path=str(tmp_path / "k.db")))


def test_provider_stream_complete_keeps_http_keep_alive_header(monkeypatch):
    captured_headers: dict[str, str] = {}

    class _FakeResp:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    def fake_open_stream(*args, **kwargs):
        del args
        captured_headers.update(kwargs.get("headers") or {})
        return _FakeResp()

    monkeypatch.setattr("app.provider.open_stream_with_retry", fake_open_stream)
    monkeypatch.setattr("app.provider.iter_openai_chat_stream", lambda *a, **kw: iter(["ok"]))

    prov = Provider(Settings(api_key="k", db_path=":memory:", llm_key="sk-test", llm_url="https://example.invalid/v1", llm_model="m"))
    out = list(prov.stream_complete("sys", {"question": "hi"}, json_mode=False))
    assert out == ["ok"]
    assert captured_headers.get("Accept-Encoding") == "identity"
    assert "Connection" not in captured_headers


def test_doc_titles_cache_hits_memory_and_invalidates_on_index_and_delete(tmp_path: Path):
    store = _make_store(tmp_path)
    try:
        store.index("doc-secret", "内部敏感手册", "仅供内部查看内容", external_allowed=False)
        first = store.list_doc_titles()
        assert ("doc-secret", "内部敏感手册") in first
        assert store._doc_titles_cache is not None

        store.index("doc-pub", "公开自提规则", "每日8点至22点自提", external_allowed=True)
        assert store._doc_titles_cache is None
        second = store.list_doc_titles()
        assert ("doc-pub", "公开自提规则") in second

        store.delete("doc-secret")
        assert store._doc_titles_cache is None
        third = store.list_doc_titles()
        assert ("doc-secret", "内部敏感手册") not in third
    finally:
        store.close()
