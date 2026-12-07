"""Wave 3 Track 3F: Principled RAG retrieval, cross-feature reranking, SKU constraints, and engine gating tests."""
from __future__ import annotations

from app.config import Settings
from app.engine import FOLLOWUP, answer, knowledge_question
from app.reranker import (
    LocalCrossFeatureReranker,
    RerankCandidate,
    _extract_content_morphemes,
    _extract_head_noun_morphemes,
    _extract_negated_features,
)
from app.retrieval import (
    KnowledgeStore,
    _discover_doc_subjects,
    _extract_section_headings,
    _extract_service_focus_query,
    _match_queried_subjects,
    _query_phrase_weights,
    _strip_doc_header_echo,
)
from app.sku_constraints import spec_constraints


def _make_store(tmp_path) -> KnowledgeStore:
    return KnowledgeStore(Settings(api_key='w3-test-key-0123456789abcdef', db_path=str(tmp_path / 'w3.db')))


# ---------------------------------------------------------------------------
# 1. Knowledge Retrieval (BM25F, headings, ACL-scoped subject discovery)
# ---------------------------------------------------------------------------


def test_strip_doc_header_echo_and_extract_section_headings():
    body = '【校园公开规范】《平台到店自提规范》\n第三条 夜间延时保留：21:00后下单顺延至次日。\n# 异常申诉'
    stripped = _strip_doc_header_echo(body)
    assert not stripped.startswith('【')
    assert '第三条 夜间延时保留' in stripped
    headings = _extract_section_headings(body)
    assert '第三条 夜间延时保留' in headings
    assert '异常申诉' in headings


def test_bm25f_and_window_concentration_prefer_specific_deep_chunk(tmp_path):
    store = _make_store(tmp_path)
    try:
        intro = '【校园公开规范】《宿舍用电与自提综合须知》\n第一条 总则：校园商城服务全体在校师生，涵盖常规自提与售后说明。' + ('校园常规服务说明内容。' * 80)
        deep_clause = '\n\n第三条 宿舍限电功率红线：本科生宿舍单插座持续负载上限为800W，严禁使用超功率发热电器，违规将触发自动跳闸断电。'
        store.index('doc-dorm-policy', '宿舍用电与自提综合须知', intro + deep_clause, version=1)

        hits, _ = store.search(
            '宿舍插座限电功率上限是多少瓦？',
            ['doc-dorm-policy'],
            top_k=2,
            external_document_ids=['doc-dorm-policy'],
        )
        assert hits
        assert hits[0]['documentId'] == 'doc-dorm-policy'
        assert hits[0]['ordinal'] >= 1
        assert '800W' in hits[0]['snippet']
    finally:
        store.close()


def test_subject_discovery_strictly_respects_acl_and_cache_isolation(tmp_path):
    store = _make_store(tmp_path)
    try:
        store.index('pub-m1-a', '星河文具书屋到店自提指南', '第一条 自提时间：每日08:30至21:30到店核销。', version=1)
        store.index('pub-m1-b', '星河文具书屋售后服务说明', '第二条 售后换新：签收7天内凭订单号换新。', version=1)
        store.index('pub-m2-a', '清风生活超市到店自提指南', '第一条 自提时间：每日09:00至22:00到店核销。', version=1)
        store.index('pub-m2-b', '清风生活超市售后服务说明', '第二条 售后换新：食品拆封无质量问题不退。', version=1)
        store.index('int-m3-a', '【内部】秘境数码工坊库存预警SOP', '内部安全库存阈值为12件，禁止对外披露。', version=1)
        store.index('int-m3-b', '【内部】秘境数码工坊交接班核销SOP', '内部交接班需核对密钥清单，禁止外发。', version=1)

        public_ids = ['pub-m1-a', 'pub-m1-b', 'pub-m2-a', 'pub-m2-b']
        all_ids = public_ids + ['int-m3-a', 'int-m3-b']

        # First run with broader ACL (but public-only egress) to populate _subject_cache; verify internal snippets stay redacted.
        broad_hits, _ = store.search(
            '秘境数码工坊安全库存预警SOP怎么规定？',
            all_ids,
            top_k=3,
            external_document_ids=public_ids,
        )
        internal_hits = [h for h in broad_hits if h['documentId'].startswith('int-m3')]
        assert internal_hits
        assert all('密钥' not in h['snippet'] and '12件' not in h['snippet'] for h in internal_hits)

        # Restricted ACL must NEVER see internal docs or leak internal subjects from cache.
        restricted_hits, _ = store.search(
            '秘境数码工坊安全库存预警SOP怎么规定？',
            public_ids,
            top_k=3,
            external_document_ids=public_ids,
        )
        assert all(h['documentId'] in set(public_ids) for h in restricted_hits)
        assert not any(h['documentId'].startswith('int-m3') for h in restricted_hits)

        # Verify public subject alignment still ranks requested merchant first and stays deterministic.
        m1_hits_a, _ = store.search('星河文具书屋到店自提时间怎么规定？', public_ids, top_k=3, external_document_ids=public_ids)
        m1_hits_b, _ = store.search('星河文具书屋到店自提时间怎么规定？', public_ids, top_k=3, external_document_ids=public_ids)
        assert [h['chunkId'] for h in m1_hits_a] == [h['chunkId'] for h in m1_hits_b]
        assert m1_hits_a[0]['documentId'] == 'pub-m1-a'

        # Deleting a doc must clear _subject_cache cleanly.
        assert store._subject_cache
        store.delete('int-m3-b')
        assert not store._subject_cache
    finally:
        store.close()


def test_match_queried_subjects_does_not_cross_punctuation():
    subjects = ('星河文具书屋',)
    assert _match_queried_subjects('请问星河文具书屋几点关门', subjects) == {'星河文具书屋'}
    assert _match_queried_subjects('请问星河书屋几点关门', subjects) == {'星河文具书屋'}
    assert _match_queried_subjects('我在星河买东西，顺便问书屋在哪', subjects) == set()


def test_mixed_shopping_and_policy_focus_and_multiturn_recency():
    mixed = '想买1盒12支装黑色中性笔，顺便问下到店自提核销码过期多久失效？'
    focus = _extract_service_focus_query(mixed)
    assert '自提核销码' in focus
    assert '中性笔' not in focus

    pure_policy = '听说在平台买东西超时备货会赔付现金，售后退款规则怎么规定的？'
    assert _extract_service_focus_query(pure_policy) == ''

    multiturn = '校园门店平时营业时间是几点？ 如果遇到暴雨天气夜间自提能顺延到次日吗？'
    weights = _query_phrase_weights(multiturn)
    assert weights.get('顺延', 0.0) > weights.get('营业', 0.0)


def test_discover_doc_subjects_merges_internal_subclusters():
    rows = [
        {'doc_id': 'd1', 'title': '星河文具书屋自提说明'},
        {'doc_id': 'd2', 'title': '星河文具书屋售后说明'},
        {'doc_id': 'd3', 'title': '【内部】星河文具书屋内部备货SOP'},
        {'doc_id': 'd4', 'title': '【内部】星河文具书屋内部盘点SOP'},
        {'doc_id': 'd5', 'title': '平台通用退款规范'},
        {'doc_id': 'd6', 'title': '校园宿舍安全规范'},
    ]
    doc_to_subj, subjects = _discover_doc_subjects(rows)
    assert '星河文具书屋' in subjects
    assert doc_to_subj['d1'] == '星河文具书屋'
    assert doc_to_subj['d3'] == '星河文具书屋'
    assert 'd5' not in doc_to_subj


# ---------------------------------------------------------------------------
# 2. Cross-Feature Reranker (negation, morphology, head-noun precision)
# ---------------------------------------------------------------------------


def test_soft_negation_guards_youmeiyou_meikong_and_de_boundary():
    # “有没有” must NEVER trigger “没有” negation.
    neg_bg, neg_cues = _extract_negated_features('请问校内门店有没有无线蓝牙键盘可以自提？')
    assert not neg_bg and not neg_cues

    # “没空” means no time, not spatial exclusion.
    neg_bg_busy, neg_cues_busy = _extract_negated_features('平时没空洗衣服想买便携洗衣凝珠')
    assert not neg_bg_busy and not neg_cues_busy

    # “不含乳糖的谷物替代奶” negates only “乳糖”, never crossing “的” into “谷物替代奶”.
    neg_bg_lactose, neg_cues_lactose = _extract_negated_features('有没有不含乳糖的谷物替代奶？')
    assert '乳糖' in neg_cues_lactose
    assert '谷物' not in neg_bg_lactose
    assert '替代' not in neg_bg_lactose


def test_general_negated_morpheme_and_generic_location_filtering():
    morphs = _extract_content_morphemes('宿舍校园超市有没有不透光、无糖、免插电的双层遮光布？')
    for blocked in ('透', '糖', '插', '校', '园', '超', '市', '宿', '舍', '双'):
        assert blocked not in morphs
    assert '遮' in morphs and '光' in morphs and '布' in morphs


def test_head_noun_matching_prevents_modifier_and_container_false_positives():
    reranker = LocalCrossFeatureReranker()

    # Query 1: electric scooter (out of catalog) must NOT match running knee pad via shared '步'/'动'.
    q1 = '请问校内门店有没有挂牌上好的两轮电动代步车可以下单自提？'
    assert _extract_head_noun_morphemes(q1) == ('车', '步')
    cands1 = [
        RerankCandidate(item_id='knee', title='跃动跑步篮球减震防滑髌骨护膝', spec_key='单只装 L码', text='日常跑步深蹲防护'),
        RerankCandidate(item_id='bank', title='轻薄闪充移动电源', spec_key='20000mAh', text='外出续航充电宝'),
    ]
    res1 = reranker.rerank(q1, cands1, demand_clause='挂牌上好的两轮电动代步车')
    assert all(r.relevance <= 0.05 for r in res1)

    # Query 2: contact lens solution + lens case (out of catalog) must NOT match ping-pong paddle or milk carton.
    q2 = '隐形眼镜戴一天太干了，请问哪家校园超市能买到隐形眼镜护理液和双联伴侣盒？'
    cands2 = [
        RerankCandidate(item_id='paddle', title='防撞护边耐打校园乒乓球拍组', spec_key='直拍短柄双拍 初学训练款', text='大学乒乓球训练'),
        RerankCandidate(item_id='milk', title='丝滑麦香纯素植物奶', spec_key='250ml便携盒 原味', text='早餐与咖啡伴侣'),
    ]
    res2 = reranker.rerank(q2, cands2, demand_clause='隐形眼镜护理液和双联伴侣盒')
    assert all(r.relevance <= 0.05 for r in res2)


def test_paraphrase_head_noun_and_power_cut_soft_negation():
    reranker = LocalCrossFeatureReranker()

    # Head noun '奶' + '植物' aligns paraphrased demand to plant milk ahead of unrelated '顺滑' stationery.
    q_milk = '乳糖不耐受想兑拿铁，求推荐植物基底、口感顺滑的盒装替代奶'
    res_milk = reranker.rerank(
        q_milk,
        [
            RerankCandidate(item_id='pen', title='顺滑速干中性笔', spec_key='12支整盒', text='书写顺滑不断墨'),
            RerankCandidate(item_id='oat', title='丝滑麦香纯素植物奶', spec_key='250ml便携盒', text='适合乳糖不耐受搭配咖啡'),
        ],
        demand_clause='植物基底、口感顺滑的盒装替代奶',
    )
    assert res_milk[0].item_id == 'oat'
    assert res_milk[0].relevance > res_milk[1].relevance

    # Dorm power outage demotes plug-in-only variant below rechargeable variant.
    q_lamp = '宿舍晚上十一点拉闸断电，想买一盏宿舍阅读台灯'
    res_lamp = reranker.rerank(
        q_lamp,
        [
            RerankCandidate(item_id='plug', title='护眼阅读台灯', spec_key='插电基础款 白色', text='三档调光阅读台灯'),
            RerankCandidate(item_id='batt', title='护眼阅读台灯', spec_key='长续航充电款 白色', text='三档调光阅读台灯'),
        ],
        demand_clause='宿舍阅读台灯',
    )
    assert res_lamp[0].item_id == 'batt'

    # Determinism check across repeated runs.
    res_lamp_2 = reranker.rerank(
        q_lamp,
        [
            RerankCandidate(item_id='plug', title='护眼阅读台灯', spec_key='插电基础款 白色', text='三档调光阅读台灯'),
            RerankCandidate(item_id='batt', title='护眼阅读台灯', spec_key='长续航充电款 白色', text='三档调光阅读台灯'),
        ],
        demand_clause='宿舍阅读台灯',
    )
    assert [(r.item_id, r.score) for r in res_lamp] == [(r.item_id, r.score) for r in res_lamp_2]


# ---------------------------------------------------------------------------
# 3. SKU Constraints (lexical cue disambiguation & alias normalization)
# ---------------------------------------------------------------------------


def test_false_lexical_cues_and_color_temperature_disambiguation():
    offers = [
        {'productId': 'p1', 'skuId': 's1', 'title': '三档色温护眼台灯', 'specKey': '白色 三档色温', 'attributes': {'color': '白色', 'mode': '三档色温'}},
    ]
    specs1 = spec_constraints('是不是非常耐用的三档色温护眼台灯？', [], offers, FOLLOWUP)
    assert not specs1.forbidden
    assert not specs1.ambiguous
    assert '三档色' not in specs1.required

    specs2 = spec_constraints('需要一款并非劣质的白色护眼台灯', [], offers, FOLLOWUP)
    assert '白色' in specs2.required
    assert not specs2.forbidden
    assert not specs2.ambiguous


def test_catalog_product_name_after_known_spec_not_flagged_unknown():
    offers = [
        {'productId': 'p1', 'skuId': 's1', 'title': '星澜TPE防滑隔音瑜伽垫', 'specKey': '雾霾蓝 10mm加厚减震款', 'attributes': {'color': '雾霾蓝', 'thick': '10mm加厚减震款'}},
    ]
    specs = spec_constraints('我要雾霾蓝、10mm加厚减震款的TPE防滑瑜伽垫', [], offers, FOLLOWUP)
    assert '雾霾蓝' in specs.required
    assert '10mm加厚减震款' in specs.required
    assert not specs.ambiguous


def test_pack_count_and_flavor_aliases_unique_resolution_and_conflict():
    offers = [
        {'productId': 'p1', 'skuId': 's1', 'title': '香脆海苔脆片', 'specKey': '10包分享袋 香辣', 'attributes': {'pack': '10包分享袋', 'flavor': '香辣'}},
        {'productId': 'p1', 'skuId': 's2', 'title': '香脆海苔脆片', 'specKey': '10包分享袋 原味', 'attributes': {'pack': '10包分享袋', 'flavor': '原味'}},
        {'productId': 'p2', 'skuId': 's3', 'title': '其他零食', 'specKey': '5包袋装 香辣味', 'attributes': {'pack': '5包袋装', 'flavor': '香辣味'}},
    ]
    # Unique pack alias '10包大袋装' -> '10包分享袋', flavor '香辣味' -> sibling '香辣'.
    specs = spec_constraints('我要10包大袋装、香辣味的海苔脆片', [], offers, FOLLOWUP)
    assert '10包分享袋' in specs.required
    assert '香辣' in specs.required
    assert not specs.ambiguous

    # Ambiguous pack alias (two 10包 variants) must NOT guess.
    ambig_offers = offers + [
        {'productId': 'p1', 'skuId': 's4', 'title': '香脆海苔脆片', 'specKey': '10包礼盒装 原味', 'attributes': {'pack': '10包礼盒装', 'flavor': '原味'}},
    ]
    specs_ambig = spec_constraints('我要10包大袋装海苔脆片', [], ambig_offers, FOLLOWUP)
    assert '10包大袋装' in specs_ambig.required

    # Required and forbidden colliding after alias resolution must mark ambiguous.
    specs_conflict = spec_constraints('我要10包大袋装，不要10包分享袋', [], offers, FOLLOWUP)
    assert specs_conflict.ambiguous


# ---------------------------------------------------------------------------
# 4. Engine Routing, End-to-End No-Match Gating & Alternative Coherence
# ---------------------------------------------------------------------------


def test_hypothetical_policy_verification_routes_to_knowledge():
    assert knowledge_question('听说在平台买快充头能不能支持七天无理由退货，售后政策里有这回事吗？')
    assert knowledge_question('求证一下，在门店买收纳箱能否发快递寄到校外，配送规则支持吗？')
    assert not knowledge_question('我想买一个65W快充头，预算100元以内')


def test_engine_rejects_out_of_catalog_queries_cleanly():
    class EmptyStore:
        settings = Settings('w3-test-key-0123456789abcdef', ':memory:')
        provider = object()

        def search(self, *args, **kwargs):
            return [], 'LOCAL_CHAR_NGRAM_DEMO'

    offers = [
        {'skuId': 's1', 'productId': 'p1', 'merchantId': 'm1', 'title': '跃动跑步篮球减震防滑髌骨护膝', 'specKey': '单只装 L码', 'description': '跑步护膝', 'priceCent': 3900, 'available': 20},
        {'skuId': 's2', 'productId': 'p2', 'merchantId': 'm2', 'title': '防撞护边耐打校园乒乓球拍组', 'specKey': '直拍短柄双拍', 'description': '校园乒乓球拍', 'priceCent': 5900, 'available': 20},
        {'skuId': 's3', 'productId': 'p3', 'merchantId': 'm3', 'title': '丝滑麦香纯素植物奶', 'specKey': '250ml便携盒 原味', 'description': '早餐伴侣', 'priceCent': 1800, 'available': 20},
    ]

    r1 = answer(EmptyStore(), '请问校内门店有没有挂牌上好的两轮电动代步车可以下单自提？', [], offers, [])
    assert r1['recommendations'] == []

    r2 = answer(EmptyStore(), '隐形眼镜戴一天太干了，请问哪家校园超市能买到隐形眼镜护理液和双联伴侣盒？', [], offers, [])
    assert r2['recommendations'] == []


def test_alternative_coherence_prunes_unrelated_cross_category_noise():
    class EmptyStore:
        settings = Settings('w3-test-key-0123456789abcdef', ':memory:')
        provider = object()

        def search(self, *args, **kwargs):
            return [], 'LOCAL_CHAR_NGRAM_DEMO'

    offers = [
        {'skuId': 'lamp1', 'productId': 'p1', 'merchantId': 'm1', 'title': '星辉三档护眼阅读台灯', 'specKey': '充电款 白色', 'description': '宿舍书桌护眼阅读照明台灯', 'priceCent': 6900, 'available': 10},
        {'skuId': 'lamp2', 'productId': 'p2', 'merchantId': 'm2', 'title': '明眸便携护眼阅读台灯', 'specKey': '充电款 暖白', 'description': '宿舍书桌护眼阅读照明台灯', 'priceCent': 7500, 'available': 10},
        {'skuId': 'pen1', 'productId': 'p3', 'merchantId': 'm3', 'title': '淡彩护眼荧光记号笔', 'specKey': '6支装 护眼色', 'description': '宿舍书桌护眼阅读划重点专用', 'priceCent': 1200, 'available': 10},
    ]

    res = answer(EmptyStore(), '宿舍书桌想挑护眼阅读台灯，有哪些备选？', [], offers, [])
    rec_ids = [r['skuId'] for r in res['recommendations']]
    assert 'lamp1' in rec_ids
    assert 'pen1' not in rec_ids


def test_trailing_negation_clause_does_not_hijack_positive_demand_retrieval():
    class EmptyStore:
        settings = Settings('w3-test-key-0123456789abcdef', ':memory:')
        provider = object()

        def search(self, *args, **kwargs):
            return [], 'LOCAL_CHAR_NGRAM_DEMO'

    offers = [
        {'skuId': 's-match', 'productId': 'p1', 'merchantId': 'm1', 'title': '考试黑色签字笔系列41', 'specKey': '标准装', 'description': '日常考试记录专用签字笔', 'priceCent': 900, 'available': 10},
        {'skuId': 's-distract', 'productId': 'p2', 'merchantId': 'm2', 'title': '考试黑色签字笔系列11', 'specKey': '标准装', 'description': '顺滑不洇墨不透纸书写工具', 'priceCent': 900, 'available': 10},
        {'skuId': 's-forb', 'productId': 'p3', 'merchantId': 'm1', 'title': '考试黑色签字笔系列41', 'specKey': '家庭装', 'description': '日常考试记录专用签字笔', 'priceCent': 2900, 'available': 10},
    ]

    res = answer(EmptyStore(), '考试黑色签字笔系列41要标准装，不要家庭装', [], offers, [])
    rec_ids = [r['skuId'] for r in res['recommendations']]
    assert rec_ids[0] == 's-match'
    assert 's-forb' not in rec_ids
