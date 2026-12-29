"""Wave 3 Track 3F: Principled RAG retrieval, cross-feature reranking, SKU constraints, and engine gating tests."""
from __future__ import annotations

from app.config import Settings
from app.hybrid_retriever import (
    LocalCrossFeatureReranker,
    RerankCandidate,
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
# 2. Lightweight Attribute Reranker (structured attributes, OOC gating, determinism)
# ---------------------------------------------------------------------------


def test_structured_attribute_inclusion_and_exclusion_reranking():
    reranker = LocalCrossFeatureReranker()
    cands = [
        RerankCandidate(
            item_id='dairy-latte',
            title='浓醇鲜奶拿铁',
            spec_key='250ml盒装',
            text='全脂牛乳咖啡饮品',
            attributes={'dietaryTags': 'dairy', 'sugarLevel': 'regular'},
        ),
        RerankCandidate(
            item_id='oat-milk',
            title='丝滑麦香纯素植物奶',
            spec_key='250ml便携盒',
            text='燕麦植物基底替代奶',
            attributes={'dietaryTags': 'dairy_free,vegan', 'sugarLevel': 'low_sugar'},
        ),
    ]
    res = reranker.rerank(
        '有没有不含乳糖的植物奶？',
        cands,
        demand_clause='植物奶',
        attribute_filters={'dietaryTags': ('dairy_free',)},
        excluded_attributes={'dietaryTags': ('dairy',)},
    )
    assert res[0].item_id == 'oat-milk'
    assert res[0].hard_mismatch is False
    assert res[1].item_id == 'dairy-latte'
    assert res[1].hard_mismatch is True
    assert res[1].relevance == 0.0


def test_out_of_catalog_candidates_score_near_zero_without_morpheme_false_positives():
    reranker = LocalCrossFeatureReranker()

    q1 = '请问校内门店有没有挂牌上好的两轮电动代步车可以下单自提？'
    cands1 = [
        RerankCandidate(item_id='knee', title='跃动跑步篮球减震防滑髌骨护膝', spec_key='单只装 L码', text='日常跑步深蹲防护'),
        RerankCandidate(item_id='bank', title='轻薄闪充移动电源', spec_key='20000mAh', text='外出续航充电宝'),
    ]
    res1 = reranker.rerank(q1, cands1, demand_clause='挂牌上好的两轮电动代步车')
    assert all(r.relevance <= 0.05 for r in res1)

    q2 = '隐形眼镜戴一天太干了，请问哪家校园超市能买到隐形眼镜护理液和双联伴侣盒？'
    cands2 = [
        RerankCandidate(item_id='paddle', title='防撞护边耐打校园乒乓球拍组', spec_key='直拍短柄双拍 初学训练款', text='大学乒乓球训练'),
        RerankCandidate(item_id='milk', title='丝滑麦香纯素植物奶', spec_key='250ml便携盒 原味', text='早餐与咖啡伴侣'),
    ]
    res2 = reranker.rerank(q2, cands2, demand_clause='隐形眼镜护理液和双联伴侣盒')
    assert all(r.relevance <= 0.05 for r in res2)


def test_structured_attributes_align_plant_milk_and_rechargeable_lamp_deterministically():
    reranker = LocalCrossFeatureReranker()

    q_milk = '乳糖不耐受想兑拿铁，求推荐植物基底、口感顺滑的盒装替代奶'
    res_milk = reranker.rerank(
        q_milk,
        [
            RerankCandidate(item_id='pen', title='顺滑速干中性笔', spec_key='12支整盒', text='书写顺滑不断墨', attributes={'categoryCode': 'stationery'}),
            RerankCandidate(item_id='oat', title='丝滑麦香纯素植物奶', spec_key='250ml便携盒', text='适合乳糖不耐受搭配咖啡', attributes={'dietaryTags': 'dairy_free'}),
        ],
        demand_clause='植物基底、口感顺滑的盒装替代奶',
        attribute_filters={'dietaryTags': ('dairy_free',)},
    )
    assert res_milk[0].item_id == 'oat'
    assert res_milk[0].relevance > res_milk[1].relevance

    q_lamp = '宿舍晚上十一点拉闸断电，想买一盏宿舍阅读台灯'
    lamp_cands = [
        RerankCandidate(item_id='plug', title='护眼阅读台灯', spec_key='插电基础款 白色', text='三档调光阅读台灯', attributes={'rechargeable': 'false'}),
        RerankCandidate(item_id='batt', title='护眼阅读台灯', spec_key='长续航充电款 白色', text='三档调光阅读台灯', attributes={'rechargeable': 'true'}),
    ]
    res_lamp = reranker.rerank(q_lamp, lamp_cands, demand_clause='宿舍阅读台灯', attribute_filters={'rechargeable': ('true',)})
    assert res_lamp[0].item_id == 'batt'

    res_lamp_2 = reranker.rerank(q_lamp, lamp_cands, demand_clause='宿舍阅读台灯', attribute_filters={'rechargeable': ('true',)})
    assert [(r.item_id, r.score) for r in res_lamp] == [(r.item_id, r.score) for r in res_lamp_2]

