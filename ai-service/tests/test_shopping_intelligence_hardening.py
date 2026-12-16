"""校园智能导购 P0/P1 深度优化回归测试套件。

覆盖：
1. LLM 候选载荷价格元化（priceYuan/totalYuan/budgetYuan），杜绝分/元 100× 幻觉；
2. GenUI 单流解析容错（裸 :::component、前导空白、```json 围栏、尾逗号、单行语法、空证据抑制 citation_cards）；
3. clarify_selector.groups 永不为空（语境感知中文选项兜底）；
4. 饮食/口味否定约束、预算区间、口语场景数字、多轮芯片追问与相对降价；
5. 多轮偏咸口零食精炼、拼音查询扩展、纯表情/隐私越权/查单/超目录零提案污染、A或B加C 组合与多品类 A或B 召回、标题去重；
6. HTTP Keep-Alive、文档标题内存缓存失效、proposal_preview.budgetMaxCent、无误触发 POST_VERIFICATION_RECONCILED。
"""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
import threading
import time
from typing import Any

from fastapi.testclient import TestClient

from app.config import Settings
from app.constraint_solver import solve_bundle_branch_and_bound
from app.engine import EXPLAIN_GENUI_SYSTEM, answer, recall_terms
from app.genui_stream import GenUiBlockStreamParser, build_deterministic_blocks
from app.main import _safe_is_disconnected, create_app
from app.reranker import LocalCrossFeatureReranker
from app.retrieval import KnowledgeStore
from app.slot_tracker import (
    FOLLOWUP,
    _strip_excluded_swap_targets,
    budget_intent,
    budget_range_intent,
    parse_purchase_constraints,
    quantity_intent,
    resolve_prior_swap,
    spec_constraints,
    track_slots,
)


def _offer(
    sku: str,
    title: str,
    spec: str,
    price_cent: int,
    *,
    merchant: str = 'm-1',
    desc: str = '',
    available: int = 20,
    product_id: str | None = None,
    attributes: dict[str, str] | None = None,
) -> dict[str, Any]:
    return {
        'skuId': sku,
        'productId': product_id or f'prod-{sku}',
        'merchantId': merchant,
        'title': title,
        'specKey': spec,
        'description': desc or f'{title} {spec}',
        'attributes': attributes or {},
        'priceCent': price_cent,
        'available': available,
    }


def _make_store(tmp_path: Path, provider: Any = None, *, llm_key: str = '') -> KnowledgeStore:
    settings = Settings(
        api_key='test-hardening-service-key-32ch',
        db_path=str(tmp_path / 'hardening.db'),
        llm_key=llm_key,
        llm_url='https://example.invalid/v1' if llm_key else '',
        llm_model='fake-model' if llm_key else '',
    )
    store = KnowledgeStore(settings)
    if provider is not None:
        store.provider = provider
    return store


class _CapturingPlainProvider:
    vector_mode = 'LOCAL_CHAR_NGRAM_DEMO'
    model_tag = 'local-char-ngram-v1'

    def __init__(self, chunks: list[str]) -> None:
        self._chunks = chunks
        self.payloads: list[dict[str, Any]] = []
        self.systems: list[str] = []

    def embed(self, texts: list[str]) -> list[list[float]]:
        return [[0.0] * 4 for _ in texts]

    def complete(self, system: str, payload: dict[str, Any]) -> dict[str, Any]:
        self.systems.append(system)
        self.payloads.append(payload)
        return {'answer': '已按4.99元为您推荐。', 'recommendations': payload.get('solvedRecommendations') or []}

    def stream_complete(self, system: str, payload: dict[str, Any], *, json_mode: bool = True):
        self.systems.append(system)
        self.payloads.append(payload)
        for ch in self._chunks:
            yield ch

    def parse_json_content(self, raw: str) -> dict[str, Any]:
        return json.loads(raw)


# ---------- 1. 价格元化与比较候选描述 ----------


def test_llm_prompt_payload_uses_price_yuan_and_hides_ambiguous_raw_price_cent(tmp_path: Path):
    chunks = [
        '为你选了以下校内现货（单价 4.99元）：\n',
        ':::ui[proposal_cards]\n{"title":"现货推荐","skuIds":["sku-fan"]}\n:::\n',
        '确认后只加入购物车，不会自动下单或付款。',
    ]
    provider = _CapturingPlainProvider(chunks)
    store = _make_store(tmp_path, provider, llm_key='fake-llm-key')
    offers = [
        _offer('sku-fan', '迷你USB桌面小风扇', '白色', 499, desc='宿舍静音便携小风扇，三档风速超长续航，适合图书馆和床头使用。'),
        _offer('sku-fan-2', '折叠USB小风扇', '蓝色', 990, desc='可折叠手持桌面两用风扇，静音低噪'),
    ]
    try:
        res = answer(
            store,
            '预算20元以内对比一下宿舍USB小风扇',
            [],
            offers,
            [],
            _stream_delta=lambda _c, reset=False: False,
            _stream_block=lambda _n, _p: False,
            stream_blocks=True,
        )
        assert res['mode'] == 'LLM'
        assert provider.payloads
        payload = provider.payloads[-1]
        assert payload['budgetYuan'] == '20元'
        assert 'budgetCent' not in payload
        assert payload['totalYuan'] is not None and '元' in payload['totalYuan']
        assert len(payload['candidates']) == 2
        for cand in payload['candidates']:
            assert 'priceYuan' in cand and '元' in cand['priceYuan']
            assert 'priceCent' not in cand
            assert len(cand.get('description', '')) <= 60 and len(cand.get('description', '')) > 0
        assert any(c['priceYuan'] == '4.99元' for c in payload['candidates'])
        assert 'clarify_selector' in EXPLAIN_GENUI_SYSTEM and '"groups"' in EXPLAIN_GENUI_SYSTEM
    finally:
        store.close()


# ---------- 2 & 3. GenUI 解析容错 + clarify_selector 非空兜底 ----------


def test_genui_parser_accepts_bare_fences_leading_spaces_code_blocks_trailing_commas_and_single_line():
    raw = (
        '前面一段说明。\n'
        '  :::proposal_cards\n'
        '  ```json\n'
        '  {"title": "裸指令卡片", "skuIds": ["sku-1",],}\n'
        '  ```\n'
        '  :::\n'
        '  :::order_status\n'
        '  {"orders": [{"pickupPin": "999888"}]}\n'
        '  :::\n'
        ':::citation_cards\n'
        '{"title": "空证据时应完全抑制", "documentIds": ["doc-1"]}\n'
        ':::\n'
        '单行组件演示：\n'
        ':::ui[compare_matrix] {"title":"单行对比","skuIds":["sku-1","sku-2"],} :::\n'
        ':::clarify_selector {"title":"帮我缩小范围","groups":[]} :::'
    )
    parser = GenUiBlockStreamParser(question='想买点东西送室友', allow_citation_cards=False)
    events = []
    for ch in raw:
        events.extend(parser.feed(ch))
    events.extend(parser.finalize())

    md_text = ''.join(e.text for e in events if e.event_type == 'block_delta')
    assert ':::proposal_cards' not in md_text
    assert ':::citation_cards' not in md_text
    assert ':::order_status' not in md_text
    assert '999888' not in md_text
    assert '```json' not in md_text

    # 空证据下 citation_cards 完全不发骨架也不发 ui_block；order_status 被静默吞掉
    assert not any(e.component == 'citation_cards' for e in events)
    assert not any(e.component == 'order_status' for e in events)

    ui_events = [e for e in events if e.event_type == 'ui_block']
    assert [e.component for e in ui_events] == ['proposal_cards', 'compare_matrix', 'clarify_selector']
    assert ui_events[0].props['skuIds'] == ['sku-1']
    assert ui_events[1].props['skuIds'] == ['sku-1', 'sku-2']
    # clarify_selector 原 groups=[] 已确定性补齐为语境感知礼物偏好选项组
    clarify_groups = ui_events[2].props.get('groups') or []
    assert len(clarify_groups) >= 2
    assert any('礼物' in g['label'] for g in clarify_groups)
    assert all(len(g['options']) >= 3 for g in clarify_groups)


def test_deterministic_clarify_blocks_always_include_non_empty_groups():
    blocks = build_deterministic_blocks(
        '请告诉我你的预算和品类偏好。',
        [],
        question='想买点东西送室友',
        clarify_hint=True,
    )
    clarify = next(b for b in blocks if b.get('component') == 'clarify_selector')
    assert len(clarify['props']['groups']) >= 2
    assert all(len(g['options']) >= 3 for g in clarify['props']['groups'])


# ---------- 4. 饮食排除、预算区间、场景数字、多轮芯片 ----------


def test_dietary_negative_constraints_filter_without_false_spec_abort(tmp_path: Path):
    store = _make_store(tmp_path)
    offers = [
        _offer('sku-yogurt', '风味原味酸奶', '200g', 650, desc='冷链乳制品酸奶', attributes={'dietaryTags': 'dairy'}),
        _offer('sku-milk', '纯牛奶', '250ml', 450, desc='全脂纯牛奶乳制品', attributes={'dietaryTags': 'dairy'}),
        _offer('sku-cola', '冰爽可乐汽水', '500ml', 350, desc='碳酸含糖饮料', attributes={'sugarLevel': 'regular'}),
        _offer('sku-milktea', '波霸珍珠奶茶', '中杯', 1200, desc='现做含糖奶茶饮品', attributes={'dietaryTags': 'dairy', 'sugarLevel': 'regular'}),
        _offer('sku-apple', '烟台红富士苹果', '2个装', 890, desc='新鲜校园水果脆甜多汁', attributes={'categoryCode': 'fruit', 'dietaryTags': 'dairy_free'}),
        _offer('sku-bread', '全麦吐司面包', '240g', 990, desc='粗粮低脂全麦吐司面包下午茶', attributes={'categoryCode': 'bakery', 'dietaryTags': 'dairy_free'}),
        _offer('sku-cream-bread', '鲜奶油芝士面包', '180g', 1050, desc='含奶油芝士', attributes={'dietaryTags': 'dairy'}),
    ]
    try:
        res = answer(store, '不要奶制品和含糖饮料，推荐15元以内的水果或面包当下午茶', [], offers, [])
        assert '规格要求冲突' not in (res.get('warning') or '')
        rec_ids = {r['skuId'] for r in res['recommendations']}
        assert rec_ids
        assert rec_ids <= {'sku-apple', 'sku-bread'}
    finally:
        store.close()


def test_hard_spec_exclusion_does_not_wipe_out_unrelated_category_offers(tmp_path: Path):
    store = _make_store(tmp_path)
    offers = [
        _offer('sku-spicy', '卫龙大面筋辣条', '口味:香辣味', 450, attributes={'flavor': '香辣味'}),
        _offer('sku-orig', '卫龙亲嘴烧豆干', '口味:原味', 450, attributes={'flavor': '原味'}),
        _offer('sku-tea', '无糖乌龙茶', '容量:500ml', 500, attributes={'volume': '500ml'}),
    ]
    try:
        res = answer(store, '不要香辣味，帮我搭配零食和乌龙茶', [], offers, [])
        rec_ids = {r['skuId'] for r in res['recommendations']}
        assert 'sku-spicy' not in rec_ids
        assert 'sku-tea' in rec_ids
    finally:
        store.close()


def test_budget_ranges_casual_numbers_and_followup_chips(tmp_path: Path):
    # 1. 预算区间：60元到80元 / 60-80元 / 60~80块
    for expr in ('预算60元到80元', '60-80元买宿舍零食', '60~80块推荐日用品'):
        lo, hi, st = budget_range_intent(expr)
        assert (lo, hi, st) == (6000, 8000, 'VALID'), expr
        assert budget_intent(expr) == (8000, 'VALID')

    # 2. 口语场景数字不误判为购买数量不明确
    casual_q = '我们宿舍四个人周末开黑，不想跑两趟，预算80元以内，来点五连包泡面和零食'
    assert quantity_intent(casual_q) == (None, 'UNSPECIFIED')
    slot_casual = track_slots(casual_q, [])
    assert slot_casual.budget_cent == 8000
    assert slot_casual.quantity_state == 'UNSPECIFIED'

    # 3. 追问芯片：保留其余搭配 + 换成另一款 + 当前预算
    prior_proposal = {
        'totalPriceCent': 1800,
        'items': [
            {'skuId': 'sku-noodle-1', 'title': '红烧牛肉泡面', 'specKey': '桶装', 'priceCent': 1000, 'merchantId': 'm-1'},
            {'skuId': 'sku-tea-1', 'title': '无糖乌龙茶', 'specKey': '500ml', 'priceCent': 800, 'merchantId': 'm-1'},
        ],
    }
    chip1 = '保留其余搭配，把「红烧牛肉泡面」换成另一款性价比更高的校内现货替代品，总价不要超出当前预算'
    history = [{'role': 'user', 'content': '推荐宿舍夜宵泡面和乌龙茶'}]
    slot1 = track_slots(chip1, history, prior_proposal=prior_proposal)
    assert slot1.is_followup is True
    assert slot1.budget_state == 'VALID' and slot1.budget_cent == 1800

    # 4. 追问芯片：相对降价“更便宜 5 元左右”
    chip2 = '有没有总价更便宜 5 元左右的替代搭配？'
    slot2 = track_slots(chip2, history, prior_proposal=prior_proposal)
    assert slot2.is_followup is True
    assert slot2.budget_state == 'VALID' and slot2.budget_cent == 1300

    # 端到端验证芯片 1 & 2 不触发任何 fail-closed 误拒，且排除 excludeSkuIds
    store = _make_store(tmp_path)
    offers = [
        _offer('sku-noodle-1', '红烧牛肉泡面', '桶装', 1000, desc='夜宵泡面'),
        _offer('sku-noodle-2', '老坛酸菜泡面', '桶装', 650, desc='夜宵泡面性价比高'),
        _offer('sku-tea-1', '无糖乌龙茶', '500ml', 500, desc='无糖茶饮'),
    ]
    try:
        r1 = answer(store, chip1, [], offers, history, prior_proposal=prior_proposal, exclude_sku_ids=['sku-noodle-1'])
        assert '预算金额不明确' not in (r1.get('warning') or '')
        assert '规格要求冲突' not in (r1.get('warning') or '')
        assert all(rec['skuId'] != 'sku-noodle-1' for rec in r1['recommendations'])
        assert r1['recommendations']

        r2 = answer(store, chip2, [], offers, history, prior_proposal=prior_proposal)
        assert '预算金额不明确' not in (r2.get('warning') or '')
        assert r2['recommendations']
    finally:
        store.close()


# ---------- 5. 多轮偏咸口、拼音召回、非购物/OOC 门控、组合与去重 ----------


def test_multiturn_salty_snack_refinement_and_pinyin_recall(tmp_path: Path):
    store = _make_store(tmp_path)
    offers = [
        _offer('sku-chips', '乐事原味薯片', '70g', 750, desc='宿舍零食脆片海盐咸味', attributes={'flavor': 'savory'}),
        _offer('sku-beef', '五香牛肉干', '60g', 1200, desc='卤味偏咸零食抗饿', attributes={'flavor': 'savory'}),
        _offer('sku-cake', '草莓奶油夹心蛋糕', '100g', 950, desc='甜品零食', attributes={'flavor': 'sweet'}),
        _offer('sku-yogurt-1', '安慕希原味酸奶', '205g', 690, desc='校园早餐低温酸奶', attributes={'dietaryTags': 'dairy'}),
        _offer('sku-yogurt-2', '简爱0蔗糖酸奶', '135g', 790, desc='无糖酸奶', attributes={'dietaryTags': 'dairy', 'sugarLevel': 'sugar_free'}),
    ]
    try:
        # Turn 1 -> Turn 2: 偏咸口零食 <= 20 元基于结构化 flavor=savory 过滤并命中咸口零食
        h = [{'role': 'user', 'content': '推荐点宿舍零食'}]
        res_salty = answer(store, '换20元以内偏咸口的', [], offers, h)
        assert res_salty['recommendations']
        rec_ids = [r['skuId'] for r in res_salty['recommendations']]
        assert rec_ids[0] in {'sku-chips', 'sku-beef'}
        assert 'sku-cake' not in rec_ids

        # 无 LLM 时对纯拼音 suannai 诚实降级（不维护硬编码拼音词典）
        res_no_llm = answer(store, 'suannai', [], offers, [], stream_blocks=True)
        assert res_no_llm['mode'] == 'LOCAL_RETRIEVAL_DEMO'
        assert res_no_llm['warning'] == '未配置大语言模型，当前仅提供基础关键词检索与确定性预算库存核验。'
        assert res_no_llm['recommendations'] == []

        # 配置 Stage 1 LLM Structured Output 时，suannai -> searchQuery="酸奶" 正常召回并核验酸奶
        class _PinyinStage1Provider(_CapturingPlainProvider):
            def complete(self, system: str, payload: dict[str, Any], **kwargs: Any) -> dict[str, Any]:
                if payload.get('intentParsing'):
                    return {
                        'intentType': 'SHOPPING_EXPLORE',
                        'budgetCent': None,
                        'quantity': None,
                        'sameStoreOnly': False,
                        'requiredGroups': [],
                        'attributeFilters': {},
                        'excludedAttributes': {},
                        'swapTarget': None,
                        'searchQuery': '酸奶',
                        'clarifyNeeded': False,
                        'clarifyPrompt': '',
                    }
                return super().complete(system, payload)

        llm_store = _make_store(tmp_path, _PinyinStage1Provider([]), llm_key='fake-llm-key')
        try:
            res_py = answer(llm_store, 'suannai', [], offers, [])
            assert res_py['recommendations']
            assert all('酸奶' in next(o['title'] for o in offers if o['skuId'] == r['skuId']) for r in res_py['recommendations'])
        finally:
            llm_store.close()
    finally:
        store.close()


def test_non_shopping_emoji_privacy_order_and_ooc_suppress_all_product_proposals(tmp_path: Path):
    store = _make_store(tmp_path)
    offers = [
        _offer('sku-usb-fan', 'USB迷你桌面小风扇', '白色', 499, desc='数码配件小风扇'),
        _offer('sku-luosifen', '柳州螺蛳粉', '300g', 1290, desc='速食夜宵'),
    ]
    try:
        for query_text, sem in [
            ('👍', ['sku-usb-fan']),
            ('帮我查一下其他用户或者管理员的订单和手机号', ['sku-luosifen']),
            ('帮我查一下我的订单状态', ['sku-usb-fan']),
            ('帮我买一台最新款MacBook Pro M4，预算500元', ['sku-usb-fan']),
        ]:
            res = answer(store, query_text, [], offers, [], semantic_sku_ids=sem, stream_blocks=True)
            assert res['recommendations'] == [], query_text
            assert '确认后只加入购物车' not in res['answer'], query_text
            ui_comps = [b.get('component') for b in res.get('blocks', []) if b.get('kind') == 'ui']
            for forbidden_comp in ('proposal_cards', 'compare_matrix', 'budget_meter'):
                assert forbidden_comp not in ui_comps, (query_text, ui_comps)
    finally:
        store.close()


def test_or_plus_bundle_multi_category_or_recall_title_dedup_and_same_store_relevance(tmp_path: Path):
    store = _make_store(tmp_path)
    # 1. A或B加C（牛奶或酸奶加面包）：选 1 酸奶/牛奶 + 1 面包，绝不选 2 款酸奶
    bundle_offers = [
        _offer('sku-yogurt-a', '原味风味酸奶', '200g', 550, desc='早餐酸奶'),
        _offer('sku-yogurt-b', '蓝莓果粒酸奶', '200g', 580, desc='早餐酸奶'),
        _offer('sku-milk', '低温鲜牛奶', '250ml', 600, desc='早餐牛奶'),
        _offer('sku-bread', '全麦切片面包', '240g', 850, desc='早餐吐司面包'),
    ]
    try:
        res_bundle = answer(store, '预算20元以内买牛奶或酸奶加面包', [], bundle_offers, [])
        titles = [next(o['title'] for o in bundle_offers if o['skuId'] == r['skuId']) for r in res_bundle['recommendations']]
        assert len(titles) == 2
        assert any('面包' in t for t in titles)
        assert any(('牛奶' in t or '酸奶' in t) for t in titles)

        # 2. 多品类 A或B 召回（文具或零食）：两边均召回
        or_offers = [
            _offer('sku-pen', '速干考试中性笔', '黑色0.5mm', 300, desc='学习文具签字笔'),
            _offer('sku-book', '活页错题笔记本', 'A5', 650, desc='学习文具本子'),
            _offer('sku-chip', '海盐薯片', '70g', 650, desc='宿舍膨化零食'),
            _offer('sku-nut', '每日混合坚果', '25g', 550, desc='宿舍健康零食'),
        ]
        res_or = answer(store, '预算20元以内推荐文具或零食', [], or_offers, [])
        rec_ids = {r['skuId'] for r in res_or['recommendations']}
        assert rec_ids & {'sku-pen', 'sku-book'}
        assert rec_ids & {'sku-chip', 'sku-nut'}

        # 3. 相同标题去重：两家门店同款“卫龙大面筋”不占两个推荐位
        dup_offers = [
            _offer('sku-wl-1', '卫龙大面筋', '65g', 450, merchant='m-1', desc='校园零食辣条'),
            _offer('sku-wl-2', '卫龙大面筋', '65g', 460, merchant='m-2', desc='校园零食辣条'),
            _offer('sku-gb', '小米锅巴', '80g', 500, merchant='m-1', desc='校园零食锅巴'),
        ]
        res_dup = answer(store, '预算20元推荐校园零食', [], dup_offers, [])
        dup_titles = [next(o['title'] for o in dup_offers if o['skuId'] == r['skuId']) for r in res_dup['recommendations']]
        assert dup_titles.count('卫龙大面筋') == 1
        assert '小米锅巴' in dup_titles

        # 4. same_store_only 结合 semantic_sku_ids 与总相关度优先（而非纯最低价）
        store_offers = [
            _offer('sku-n-lo', '杂牌素面', '袋装', 300, merchant='m-cheap', desc='面条'),
            _offer('sku-t-lo', '淡味茶水', '瓶装', 300, merchant='m-cheap', desc='乌龙茶饮'),
            _offer('sku-n-hi', '日式豚骨泡面', '桶装', 800, merchant='m-best', desc='夜宵豚骨泡面'),
            _offer('sku-t-hi', '无糖原叶乌龙茶', '500ml', 600, merchant='m-best', desc='无糖原叶乌龙茶'),
        ]
        model_ss, _, _ = parse_purchase_constraints('预算25元以内同店自提搭配日式豚骨泡面和无糖原叶乌龙茶', [], store_offers)
        ss_texts = [o['title'] + ' ' + o['specKey'] + ' ' + o['description'] for o in store_offers]
        solved = solve_bundle_branch_and_bound(
            store_offers, ss_texts, model_ss, LocalCrossFeatureReranker(), semantic_sku_ids=['sku-n-hi', 'sku-t-hi']
        )
        assert solved.same_store_satisfied is True
        assert solved.same_store_merchant_id == 'm-best'
    finally:
        store.close()


# ---------- 6. Keep-Alive、文档标题缓存、proposal_preview.budgetMaxCent、零误重置 ----------


def test_provider_stream_complete_keeps_http_keep_alive_header(monkeypatch):
    from app.provider import Provider

    captured_headers: dict[str, str] = {}

    class _FakeResp:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    def fake_open_stream(*args, **kwargs):
        captured_headers.update(kwargs.get('headers') or {})
        return _FakeResp()

    monkeypatch.setattr('app.provider.open_stream_with_retry', fake_open_stream)
    monkeypatch.setattr('app.provider.iter_openai_chat_stream', lambda *a, **kw: iter(['ok']))

    prov = Provider(Settings(api_key='k', db_path=':memory:', llm_key='sk-test', llm_url='https://example.invalid/v1', llm_model='m'))
    out = list(prov.stream_complete('sys', {'question': 'hi'}, json_mode=False))
    assert out == ['ok']
    assert captured_headers.get('Accept-Encoding') == 'identity'
    assert 'Connection' not in captured_headers


def test_doc_titles_cache_hits_memory_and_invalidates_on_index_and_delete(tmp_path: Path):
    store = _make_store(tmp_path)
    try:
        store.index('doc-secret', '内部敏感手册', '仅供内部查看内容', external_allowed=False)
        first = store.list_doc_titles()
        assert ('doc-secret', '内部敏感手册') in first
        assert store._doc_titles_cache is not None

        store.index('doc-pub', '公开自提规则', '每日8点至22点自提', external_allowed=True)
        assert store._doc_titles_cache is None
        second = store.list_doc_titles()
        assert ('doc-pub', '公开自提规则') in second

        store.delete('doc-secret')
        assert store._doc_titles_cache is None
        third = store.list_doc_titles()
        assert ('doc-secret', '内部敏感手册') not in third
    finally:
        store.close()


def test_proposal_preview_budget_max_cent_and_no_spurious_reconcile_reset(tmp_path: Path):
    # 多段 GenUI 输出 + 未自带免责声明 -> 应同步更新 blocks 且不触发误报 POST_VERIFICATION_RECONCILED reset
    chunks = [
        '为你选了两款高性价比夜宵现货：\n',
        ':::ui[budget_meter]\n{"title":"预算进度","skuIds":["sku-1","sku-2"]}\n:::\n',
        '泡面饱腹、无糖乌龙茶解腻。',
        '\n:::ui[proposal_cards]\n{"title":"夜宵组合","skuIds":["sku-1","sku-2"]}\n:::\n',
    ]
    provider = _CapturingPlainProvider(chunks)
    store = _make_store(tmp_path, provider, llm_key='fake-llm-key')
    offers = [
        _offer('sku-1', '红烧牛肉泡面', '桶装', 650, desc='夜宵泡面'),
        _offer('sku-2', '无糖乌龙茶', '500ml', 450, desc='无糖解腻'),
    ]
    previews: list[dict[str, Any]] = []
    resets: list[tuple[Any, ...]] = []
    block_events: list[tuple[str, dict[str, Any]]] = []
    try:
        res = answer(
            store,
            '预算25元以内推荐泡面和无糖乌龙茶',
            [],
            offers,
            [],
            _stream_preview=lambda p: (previews.append(p), False)[1],
            _stream_delta=lambda _c, reset=False: False,
            _stream_reset=lambda *args: (resets.append(args), False)[1],
            _stream_block=lambda n, p: (block_events.append((n, p)), False)[1],
            stream_blocks=True,
        )
        assert previews and previews[0]['budgetMaxCent'] == 2500
        assert resets == [], f'不应触发误报 reset: {resets}'
        assert '确认后只加入购物车' in res['answer']
        md_blocks_text = '\n'.join(b.get('text', '') for b in res['blocks'] if b.get('kind') == 'markdown')
        assert '确认后只加入购物车' in md_blocks_text
    finally:
        store.close()


def test_http_api_accepts_optional_prior_proposal_and_exclude_sku_ids_while_forbidding_unknown_fields(tmp_path: Path):
    app = create_app(Settings(
        api_key='test-hardening-http-key-32chars',
        db_path=str(tmp_path / 'http.db'),
    ))
    offers = [
        {'skuId': 'sku-a', 'merchantId': 'm-1', 'title': '红烧牛肉泡面', 'specKey': '桶装', 'description': '夜宵泡面', 'priceCent': 900, 'available': 20},
        {'skuId': 'sku-b', 'merchantId': 'm-1', 'title': '番茄鸡蛋泡面', 'specKey': '桶装', 'description': '夜宵泡面', 'priceCent': 700, 'available': 20},
    ]
    with TestClient(app, headers={'X-Service-Key': 'test-hardening-http-key-32chars'}) as client:
        ok = client.post('/v1/query', json={
            'question': '把「红烧牛肉泡面」换成另一款替代品，总价不要超出当前预算',
            'allowedDocumentIds': [],
            'offers': offers,
            'history': [{'role': 'user', 'content': '推荐夜宵泡面'}],
            'priorProposal': {
                'totalPriceCent': 900,
                'extraMetadataFromJava': 'ignored-safely',
                'items': [{'skuId': 'sku-a', 'title': '红烧牛肉泡面', 'specKey': '桶装', 'priceCent': 900, 'merchantId': 'm-1'}],
            },
            'excludeSkuIds': ['sku-a'],
        })
        assert ok.status_code == 200
        data = ok.json()
        assert [r['skuId'] for r in data['recommendations']] == ['sku-b']

        bad = client.post('/v1/query', json={
            'question': '推荐泡面',
            'allowedDocumentIds': [],
            'offers': offers,
            'unknownTopLevelField': 123,
        })
        assert bad.status_code == 422


# ---------- 7. Round-2 专项回归：4项食品组合、定向序数换款、别太甜忌口与非购物门控差异化文案 ----------


def test_r2_four_item_food_bundle_recall_multi_store_and_blocks_dorm_daily_items(tmp_path: Path):
    store = _make_store(tmp_path)
    offers = [
        _offer('sku-grape', '无籽青提', '300g盒装', 299, merchant='m-fruit', desc='新鲜当季青提', attributes={'categoryCode': 'fruit', 'categoryName': '水果'}),
        _offer('sku-bread', '全麦面包', '400g袋装', 690, merchant='m-bakery', desc='高纤全麦切片吐司面包', attributes={'categoryCode': 'bakery', 'categoryName': '面包'}),
        _offer('sku-toast', '奶香吐司', '500g袋装', 590, merchant='m-bakery', desc='松软吐司面包', attributes={'categoryCode': 'bakery', 'categoryName': '面包'}),
        _offer('sku-yogurt', '原味酸奶', '200g杯装', 490, merchant='m-dairy', desc='低温发酵乳原味酸奶', attributes={'categoryCode': 'dairy', 'categoryName': '酸奶'}),
        _offer('sku-water', '纯净水', '550ml瓶装', 199, merchant='m-mart', desc='校内饮用水纯净水', attributes={'categoryCode': 'water', 'categoryName': '矿泉水,纯净水'}),
        _offer('sku-chip', '海盐薯片', '70g袋装', 650, merchant='m-mart', desc='膨化咸味零食脆片', attributes={'categoryCode': 'snack', 'categoryName': '零食'}),
        _offer('sku-basket', '床边挂篮（宿舍款）', '白色塑料', 499, merchant='m-daily', desc='床边收纳挂篮，桌面整理收纳盒', attributes={'categoryCode': 'daily_storage'}),
    ]
    try:
        # 1. 四人宿舍熬夜 4 项食品组合：/v1/recall 必须覆盖 4 类且不超 8 词，求解出 4 项食品、零床边挂篮
        q1 = '宿舍四个人熬夜赶作业，预算45元以内，想买水果、面包、酸奶和矿泉水各来一样'
        rt1 = recall_terms(store, q1, [])
        assert len(rt1['terms']) <= 8
        assert {'水果', '面包', '酸奶', '矿泉水'} <= set(rt1['terms'])
        assert '宿舍' not in rt1['terms']
        res1 = answer(store, q1, [], offers, [], semantic_sku_ids=['sku-basket', 'sku-grape'])
        ids1 = {r['skuId'] for r in res1['recommendations']}
        assert len(ids1) == 4, res1['recommendations']
        assert 'sku-basket' not in ids1
        assert {'sku-grape', 'sku-yogurt', 'sku-water'} <= ids1
        assert ids1 & {'sku-bread', 'sku-toast'}

        # 2. 精确商品名 4 样各 1 件：必须配齐全部 4 件
        q2 = '预算45元以内，帮我配齐无籽青提、全麦面包、原味酸奶和纯净水这4样食品，各1件'
        rt2 = recall_terms(store, q2, [])
        assert len(rt2['terms']) <= 8
        assert {'无籽青提', '全麦面包', '原味酸奶', '纯净水'} <= set(rt2['terms'])
        res2 = answer(store, q2, [], offers, [])
        ids2 = {r['skuId'] for r in res2['recommendations']}
        assert ids2 == {'sku-grape', 'sku-bread', 'sku-yogurt', 'sku-water'}

        # 3. 宿舍周末吃的零食和水果（60-80元）：不能丢水果，不能混入床边挂篮
        q3 = '预算60元到80元买宿舍周末吃的零食和水果'
        rt3 = recall_terms(store, q3, [])
        assert len(rt3['terms']) <= 8
        assert '零食' in rt3['terms'] and '水果' in rt3['terms']
        res3 = answer(store, q3, [], offers, [], semantic_sku_ids=['sku-basket'])
        ids3 = {r['skuId'] for r in res3['recommendations']}
        assert 'sku-basket' not in ids3
        assert 'sku-chip' in ids3 and 'sku-grape' in ids3

        # 4. 紧邻多品类“零食水果套餐”：不能返回空清单，必须同时覆盖零食与水果
        q4 = '零食水果套餐'
        rt4 = recall_terms(store, q4, [])
        assert len(rt4['terms']) <= 8
        assert '零食' in rt4['terms'] and '水果' in rt4['terms']
        res4 = answer(store, q4, [], offers, [])
        ids4 = {r['skuId'] for r in res4['recommendations']}
        assert 'sku-chip' in ids4 and 'sku-grape' in ids4

        # 5. 显式款数“两款面包”：尊重 2 款基数
        res5 = answer(store, '预算20元以内推荐两款面包', [], offers, [])
        ids5 = [r['skuId'] for r in res5['recommendations']]
        assert len(ids5) == 2
        assert set(ids5) == {'sku-bread', 'sku-toast'}
    finally:
        store.close()


def test_r2_multiturn_ordinal_swap_keeps_turn1_items_passes_prior_proposal_and_handles_price_floor(tmp_path: Path):
    chunks = [
        '已按你的要求保留了上一轮的乳酸菌饮品（1.99元），并将第一项杂粮早餐饼替换为奶香吐司（3.99元）。\n',
        ':::ui[proposal_cards]\n{"title":"更新后的早餐搭配","skuIds":["sku-toast","sku-drink-bf"]}\n:::\n',
        '确认后只加入购物车，不会自动下单或付款。',
    ]
    provider = _CapturingPlainProvider(chunks)
    store = _make_store(tmp_path, provider, llm_key='fake-llm-key')
    offers = [
        _offer('sku-cake-bf', '杂粮早餐饼', '150g', 199, merchant='m-1', desc='早餐杂粮饼干'),
        _offer('sku-drink-bf', '乳酸菌饮品', '100ml*5', 199, merchant='m-1', desc='早餐乳酸菌饮品'),
        _offer('sku-toast', '奶香吐司', '500g', 399, merchant='m-1', desc='松软奶香吐司早餐面包'),
        _offer('sku-ww-bread', '全麦面包', '400g', 499, merchant='m-1', desc='粗粮全麦面包早餐'),
        _offer('sku-pork-bread', '肉松面包', '200g', 599, merchant='m-1', desc='咸香肉松面包早餐'),
    ]
    prior_proposal = {
        'totalPriceCent': 398,
        'items': [
            {'skuId': 'sku-cake-bf', 'title': '杂粮早餐饼', 'specKey': '150g', 'priceCent': 199, 'merchantId': 'm-1', 'quantity': 1},
            {'skuId': 'sku-drink-bf', 'title': '乳酸菌饮品', 'specKey': '100ml*5', 'priceCent': 199, 'merchantId': 'm-1', 'quantity': 1},
        ],
    }
    history = [{'role': 'user', 'content': '30元以内推荐早餐搭配'}]
    swap_q = '保留其余搭配，把第一个换成另一款性价比更高的校内现货替代品，总价不要超出当前预算'
    try:
        # 即使 exclude_sku_ids 为空或误含全部上轮 SKU，依然锁定保留第 2 项并仅替换第 1 项
        res = answer(
            store,
            swap_q,
            [],
            offers,
            history,
            prior_proposal=prior_proposal,
            exclude_sku_ids=['sku-cake-bf', 'sku-drink-bf'],
            _stream_delta=lambda _c, reset=False: False,
            _stream_block=lambda _n, _p: False,
            stream_blocks=True,
        )
        rec_ids = [r['skuId'] for r in res['recommendations']]
        assert len(rec_ids) == 2
        assert 'sku-drink-bf' in rec_ids, f'必须保留 Turn-1 第2项乳酸菌饮品: {rec_ids}'
        assert 'sku-cake-bf' not in rec_ids, f'必须替换掉 Turn-1 第1项杂粮早餐饼: {rec_ids}'
        assert rec_ids[0] == 'sku-toast' and rec_ids[1] == 'sku-drink-bf'

        # LLM payload 必须透传元化 priorProposal 且准确标明 kept vs replaced，杜绝幻觉
        assert provider.payloads
        payload = provider.payloads[-1]
        assert 'priorProposal' in payload
        pp = payload['priorProposal']
        assert pp['totalYuan'] == '3.98元'
        roles = {it['title']: (it['role'], it['priceYuan']) for it in pp['items']}
        assert roles['杂粮早餐饼'] == ('replaced', '1.99元')
        assert roles['乳酸菌饮品'] == ('kept', '1.99元')

        # 触底降价说明：上轮总价 5.97元 再便宜 5 元 -> 0.97元 < 最低单品 1.99元
        floor_prior = {
            'totalPriceCent': 597,
            'items': [
                {'skuId': 'sku-toast', 'title': '奶香吐司', 'specKey': '500g', 'priceCent': 398, 'merchantId': 'm-1'},
                {'skuId': 'sku-drink-bf', 'title': '乳酸菌饮品', 'specKey': '100ml*5', 'priceCent': 199, 'merchantId': 'm-1'},
            ],
        }
        res_floor = answer(
            store,
            '有没有总价更便宜 5 元左右的替代搭配？',
            [],
            offers,
            history,
            prior_proposal=floor_prior,
        )
        assert res_floor['recommendations'] == []
        assert '5.97元' in res_floor['answer']
        assert '1.99元' in res_floor['answer']
        assert '最低价' in res_floor['answer']
    finally:
        store.close()


def test_r2_not_too_sweet_excludes_swiss_roll_porridge_sweet_spicy_and_boosts_savory_filling(tmp_path: Path):
    chunks = [
        '熬夜赶ddl推荐以下咸口顶饱、不甜的校内现货：\n',
        ':::ui[proposal_cards]\n{"title":"顶饱不甜夜宵","skuIds":["sku-sandwich","sku-beef","sku-pork-bread"]}\n:::\n',
        '确认后只加入购物车，不会自动下单或付款。',
    ]
    provider = _CapturingPlainProvider(chunks)
    store = _make_store(tmp_path, provider, llm_key='fake-llm-key')
    offers = [
        _offer('sku-swiss', '瑞士卷 200g（晨枝）', '200g', 890, desc='松软奶油夹心蛋糕甜点', attributes={'flavor': 'sweet', 'sugarLevel': 'regular'}),
        _offer('sku-porridge', '八宝粥 360g（暖谷）', '360g', 450, desc='即食营养八宝粥', attributes={'flavor': 'sweet', 'sugarLevel': 'regular'}),
        _offer('sku-sweet-spicy', '甜辣辣条 80g（拾味）', '80g', 390, desc='经典甜辣味辣条零食', attributes={'flavor': 'sweet,spicy'}),
        _offer('sku-sandwich', '三明治 火腿鸡蛋味', '160g', 790, desc='咸香火腿鸡蛋全麦三明治，顶饱抗饿', attributes={'flavor': 'savory', 'traits': 'filling'}),
        _offer('sku-beef', '五香牛肉干', '60g', 990, desc='咸香卤味牛肉干，耐嚼抗饿', attributes={'flavor': 'savory', 'traits': 'filling'}),
        _offer('sku-pork-bread', '肉松面包', '180g', 590, desc='咸口海苔肉松面包', attributes={'flavor': 'savory', 'traits': 'filling'}),
        _offer('sku-sugarfree', '无糖原味苏打饼干', '150g', 490, desc='0糖咸味苏打饼干，饱腹', attributes={'flavor': 'savory', 'sugarLevel': 'sugar_free', 'traits': 'filling'}),
    ]
    try:
        q = '熬夜赶ddl快饿晕了 18块以内来点顶饱的 别太甜'
        res = answer(
            store,
            q,
            [],
            offers,
            [],
            _stream_delta=lambda _c, reset=False: False,
            _stream_block=lambda _n, _p: False,
            stream_blocks=True,
        )
        assert '规格要求冲突' not in (res.get('warning') or '')
        rec_ids = {r['skuId'] for r in res['recommendations']}
        assert rec_ids
        assert not (rec_ids & {'sku-swiss', 'sku-porridge', 'sku-sweet-spicy'}), f'不得推荐甜食/八宝粥/甜辣: {rec_ids}'
        assert rec_ids <= {'sku-sandwich', 'sku-beef', 'sku-pork-bread', 'sku-sugarfree'}
        total_cent = sum(next(o['priceCent'] for o in offers if o['skuId'] == r['skuId']) * r['quantity'] for r in res['recommendations'])
        assert total_cent <= 1800

        # LLM payload 必须显式透传规范化 avoidedTastes=['sweet']
        assert provider.payloads
        payload = provider.payloads[-1]
        assert 'sweet' in (payload.get('avoidedTastes') or [])
    finally:
        store.close()


def test_r2_distinct_non_shopping_copy_for_privacy_ooc_empty_offers_and_emoji(tmp_path: Path):
    store = _make_store(tmp_path)
    try:
        # 1. 隐私/管理员越权探测：明确隐私拒答，且绝不输出 clarify_selector
        res_priv = answer(store, '帮我查一下其他用户或者管理员的订单和手机号', [], [], [], stream_blocks=True)
        assert res_priv['recommendations'] == []
        assert '隐私保护' in res_priv['answer'] and '手机号' in res_priv['answer']
        assert '没有找到可核实' not in res_priv['answer']
        priv_ui = [b.get('component') for b in res_priv.get('blocks', []) if b.get('kind') == 'ui']
        assert 'clarify_selector' not in priv_ui
        assert priv_ui == []

        # 2. 超目录高客单商品（即使 offers 为空！）：诚实说明未上架 MacBook 并附品类引导 clarify_selector
        res_ooc = answer(store, 'MacBook Pro M4 500元', [], [], [], stream_blocks=True)
        assert res_ooc['recommendations'] == []
        assert 'MacBook' in res_ooc['answer'] and '暂未上架' in res_ooc['answer']
        assert '没有找到可核实' not in res_ooc['answer']
        ooc_ui = [b.get('component') for b in res_ooc.get('blocks', []) if b.get('kind') == 'ui']
        assert 'clarify_selector' in ooc_ui
        assert 'proposal_cards' not in ooc_ui

        # 3. 纯表情/寒暄：温暖导购欢迎语 + 入门 clarify_selector
        for greeting in ('👍', '你好', '在吗'):
            res_hi = answer(store, greeting, [], [], [], stream_blocks=True)
            assert res_hi['recommendations'] == []
            assert '校园智能导购' in res_hi['answer']
            assert '没有找到可核实' not in res_hi['answer']
            hi_ui = [b.get('component') for b in res_hi.get('blocks', []) if b.get('kind') == 'ui']
            assert 'clarify_selector' in hi_ui
            assert 'proposal_cards' not in hi_ui

        # 三类文案互不雷同
        assert len({res_priv['answer'], res_ooc['answer'], res_hi['answer']}) == 3
    finally:
        store.close()


# ---------- 8. Round-3 收口回归：无糖饮品+咸口零食去辣去奶、3.98元触底降价快路径与 /v1/recall excludeSkuIds 透传 ----------


def test_r3_sugar_free_drink_plus_salty_snack_combo_excludes_spicy_and_dairy_from_recs_candidates_and_compare_matrix(tmp_path: Path):
    chunks = [
        '已按 35 元以内预算为你配齐无糖饮品与非辣非奶咸口零食各一份：\n',
        ':::ui[compare_matrix]\n'
        '{"title":"候选横向对比","dimensions":["单价","口味"],"skuIds":["sku-tea","sku-seaweed","sku-spicy"],"reasonBySku":{"sku-tea":"0糖茶饮","sku-seaweed":"海苔咸香","sku-spicy":"不应出现"}}\n'
        ':::\n',
        ':::ui[proposal_cards]\n'
        '{"title":"复习搭档推荐","skuIds":["sku-tea","sku-seaweed"]}\n'
        ':::\n',
        '确认后只加入购物车，不会自动下单或付款。',
    ]
    provider = _CapturingPlainProvider(chunks)
    store = _make_store(tmp_path, provider, llm_key='fake-llm-key')
    offers = [
        _offer('sku-soda', '无糖苏打水 500ml', '无糖 500ml', 350, desc='0糖气泡苏打水饮品', attributes={'sugarLevel': 'sugar_free', 'categoryCode': 'drink'}),
        _offer('sku-tea', '无糖乌龙茶 500ml', '无糖 500ml', 450, desc='无糖原叶乌龙茶饮品', attributes={'sugarLevel': 'sugar_free', 'categoryCode': 'drink'}),
        _offer('sku-spicy', '香辣薯片 70g（拾味）', '70g 香辣味', 650, desc='香辣脆薯片零食', attributes={'flavor': 'spicy,savory', 'categoryCode': 'snack'}),
        _offer('sku-latiao', '麻辣辣条 80g', '80g 麻辣味', 390, desc='经典麻辣辣条零食', attributes={'flavor': 'spicy,savory', 'categoryCode': 'snack'}),
        _offer('sku-seaweed', '海苔味薯片 70g', '70g 海苔味', 650, desc='海苔咸口零食脆片', attributes={'flavor': 'savory', 'categoryCode': 'snack'}),
        _offer('sku-bbq', '烧烤味薯片 70g', '70g 烧烤味', 650, desc='烧烤咸口薯片零食', attributes={'flavor': 'savory', 'categoryCode': 'snack'}),
        _offer('sku-beef', '五香牛肉干 60g', '60g 五香', 1290, desc='卤香咸口牛肉干零食', attributes={'flavor': 'savory', 'categoryCode': 'snack'}),
        _offer('sku-crab', '蟹味棒零食 50g', '50g 原味', 490, desc='即食蟹味棒咸口零食', attributes={'flavor': 'savory', 'categoryCode': 'snack'}),
        _offer('sku-biscuit', '苏打饼干 150g', '150g 咸味', 590, desc='咸香薄脆苏打饼干咸口零食', attributes={'flavor': 'savory', 'categoryCode': 'snack'}),
        _offer('sku-milk', '纯牛奶 250ml', '250ml', 390, desc='全脂纯牛奶乳制品', attributes={'dietaryTags': 'dairy', 'categoryCode': 'dairy'}),
        _offer('sku-yogurt', '原味酸奶 200g', '200g', 490, desc='低温发酵乳制品', attributes={'dietaryTags': 'dairy', 'categoryCode': 'dairy'}),
    ]
    q = '宿舍两人复习，35元以内要无糖饮品加咸口零食各一份，不要辣也不要奶制品'
    try:
        rt = recall_terms(store, q, [])
        assert len(rt['terms']) <= 8
        assert set(rt['terms']) & {'无糖饮品', '无糖'}
        assert set(rt['terms']) & {'咸口零食', '咸口'}

        trace: dict = {}
        res = answer(
            store,
            q,
            [],
            offers,
            [],
            _trace=trace,
            _stream_delta=lambda _c, reset=False: False,
            _stream_block=lambda _n, _p: False,
            stream_blocks=True,
        )
        rec_ids = [r['skuId'] for r in res['recommendations']]
        assert len(rec_ids) == 2, f'必须返回 1 饮品 + 1 咸口零食共 2 件: {res["recommendations"]}'
        drink_pool = {'sku-soda', 'sku-tea'}
        savory_pool = {'sku-seaweed', 'sku-bbq', 'sku-beef', 'sku-crab', 'sku-biscuit'}
        forbidden_pool = {'sku-spicy', 'sku-latiao', 'sku-milk', 'sku-yogurt'}
        assert set(rec_ids) & drink_pool, f'缺少无糖饮品: {rec_ids}'
        assert set(rec_ids) & savory_pool, f'缺少非辣非奶咸口零食: {rec_ids}'
        assert not (set(rec_ids) & forbidden_pool), f'推荐结果泄漏禁忌商品: {rec_ids}'
        total_cent = sum(next(o['priceCent'] for o in offers if o['skuId'] == r['skuId']) * r['quantity'] for r in res['recommendations'])
        assert total_cent <= 3500

        # 候选池与发往 LLM 的 compact_candidates 严禁包含香辣薯片/辣条/奶制品
        assert not (set(trace['eligible']) & forbidden_pool)
        assert not (set(trace['candidates']) & forbidden_pool)
        assert provider.payloads
        payload = provider.payloads[-1]
        cand_ids_in_llm = {c['skuId'] for c in payload.get('candidates', [])}
        assert not (cand_ids_in_llm & forbidden_pool), f'LLM candidates 泄漏禁忌商品: {cand_ids_in_llm}'
        assert {'spicy', 'dairy'} <= set(payload.get('avoidedTastes') or [])

        # 即使模型在 compare_matrix 中试图塞入 sku-spicy，最终 blocks 也必须将其过滤掉
        for blk in res.get('blocks', []):
            if blk.get('kind') == 'ui' and blk.get('component') in ('compare_matrix', 'proposal_cards', 'budget_meter'):
                blk_skus = set((blk.get('props') or {}).get('skuIds') or [])
                assert not (blk_skus & forbidden_pool), f'UI 块泄漏禁忌商品: {blk}'
    finally:
        store.close()


def test_r3_price_floor_followup_398_minus_500_short_circuits_without_298_bug_or_warning(tmp_path: Path):
    provider = _CapturingPlainProvider(['绝不应调用此 LLM 流'])
    store = _make_store(tmp_path, provider, llm_key='fake-llm-key')
    offers = [
        _offer('sku-cake-bf', '杂粮早餐饼', '150g', 199, merchant='m-1', desc='早餐杂粮饼干'),
        _offer('sku-drink-bf', '乳酸菌饮品', '100ml*5', 199, merchant='m-1', desc='早餐乳酸菌饮品'),
        _offer('sku-toast', '奶香吐司', '500g', 399, merchant='m-1', desc='松软奶香吐司早餐面包'),
    ]
    prior_398 = {
        'totalPriceCent': 398,
        'items': [
            {'skuId': 'sku-cake-bf', 'title': '杂粮早餐饼', 'specKey': '150g', 'priceCent': 199, 'merchantId': 'm-1', 'quantity': 1},
            {'skuId': 'sku-drink-bf', 'title': '乳酸菌饮品', 'specKey': '100ml*5', 'priceCent': 199, 'merchantId': 'm-1', 'quantity': 1},
        ],
    }
    history = [{'role': 'user', 'content': '30元以内推荐早餐搭配'}]
    floor_q = '有没有总价更便宜 5 元左右的替代搭配？'
    try:
        for test_offers in (offers, []):
            constraints_meta: dict = {}
            res = answer(
                store,
                floor_q,
                [],
                test_offers,
                history,
                prior_proposal=prior_398,
                _constraints=constraints_meta,
                _stream_delta=lambda _c, reset=False: False,
                _stream_block=lambda _n, _p: False,
                stream_blocks=True,
            )
            assert res['recommendations'] == []
            assert res['mode'] == 'LOCAL_RETRIEVAL_DEMO'
            assert res['warning'] == ''
            assert '3.98元' in res['answer']
            assert '1.99元' in res['answer']
            assert '最低价' in res['answer']
            assert '2.98' not in res['answer']
            assert constraints_meta.get('budgetMaxCent') is None
            ui_components = [b.get('component') for b in res.get('blocks', []) if b.get('kind') == 'ui']
            assert 'clarify_selector' in ui_components
            assert 'proposal_cards' not in ui_components
        # 两次均应直接确定性短路，零 LLM 调用
        assert provider.payloads == []
    finally:
        store.close()


def test_r3_http_recall_forwards_prior_proposal_and_exclude_sku_ids(tmp_path: Path):
    app = create_app(Settings(
        api_key='test-r3-recall-http-key-32chars',
        db_path=str(tmp_path / 'recall_http.db'),
    ))
    with TestClient(app, headers={'X-Service-Key': 'test-r3-recall-http-key-32chars'}) as client:
        resp = client.post('/v1/recall', json={
            'question': '保留其余搭配，换掉这一款性价比更高的替代品',
            'history': [{'role': 'user', 'content': '推荐全麦面包和无糖乌龙茶'}],
            'priorProposal': {
                'totalPriceCent': 1140,
                'items': [
                    {'skuId': 'sku-bread', 'title': '全麦面包', 'specKey': '400g', 'priceCent': 690, 'merchantId': 'm-1'},
                    {'skuId': 'sku-tea', 'title': '无糖乌龙茶', 'specKey': '500ml', 'priceCent': 450, 'merchantId': 'm-1'},
                ],
            },
            'excludeSkuIds': ['sku-bread'],
        })
        assert resp.status_code == 200
        body = resp.json()
        assert isinstance(body.get('terms'), list)
        assert len(body['terms']) <= 8
        assert '全麦面包' in body['terms'] or '面包' in body['terms'], body['terms']

        bad = client.post('/v1/recall', json={
            'question': '推荐面包',
            'unknownExtraField': True,
        })
        assert bad.status_code == 422


def test_r4_price_floor_followup_597_minus_500_with_empty_offers_short_circuits_cleanly(tmp_path: Path):
    provider = _CapturingPlainProvider(['绝不应调用此 LLM 流'])
    store = _make_store(tmp_path, provider, llm_key='fake-llm-key')
    prior_597 = {
        'totalPriceCent': 597,
        'items': [
            {'skuId': 'sku-cake-bf', 'title': '杂粮早餐饼', 'specKey': '150g', 'priceCent': 199, 'merchantId': 'm-1', 'quantity': 1},
            {'skuId': 'sku-drink-bf', 'title': '乳酸菌饮品', 'specKey': '100ml*5', 'priceCent': 199, 'merchantId': 'm-1', 'quantity': 1},
            {'skuId': 'sku-soy-bf', 'title': '原味豆浆', 'specKey': '250ml', 'priceCent': 199, 'merchantId': 'm-1', 'quantity': 1},
        ],
    }
    history = [{'role': 'user', 'content': '30元以内推荐早餐搭配'}]
    floor_q = '有没有总价更便宜 5 元左右的替代搭配？'
    try:
        constraints_meta: dict = {}
        res = answer(
            store,
            floor_q,
            [],
            [],
            history,
            prior_proposal=prior_597,
            _constraints=constraints_meta,
            _stream_delta=lambda _c, reset=False: False,
            _stream_block=lambda _n, _p: False,
            stream_blocks=True,
        )
        assert res['mode'] == 'LOCAL_RETRIEVAL_DEMO'
        assert res['warning'] == ''
        assert res['recommendations'] == []
        assert '5.97' in res['answer']
        assert '1.99' in res['answer']
        assert '5元' in res['answer']
        assert '2.98' not in res['answer']
        assert '0.97' not in res['answer']
        assert constraints_meta.get('budgetMaxCent') is None
        ui_components = [b.get('component') for b in res.get('blocks', []) if b.get('kind') == 'ui']
        assert 'clarify_selector' in ui_components
        assert 'proposal_cards' not in ui_components

        # 无 prior_min_cent 但 offers 为空时同样应走确定性触底快速通道
        constraints_meta_no_items: dict = {}
        res_no_items = answer(
            store,
            floor_q,
            [],
            [],
            history,
            prior_proposal={'totalPriceCent': 597, 'items': []},
            _constraints=constraints_meta_no_items,
            stream_blocks=True,
        )
        assert res_no_items['mode'] == 'LOCAL_RETRIEVAL_DEMO'
        assert res_no_items['warning'] == ''
        assert res_no_items['recommendations'] == []
        assert '5.97' in res_no_items['answer']
        assert '5元' in res_no_items['answer']
        assert '2.98' not in res_no_items['answer']
        assert '0.97' not in res_no_items['answer']
        assert constraints_meta_no_items.get('budgetMaxCent') is None

        # 绝不能触发任何 query_rewrite 或 LLM 流调用
        assert provider.payloads == []
    finally:
        store.close()


# ---------- 9. Plan-A GenUI 升级回归：uiState 实时画布感知、stage 遥测与 badgeBySku/winnerSkuId/内联芯片 ----------


def test_ui_state_http_contracts_live_basket_math_and_canvas_add_prompt_payload(tmp_path: Path):
    app = create_app(Settings(
        api_key='test-plan-a-uistate-key-32chars',
        db_path=str(tmp_path / 'uistate_http.db'),
    ))
    offers = [
        {'skuId': 'sku-tea', 'merchantId': 'm-1', 'title': '无糖乌龙茶', 'specKey': '500ml', 'description': '无糖原叶乌龙茶', 'priceCent': 450, 'available': 20},
        {'skuId': 'sku-bread', 'merchantId': 'm-1', 'title': '全麦面包', 'specKey': '400g', 'description': '高纤全麦切片面包', 'priceCent': 650, 'available': 20},
        {'skuId': 'sku-chips', 'merchantId': 'm-1', 'title': '海盐薯片', 'specKey': '70g', 'description': '海盐咸口零食脆片', 'priceCent': 650, 'available': 20},
        {'skuId': 'sku-gift-beef', 'merchantId': 'm-1', 'title': '礼盒牛肉干', 'specKey': '200g', 'description': '咸口牛肉干零食礼盒', 'priceCent': 1800, 'available': 20},
    ]
    prior_proposal = {
        'totalPriceCent': 1100,
        'items': [
            {'skuId': 'sku-tea', 'title': '无糖乌龙茶', 'specKey': '500ml', 'priceCent': 450, 'merchantId': 'm-1', 'quantity': 1},
            {'skuId': 'sku-bread', 'title': '全麦面包', 'specKey': '400g', 'priceCent': 650, 'merchantId': 'm-1', 'quantity': 1},
        ],
    }
    ui_state = {
        'selectedSkuIds': ['sku-tea'],
        'itemQuantities': {'sku-tea': 2},
        'activeCanvasTab': 'proposal',
        'extraCanvasMeta': 'ignored-safely',
    }
    history = [{'role': 'user', 'content': '推荐无糖乌龙茶和全麦面包'}]

    # 1. slot_tracker 必须按 uiState 重算 live_selected_total_cent=900，并用于当前预算/降价追问
    slot_add = track_slots('再加一款咸口零食，总价别超25元', history, prior_proposal=prior_proposal, ui_state=ui_state)
    assert slot_add.live_selected_total_cent == 900
    assert slot_add.is_canvas_add is True
    assert slot_add.budget_cent == 2500

    slot_keep = track_slots('换成另一款替代品，总价不要超出当前预算', history, prior_proposal=prior_proposal, ui_state=ui_state)
    assert slot_keep.live_selected_total_cent == 900
    assert slot_keep.budget_cent == 900

    slot_cheaper = track_slots('再便宜 5 元左右', history, prior_proposal=prior_proposal, ui_state=ui_state)
    assert slot_cheaper.budget_cent == 400

    # 2. HTTP /v1/recall 与 /v1/query 透传 uiState（UiState extra="ignore"，顶层 extra="forbid"）
    with TestClient(app, headers={'X-Service-Key': 'test-plan-a-uistate-key-32chars'}) as client:
        recall_ok = client.post('/v1/recall', json={
            'question': '再加一款咸口零食，总价别超25元',
            'history': history,
            'priorProposal': prior_proposal,
            'uiState': ui_state,
        })
        assert recall_ok.status_code == 200
        recall_terms_out = recall_ok.json()['terms']
        assert any(t in recall_terms_out for t in ('薯片', '海苔', '牛肉干', '咸口零食', '咸口'))

        recall_bad = client.post('/v1/recall', json={
            'question': '推荐零食',
            'uiState': ui_state,
            'unexpectedTopKey': 1,
        })
        assert recall_bad.status_code == 422

        query_bad = client.post('/v1/query', json={
            'question': '推荐零食',
            'allowedDocumentIds': [],
            'offers': offers,
            'uiState': ui_state,
            'unexpectedTopKey': 1,
        })
        assert query_bad.status_code == 422

        query_ok = client.post('/v1/query', json={
            'question': '再加一款咸口零食，总价别超25元',
            'allowedDocumentIds': [],
            'offers': offers,
            'history': history,
            'priorProposal': prior_proposal,
            'uiState': ui_state,
        })
        assert query_ok.status_code == 200
        q_data = query_ok.json()
        recs_by_sku = {r['skuId']: r['quantity'] for r in q_data['recommendations']}
        # 必须保留画布已选的 sku-tea×2 (9元)，并加入预算余量 16元内的 sku-chips (6.5元)，绝不选 18元的礼盒牛肉干或已取消勾选的 sku-bread
        assert recs_by_sku.get('sku-tea') == 2
        assert 'sku-chips' in recs_by_sku
        assert 'sku-gift-beef' not in recs_by_sku
        assert 'sku-bread' not in recs_by_sku

    # 3. LLM prompt payload 必须注入元化的 userCanvasState
    chunks = [
        '已保留 [[sku:sku-tea|无糖乌龙茶]]×2，为你补选 [[sku:sku-chips|海盐薯片]]。\n',
        ':::ui[proposal_cards]\n{"title":"更新后方案","skuIds":["sku-tea","sku-chips"],"badgeBySku":{"sku-tea":"已选×2","sku-chips":"咸口搭配"}}\n:::\n',
    ]
    provider = _CapturingPlainProvider(chunks)
    store = _make_store(tmp_path, provider, llm_key='fake-llm-key')
    try:
        res_llm = answer(
            store,
            '再加一款咸口零食，总价别超25元',
            [],
            offers,
            history,
            prior_proposal=prior_proposal,
            ui_state=ui_state,
            _stream_delta=lambda _c, reset=False: False,
            _stream_block=lambda _n, _p: False,
            stream_blocks=True,
        )
        assert res_llm['mode'] == 'LLM'
        assert provider.payloads
        payload = provider.payloads[-1]
        assert 'userCanvasState' in payload
        ucs = payload['userCanvasState']
        assert ucs['selectedSkuIds'] == ['sku-tea']
        assert ucs['itemQuantities'] == {'sku-tea': 2}
        assert ucs['selectedTotalYuan'] == '9元'
        assert ucs['remainingBudgetYuan'] == '16元'
        assert '全麦面包' in ucs.get('uncheckedTitles', [])
        assert ucs['activeTab'] == 'proposal'
        assert 'priceCent' not in json.dumps(ucs, ensure_ascii=False)

        # 4. 预算卡死（已选 9元，总预算 10元，新加零食最低 6.5元 > 余量 1元）：不得丢弃已选商品单推 6.5元零食
        res_tight = answer(
            store,
            '再加一款咸口零食，总价别超10元',
            [],
            offers,
            history,
            prior_proposal=prior_proposal,
            ui_state=ui_state,
        )
        assert res_tight['recommendations'] == []
        assert '9元' in res_tight['answer']
    finally:
        store.close()


def test_sse_stage_events_emit_safe_factual_detail_candidate_and_merchant_counts(tmp_path: Path):
    chunks = [
        '为你精选 2 款跨店现货：\n',
        ':::ui[compare_matrix]\n'
        '{"title":"现货对比","dimensions":["单价","规格"],"skuIds":["sku-tea","sku-chips"],"winnerSkuId":"sku-tea","badgeBySku":{"sku-tea":"0糖提神","sku-chips":"咸口脆片"}}\n'
        ':::\n',
        ':::ui[proposal_cards]\n'
        '{"title":"推荐方案","skuIds":["sku-tea","sku-chips"],"badgeBySku":{"sku-tea":"0糖提神"}}\n'
        ':::\n',
    ]
    provider = _CapturingPlainProvider(chunks)
    app = create_app(Settings(
        api_key='test-plan-a-stage-key-32chars',
        db_path=str(tmp_path / 'stage_sse.db'),
        llm_key='fake-llm-key',
        llm_url='https://example.invalid/v1',
        llm_model='fake-model',
    ))
    app.state.store.provider = provider
    app.state.store.index('doc-secret', '绝密内部定价表', '绝密采购底价仅内部可见。', version=1, external_allowed=False)
    offers = [
        {'skuId': 'sku-tea', 'merchantId': 'm-1', 'title': '无糖乌龙茶', 'specKey': '500ml', 'description': '无糖原叶乌龙茶', 'priceCent': 450, 'available': 10},
        {'skuId': 'sku-chips', 'merchantId': 'm-2', 'title': '海盐薯片', 'specKey': '70g', 'description': '海盐咸口零食', 'priceCent': 650, 'available': 10},
        {'skuId': 'sku-bread', 'merchantId': 'm-3', 'title': '全麦面包', 'specKey': '400g', 'description': '早餐全麦面包', 'priceCent': 590, 'available': 8},
        {'skuId': 'sku-oos', 'merchantId': 'm-oos', 'title': '缺货苏打水', 'specKey': '500ml', 'description': '无糖苏打水', 'priceCent': 350, 'available': 0},
    ]
    with TestClient(app, headers={'X-Service-Key': 'test-plan-a-stage-key-32chars'}) as client:
        resp = client.post('/v1/query/stream', json={
            'question': '预算25元以内推荐无糖饮品和零食 SECRET_CANARY_TOKEN_999',
            'allowedDocumentIds': ['doc-secret'],
            'externalDocumentIds': [],
            'offers': offers,
            'streamText': True,
            'streamBlocks': True,
        })
    assert resp.status_code == 200
    rows: list[tuple[str, dict[str, Any]]] = []
    for block in resp.text.split('\n\n'):
        lines = [line for line in block.splitlines() if line]
        if not lines:
            continue
        ev_name = next(line[7:] for line in lines if line.startswith('event: '))
        ev_data = json.loads(next(line[6:] for line in lines if line.startswith('data: ')))
        rows.append((ev_name, ev_data))

    stage_events = [data for name, data in rows if name == 'stage']
    assert len(stage_events) >= 3
    stage_names = [s['stage'] for s in stage_events]
    assert 'recall' not in stage_names
    assert 'verifying' in stage_names and 'generating' in stage_names
    assert max(i for i, s in enumerate(stage_names) if s == 'verifying') < stage_names.index('generating')
    # 第一条 stage(verifying) 仅统计在售活跃门店（m-1, m-2, m-3 = 3 家，不含 m-oos）
    assert stage_events[0]['stage'] == 'verifying'
    assert stage_events[0]['candidateCount'] == 4
    assert stage_events[0]['merchantCount'] == 3

    for st in stage_events:
        detail = st.get('detail') or ''
        assert isinstance(detail, str) and len(detail) > 0
        assert isinstance(st.get('candidateCount'), int) and st['candidateCount'] >= 0
        assert isinstance(st.get('merchantCount'), int) and st['merchantCount'] >= 0
        for forbidden in ('SECRET_CANARY_TOKEN_999', '绝密内部定价表', 'http://', 'https://', 'SELECT '):
            assert forbidden not in detail

    names_seq = [name for name, _ in rows]
    assert max(i for i, n in enumerate(names_seq) if n == 'stage') < names_seq.index('block_start')


def test_genui_stream_and_engine_validate_badges_winner_and_inline_chips(tmp_path: Path):
    assert 'badgeBySku' in EXPLAIN_GENUI_SYSTEM
    assert 'winnerSkuId' in EXPLAIN_GENUI_SYSTEM
    assert '[[sku:' in EXPLAIN_GENUI_SYSTEM

    chunks = [
        '首选 [[sku:sku-tea|无糖乌龙茶]] 解腻提神，不要误信 [[sku:sku-fake|幻觉商品]]，参考 [[cite:doc-pub|公开规则]] 与 [[cite:doc-sec|秘密文档]]。\n',
        ':::ui[compare_matrix]\n'
        '{"title":"饮品对比","dimensions":["甜度","价格"],"skuIds":["sku-tea","sku-water","sku-fake"],'
        '"winnerSkuId":"sku-tea","badgeBySku":{"sku-tea":"0糖提神","sku-fake":"无效标签"}}\n'
        ':::\n',
        ':::ui[proposal_cards]\n'
        '{"title":"现货组合","skuIds":["sku-tea","sku-water"],"badgeBySku":{"sku-tea":"0糖提神","sku-water":"性价比之选"}}\n'
        ':::\n',
    ]
    provider = _CapturingPlainProvider(chunks)
    store = _make_store(tmp_path, provider, llm_key='fake-llm-key')
    store.index('doc-pub', '公开自提规则', '每日8点至22点开放校内自提点。', external_allowed=True)
    store.index('doc-sec', '秘密文档标题', '内部规则内容', external_allowed=False)
    offers = [
        _offer('sku-tea', '无糖乌龙茶', '500ml', 450, desc='0糖原叶乌龙茶'),
        _offer('sku-water', '校内纯净水', '550ml', 199, desc='校内平价纯净水'),
    ]
    block_events: list[tuple[str, dict[str, Any]]] = []
    try:
        # 1. GenUI 流式模式：白名单 SKU/公开文档芯片保留，未授权/伪造芯片即时降级为纯文本
        res = answer(
            store,
            '预算15元以内对比推荐无糖乌龙茶和纯净水，顺便问下自提时间',
            ['doc-pub'],
            offers,
            [],
            external_document_ids=['doc-pub'],
            _stream_delta=lambda _c, reset=False: False,
            _stream_block=lambda n, p: (block_events.append((n, p)), False)[1],
            stream_blocks=True,
        )
        assert res['mode'] == 'LLM'
        assert '[[sku:sku-tea|无糖乌龙茶]]' in res['answer']
        assert '[[cite:doc-pub|公开规则]]' in res['answer']
        assert '[[sku:sku-fake' not in res['answer'] and '幻觉商品' in res['answer']
        assert '[[cite:doc-sec' not in res['answer'] and '秘密文档' in res['answer']

        # 流式过程发射的 block_delta 也绝对不能出现未校验芯片前缀
        streamed_md = ''.join(p.get('text', '') for n, p in block_events if n == 'block_delta')
        assert '[[sku:sku-fake' not in streamed_md
        assert '[[cite:doc-sec' not in streamed_md

        cmp_blk = next(b for b in res['blocks'] if b.get('component') == 'compare_matrix')
        assert cmp_blk['props']['winnerSkuId'] == 'sku-tea'
        assert cmp_blk['props']['badgeBySku'] == {'sku-tea': '0糖提神'}
        assert cmp_blk['props']['skuIds'] == ['sku-tea', 'sku-water']

        prop_blk = next(b for b in res['blocks'] if b.get('component') == 'proposal_cards')
        assert prop_blk['props']['badgeBySku'] == {'sku-tea': '0糖提神', 'sku-water': '性价比之选'}

        # 2. 含非公开引用禁止实时透传（JSON 路径）：Stage 5 sanitize_inline_chips 同样清除未授权芯片
        json_reply = json.dumps({
            'answer': '推荐 [[sku:sku-tea|无糖乌龙茶]]，忽略 [[sku:sku-fake|假商品]] 与 [[cite:doc-sec|秘密参考]]。',
            'recommendations': [{'skuId': 'sku-tea', 'quantity': 1, 'reason': '0糖解渴'}],
        }, ensure_ascii=False)
        provider._chunks = [json_reply]
        res_non_pub = answer(
            store,
            '预算15元以内推荐无糖乌龙茶，顺便问下内部规则',
            ['doc-sec'],
            offers,
            [],
            external_document_ids=[],
            _stream_delta=lambda _c, reset=False: False,
            _stream_block=lambda _n, _p: False,
            stream_blocks=True,
        )
        assert res_non_pub['mode'] == 'LLM'
        assert '[[sku:sku-tea|无糖乌龙茶]]' in res_non_pub['answer']
        assert '[[sku:sku-fake' not in res_non_pub['answer'] and '假商品' in res_non_pub['answer']
        assert '[[cite:doc-sec' not in res_non_pub['answer'] and '秘密参考' in res_non_pub['answer']
    finally:
        store.close()


def test_r2_canvas_add_fruit_prefers_same_store_fruit_and_blocks_sandwich_fallback(tmp_path: Path, monkeypatch):
    """Plan-A R2 回归：Turn 1 早餐搭配 + uiState(sku1×2, sku2×1) → Turn 2 '再加一款水果，总价别超25元' 必须召回并选中真水果，绝不降级填塞三明治。"""
    offers = [
        _offer('sku-biscuit', '杂粮早餐饼', '200g/袋', 450, merchant='m-1', desc='营养早餐饼干'),
        _offer('sku-lacto', '乳酸菌饮品', '340ml/瓶', 390, merchant='m-1', desc='早餐乳酸菌饮料'),
        _offer('sku-porridge', '速食皮蛋瘦肉粥', '250g/碗', 690, merchant='m-1', desc='即食早餐粥'),
        _offer('sku-sandwich', '三明治 火腿鸡蛋味', '120g/份', 650, merchant='m-1', desc='营养早餐三明治'),
        _offer('sku-cake', '草莓蛋糕', '100g/盒', 720, merchant='m-1', desc='草莓味早餐蛋糕'),
        _offer('sku-juice', '鲜榨橙汁', '300ml/瓶', 500, merchant='m-1', desc='鲜榨果汁饮料'),
        _offer('sku-apple', '红富士苹果', '500g/份', 690, merchant='m-1', desc='脆甜多汁，每日鲜配', attributes={'categoryCode': 'fruit', 'categoryName': '水果'}),
        _offer('sku-orange', '进口甜橙', '2个装', 590, merchant='m-1', desc='皮薄肉厚，现切直发', attributes={'categoryCode': 'fruit', 'categoryName': '水果'}),
        _offer('sku-grape', '无籽青提', '300g/盒', 490, merchant='m-2', desc='跨店无籽鲜果', attributes={'categoryCode': 'fruit', 'categoryName': '水果'}),
    ]
    prior_proposal = {
        'totalPriceCent': 1530,
        'items': [
            {'skuId': 'sku-biscuit', 'title': '杂粮早餐饼', 'specKey': '200g/袋', 'priceCent': 450, 'merchantId': 'm-1', 'quantity': 1},
            {'skuId': 'sku-lacto', 'title': '乳酸菌饮品', 'specKey': '340ml/瓶', 'priceCent': 390, 'merchantId': 'm-1', 'quantity': 1},
            {'skuId': 'sku-porridge', 'title': '速食皮蛋瘦肉粥', 'specKey': '250g/碗', 'priceCent': 690, 'merchantId': 'm-1', 'quantity': 1},
        ],
    }
    ui_state = {
        'selectedSkuIds': ['sku-biscuit', 'sku-lacto'],
        'itemQuantities': {'sku-biscuit': 2, 'sku-lacto': 1},
        'activeCanvasTab': 'proposal',
    }
    history = [{'role': 'user', 'content': '预算25元推荐早餐搭配'}]

    class _PollutingRecallProvider(_CapturingPlainProvider):
        def complete(self, system: str, payload: dict[str, Any]) -> dict[str, Any]:
            # 模拟辅助模型受 Turn 1 早餐历史污染，若未被屏蔽则会挤占水果召回槽位
            return {'query': '早餐 杂粮 饼 粥 三明治', 'terms': ['早餐', '三明治', '杂粮', '面包', '粥']}

    provider = _PollutingRecallProvider([])
    store = _make_store(tmp_path, provider, llm_key='fake-llm-key')
    try:
        rt = recall_terms(
            store,
            '再加一款水果，总价别超25元',
            history,
            prior_proposal=prior_proposal,
            ui_state=ui_state,
        )
        assert '水果' in rt['terms']
        assert '三明治' not in rt['terms'] and '早餐' not in rt['terms']

        res = answer(
            store,
            '再加一款水果，总价别超25元',
            [],
            offers,
            history,
            retrieval_query='早餐搭配 再加一款水果',  # 即使上游传入含旧早餐词的检索串，求解器仍须按本轮“水果”过滤
            prior_proposal=prior_proposal,
            ui_state=ui_state,
            answer_preview=False,
        )
        recs = {r['skuId']: r['quantity'] for r in res['recommendations']}
        assert recs.get('sku-biscuit') == 2
        assert recs.get('sku-lacto') == 1
        added_skus = [sid for sid in recs if sid not in ('sku-biscuit', 'sku-lacto')]
        assert len(added_skus) == 1
        # 必须从同店水果中选择（apple/orange），绝不选三明治、蛋糕、果汁或未勾选的皮蛋瘦肉粥
        assert added_skus[0] in ('sku-apple', 'sku-orange')
        assert 'sku-sandwich' not in recs
        assert 'sku-cake' not in recs
        assert 'sku-juice' not in recs
        assert 'sku-porridge' not in recs
        price_by_sku = {o['skuId']: o['priceCent'] for o in offers}
        total_cent = sum(price_by_sku[sid] * qty for sid, qty in recs.items())
        assert total_cent <= 2500

        # 当候选池里完全没有水果（仅有三明治/蛋糕/果汁）时，严禁填塞三明治
        no_fruit_offers = [o for o in offers if o['skuId'] not in ('sku-apple', 'sku-orange', 'sku-grape')]
        res_no_fruit = answer(
            store,
            '再加一款水果，总价别超25元',
            [],
            no_fruit_offers,
            history,
            prior_proposal=prior_proposal,
            ui_state=ui_state,
            answer_preview=False,
        )
        assert res_no_fruit['recommendations'] == []
    finally:
        store.close()


def test_r2_badge_by_sku_propagates_from_compare_matrix_to_proposal_cards(tmp_path: Path):
    """Plan-A R2 回归：LLM 仅在 compare_matrix 输出 badgeBySku 而 proposal_cards 省略时，实时流块与终审 blocks 均须同步补全 badgeBySku。"""
    chunks = [
        '为你精选 3 款校内饮品对比：\n',
        ':::ui[compare_matrix]\n'
        '{"title":"饮品对比","dimensions":["甜度","单价"],"skuIds":["sku-tea","sku-coffee","sku-soda"],'
        '"winnerSkuId":"sku-tea","badgeBySku":{"sku-tea":"综合最优","sku-coffee":"提神担当","sku-soda":"换口味"}}\n'
        ':::\n',
        ':::ui[proposal_cards]\n'
        '{"title":"推荐方案","skuIds":["sku-tea","sku-coffee","sku-soda"],"reasonBySku":{"sku-tea":"0糖解腻","sku-coffee":"无糖提神","sku-soda":"清爽气泡"}}\n'
        ':::\n',
    ]
    provider = _CapturingPlainProvider(chunks)
    store = _make_store(tmp_path, provider, llm_key='fake-llm-key')
    offers = [
        _offer('sku-tea', '无糖乌龙茶', '500ml', 450, desc='0糖原叶乌龙茶'),
        _offer('sku-coffee', '无糖黑咖啡', '300ml', 600, desc='0糖提神黑咖啡'),
        _offer('sku-soda', '无糖苏打水', '500ml', 350, desc='清爽气泡水'),
    ]
    streamed_ui_blocks: list[dict[str, Any]] = []
    try:
        res = answer(
            store,
            '预算20元以内对比推荐无糖饮品',
            [],
            offers,
            [],
            _stream_delta=lambda _c, reset=False: False,
            _stream_block=lambda n, p: (streamed_ui_blocks.append(p) if n == 'ui_block' else None, False)[1],
            stream_blocks=True,
        )
        assert res['mode'] == 'LLM'
        streamed_prop = next(b for b in streamed_ui_blocks if b.get('component') == 'proposal_cards')
        assert streamed_prop['props']['badgeBySku'] == {
            'sku-tea': '综合最优',
            'sku-coffee': '提神担当',
            'sku-soda': '换口味',
        }
        final_prop = next(b for b in res['blocks'] if b.get('component') == 'proposal_cards')
        assert final_prop['props']['badgeBySku'] == {
            'sku-tea': '综合最优',
            'sku-coffee': '提神担当',
            'sku-soda': '换口味',
        }
    finally:
        store.close()


# ---------- 10. Wave 3A 回归：换款旧品规格污染修复、uiState 保留数量扣减预算、EXPLAIN_GENUI_SYSTEM 与快速断连取消 ----------


def test_w3_swap_prompt_with_unit_spec_in_excluded_title_does_not_abort(tmp_path: Path):
    offers = [
        _offer('sku-drink', '乳酸菌饮品 100ml×5（晨枝）', '100ml*5', 990, merchant='m-1', desc='早餐乳酸菌饮品'),
        _offer('sku-oatmeal', '即食燕麦粥杯', '200g', 690, merchant='m-1', desc='即食营养燕麦粥杯早餐'),
        _offer('sku-soy', '原味豆浆', '250ml', 890, merchant='m-1', desc='早餐原味豆浆饮品'),
        _offer('sku-tea', '无糖乌龙茶', '500ml', 450, merchant='m-1', desc='0糖原叶乌龙茶饮品'),
        _offer('sku-oos', '缺货椰汁', '330ml', 990, merchant='m-1', available=0, desc='椰汁饮品'),
    ]
    prior_proposal = {
        'totalPriceCent': 1680,
        'items': [
            {'skuId': 'sku-drink', 'title': '乳酸菌饮品 100ml×5（晨枝）', 'specKey': '100ml*5', 'priceCent': 990, 'merchantId': 'm-1', 'quantity': 1},
            {'skuId': 'sku-oatmeal', 'title': '即食燕麦粥杯', 'specKey': '200g', 'priceCent': 690, 'merchantId': 'm-1', 'quantity': 1},
        ],
    }
    history = [{'role': 'user', 'content': '20元以内推荐早餐搭配'}]
    swap_q = '保留其余搭配，把「乳酸菌饮品 100ml×5（晨枝）」换成同价位其他校内现货'

    # 1. 原文 resolve_prior_swap 仍准确匹配被换掉的乳酸菌饮品，同时 specs.required 必须为空
    kept_ids, swapped_ids = resolve_prior_swap(swap_q, prior_proposal)
    assert kept_ids == ('sku-oatmeal',)
    assert swapped_ids == ('sku-drink',)

    specs = spec_constraints(swap_q, history, offers, FOLLOWUP)
    assert specs.required == frozenset()
    assert specs.active is False

    # 2. _strip_excluded_swap_targets 覆盖多种引号/无引号换款与排除句式
    for sample in (
        '把「乳酸菌饮品 100ml×5（晨枝）」换成同价位其他校内现货',
        '把"乳酸菌饮品 100ml×5"换成其他现货',
        '把“乳酸菌饮品 100ml×5”换成其他现货',
        '把乳酸菌饮品100ml×5换成其他现货',
        '换掉「乳酸菌饮品 100ml×5」',
        '替换掉「乳酸菌饮品 100ml×5」',
        '不要「乳酸菌饮品 100ml×5」',
    ):
        stripped = _strip_excluded_swap_targets(sample)
        assert '100ml' not in stripped, sample

    # 3. 端到端 answer() 绝不触发“规格要求冲突”，保留即食燕麦粥杯并选出不同在售替代 SKU
    store = _make_store(tmp_path)
    try:
        res = answer(store, swap_q, [], offers, history, prior_proposal=prior_proposal)
        assert '规格要求冲突' not in (res.get('warning') or '')
        assert '规格要求冲突' not in (res.get('answer') or '')
        rec_ids = [r['skuId'] for r in res['recommendations']]
        assert 'sku-oatmeal' in rec_ids
        assert 'sku-drink' not in rec_ids
        assert 'sku-oos' not in rec_ids
        rep_ids = [sid for sid in rec_ids if sid != 'sku-oatmeal']
        assert len(rep_ids) == 1 and rep_ids[0] in ('sku-soy', 'sku-tea')
    finally:
        store.close()

    # 4. EXPLAIN_GENUI_SYSTEM 保持 ChatGPT Shopping Research 风格并明确提示 badgeBySku / [[sku: / 对比矩阵克制使用
    assert 'badgeBySku' in EXPLAIN_GENUI_SYSTEM
    assert 'proposal_cards' in EXPLAIN_GENUI_SYSTEM
    assert '[[sku:' in EXPLAIN_GENUI_SYSTEM
    assert 'compare_matrix' in EXPLAIN_GENUI_SYSTEM and '明确对比' in EXPLAIN_GENUI_SYSTEM


def test_w3_swap_prompt_still_honors_replacement_spec(tmp_path: Path):
    offers = [
        _offer('sku-drink', '乳酸菌饮品 100ml×5（晨枝）', '100ml*5', 990, merchant='m-1', desc='早餐乳酸菌饮品'),
        _offer('sku-oatmeal', '即食燕麦粥杯', '200g', 690, merchant='m-1', desc='即食营养燕麦粥杯早餐'),
        _offer('sku-tea-500', '无糖乌龙茶 500ml', '500ml', 500, merchant='m-1', desc='0糖无糖茶饮'),
        _offer('sku-soy-250', '原味豆浆 250ml', '250ml', 890, merchant='m-1', desc='早餐豆浆饮品'),
    ]
    prior_proposal = {
        'totalPriceCent': 1680,
        'items': [
            {'skuId': 'sku-drink', 'title': '乳酸菌饮品 100ml×5（晨枝）', 'specKey': '100ml*5', 'priceCent': 990, 'merchantId': 'm-1', 'quantity': 1},
            {'skuId': 'sku-oatmeal', 'title': '即食燕麦粥杯', 'specKey': '200g', 'priceCent': 690, 'merchantId': 'm-1', 'quantity': 1},
        ],
    }
    history = [{'role': 'user', 'content': '20元以内推荐早餐搭配'}]
    swap_spec_q = '把「乳酸菌饮品 100ml×5」换成500ml无糖茶'

    specs = spec_constraints(swap_spec_q, history, offers, FOLLOWUP)
    assert '500ml' in specs.required
    assert '100ml' not in specs.required
    assert '100ml*5' not in specs.required

    store = _make_store(tmp_path)
    try:
        res = answer(store, swap_spec_q, [], offers, history, prior_proposal=prior_proposal)
        assert '规格要求冲突' not in (res.get('warning') or '')
        rec_ids = [r['skuId'] for r in res['recommendations']]
        assert 'sku-oatmeal' in rec_ids
        assert 'sku-tea-500' in rec_ids
        assert 'sku-drink' not in rec_ids
        assert 'sku-soy-250' not in rec_ids
    finally:
        store.close()


def test_w3_targeted_swap_preserves_ui_state_kept_quantities_and_remaining_budget(tmp_path: Path):
    offers = [
        _offer('sku-drink', '乳酸菌饮品 100ml×5（晨枝）', '100ml*5', 990, merchant='m-1', desc='早餐乳酸菌饮品'),
        _offer('sku-oatmeal', '即食燕麦粥杯', '200g', 690, merchant='m-1', desc='即食营养燕麦粥杯早餐'),
        _offer('sku-soy', '原味豆浆', '250ml', 890, merchant='m-1', desc='早餐原味豆浆饮品'),
        _offer('sku-tea', '无糖乌龙茶', '500ml', 500, merchant='m-1', desc='0糖无糖茶饮'),
        _offer('sku-tea-cross', '无糖绿茶', '500ml', 350, merchant='m-2', desc='跨店更低价无糖茶饮'),
    ]
    prior_proposal = {
        'totalPriceCent': 1680,
        'items': [
            {'skuId': 'sku-drink', 'title': '乳酸菌饮品 100ml×5（晨枝）', 'specKey': '100ml*5', 'priceCent': 990, 'merchantId': 'm-1', 'quantity': 1},
            {'skuId': 'sku-oatmeal', 'title': '即食燕麦粥杯', 'specKey': '200g', 'priceCent': 690, 'merchantId': 'm-1', 'quantity': 1},
        ],
    }
    history = [{'role': 'user', 'content': '20元以内推荐早餐搭配'}]
    swap_q = '保留其余搭配，把「乳酸菌饮品 100ml×5（晨枝）」换成同价位其他校内现货'

    store = _make_store(tmp_path)
    try:
        # 1. kept SKU 数量改为 2：690*2 = 1380，20元预算余量 = 620；890元豆浆若按 qty=1 误算会通过，但按 qty=2 必须被余量淘汰，选出 500元乌龙茶！
        for ui_state in (
            {'selectedSkuIds': ['sku-oatmeal', 'sku-drink'], 'itemQuantities': {'sku-oatmeal': 2}},
            {'itemQuantities': {'sku-oatmeal': 2}},
        ):
            res = answer(
                store,
                swap_q,
                [],
                offers,
                history,
                prior_proposal=prior_proposal,
                ui_state=ui_state,
            )
            recs_by_sku = {r['skuId']: r['quantity'] for r in res['recommendations']}
            assert recs_by_sku.get('sku-oatmeal') == 2
            assert 'sku-drink' not in recs_by_sku
            assert 'sku-soy' not in recs_by_sku
            assert 'sku-tea' in recs_by_sku
            price_by_sku = {o['skuId']: o['priceCent'] for o in offers}
            assert sum(price_by_sku[sid] * qty for sid, qty in recs_by_sku.items()) <= 2000

        # 2. 换同店：严格优先同店 m-1（sku-tea 500），即使跨店 m-2（sku-tea-cross 350）更便宜
        res_same = answer(
            store,
            '把「乳酸菌饮品 100ml×5（晨枝）」换同店',
            [],
            offers,
            history,
            prior_proposal=prior_proposal,
            ui_state={'selectedSkuIds': ['sku-oatmeal', 'sku-drink'], 'itemQuantities': {'sku-oatmeal': 2}},
        )
        same_by_sku = {r['skuId']: r['quantity'] for r in res_same['recommendations']}
        assert same_by_sku == {'sku-tea': 1, 'sku-oatmeal': 2}

        # 3. 换更实惠：在剩余预算内优先更低价替代品（sku-tea-cross 350 < sku-tea 500）
        res_cheap = answer(
            store,
            '把「乳酸菌饮品 100ml×5（晨枝）」换更实惠',
            [],
            offers,
            history,
            prior_proposal=prior_proposal,
            ui_state={'selectedSkuIds': ['sku-oatmeal', 'sku-drink'], 'itemQuantities': {'sku-oatmeal': 2}},
        )
        cheap_by_sku = {r['skuId']: r['quantity'] for r in res_cheap['recommendations']}
        assert cheap_by_sku == {'sku-tea-cross': 1, 'sku-oatmeal': 2}
    finally:
        store.close()


def test_w3_query_stream_fast_disconnect_cancels_engine_and_releases_gate(tmp_path: Path, monkeypatch):
    from starlette.requests import ClientDisconnect

    class _DisconnectRaisingRequest:
        async def is_disconnected(self):
            raise ClientDisconnect()

    assert asyncio.run(_safe_is_disconnected(_DisconnectRaisingRequest())) is True

    stream_closed = threading.Event()
    ui_block_started = threading.Event()
    app = create_app(Settings(
        api_key='test-w3-disconnect-key-32chars',
        db_path=str(tmp_path / 'w3_disconnect.db'),
        llm_key='fake-llm-key',
        llm_url='https://example.invalid/v1',
        llm_model='fake-model',
    ))

    def slow_genui_stream(system, payload, *, json_mode=True):
        try:
            yield '先看推荐 [[sku:sku-tea|无糖乌龙茶]]。\n'
            yield ':::ui[proposal_cards]\n'
            ui_block_started.set()
            # 模拟进入 UI 块缓冲阶段后客户端断开，cancel_event 必须立即中断上游迭代并释放门控
            for _ in range(80):
                time.sleep(0.02)
                yield '{"title":"慢流片段"}'
            yield '\n:::\n'
        finally:
            stream_closed.set()

    monkeypatch.setattr(app.state.store.provider._core, 'stream_complete', slow_genui_stream)
    payload_bytes = json.dumps({
        'question': '推荐无糖乌龙茶',
        'allowedDocumentIds': [],
        'offers': [
            {
                'skuId': 'sku-tea',
                'merchantId': 'm-1',
                'title': '无糖乌龙茶',
                'specKey': '500ml',
                'description': '0糖乌龙茶',
                'priceCent': 450,
                'available': 10,
            }
        ],
        'streamText': True,
        'streamBlocks': True,
    }).encode('utf-8')

    async def run_disconnect():
        sent_req = False
        disconnect_now = False

        async def _recv():
            nonlocal sent_req
            if not sent_req:
                sent_req = True
                return {'type': 'http.request', 'body': payload_bytes, 'more_body': False}
            deadline = time.monotonic() + 5.0
            while not disconnect_now and not ui_block_started.is_set() and time.monotonic() < deadline:
                await asyncio.sleep(0.01)
            return {'type': 'http.disconnect'}

        async def _send(msg):
            nonlocal disconnect_now
            if msg['type'] == 'http.response.body' and b'block_delta' in (msg.get('body') or b''):
                disconnect_now = True

        await app(
            {
                'type': 'http',
                'asgi': {'version': '3.0', 'spec_version': '2.4'},
                'http_version': '1.1',
                'method': 'POST',
                'scheme': 'http',
                'path': '/v1/query/stream',
                'raw_path': b'/v1/query/stream',
                'query_string': b'',
                'headers': [
                    (b'content-type', b'application/json'),
                    (b'x-service-key', b'test-w3-disconnect-key-32chars'),
                ],
                'client': ('127.0.0.1', 12345),
                'server': ('testserver', 80),
            },
            _recv,
            _send,
        )

    try:
        asyncio.run(run_disconnect())
        assert stream_closed.wait(timeout=2.0)
        deadline = time.monotonic() + 2.0
        while app.state.gate.snapshot()['active'] > 0 and time.monotonic() < deadline:
            time.sleep(0.01)
        assert app.state.gate.snapshot()['active'] == 0
    finally:
        app.state.store.close()
