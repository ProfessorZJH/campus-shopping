"""容量、故障恢复和外发边界；HTTP供应商均为显式替身。"""
import json
import httpx
import pytest
from fastapi.testclient import TestClient
from app.config import Settings
from app.main import create_app
from app.http_limits import bounded_json
from app.observability import ExecutionGate, counts, lock, observed
from app.egress import minimized

KEY = 'isolated-test-key-not-a-real-credential'


class Stream(httpx.SyncByteStream):
    def __init__(self, parts):
        self.parts, self.read, self.closed = parts, 0, False

    def __iter__(self):
        for part in self.parts:
            self.read += 1
            yield part

    def close(self):
        self.closed = True


@pytest.mark.parametrize('headers,parts,limit,ok', [
    ({}, [b'{"a":', b'1}'], 7, True),
    ({}, [b'x' * 65536, b'y' * 65536, b'unread'], 65536, False),
    ({'content-length': '1000'}, [b'unread'], 10, False),
    ({'content-encoding': 'gzip'}, [b'unread'], 10, False),
    ({'content-length': 'invalid'}, [b'unread'], 10, False),
])
def test_stream_limits_close_before_reading_remaining_body(headers, parts, limit, ok):
    stream = Stream(parts)
    transport = httpx.MockTransport(lambda req: httpx.Response(200, headers=headers, stream=stream))
    with httpx.Client(transport=transport) as client:
        if ok:
            assert bounded_json(client, 'GET', 'https://provider.test', limit=limit) == {'a': 1}
        else:
            with pytest.raises(ValueError):
                bounded_json(client, 'GET', 'https://provider.test', limit=limit)
    assert stream.closed
    if headers:
        assert stream.read == 0
    elif not ok:
        assert stream.read == 2


def test_gate_reports_capacity_rejection_and_recovery():
    gate = ExecutionGate(1)
    assert gate.acquire()
    assert not gate.acquire()
    assert gate.snapshot() == {'capacity': 1, 'active': 1, 'queued': 0, 'rejected': 1}
    gate.release()
    assert gate.acquire()
    gate.release()
    assert gate.snapshot()['active'] == 0


def test_readiness_auth_storage_and_dependency_recovery(tmp_path):
    app = create_app(Settings(KEY, str(tmp_path / 'ready.db')))
    with TestClient(app) as client:
        assert client.get('/ready').status_code == 401
        client.headers['X-Service-Key'] = KEY
        with lock:
            saved = dict(counts)
            counts.clear()
        try:
            assert client.get('/ready').json()['dependencies']['knowledge.index']['state'] == 'UNVERIFIED'
            @observed('knowledge.index')
            def dependency(fail):
                if fail:
                    raise RuntimeError('test-only')
            with pytest.raises(RuntimeError):
                dependency(True)
            assert client.get('/ready').json()['dependencies']['knowledge.index']['state'] == 'DEGRADED'
            dependency(False)
            assert client.get('/ready').json()['dependencies']['knowledge.index']['state'] == 'UP'
            app.state.store.vector_source.close()
            assert client.get('/ready').status_code == 503
            # lifespan仍会调用close，重复close是幂等的。
        finally:
            with lock:
                counts.clear()
                counts.update(saved)


def test_private_index_never_calls_external_and_revocation_blocks_query(tmp_path, monkeypatch):
    settings = Settings(KEY, str(tmp_path / 'private.db'), embedding_url='https://embed.test',
                        embedding_key='test', embedding_model='remote-v1')
    app = create_app(settings)
    store = app.state.store
    calls = []
    monkeypatch.setattr(store.provider, 'embed', lambda texts, **kw: calls.append(texts) or [[1.0] for _ in texts])
    with TestClient(app, headers={'X-Service-Key': KEY}) as client:
        body = {'documentId': 'private', 'title': '内部', 'content': '内部退款说明'}
        assert client.post('/v1/index', json=body).status_code == 200
        assert calls == []
        store.index('direct', '内部', '库函数也默认禁止外发')
        assert calls == []
        body.update(documentId='approved', externalAllowed=True)
        assert client.post('/v1/index', json=body).status_code == 200
        assert len(calls) == 1
        store.search('退款', ['approved'], external_document_ids=[])
        assert len(calls) == 1
        store.search('退款', ['approved'], external_document_ids=['approved'])
        assert len(calls) == 2


def test_query_redacts_documents_outside_the_server_egress_allowlist(tmp_path):
    from app.retrieval import INTERNAL_SNIPPET, INTERNAL_TITLE
    app = create_app(Settings(KEY, str(tmp_path / 'redaction.db')))
    store = app.state.store
    store.index('internal', '内部退款规则', '内部退款暗号9286，仅商户可见。')
    store.index('public', '公开退款规则', '公开退款说明：在订单页申请售后。')
    with TestClient(app, headers={'X-Service-Key': KEY}) as client:
        data = client.post('/v1/query', json={
            'question': '退款说明是什么', 'allowedDocumentIds': ['internal', 'public'],
            'externalDocumentIds': ['public'], 'offers': []}).json()
        denied = client.post('/v1/query', json={
            'question': '退款说明是什么', 'allowedDocumentIds': ['public'], 'offers': []}).json()
    by_id = {c['documentId']: c for c in data['citations']}
    assert by_id['public']['snippet'].startswith('公开退款说明')
    assert by_id['public']['title'] == '公开退款规则'
    assert by_id['internal']['snippet'] == INTERNAL_SNIPPET
    assert by_id['internal']['title'] == INTERNAL_TITLE
    serialized = json.dumps(data, ensure_ascii=False)
    assert '9286' not in serialized and '内部退款规则' not in serialized
    # 未声明外发白名单时默认不外发，连公开文档的原文也留在 Python 侧。
    assert denied['citations'] and all(c['snippet'] == INTERNAL_SNIPPET for c in denied['citations'])


def test_unapproved_index_skips_configured_milvus_and_embedding(tmp_path, monkeypatch):
    app = create_app(Settings(KEY, vector_backend='milvus', milvus_uri='https://milvus.test', milvus_token='test',
                              embedding_url='https://embed.test', embedding_key='test', embedding_model='remote-v1'))
    def forbidden(*args, **kwargs):
        raise AssertionError('private content reached external dependency')
    monkeypatch.setattr(app.state.store.provider, 'embed', forbidden)
    monkeypatch.setattr(app.state.store, '_milvus_connect', forbidden)
    with TestClient(app, headers={'X-Service-Key': KEY}) as client:
        assert client.post('/v1/index', json={'documentId': 'private', 'title': '内部', 'content': '内部退款政策'}).status_code == 200
        result = client.post('/v1/query', json={'question': '退款政策', 'allowedDocumentIds': ['private'], 'offers': []})
        assert result.status_code == 200 and result.json()['citations']


def test_provider_redacts_content_and_logs_only_metadata(tmp_path, monkeypatch, caplog):
    from app.retrieval import Provider
    provider = Provider(Settings(KEY, str(tmp_path / 'redact.db'), llm_url='https://llm.test', llm_key='test', llm_model='test'))
    sent = []
    def receive(client, method, url, **kwargs):
        sent.append(kwargs['json'])
        return {'choices': [{'message': {'content': '{}'}}]}
    monkeypatch.setattr('app.retrieval.bounded_json', receive)
    with caplog.at_level('INFO', logger='uvicorn.error'):
        provider.complete('system', {'question': '联系13812345678，a@example.com，110101199001011234', 'history': []})
    for value in ['13812345678', 'a@example.com', '110101199001011234']:
        assert value not in json.dumps(sent)
        assert value not in caplog.text
    assert 'ai_egress provider=llm.test' in caplog.text
    assert minimized({'skuId': 'stable-id'})['skuId'] == 'stable-id'


def test_stream_agent_messages_minimizes_pii_without_truncating_system_or_tool_json(monkeypatch, caplog):
    from contextlib import nullcontext
    from app.provider import Provider
    from app.provider_stream import AgentStreamChunk

    provider = Provider(Settings(KEY, llm_url='https://llm.test', llm_key='test-llm-key', llm_model='deepseek-chat'))
    captured = {}

    def fake_open(**kwargs):
        captured['messages'] = kwargs['messages']
        return nullcontext(), object()

    def fake_iter(response, **kwargs):
        yield AgentStreamChunk(kind='content', text='好的')
        yield AgentStreamChunk(kind='done', finish_reason='stop')

    monkeypatch.setattr('app.provider.open_agent_chat_stream_with_usage_fallback', fake_open)
    monkeypatch.setattr('app.provider.iter_openai_agent_stream', fake_iter)

    long_system = ('规则说明' * 700) + ' 联系13812345678'  # > 2800 chars
    catalog_items = [
        {
            'skuId': '13800138000',  # pure ID key must not be redacted
            'merchantId': 'm-east-01',
            'title': f'无糖乌龙茶{i}',
            'note': '售后邮箱 buyer@campus.edu.cn' if i == 0 else '校内现货',
        }
        for i in range(90)
    ]
    long_tool_json = json.dumps({'items': catalog_items}, ensure_ascii=False)
    assert len(long_tool_json) > 6000
    long_args = json.dumps({'planTitle': '测试' + ('方案' * 1200), 'note': '手机13900001111'}, ensure_ascii=False)
    assert len(long_args) > 2400

    messages = [
        {'role': 'system', 'content': long_system},
        {'role': 'user', 'content': '我手机号13812345678邮箱a@example.com ' + ('买无糖茶' * 600)},
        {
            'role': 'assistant',
            'content': '',
            'tool_calls': [
                {
                    'id': 'call_13800138000',
                    'type': 'function',
                    'function': {'name': 'commit_recommendation_draft', 'arguments': long_args},
                }
            ],
        },
        {'role': 'tool', 'tool_call_id': 'call_13800138000', 'content': long_tool_json},
    ]

    with caplog.at_level('INFO', logger='uvicorn.error'):
        chunks = list(provider.stream_agent_messages(messages, tools=[]))
    assert len(chunks) == 2

    sent = captured['messages']
    sent_wire = json.dumps(sent, ensure_ascii=False)
    for secret in ('13812345678', '13900001111', 'a@example.com', 'buyer@campus.edu.cn'):
        assert secret not in sent_wire
        assert secret not in caplog.text
    assert 'ai_egress provider=llm.test purpose=agent.stream' in caplog.text

    # System prompt (>2500 chars) & tool JSON (>6000 chars) & arguments (>2400 chars) must stay intact (not sliced at 2000)
    assert len(sent[0]['content']) > 2500
    assert '[已脱敏]' in sent[0]['content']
    parsed_tool = json.loads(sent[3]['content'])
    assert len(parsed_tool['items']) == 90
    assert '[已脱敏]' in parsed_tool['items'][0]['note']
    parsed_args = json.loads(sent[2]['tool_calls'][0]['function']['arguments'])
    assert len(parsed_args['planTitle']) > 2000
    assert '[已脱敏]' in parsed_args['note']
    # Pure ID keys are preserved untouched
    assert sent[2]['tool_calls'][0]['id'] == 'call_13800138000'
    assert sent[3]['tool_call_id'] == 'call_13800138000'
    assert minimized({'id': '13812345678', 'tool_call_id': '13812345678'}) == {
        'id': '13812345678',
        'tool_call_id': '13812345678',
    }
    # Normal user message remains capped at 2000 chars
    assert len(sent[1]['content']) == 2000


def test_settings_from_env_decouples_iui_llm_provider_from_main_llm(monkeypatch):
    for var in (
        'LLM_BASE_URL', 'LLM_API_KEY', 'LLM_MODEL',
        'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_MODEL',
        'IUI_LLM_PROVIDER', 'IUI_LLM_BASE_URL', 'IUI_LLM_API_KEY', 'IUI_LLM_MODEL',
    ):
        monkeypatch.delenv(var, raising=False)

    monkeypatch.setenv('AI_SERVICE_KEY', KEY)
    monkeypatch.setenv('LLM_BASE_URL', 'https://api.deepseek.com/v1')
    monkeypatch.setenv('LLM_API_KEY', 'sk-main-deepseek-test')
    monkeypatch.setenv('LLM_MODEL', 'deepseek-chat')
    monkeypatch.setenv('OPENAI_API_KEY', 'sk-openai-should-not-hijack')
    monkeypatch.setenv('OPENAI_MODEL', 'gpt-4.1')

    # Case 1: IUI_LLM_PROVIDER unset -> main llm_* strictly from LLM_*, iui_llm_* empty
    s1 = Settings.from_env()
    assert s1.llm_url == 'https://api.deepseek.com/v1'
    assert s1.llm_key == 'sk-main-deepseek-test'
    assert s1.llm_model == 'deepseek-chat'
    assert s1.iui_llm_provider == ''
    assert s1.iui_llm_url == ''
    assert s1.iui_llm_key == ''
    assert s1.iui_llm_model == ''

    # Case 2: IUI_LLM_PROVIDER=openai -> main llm_* STILL strictly from LLM_*, iui_llm_* populated separately
    monkeypatch.setenv('IUI_LLM_PROVIDER', 'openai')
    s2 = Settings.from_env()
    assert s2.llm_url == 'https://api.deepseek.com/v1'
    assert s2.llm_key == 'sk-main-deepseek-test'
    assert s2.llm_model == 'deepseek-chat'
    assert s2.iui_llm_provider == 'openai'
    assert s2.iui_llm_url == 'https://api.openai.com/v1'
    assert s2.iui_llm_key == 'sk-openai-should-not-hijack'
    assert s2.iui_llm_model == 'gpt-4.1'

    # Case 3: LLM_API_KEY empty + OPENAI_API_KEY set -> OPENAI_API_KEY still must NOT hijack main llm_*
    monkeypatch.delenv('LLM_BASE_URL', raising=False)
    monkeypatch.delenv('LLM_API_KEY', raising=False)
    monkeypatch.delenv('LLM_MODEL', raising=False)
    s3 = Settings.from_env()
    assert s3.llm_url == ''
    assert s3.llm_key == ''
    assert s3.llm_model == ''
    assert s3.iui_llm_provider == 'openai'
    assert s3.iui_llm_key == 'sk-openai-should-not-hijack'
