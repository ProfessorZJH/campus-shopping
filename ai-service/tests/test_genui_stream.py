"""流式穿插生成式 UI（Streamed Interleaved GenUI）Python 状态机与引擎集成测试。"""
from __future__ import annotations

import json
from pathlib import Path
from fastapi.testclient import TestClient

from app.config import Settings
from app.engine import answer
from app.genui_stream import GenUiBlockStreamParser, build_deterministic_blocks
from app.main import create_app
from app.retrieval import KnowledgeStore


def _make_store(tmp_path: Path, provider):
    settings = Settings(
        api_key='test-genui-service-key-24chars',
        db_path=str(tmp_path / 'genui.db'),
        llm_key='fake-llm-key',
        llm_url='https://example.invalid/v1',
        llm_model='fake-model',
    )
    store = KnowledgeStore(settings)
    store.provider = provider
    return store


class _ChunkedPlainProvider:
    vector_mode = 'LOCAL_CHAR_NGRAM_DEMO'

    def __init__(self, chunks: list[str]) -> None:
        self._chunks = chunks

    def embed(self, texts: list[str]) -> list[list[float]]:
        return [[0.0] * 4 for _ in texts]

    def complete(self, system: str, payload: dict) -> dict:
        return {'answer': '同步回答', 'recommendations': payload.get('solvedRecommendations') or []}

    def stream_complete(self, system: str, payload: dict, *, json_mode: bool = True):
        for ch in self._chunks:
            yield ch

    def parse_json_content(self, raw: str) -> dict:
        return json.loads(raw)


def test_parser_interleaved_markdown_and_ui_single_char_chunks_zero_raw_json_leak():
    raw = (
        '先为你挑了两款宿舍夜宵现货：\n'
        ':::ui[budget_meter]\n'
        '{"title":"预算核验","skuIds":["sku-1","sku-2"],"priceCent":999999,"available":999}\n'
        ':::\n'
        '两款分别侧重饱腹与清爽，横向对比如下：\n'
        ':::ui[compare_matrix]\n'
        '{"title":"夜宵横向比","dimensions":["单价","规格"],"skuIds":["sku-1","sku-2"]}\n'
        ':::\n'
        '确认后只加入购物车，不会自动下单或付款。\n'
        ':::ui[proposal_cards]\n'
        '{"title":"可加购组合","skuIds":["sku-1","sku-2"]}\n'
        ':::\n'
    )
    parser = GenUiBlockStreamParser()
    events = []
    # 逐字符喂入，验证跨任意分片边界的稳定性
    for ch in raw:
        events.extend(parser.feed(ch))
    events.extend(parser.finalize())

    emitted_markdown = ''.join(e.text for e in events if e.event_type == 'block_delta')
    assert ':::ui' not in emitted_markdown
    assert '{"title"' not in emitted_markdown
    assert '999999' not in emitted_markdown
    assert 'sku-1' not in emitted_markdown
    assert '先为你挑了两款宿舍夜宵现货' in emitted_markdown
    assert '确认后只加入购物车，不会自动下单或付款' in emitted_markdown

    # 验证块顺序：md -> budget_meter -> md -> compare_matrix -> md -> proposal_cards
    ui_events = [e for e in events if e.event_type == 'ui_block']
    assert [e.component for e in ui_events] == ['budget_meter', 'compare_matrix', 'proposal_cards']

    # 纵深防御：模型企图夹带的 priceCent/available 已被剥离
    budget_props = ui_events[0].props
    assert 'priceCent' not in budget_props
    assert 'available' not in budget_props
    assert budget_props['skuIds'] == ['sku-1', 'sku-2']

    # 骨架先于水合载荷发出
    starts = [(e.block_id, e.kind, e.component, e.status) for e in events if e.event_type == 'block_start']
    assert starts[0][1] == 'markdown'
    assert starts[1][1:] == ('ui', 'budget_meter', 'skeleton')
    assert starts[2][1] == 'markdown'
    assert starts[3][1:] == ('ui', 'compare_matrix', 'skeleton')
    assert starts[4][1] == 'markdown'
    assert starts[5][1:] == ('ui', 'proposal_cards', 'skeleton')

    # 结构化 blocks 完整记录 6 块穿插结构
    assert len(parser.blocks) == 6
    assert [b['kind'] for b in parser.blocks] == ['markdown', 'ui', 'markdown', 'ui', 'markdown', 'ui']


def test_parser_drops_malformed_unclosed_oversized_and_forbidden_components_silently():
    raw = (
        '开头说明：普通冒号::保留。\n'
        ':::ui[order_status]\n'
        '{"orders":[{"pickupPin":"123456"}]}\n'
        ':::\n'
        '中间继续说明。\n'
        ':::ui[compare_matrix]\n'
        '{not-valid-json\n'
        ':::\n'
        ':::ui[proposal_cards]\n'
        '{"title":"未闭合块","skuIds":["sku-1"]'
    )
    parser = GenUiBlockStreamParser()
    events = parser.feed(raw) + parser.finalize()

    emitted_markdown = ''.join(e.text for e in events if e.event_type == 'block_delta')
    assert '普通冒号::保留' in emitted_markdown
    assert '中间继续说明' in emitted_markdown
    assert 'pickupPin' not in emitted_markdown
    assert 'not-valid-json' not in emitted_markdown
    assert '未闭合块' not in emitted_markdown

    # order_status 禁止模型触发，不应有 ui_block 或 skeleton
    assert not any(e.component == 'order_status' for e in events)
    # compare_matrix 与未闭合 proposal_cards 均被静默 dropped
    dropped = [e for e in events if e.event_type == 'block_end' and e.status == 'dropped']
    assert [e.component for e in dropped] == ['compare_matrix', 'proposal_cards']
    assert not any(e.event_type == 'ui_block' for e in events)


def test_engine_stream_blocks_interleaved_and_sse_endpoint(tmp_path: Path):
    chunks = [
        '为你选了 2 款 30 元内现货：\n',
        ':::ui[budget_meter]\n{"title":"30元预算进度","skuIds":["sku-tea","sku-noodle"]}\n:::\n',
        '推荐理由：泡面管饱、无糖乌龙茶解腻。确认后只加入购物车，不会自动下单或付款。\n',
        ':::ui[proposal_cards]\n{"title":"夜宵现货组合","skuIds":["sku-tea","sku-noodle"]}\n:::\n',
    ]
    provider = _ChunkedPlainProvider(chunks)
    store = _make_store(tmp_path, provider)
    offers = [
        {'skuId': 'sku-tea', 'merchantId': 'm-1', 'title': '无糖乌龙茶', 'specKey': '500ml', 'description': '无糖解腻', 'priceCent': 450, 'available': 12},
        {'skuId': 'sku-noodle', 'merchantId': 'm-1', 'title': '红烧牛肉泡面', 'specKey': '桶装', 'description': '夜宵速食', 'priceCent': 650, 'available': 10},
    ]
    block_events: list[tuple[str, dict]] = []
    deltas: list[str] = []
    res = answer(
        store,
        '预算30元以内，推荐泡面和无糖乌龙茶',
        [],
        offers,
        [],
        _stream_delta=lambda chunk, reset=False: (deltas.append(chunk), False)[1],
        _stream_block=lambda name, payload: (block_events.append((name, payload)), False)[1],
        stream_blocks=True,
    )
    assert res['mode'] == 'LLM'
    assert ':::ui' not in res['answer']
    assert [b['kind'] for b in res['blocks']] == ['markdown', 'ui', 'markdown', 'ui']
    assert [b.get('component') for b in res['blocks'] if b['kind'] == 'ui'] == ['budget_meter', 'proposal_cards']
    assert any(name == 'block_start' and payload.get('component') == 'budget_meter' and payload.get('status') == 'skeleton' for name, payload in block_events)
    assert any(name == 'ui_block' and payload.get('component') == 'proposal_cards' for name, payload in block_events)

    # 通过 FastAPI /v1/query/stream 校验 SSE 线格式
    app = create_app(Settings(
        api_key='test-genui-service-key-24chars',
        db_path=str(tmp_path / 'genui-app.db'),
        llm_key='fake-llm-key',
        llm_url='https://example.invalid/v1',
        llm_model='fake-model',
    ))
    app.state.store.provider = provider
    with TestClient(app) as client:
        resp = client.post(
            '/v1/query/stream',
            headers={'X-Service-Key': 'test-genui-service-key-24chars'},
            json={
                'question': '预算30元以内，推荐泡面和无糖乌龙茶',
                'allowedDocumentIds': [],
                'offers': offers,
                'history': [],
                'streamText': True,
                'streamBlocks': True,
            },
        )
    assert resp.status_code == 200
    body = resp.text
    assert 'event: block_start' in body
    assert 'event: block_delta' in body
    assert 'event: ui_block' in body
    assert 'event: block_end' in body
    assert 'event: completed' in body


def test_deterministic_blocks_for_fallback_and_compare():
    blocks = build_deterministic_blocks(
        '为你对比两款饮品。',
        [{'skuId': 'sku-1', 'quantity': 1, 'reason': '性价比高'}, {'skuId': 'sku-2', 'quantity': 1, 'reason': '大瓶装'}],
        budget_cent=2000,
        citations=[{'documentId': 'doc-1', 'title': '自提时间说明', 'snippet': '营业至22:30'}],
        question='帮我横向对比这两款饮品',
    )
    assert [b.get('component') or b['kind'] for b in blocks] == [
        'markdown',
        'budget_meter',
        'compare_matrix',
        'proposal_cards',
        'citation_cards',
    ]
    compare_blk = next(b for b in blocks if b.get('component') == 'compare_matrix')
    assert compare_blk['props']['winnerSkuId'] == 'sku-1'


def test_parser_sanitizes_badge_by_sku_winner_sku_id_and_inline_chips():
    raw = (
        '结论：首选 [[sku:sku-1|无糖乌龙茶]]，性价比更稳；不推荐 [[sku:fake|冰美式]]。'
        '规则参考 [[cite:doc-1|自提时间]] 与 [[cite:doc-secret|内部底价]]。\n'
        ':::ui[compare_matrix]\n'
        '{"title":"横向对比","dimensions":["价格","规格"],"skuIds":["sku-1","sku-2","sku-fake"],'
        '"winnerSkuId":"sku-1",'
        '"badgeBySku":{"sku-1":"0糖提神超长需要截断","sku-2":"性价比之选","sku-bad":"已下单支付","sku-fake":"伪造"},'
        '"priceCent":9999}\n'
        ':::\n'
        ':::ui[proposal_cards]\n'
        '{"title":"现货推荐","skuIds":["sku-1","sku-2"],"badgeBySku":{"sku-1":"0糖提神","sku-fake":"不存在"}}\n'
        ':::\n'
        '尾注：可查看 [[sku:sku-1|未闭合尾巴'
    )
    parser = GenUiBlockStreamParser(
        valid_sku_ids={'sku-1', 'sku-2'},
        valid_doc_ids={'doc-1'},
    )
    events = []
    for ch in raw:
        ev_batch = parser.feed(ch)
        for ev in ev_batch:
            if ev.event_type == 'block_delta':
                # 流式分片中绝不能闪烁半截 [[sku: 或 [[cite: 原始语法
                assert ev.text.count('[[') == ev.text.count(']]'), ev.text
                assert '[[sku:fake' not in ev.text
                assert '[[cite:doc-secret' not in ev.text
        events.extend(ev_batch)
    events.extend(parser.finalize())

    emitted_md = ''.join(e.text for e in events if e.event_type == 'block_delta')
    assert '[[sku:sku-1|无糖乌龙茶]]' in emitted_md
    assert '[[cite:doc-1|自提时间]]' in emitted_md
    assert '[[sku:fake' not in emitted_md and '冰美式' in emitted_md
    assert '[[cite:doc-secret' not in emitted_md and '内部底价' in emitted_md
    assert '[[sku:sku-1|未闭合尾巴' not in emitted_md and '未闭合尾巴' in emitted_md

    ui_events = {e.component: e.props for e in events if e.event_type == 'ui_block'}
    cmp_props = ui_events['compare_matrix']
    assert 'priceCent' not in cmp_props
    assert cmp_props['skuIds'] == ['sku-1', 'sku-2']
    assert cmp_props['winnerSkuId'] == 'sku-1'
    assert cmp_props['badgeBySku'] == {
        'sku-1': '0糖提神超长需要',
        'sku-2': '性价比之选',
    }
    assert all(len(v) <= 8 for v in cmp_props['badgeBySku'].values())

    prop_props = ui_events['proposal_cards']
    assert prop_props['badgeBySku'] == {'sku-1': '0糖提神'}


def test_stream_security_buffer_does_not_split_inline_chips_mid_token():
    from app.stream_security import StreamSecurityBuffer

    buf = StreamSecurityBuffer(lookahead_chars=16, lookahead_max_bytes=64)
    text = '为你推荐 [[sku:sku-1|无糖乌龙茶]]，非常适合晚自习提神解渴。'
    emitted: list[str] = []
    for i in range(0, len(text), 3):
        piece = buf.feed(text[i:i + 3])
        if piece:
            assert piece.count('[[') == piece.count(']]'), piece
            emitted.append(piece)
    tail = buf.finalize()
    if tail:
        assert tail.count('[[') == tail.count(']]'), tail
        emitted.append(tail)
    assert ''.join(emitted) == text
