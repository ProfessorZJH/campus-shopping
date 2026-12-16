"""Wave 3 Lane B: Neuro-Symbolic Shopping Guide v2 unit & parity test suite.

Covers:
1. Stage 1 OpenAI-compatible Structured Output (`json_schema` + HTTP 400 fallback to `json_object`) & full schema merge;
2. Strict numerical anti-hallucination verification (budgetCent, quantity, sameStoreOnly, searchQuery digits);
3. 100% Exact vs Milvus structured attribute filtering parity (scalar, multi-value set, OR list, pipe-delimited exclusion, SQL/filter injection rejection);
4. Honest no-LLM degradation (`LOCAL_RETRIEVAL_DEMO` + canonical warning + `clarify_selector` UI block);
5. Architecture line-budget hygiene (4 core v2 modules <= 2,500 lines, compatibility shims <= 30 lines each).
"""
from __future__ import annotations

from dataclasses import replace
import json
from pathlib import Path
import re
from typing import Any

import httpx
import pytest

from app.config import Settings
from app.engine import LOCAL_DEMO_WARNING, answer
from app.hybrid_retriever import build_offer_vector_filter, filter_offers_by_structured_attributes
from app.intent_parser import (
    INTENT_JSON_SCHEMA,
    INTENT_RESPONSE_SCHEMA,
    parse_and_merge_intent_draft,
    parse_purchase_constraints,
)
from app.mysql_vector_source import MemoryVectorSource, ProductVectorRow, normalize_and_encode_f32
from app.product_index import ProductIndex
from app.provider import Provider
from app.provider_http import build_chat_request_payload
from app.retrieval import KnowledgeStore
from app.symbolic_verifier import reconcile_recommendations, verify_offer_attributes
from app.vector_backend import (
    ExactVectorBackend,
    MilvusVectorBackend,
    VectorFilterSpec,
    VectorValidationError,
    canonical_tags_str,
)


def _offer(
    sku_id: str,
    title: str,
    price_cent: int,
    *,
    spec_key: str = '标准装',
    merchant_id: str = 'm-1',
    available: int = 10,
    category_code: str = 'food_drink',
    attributes: dict[str, Any] | None = None,
    description: str = '',
) -> dict[str, Any]:
    return {
        'skuId': sku_id,
        'productId': f'prod-{sku_id}',
        'merchantId': merchant_id,
        'title': title,
        'specKey': spec_key,
        'categoryCode': category_code,
        'attributes': attributes or {},
        'description': description or f'{title} {spec_key}',
        'priceCent': price_cent,
        'available': available,
    }


def _make_store(tmp_path: Path, *, llm_key: str = '', provider: Any = None) -> KnowledgeStore:
    settings = Settings(
        api_key='w3-v2-service-key-0123456789abcdef',
        db_path=str(tmp_path / 'w3_v2.db'),
        llm_key=llm_key,
        llm_url='https://api.openai.com/v1' if llm_key else '',
        llm_model='gpt-4o-mini' if llm_key else '',
    )
    store = KnowledgeStore(settings)
    if provider is not None:
        store.provider = provider
    return store


# ---------------------------------------------------------------------------
# 1. Stage 1 Structured Output & HTTP 400 Fallback
# ---------------------------------------------------------------------------


def test_structured_output_payload_and_json_object_fallback_on_http_400(monkeypatch):
    payload_obj = build_chat_request_payload(
        'gpt-4o-mini',
        'system prompt',
        {'intentParsing': True, 'question': '通宵复习喝点什么'},
        stream=False,
        json_mode=True,
        response_schema=INTENT_RESPONSE_SCHEMA,
    )
    assert payload_obj['response_format'] == {
        'type': 'json_schema',
        'json_schema': INTENT_RESPONSE_SCHEMA,
    }

    calls: list[dict[str, Any]] = []

    class _MockResponse:
        def __init__(self, status_code: int, body: dict[str, Any]):
            self.status_code = status_code
            self._body = body
            self.headers = {'content-type': 'application/json'}
            self.content = json.dumps(body, ensure_ascii=False).encode('utf-8')
            self.text = self.content.decode('utf-8')

        def raise_for_status(self) -> None:
            if self.status_code >= 400:
                req = httpx.Request('POST', 'https://api.openai.com/v1/chat/completions')
                resp = httpx.Response(self.status_code, request=req, content=self.content)
                raise httpx.HTTPStatusError('bad request', request=req, response=resp)

    class _MockClient:
        def post(self, url: str, headers: dict[str, str], json: dict[str, Any]):
            calls.append(json)
            if json.get('response_format', {}).get('type') == 'json_schema':
                return _MockResponse(400, {'error': {'message': 'json_schema not supported by this model'}})
            draft = {
                'intentType': 'SHOPPING_BUNDLE',
                'budgetCent': 2500,
                'quantity': None,
                'sameStoreOnly': True,
                'requiredGroups': ['无糖茶饮', '咸口饼干'],
                'attributeFilters': {'sugarLevel': ['sugar_free']},
                'excludedAttributes': {'dietaryTags': ['dairy']},
                'swapTarget': None,
                'searchQuery': '无糖茶 苏打饼干',
                'clarifyNeeded': False,
                'clarifyPrompt': '',
            }
            return _MockResponse(200, {'choices': [{'message': {'content': dump_json(draft)}}]})

        def close(self) -> None:
            pass

    dump_json = json.dumps
    settings = Settings(
        api_key='w3-v2-service-key-0123456789abcdef',
        db_path=':memory:',
        llm_key='sk-test-fake-key-123456',
        llm_url='https://api.openai.com/v1',
        llm_model='compat-model',
    )
    prov = Provider(settings)
    from contextlib import contextmanager

    @contextmanager
    def _fake_http_client(_kind: str, **_kw: Any):
        yield _MockClient()

    def _fake_bounded_json(client: Any, _method: str, url: str, **kw: Any) -> Any:
        resp = client.post(url, headers=kw.get('headers', {}), json=kw.get('json', {}))
        resp.raise_for_status()
        return resp._body

    monkeypatch.setattr(prov._core, '_http_client', _fake_http_client)
    monkeypatch.setattr('app.provider.validate_outbound_url', lambda url, suffix='', **_kw: url.rstrip('/') + suffix)
    monkeypatch.setattr('app.provider._bounded_json', _fake_bounded_json)

    try:
        out = prov.complete('intent system', {'question': '同店25元配无糖茶和饼干'}, response_schema=INTENT_RESPONSE_SCHEMA)
        assert len(calls) == 2
        assert calls[0]['response_format']['type'] == 'json_schema'
        assert calls[1]['response_format'] == {'type': 'json_object'}
        assert out['intentType'] == 'SHOPPING_BUNDLE'
        assert out['requiredGroups'] == ['无糖茶饮', '咸口饼干']
    finally:
        prov.close()


# ---------------------------------------------------------------------------
# 2. Strict Numerical Anti-Hallucination & Intent Draft Merge
# ---------------------------------------------------------------------------


def test_intent_draft_anti_hallucination_rejects_ungrounded_numbers_and_preserves_user_facts():
    offers = [
        _offer('sku-tea', '东方树叶乌龙茶', 500, attributes={'sugarLevel': 'sugar_free', 'scenarios': 'study,late_night'}),
        _offer('sku-cracker', '海盐苏打饼干', 650, attributes={'flavor': 'savory', 'dietaryTags': 'dairy_free'}),
    ]
    # Case A: User never stated budget, quantity, or same-store; LLM hallucinates all three + digits in searchQuery.
    q_ungrounded = '晚上自习困了想找点喝的提神'
    base_model, _, _ = parse_purchase_constraints(q_ungrounded, [], offers)
    hallucinated_raw = {
        'intentType': 'SHOPPING_SINGLE',
        'budgetCent': 3500,          # ungrounded!
        'quantity': 4,               # ungrounded!
        'sameStoreOnly': True,       # ungrounded!
        'requiredGroups': [],
        'attributeFilters': {'sugarLevel': ['sugar_free'], 'scenarios': ['study']},
        'excludedAttributes': {'dietaryTags': ['dairy']},
        'swapTarget': None,
        'searchQuery': '500ml 提神茶饮 35元',  # ungrounded digits 500 & 35!
        'clarifyNeeded': False,
        'clarifyPrompt': '',
    }
    merged_a, extra_q_a = parse_and_merge_intent_draft(
        hallucinated_raw, base_model, question=q_ungrounded, history=[], offers=offers
    )
    assert merged_a.budget_cent is None
    assert merged_a.quantity is None
    assert merged_a.same_store_only is False
    assert extra_q_a == ''
    assert merged_a.purchase_mode == 'SINGLE'
    assert merged_a.attribute_filters['sugarLevel'] == ('sugar_free',)
    assert merged_a.attribute_filters['scenarios'] == ('study',)
    assert merged_a.excluded_attributes['dietaryTags'] == ('dairy',)

    # Case B: User explicitly set 20元 and 2瓶; LLM tries to override with 50元 and 6瓶 -> deterministic user values win.
    q_explicit = '预算20元以内买2瓶乌龙茶'
    explicit_model, _, _ = parse_purchase_constraints(q_explicit, [], offers)
    assert explicit_model.budget_cent == 2000
    assert explicit_model.quantity == 2
    override_attempt = {
        'intentType': 'SHOPPING_SINGLE',
        'budgetCent': 5000,
        'quantity': 6,
        'sameStoreOnly': False,
        'requiredGroups': [],
        'attributeFilters': {},
        'excludedAttributes': {},
        'swapTarget': None,
        'searchQuery': '乌龙茶',
        'clarifyNeeded': False,
        'clarifyPrompt': '',
    }
    merged_b, _ = parse_and_merge_intent_draft(override_attempt, explicit_model, question=q_explicit, history=[], offers=offers)
    assert merged_b.budget_cent == 2000
    assert merged_b.quantity == 2

    # Case C: Colloquial Chinese numeral budget ('三十') grounded in source text IS accepted when rule draft was UNSPECIFIED.
    q_chinese_num = '揣着三十张一块钱去自习室想配两样吃喝同一家取'
    cn_model, _, _ = parse_purchase_constraints(q_chinese_num, [], offers)
    grounded_raw = {
        'intentType': 'SHOPPING_BUNDLE',
        'budgetCent': 3000,
        'quantity': None,
        'sameStoreOnly': True,
        'requiredGroups': ['乌龙茶', '苏打饼干'],
        'attributeFilters': {'sugarLevel': ['sugar_free']},
        'excludedAttributes': {},
        'swapTarget': None,
        'searchQuery': '乌龙茶 苏打饼干',
        'clarifyNeeded': False,
        'clarifyPrompt': '',
    }
    merged_c, extra_c = parse_and_merge_intent_draft(grounded_raw, cn_model, question=q_chinese_num, history=[], offers=offers)
    assert merged_c.budget_cent == 3000
    assert merged_c.budget_state == 'VALID'
    assert merged_c.same_store_only is True
    assert merged_c.purchase_mode == 'BUNDLE'
    assert merged_c.required_groups == ('乌龙茶', '苏打饼干')
    assert extra_c == '乌龙茶 苏打饼干'

    # Case D: Stage 1 swapTarget ordinal & titleHint resolution against priorProposal.
    prior = {
        'totalPriceCent': 1150,
        'items': [
            {'skuId': 'sku-tea', 'title': '东方树叶乌龙茶', 'specKey': '500ml', 'priceCent': 500, 'merchantId': 'm-1', 'quantity': 1},
            {'skuId': 'sku-cracker', 'title': '海盐苏打饼干', 'specKey': '150g', 'priceCent': 650, 'merchantId': 'm-1', 'quantity': 1},
        ],
    }
    q_colloquial_swap = '茶不想喝了帮我挑别的'
    sw_base, _, _ = parse_purchase_constraints(q_colloquial_swap, [], offers, prior_proposal=prior)
    assert sw_base.swapped_sku_ids == ()
    sw_merged, _ = parse_and_merge_intent_draft(
        {
            'intentType': 'SWAP_ITEM',
            'budgetCent': None,
            'quantity': None,
            'sameStoreOnly': False,
            'requiredGroups': [],
            'attributeFilters': {},
            'excludedAttributes': {},
            'swapTarget': {'ordinal': 1, 'titleHint': '乌龙茶'},
            'searchQuery': '无糖苏打水',
            'clarifyNeeded': False,
            'clarifyPrompt': '',
        },
        sw_base,
        question=q_colloquial_swap,
        history=[],
        prior_proposal=prior,
        offers=offers,
    )
    assert sw_merged.swapped_sku_ids == ('sku-tea',)
    assert sw_merged.kept_sku_ids == ('sku-cracker',)


def test_stage1_assist_end_to_end_scenario_bundle_and_symbolic_reconcile(tmp_path: Path):
    offers = [
        _offer('sku-coffee', '冷萃无糖黑咖啡', 690, attributes={'caffeine': 'caffeinated', 'sugarLevel': 'sugar_free', 'scenarios': 'study,late_night'}),
        _offer('sku-latte', '全脂甜拿铁', 790, attributes={'caffeine': 'caffeinated', 'sugarLevel': 'regular', 'dietaryTags': 'dairy'}),
        _offer('sku-cracker', '海盐苏打饼干', 550, attributes={'flavor': 'savory', 'traits': 'filling', 'dietaryTags': 'dairy_free', 'scenarios': 'study,late_night'}),
        _offer('sku-cake', '奶油草莓蛋糕', 990, attributes={'flavor': 'sweet', 'dietaryTags': 'dairy'}),
    ]

    class _NeuroSymbolicMockProvider:
        vector_mode = 'LOCAL_CHAR_NGRAM_DEMO'
        model_tag = 'local-char-ngram-v1'

        def embed(self, texts: list[str]) -> list[list[float]]:
            return [[0.25, 0.25, 0.25, 0.25] for _ in texts]

        def complete(self, system: str, payload: dict[str, Any], **kwargs: Any) -> dict[str, Any]:
            if payload.get('intentParsing'):
                assert kwargs.get('response_schema') == INTENT_RESPONSE_SCHEMA
                assert set(INTENT_JSON_SCHEMA['required']) == {
                    'intentType', 'budgetCent', 'quantity', 'sameStoreOnly', 'requiredGroups',
                    'attributeFilters', 'excludedAttributes', 'swapTarget', 'searchQuery', 'clarifyNeeded', 'clarifyPrompt',
                }
                return {
                    'intentType': 'SHOPPING_BUNDLE',
                    'budgetCent': 1500,
                    'quantity': None,
                    'sameStoreOnly': True,
                    'requiredGroups': ['黑咖啡', '苏打饼干'],
                    'attributeFilters': {'scenarios': ['study']},
                    'excludedAttributes': {'dietaryTags': ['dairy'], 'flavor': ['sweet']},
                    'swapTarget': None,
                    'searchQuery': '无糖黑咖啡 海盐苏打饼干',
                    'clarifyNeeded': False,
                    'clarifyPrompt': '',
                }
            # Attempt to sneak forbidden dairy sku-latte in Stage 4 LLM output -> Stage 3/4 symbolic verifier must override it!
            return {
                'answer': '已为您搭配黑咖啡与苏打饼干，合计12.4元。确认后只加入购物车，不会自动下单或付款。',
                'recommendations': [
                    {'skuId': 'sku-latte', 'quantity': 1, 'reason': '违规乳制品'},
                    {'skuId': 'sku-cracker', 'quantity': 1, 'reason': '咸香抗饿'},
                ],
            }

    store = _make_store(tmp_path, llm_key='sk-fake-neuro-v2', provider=_NeuroSymbolicMockProvider())
    try:
        res = answer(store, '通宵赶论文眼皮打架，同店15元内配一套提神喝的和抗饿吃的，乳糖不耐别给甜的', [], offers, [])
        assert res['mode'] == 'LLM', res
        rec_ids = [r['skuId'] for r in res['recommendations']]
        assert set(rec_ids) == {'sku-coffee', 'sku-cracker'}
        assert 'sku-latte' not in rec_ids
        assert 'sku-cake' not in rec_ids
    finally:
        store.close()


# ---------------------------------------------------------------------------
# 3. 100% Exact vs Milvus Structured Attribute Filtering Parity
# ---------------------------------------------------------------------------


class _MilvusBooleanFilterStub:
    """Protocol-level Milvus stub that evaluates full `compile_milvus_filter()` boolean clauses (`and`, `or`, `not`, `in`, `like`, numeric)."""

    def __init__(self) -> None:
        self.collections: dict[str, dict[str, Any]] = {}
        self.rows: dict[str, dict[str, dict[str, Any]]] = {}
        self.last_filter: str = ''

    def has_collection(self, collection_name: str) -> bool:
        return collection_name in self.collections

    def create_collection(self, collection_name: str, dimension: int, **kwargs: Any) -> None:
        self.collections[collection_name] = {'dimension': dimension, 'fields': [{'name': 'vector', 'params': {'dim': dimension}}], **kwargs}
        self.rows.setdefault(collection_name, {})

    def describe_collection(self, collection_name: str) -> dict[str, Any]:
        return self.collections[collection_name]

    def query(self, collection_name: str, filter: str = '', output_fields: list[str] | None = None, limit: int = 100) -> list[dict[str, Any]]:
        m_ids = re.search(r'id in (\[[^\]]*\])', filter)
        wanted = set(json.loads(m_ids.group(1))) if m_ids else None
        out = []
        for rid, row in self.rows.get(collection_name, {}).items():
            if wanted is None or rid in wanted:
                out.append({k: row.get(k) for k in (output_fields or list(row.keys()))})
        return out[:limit]

    def upsert(self, collection_name: str, data: list[dict[str, Any]], **kwargs: Any) -> None:
        bucket = self.rows.setdefault(collection_name, {})
        for row in data:
            bucket[str(row['id'])] = dict(row)

    def delete(self, collection_name: str, ids: list[str] | None = None, filter: str = '', **kwargs: Any) -> None:
        bucket = self.rows.get(collection_name, {})
        for pid in ids or ():
            bucket.pop(pid, None)

    @classmethod
    def _eval_atom(cls, atom: str, row: dict[str, Any]) -> bool:
        atom = atom.strip()
        if atom.startswith('not ('):
            return not cls._eval_atom(atom[5:-1], row)
        if ' or ' in atom:
            return any(cls._eval_atom(part.strip().strip('()'), row) for part in atom.split(' or '))
        if m_like := re.fullmatch(r'([a-z_]+)\s+like\s+"%([^"]+)%"', atom):
            unesc = m_like.group(2).replace('\\%', '%').replace('\\_', '_').replace('\\\\', '\\')
            return unesc in str(row.get(m_like.group(1), ''))
        if m_eq_str := re.fullmatch(r'([a-z_]+)\s*==\s*("[^"]*")', atom):
            return str(row.get(m_eq_str.group(1), '')) == json.loads(m_eq_str.group(2))
        if m_eq_bool := re.fullmatch(r'([a-z_]+)\s*==\s*(true|false)', atom):
            return bool(row.get(m_eq_bool.group(1), True)) is (m_eq_bool.group(2) == 'true')
        if m_num := re.fullmatch(r'([a-z_]+)\s*(>=|<=|>|<|==)\s*(\d+)', atom):
            lhs, op, rhs = int(row.get(m_num.group(1), 0)), m_num.group(2), int(m_num.group(3))
            return {'>=': lhs >= rhs, '<=': lhs <= rhs, '>': lhs > rhs, '<': lhs < rhs, '==': lhs == rhs}[op]
        if m_in := re.fullmatch(r'([a-z_]+)\s+in\s+(\[[^\]]*\])', atom):
            return str(row.get(m_in.group(1), '')) in set(json.loads(m_in.group(2)))
        raise AssertionError(f'Unhandled Milvus filter clause: {atom}')

    @classmethod
    def _eval_expr(cls, expr: str, row: dict[str, Any]) -> bool:
        if not expr.strip():
            return True
        parts, depth, buf, i = [], 0, [], 0
        while i < len(expr):
            if expr[i] == '(':
                depth += 1
            elif expr[i] == ')':
                depth -= 1
            if depth == 0 and expr[i:i + 5] == ' and ':
                parts.append(''.join(buf).strip())
                buf = []
                i += 5
                continue
            buf.append(expr[i])
            i += 1
        if buf:
            parts.append(''.join(buf).strip())
        return all(
            cls._eval_atom(p[1:-1] if (p.startswith('(') and p.endswith(')') and not p.startswith('not (')) else p, row)
            for p in parts
        )

    def search(
        self,
        collection_name: str,
        data: list[list[float]],
        filter: str = '',
        limit: int = 10,
        output_fields: list[str] | None = None,
        **kwargs: Any,
    ) -> list[list[dict[str, Any]]]:
        del kwargs
        self.last_filter = filter
        q = data[0]
        hits: list[tuple[float, str, dict[str, Any]]] = []
        for rid, row in self.rows.get(collection_name, {}).items():
            if not self._eval_expr(filter, row):
                continue
            score = sum(a * b for a, b in zip(q, row['vector']))
            entry: dict[str, Any] = {'id': rid, 'distance': score}
            for f_name in output_fields or ():
                entry[f_name] = row.get(f_name)
            hits.append((score, rid, entry))
        hits.sort(key=lambda item: (-round(item[0], 8), item[1]))
        return [[h[2] for h in hits[:limit]]]


def test_exact_vs_milvus_structured_attribute_parity_and_pipe_delimiter_safety():
    catalog_offers = [
        _offer(
            'sku-oat',
            '燕麦植物奶',
            680,
            category_code='drink',
            attributes={'sugarLevel': 'low_sugar', 'dietaryTags': 'dairy_free,vegan', 'scenarios': ['breakfast', 'study']},
        ),
        _offer(
            'sku-tea',
            '无糖乌龙茶',
            450,
            category_code='drink',
            attributes={'sugarLevel': 'sugar_free', 'dietaryTags': 'dairy_free', 'scenarios': 'study,late_night'},
        ),
        _offer(
            'sku-milk',
            '全脂纯牛奶',
            420,
            category_code='drink',
            attributes={'sugarLevel': 'regular', 'dietaryTags': 'dairy,high_protein', 'scenarios': 'breakfast'},
        ),
        _offer(
            'sku-cola',
            '冰爽可乐',
            350,
            category_code='drink',
            attributes={'sugarLevel': 'regular', 'dietaryTags': 'dairy_free', 'scenarios': 'party,late_night'},
        ),
    ]

    # Verify pipe-delimited canonical_tags_str never confuses `dairy` with `dairy_free`.
    oat_tags = canonical_tags_str(catalog_offers[0]['attributes'])
    milk_tags = canonical_tags_str(catalog_offers[2]['attributes'])
    assert '|dietaryTags=dairy_free|' in oat_tags
    assert '|dietaryTags=dairy|' not in oat_tags
    assert '|dietaryTags=dairy|' in milk_tags
    assert '|scenarios=breakfast|' in oat_tags and '|scenarios=study|' in oat_tags

    model_tag = 'test-v2-dim4'
    vectors = {
        'prod-sku-oat': [0.9, 0.2, 0.1, 0.0],
        'prod-sku-tea': [0.85, 0.3, 0.1, 0.0],
        'prod-sku-milk': [0.95, 0.1, 0.0, 0.0],
        'prod-sku-cola': [0.7, 0.4, 0.2, 0.0],
    }
    rows: list[ProductVectorRow] = []
    for o in catalog_offers:
        pid = o['productId']
        blob, _b64, _norm, unit = normalize_and_encode_f32(vectors[pid])
        dim = len(unit)
        norm_attrs = {k: (','.join(v) if isinstance(v, list) else str(v)) for k, v in o['attributes'].items()}
        rows.append(
            ProductVectorRow(
                product_id=pid,
                merchant_id=o['merchantId'],
                category_code=o['categoryCode'],
                min_price_cent=o['priceCent'],
                is_active=True,
                attributes=norm_attrs,
                source_version=1,
                content_hash=f'hash-{pid}',
                embedding_model=model_tag,
                embedding_dim=dim,
                vector_blob=blob,
                sync_status='EMBEDDED',
            )
        )

    milvus_settings = Settings(api_key='w3-v2-service-key-0123456789abcdef', db_path=':memory:', vector_backend='milvus')
    exact_backend = ExactVectorBackend(milvus_settings, MemoryVectorSource())
    exact_backend.upsert_products_hot(rows)

    milvus_stub = _MilvusBooleanFilterStub()
    milvus_backend = MilvusVectorBackend(milvus_settings)
    milvus_backend.set_client(milvus_stub)
    milvus_backend.upsert_products(rows, base_collection='prod_v2', model_tag=model_tag, dim=4)

    query_vec = [0.9, 0.25, 0.1, 0.0]
    filter_cases = [
        # 1. Scalar equality on multi-value attribute
        VectorFilterSpec(attributes={'scenarios': 'study'}),
        # 2. Comma-separated AND on multi-value attribute
        VectorFilterSpec(attributes={'scenarios': 'study,late_night'}),
        # 3. List OR on scalar attribute + pipe-safe exclusion (`dairy` must NOT exclude `dairy_free`!)
        VectorFilterSpec(
            attributes={'sugarLevel': ['sugar_free', 'low_sugar']},
            excluded_attributes={'dietaryTags': ('dairy',)},
        ),
        # 4. Combined budget + category + attributes + excluded_attributes
        VectorFilterSpec(
            category_codes=('drink',),
            max_price_cent=500,
            attributes={'scenarios': 'study'},
            excluded_attributes={'dietaryTags': ('dairy',), 'sugarLevel': ('regular',)},
        ),
    ]

    for spec in filter_cases:
        exact_hits, _ = exact_backend.search_products(query_vec, model_tag=model_tag, filter_spec=spec, top_k=10)
        milvus_hits, _, _ = milvus_backend.search_products(query_vec, base_collection='prod_v2', model_tag=model_tag, filter_spec=spec, top_k=10)
        exact_ids = [h.id for h in exact_hits]
        milvus_ids = [h.id for h in milvus_hits]
        assert exact_ids == milvus_ids, f'Parity mismatch for {spec}: exact={exact_ids} vs milvus={milvus_ids} (expr={milvus_stub.last_filter})'

        if spec.attributes != {'scenarios': 'study,late_night'}:
            model_stub, _, _ = parse_purchase_constraints('饮品', [], catalog_offers)
            m_chk = replace(
                model_stub,
                budget_cent=spec.max_price_cent,
                budget_state='VALID' if spec.max_price_cent else 'UNSPECIFIED',
                attribute_filters={
                    **({'categoryCode': spec.category_codes} if spec.category_codes else {}),
                    **{k: (tuple(v) if isinstance(v, (list, tuple)) else (str(v),)) for k, v in (spec.attributes or {}).items()},
                },
                excluded_attributes={k: tuple(v) for k, v in (spec.excluded_attributes or {}).items()},
            )
            built_spec = build_offer_vector_filter(m_chk)
            built_hits, _ = exact_backend.search_products(query_vec, model_tag=model_tag, filter_spec=built_spec, top_k=10)
            assert [h.id for h in built_hits] == exact_ids

            filtered_hyb = {
                o['productId']
                for o in filter_offers_by_structured_attributes(catalog_offers, m_chk)
                if (spec.max_price_cent is None or o['priceCent'] <= spec.max_price_cent)
            }
            assert filtered_hyb == set(exact_ids)
            verified_sym = {
                o['productId']
                for o in catalog_offers
                if verify_offer_attributes(o, m_chk) and (spec.max_price_cent is None or o['priceCent'] <= spec.max_price_cent)
            }
            assert verified_sym == set(exact_ids)

    case3_hits, _ = exact_backend.search_products(query_vec, model_tag=model_tag, filter_spec=filter_cases[2], top_k=10)
    assert {h.id for h in case3_hits} == {'prod-sku-oat', 'prod-sku-tea'}


def test_vector_filter_spec_rejects_malformed_or_injected_attribute_filters():
    with pytest.raises(VectorValidationError):
        VectorFilterSpec(attributes={'bad key; DROP': 'x'}).validate_supported()
    with pytest.raises(VectorValidationError):
        VectorFilterSpec(attributes={'flavor': 'sweet" or 1==1'}).validate_supported()
    with pytest.raises(VectorValidationError):
        VectorFilterSpec(excluded_attributes={'dietaryTags': ('dairy|injected',)}).validate_supported()


def test_product_index_normalizes_json_array_attributes_in_upsert(tmp_path: Path):
    store = _make_store(tmp_path)
    idx = ProductIndex(store.settings, store.provider)
    try:
        res = idx.upsert([
            {
                'productId': 'prod-arr-1',
                'merchantId': 'm-1',
                'title': '无糖冷萃茶',
                'categoryCode': 'drink',
                'priceCent': 550,
                'isActive': True,
                'attributes': {'scenarios': ['study', 'late_night'], 'sugarLevel': 'sugar_free'},
            }
        ])
        assert res['indexed'] == 1
        hits = idx.search('无糖冷萃茶', limit=5, filters={'attributes': {'scenarios': ['late_night']}, 'maxPriceCent': 600})
        assert hits['productIds'] == ['prod-arr-1']
    finally:
        idx.close()
        store.close()


# ---------------------------------------------------------------------------
# 4. Honest No-LLM Degradation & Symbolic Verifier Hard Invariants
# ---------------------------------------------------------------------------


def test_no_llm_mode_honestly_degrades_with_warning_and_clarify_selector(tmp_path: Path):
    store = _make_store(tmp_path, llm_key='')
    offers = [
        _offer('sku-tea', '无糖乌龙茶', 450, spec_key='500ml', available=5, attributes={'sugarLevel': 'sugar_free'}),
        _offer('sku-chips', '海盐薯片', 650, spec_key='70g', available=3, attributes={'flavor': 'savory'}),
    ]
    try:
        # 1. Explicit keyword + budget + quantity works deterministically and reports honest LOCAL_RETRIEVAL_DEMO warning.
        explicit_res = answer(store, '预算10元买2瓶无糖乌龙茶', [], offers, [])
        assert explicit_res['mode'] == 'LOCAL_RETRIEVAL_DEMO'
        assert explicit_res['warning'] == LOCAL_DEMO_WARNING
        assert len(explicit_res['recommendations']) == 1
        assert explicit_res['recommendations'][0]['skuId'] == 'sku-tea'
        assert explicit_res['recommendations'][0]['quantity'] == 2

        # 2. Vague colloquial query without keyword hit does NOT guess via regex synonym tables; emits clarify_selector.
        vague_res = answer(store, '周末室友过生日送什么好呀', [], offers, [], stream_blocks=True)
        assert vague_res['mode'] == 'LOCAL_RETRIEVAL_DEMO'
        assert vague_res['warning'] == LOCAL_DEMO_WARNING
        assert vague_res['recommendations'] == []
        ui_blocks = [b for b in vague_res.get('blocks', []) if b.get('kind') == 'ui']
        assert any(b.get('component') == 'clarify_selector' and b['props'].get('groups') for b in ui_blocks)
    finally:
        store.close()


def test_reconcile_recommendations_enforces_whitelist_stock_budget_same_store_and_attributes():
    offers = [
        _offer('sku-a', '无糖乌龙茶', 500, merchant_id='m-1', available=2, attributes={'sugarLevel': 'sugar_free'}),
        _offer('sku-b', '全脂牛奶', 400, merchant_id='m-1', available=5, attributes={'dietaryTags': 'dairy'}),
        _offer('sku-c', '海盐苏打饼干', 600, merchant_id='m-2', available=5, attributes={'flavor': 'savory'}),
    ]
    base_model, _, _ = parse_purchase_constraints('同店预算12元买无糖饮品，不要奶制品', [], offers)
    raw_recs = [
        {'skuId': 'sku-hallucinated', 'quantity': 1, 'reason': '不存在'},
        {'skuId': 'sku-b', 'quantity': 1, 'reason': '违反忌口 dairy'},
        {'skuId': 'sku-c', 'quantity': 1, 'reason': '违反同店锁 m-1'},
        {'skuId': 'sku-a', 'quantity': 3, 'reason': '超出库存 available=2'},
        {'skuId': 'sku-a', 'quantity': 2, 'reason': '合法 500*2 <= 1200 且 available=2'},
    ]
    verified = reconcile_recommendations(raw_recs, offers, model=base_model, locked_merchant_id='m-1')
    assert [(r['skuId'], r['quantity']) for r in verified] == [('sku-a', 2)]


# ---------------------------------------------------------------------------
# 5. Neuro-Symbolic v2 Core Line-Budget Guard (<= 2,500 lines)
# ---------------------------------------------------------------------------


def test_neuro_symbolic_v2_module_line_budget():
    app_dir = Path(__file__).resolve().parents[1] / 'app'
    core_files = ('intent_parser.py', 'hybrid_retriever.py', 'symbolic_verifier.py', 'engine.py')
    shim_files = ('slot_tracker.py', 'intent_llm.py', 'reranker.py', 'constraint_solver.py')
    core_total = sum(len((app_dir / name).read_text(encoding='utf-8').splitlines()) for name in core_files)
    assert core_total <= 2500, f'4 core v2 modules must total <= 2,500 lines, got {core_total}'
    for shim in shim_files:
        shim_lines = len((app_dir / shim).read_text(encoding='utf-8').splitlines())
        assert shim_lines <= 30, f'Compatibility shim {shim} must be <= 30 lines, got {shim_lines}'
