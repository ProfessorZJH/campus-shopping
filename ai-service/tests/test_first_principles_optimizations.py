"""Phase A & Phase B 第一性原理优化回归测试：
- A1: 规格查询（specs.active）不再盲目丢弃合法 LLM 自然语言回复，同时经 StreamSecurityBuffer 精准拦截显式排除规格；
- A2: Stage 2 知识检索意图门控，纯商品购物走本地 BM25 快路径、零远端 Embedding 往返；
- B1: Stage 1 选择性神经符号意图解析（长尾口语多组搭配 + 模糊痛点场景），严守预算/数量硬不变量；
- B2: Stage 5 锁定推荐纯文本流式直出（json_mode=False），零 JSON 增量解析开销与零无谓 solver_overrode_llm 回滚。
"""
from __future__ import annotations

from dataclasses import replace

from app.config import Settings
from app.engine import EXPLAIN_PLAIN_SYSTEM, answer
from app.intent_llm import (
    INTENT_PARSE_SYSTEM,
    parse_and_merge_intent_draft,
    should_invoke_intent_llm,
)
from app.provider_http import build_chat_request_payload
from app.retrieval import KnowledgeStore
from app.slot_tracker import parse_purchase_constraints
from app.stream_security import StreamSecurityBuffer, detect_sensitive_violation


def _make_store(tmp_path, *, llm_key: str = 'stub-llm-key', embedding_key: str = ''):
    settings = Settings(
        api_key='unit-test-service-key-0000000000',
        db_path=str(tmp_path / 'knowledge.sqlite3'),
        llm_key=llm_key,
        llm_url='https://llm.invalid/v1',
        llm_model='deepseek-chat',
        embedding_key=embedding_key,
        embedding_url='https://embed.invalid/v1',
        embedding_model='text-embedding-v3' if embedding_key else '',
    )
    return KnowledgeStore(settings)


def _catalog_offers() -> list[dict]:
    return [
        {
            'skuId': 'sku-tea-sugarfree',
            'merchantId': 'm1',
            'productId': 'p-tea',
            'title': '原叶乌龙茶',
            'specKey': '容量:500ml;甜度:无糖;口味:原味',
            'attributes': {'volume': '500ml', 'sugar': '无糖', 'flavor': '原味'},
            'description': '清爽无糖冷泡茶饮',
            'priceCent': 550,
            'available': 12,
        },
        {
            'skuId': 'sku-tea-matcha',
            'merchantId': 'm1',
            'productId': 'p-tea',
            'title': '原叶乌龙茶',
            'specKey': '容量:500ml;口味:抹茶味',
            'attributes': {'volume': '500ml', 'flavor': '抹茶味'},
            'description': '抹茶风味茶饮',
            'priceCent': 550,
            'available': 10,
        },
        {
            'skuId': 'sku-coffee',
            'merchantId': 'm1',
            'productId': 'p-coffee',
            'title': '冰美式浓缩咖啡',
            'specKey': '瓶装:300ml',
            'attributes': {'volume': '300ml'},
            'description': '早八自习冷萃黑咖啡',
            'priceCent': 990,
            'available': 15,
        },
        {
            'skuId': 'sku-bread',
            'merchantId': 'm1',
            'productId': 'p-bread',
            'title': '全麦切片吐司面包',
            'specKey': '规格:整袋装',
            'attributes': {'pack': '整袋装'},
            'description': '营养早餐抗饿饱腹主食',
            'priceCent': 1290,
            'available': 10,
        },
        {
            'skuId': 'sku-choco',
            'merchantId': 'm2',
            'productId': 'p-choco',
            'title': '黑巧克力能量棒',
            'specKey': '规格:独立装',
            'attributes': {'pack': '独立装'},
            'description': '可可能量零食',
            'priceCent': 880,
            'available': 8,
        },
    ]


def test_a1_positive_spec_preserves_fluent_llm_answer_and_blocks_forbidden_spec_across_chunks(tmp_path, monkeypatch):
    store = _make_store(tmp_path)
    try:
        offers = _catalog_offers()[:2]
        # 1) 纯正向规格（无排除项）：不再因 specs.active 而扔掉流式 LLM 自然语言回复。
        called_modes: list[tuple[str, bool]] = []

        def fake_plain_stream(system, payload, *, json_mode=True):
            called_modes.append((system, json_mode))
            text = '为你推荐 500ml 无糖原叶乌龙茶，单瓶 5.5 元且当前门店现货充足，适合自习室随时解渴，确认后只加入购物车。'
            for i in range(0, len(text), 12):
                yield text[i:i + 12]

        monkeypatch.setattr(store.provider._core, 'stream_complete', fake_plain_stream)
        deltas: list[str] = []
        resets: list[tuple[str, str, bool]] = []
        res = answer(
            store,
            '我要500ml无糖乌龙茶',
            [],
            offers,
            [],
            _stream_delta=lambda chunk, reset=False: deltas.append(chunk) or False,
            _stream_reset=lambda text, reason, clear: resets.append((text, reason, clear)) or False,
        )
        assert res['mode'] == 'LLM'
        assert [r['skuId'] for r in res['recommendations']] == ['sku-tea-sugarfree']
        assert '自习室随时解渴' in res['answer']
        assert called_modes == [(EXPLAIN_PLAIN_SYSTEM, False)]
        assert resets == []
        assert ''.join(deltas) == res['answer']

        # 2) 排除规格（不要抹茶味）：若模型在流式正文跨分片偷渡“抹茶味”，前瞻缓冲必须拦截并触发 reset。
        def leaking_plain_stream(system, payload, *, json_mode=True):
            leaking = '先为你准备好了清爽饮品，顺便一提抹' + '茶味也常有活动哦，当然还是先看无糖款。'
            for i in range(0, len(leaking), 6):
                yield leaking[i:i + 6]

        monkeypatch.setattr(store.provider._core, 'stream_complete', leaking_plain_stream)
        deltas2: list[str] = []
        resets2: list[tuple[str, str, bool]] = []
        res2 = answer(
            store,
            '乌龙茶要无糖，不要抹茶味',
            [],
            offers,
            [],
            _stream_delta=lambda chunk, reset=False: deltas2.append(chunk) or False,
            _stream_reset=lambda text, reason, clear: resets2.append((text, reason, clear)) or False,
        )
        assert [r['skuId'] for r in res2['recommendations']] == ['sku-tea-sugarfree']
        assert '抹茶味' not in res2['answer']
        assert all('抹茶味' not in d for d in deltas2)

        # 3) ASCII 单字母尺码边界保护：排除 'l' 绝不误杀 '500ml'，但精准拦截 'L码'。
        assert detect_sensitive_violation('推荐 500ml 无糖原叶乌龙茶', forbidden_terms=('l',)) is None
        assert detect_sensitive_violation('这款 L码 也有现货', forbidden_terms=('l',)) == 'FORBIDDEN_SPEC_BLOCKED'
        buf = StreamSecurityBuffer(forbidden_terms=('家庭装',), lookahead_chars=8)
        assert buf.feed('为你推荐标准装，不推家') == '为你推'
        assert buf.feed('庭装更省心') == ''
        assert buf.aborted and buf.abort_reason == 'FORBIDDEN_SPEC_BLOCKED'
    finally:
        store.close()


def test_a2_pure_product_query_skips_remote_knowledge_embedding_while_policy_query_uses_hybrid(tmp_path, monkeypatch):
    store = _make_store(tmp_path, llm_key='', embedding_key='stub-embed-key')
    try:
        embed_calls: list[tuple[list[str], str]] = []

        def fake_embed(texts, input_type='passage'):
            embed_calls.append((list(texts), input_type))
            return [[0.5, 0.5, 0.5, 0.5] for _ in texts]

        monkeypatch.setattr(store.provider._core, 'embed', fake_embed)
        store.index('doc-policy', '宿舍限电与自提规则', '宿舍限电功率上限 800W；自提订单超时 30 分钟可联系门店延时。', external_allowed=True)
        embed_calls.clear()

        # 1) 纯购物请求：Stage 2 必须走本地 BM25 快路径，零次远端 Embedding 调用。
        res_shop = answer(
            store,
            '推荐冰美式浓缩咖啡',
            ['doc-policy'],
            _catalog_offers(),
            [],
            external_document_ids=['doc-policy'],
        )
        assert embed_calls == []
        assert res_shop['recommendations']
        assert res_shop['retrievalMode'] == 'REMOTE_EMBEDDING'

        # 2) 混合“购物 + 规则咨询”或纯规则咨询：必须正常触发完整混合检索（调用远端 Embedding）。
        answer(
            store,
            '买冰美式浓缩咖啡，顺便问下自提超时怎么处理？',
            ['doc-policy'],
            _catalog_offers(),
            [],
            external_document_ids=['doc-policy'],
        )
        assert len(embed_calls) == 1
        assert embed_calls[0][1] == 'query'
    finally:
        store.close()


def test_b1_selective_intent_llm_resolves_colloquial_combo_and_fuzzy_scenario_with_hard_invariants(tmp_path, monkeypatch):
    store = _make_store(tmp_path)
    try:
        offers = _catalog_offers()
        offer_texts = [o['title'] + ' ' + o['specKey'] + ' ' + o.get('description', '') for o in offers]

        # 1) 简单明确查询不触发 Stage 1 Intent LLM（零额外延迟）。
        simple_model, _, _ = parse_purchase_constraints('推荐冰美式浓缩咖啡', [], offers)
        assert should_invoke_intent_llm('推荐冰美式浓缩咖啡', simple_model, offers, offer_texts) is None

        # 2) 长尾口语组合查询（正则未抽出双组）触发 missed_combo_groups，并由确定性 B&B 求解器配齐双组且严守预算。
        colloquial_q = '期末复习帮我凑一套喝的和吃的，30元以内'
        calls: list[str] = []

        def fake_complete(system, payload):
            calls.append(system)
            if system == INTENT_PARSE_SYSTEM:
                # 故意尝试篡改预算到 999 元（99900 分），验证确定性硬不变量拒绝篡改！
                return {
                    'purchaseMode': 'BUNDLE',
                    'budgetCent': 99900,
                    'quantity': 1,
                    'requiredGroups': ['浓缩咖啡', '吐司面包'],
                    'sameStoreOnly': False,
                    'searchQuery': '冰美式浓缩咖啡 全麦切片吐司面包',
                }
            recs = payload.get('solvedRecommendations') or []
            return {
                'answer': '为你配齐了冰美式浓缩咖啡与全麦切片吐司面包，合计 22.8 元，确认后只加入购物车。',
                'recommendations': [{'skuId': r['skuId'], 'quantity': r['quantity'], 'reason': '预算内高性价比组合'} for r in recs],
            }

        monkeypatch.setattr(store.provider, 'complete', fake_complete)
        constraints_trace: dict = {}
        res = answer(store, colloquial_q, [], offers, [], _constraints=constraints_trace)
        assert INTENT_PARSE_SYSTEM in calls
        assert constraints_trace['intentLlmTrigger'] == 'missed_combo_groups'
        assert constraints_trace['budgetMaxCent'] == 3000  # 严守用户 30 元，不受模型 999 元幻觉污染
        assert constraints_trace['purchaseMode'] == 'BUNDLE'
        rec_skus = {r['skuId'] for r in res['recommendations']}
        assert rec_skus == {'sku-coffee', 'sku-bread'}

        # 3) 模糊痛点场景（无直接商品名，词面 BM25 命中弱）触发 fuzzy_scenario_recall，召回正确商品。
        fuzzy_q = '通宵赶论文眼皮打架撑不住了，求救'
        calls.clear()

        def fake_fuzzy_complete(system, payload):
            calls.append(system)
            if system == INTENT_PARSE_SYSTEM:
                return {
                    'purchaseMode': 'EXPLORE',
                    'budgetCent': 5000,  # 原文未提数字 50，必须被拒收（防幻觉预算）
                    'quantity': None,
                    'requiredGroups': [],
                    'sameStoreOnly': False,
                    'searchQuery': '浓缩咖啡 黑巧克力',
                }
            recs = payload.get('solvedRecommendations') or []
            return {
                'answer': '推荐冰美式浓缩咖啡搭配黑巧克力能量棒，确认后只加入购物车。',
                'recommendations': [{'skuId': r['skuId'], 'quantity': r['quantity'], 'reason': '熬夜提神补能'} for r in recs],
            }

        monkeypatch.setattr(store.provider, 'complete', fake_fuzzy_complete)
        c2: dict = {}
        res2 = answer(store, fuzzy_q, [], offers, [], _constraints=c2)
        assert c2['intentLlmTrigger'] == 'fuzzy_scenario_recall'
        assert c2['budgetMaxCent'] is None  # 拒绝幻觉预算
        assert {'sku-coffee', 'sku-choco'} & {r['skuId'] for r in res2['recommendations']}

        # 4) 防护：旧 ANSWER_SYSTEM 测试桩返回 recommendations 键时，融合器必须将其视为无效草稿原样跳过。
        base_model, _, _ = parse_purchase_constraints(fuzzy_q, [], offers)
        unchanged, extra = parse_and_merge_intent_draft(
            {'answer': '旧桩回答', 'recommendations': [{'skuId': 'sku-coffee'}]},
            base_model,
            question=fuzzy_q,
            history=[],
        )
        assert unchanged == base_model and extra == ''
    finally:
        store.close()


def test_b2_plain_text_stream_omits_response_format_and_keeps_legacy_monkeypatch_compatible(tmp_path, monkeypatch):
    # 1) build_chat_request_payload(json_mode=False) 不发送 response_format=json_object
    plain_req = build_chat_request_payload('deepseek-chat', EXPLAIN_PLAIN_SYSTEM, {'question': 'hi'}, stream=True, json_mode=False)
    assert 'response_format' not in plain_req
    json_req = build_chat_request_payload('deepseek-chat', EXPLAIN_PLAIN_SYSTEM, {'question': 'hi'}, stream=True, json_mode=True)
    assert json_req['response_format'] == {'type': 'json_object'}

    # 2) 旧版 2 参数 monkeypatch stream_complete（返回 JSON 分块）仍无缝兼容不报错
    store = _make_store(tmp_path)
    try:
        offers = _catalog_offers()

        def legacy_stream(system, payload):
            yield '{"answer":"经典兼容流式回答，确认后只加入购物车。","recommendations":[{"skuId":"sku-coffee","quantity":1,"reason":"现货"}]}'

        monkeypatch.setattr(store.provider._core, 'stream_complete', legacy_stream)
        deltas: list[str] = []
        res = answer(
            store,
            '买一瓶冰美式浓缩咖啡，挑最便宜的',
            [],
            offers,
            [],
            _stream_delta=lambda chunk, reset=False: deltas.append(chunk) or False,
        )
        assert res['mode'] == 'LLM'
        assert '经典兼容流式回答' in res['answer']
        assert ''.join(deltas) == res['answer']
    finally:
        store.close()


def test_b3_configurable_embedding_dimensions_isolates_cache_and_forwards_payload(tmp_path, monkeypatch):
    import pytest
    from app.provider import Provider

    # 1) 非法维度被配置校验拒绝
    bad = Settings(
        api_key='unit-test-service-key-0000000000',
        db_path=str(tmp_path / 'bad.sqlite3'),
        embedding_dimensions=32,
    )
    with pytest.raises(ValueError, match='EMBEDDING_DIMENSIONS'):
        bad.validate()

    # 2) 不同维度产生隔离的 model_tag 与 Redis 缓存键，并在 /embeddings 请求体中透传 dimensions
    s512 = Settings(
        api_key='unit-test-service-key-0000000000',
        db_path=str(tmp_path / 'k512.sqlite3'),
        embedding_url='https://embed.invalid/v1',
        embedding_key='stub-embed-key',
        embedding_model='text-embedding-v3',
        embedding_dimensions=512,
    )
    s1024 = replace(s512, embedding_dimensions=1024)
    s512.validate()
    s1024.validate()
    p512 = Provider(s512)
    p1024 = Provider(s1024)
    try:
        assert p512.model_tag == 'text-embedding-v3@512d'
        assert p1024.model_tag == 'text-embedding-v3@1024d'
        assert p512._core._embed_cache_key('无糖乌龙茶', 'query') != p1024._core._embed_cache_key('无糖乌龙茶', 'query')
        seen_payloads: list[dict] = []

        def fake_post(client, payload, *, allow_retry, deadline):
            seen_payloads.append(dict(payload))
            return [{'index': 0, 'embedding': [0.25] * 4}]

        monkeypatch.setattr(p512._core, '_post_embed', fake_post)
        vecs = p512.embed(['无糖乌龙茶'], input_type='query')
        assert vecs == [[0.25, 0.25, 0.25, 0.25]]
        assert seen_payloads == [{'model': 'text-embedding-v3', 'input': ['无糖乌龙茶'], 'dimensions': 512}]
    finally:
        p512.close()
        p1024.close()


def test_embedding_fallback_model_and_proxy_validation(tmp_path, monkeypatch):
    import httpx
    import pytest
    from app.provider import Provider

    # 1) EMBEDDING_PROXY 安全边界：放行本机回环 HTTP，拒绝远端明文代理与内嵌凭据
    ok_proxy = Settings(
        api_key='unit-test-service-key-0000000000',
        db_path=str(tmp_path / 'proxy-ok.sqlite3'),
        embedding_url='https://generativelanguage.googleapis.com/v1beta/openai',
        embedding_key='stub-embed-key',
        embedding_model='gemini-embedding-2',
        embedding_fallback_model='gemini-embedding-001',
        embedding_dimensions=2048,
        embedding_proxy='http://127.0.0.1:7890',
    )
    ok_proxy.validate()
    with pytest.raises(ValueError, match='EMBEDDING_PROXY'):
        replace(ok_proxy, embedding_proxy='http://proxy.evil.example:7890').validate()
    with pytest.raises(ValueError, match='EMBEDDING_PROXY'):
        replace(ok_proxy, embedding_proxy='https://user:pass@proxy.example:7890').validate()

    # 2) 主嵌入模型（gemini-embedding-2）失败时自动降级到兜底模型（gemini-embedding-001）并保持同维度
    provider = Provider(ok_proxy)
    try:
        seen_models: list[tuple[str, int | None]] = []

        def fake_post(client, payload, *, allow_retry, deadline):
            seen_models.append((payload['model'], payload.get('dimensions')))
            if payload['model'] == 'gemini-embedding-2':
                req = httpx.Request('POST', 'https://generativelanguage.googleapis.com/v1beta/openai/embeddings')
                resp = httpx.Response(429, request=req)
                raise httpx.HTTPStatusError('rate limited', request=req, response=resp)
            return [{'index': 0, 'embedding': [0.5] * 4}]

        monkeypatch.setattr(provider._core, '_post_embed', fake_post)
        vecs = provider.embed(['校园无糖乌龙茶'], input_type='query')
        assert vecs == [[0.5, 0.5, 0.5, 0.5]]
        assert seen_models == [
            ('gemini-embedding-2', 2048),
            ('gemini-embedding-001', 2048),
        ]
    finally:
        provider.close()
