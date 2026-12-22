from __future__ import annotations

from app.genui_omega import (
    EXPLAIN_GENUI_OMEGA_SYSTEM,
    OMEGA_ALLOWED_COMPONENTS,
    OMEGA_COMPONENT_CATALOG,
    OMEGA_PROTOCOL_VERSION,
    sanitize_omega_source,
)
from app.genui_stream import GenUiBlockStreamParser


def test_omega_stream_emits_incremental_ui_blocks_and_never_leaks_raw_dsl() -> None:
    parser = GenUiBlockStreamParser(
        allow_citation_cards=True,
        allow_product_cards=True,
        valid_sku_ids=['sku-1', 'sku-2'],
        valid_doc_ids=['doc-1'],
    )
    stream = (
        '为你挑好了无糖乌龙茶与备选：\n'
        ':::ui[omega_ui]\n'
        'root = Stack([hero, bar], "md")\n'
        'hero = ProductCard("sku-1", "无糖清爽", "主推", 1, true, true)\n'
        'bar = ActionBar("确认加入购物车", false, ["换一款"])\n'
        ':::\n'
    )
    events = []
    # Feed in small chunks to simulate real SSE token streaming
    for i in range(0, len(stream), 11):
        events.extend(parser.feed(stream[i : i + 11]))
    events.extend(parser.finalize())

    md_deltas = ''.join(e.text for e in events if e.event_type == 'block_delta')
    assert ':::ui' not in md_deltas
    assert 'root = Stack' not in md_deltas
    assert '无糖乌龙茶' in md_deltas

    ui_events = [e for e in events if e.event_type == 'ui_block' and e.component == 'omega_ui']
    assert len(ui_events) >= 2, 'Should emit progressive streaming ui_block snapshots before closing :::'
    assert ui_events[0].props['streaming'] is True
    assert ui_events[-1].props['streaming'] is False
    assert ui_events[-1].props['protocolVersion'] == OMEGA_PROTOCOL_VERSION

    assert len(parser.blocks) == 2
    assert parser.blocks[1]['component'] == 'omega_ui'
    assert 'ProductCard("sku-1"' in parser.blocks[1]['props']['openuiSource']


def test_omega_sanitizer_strips_forbidden_components_and_blocks_html_and_proto() -> None:
    src, errs = sanitize_omega_source(
        'root = Stack([ok, bad], "md")\n'
        'ok = Text("安全提示", "default")\n'
        'bad = OrderStatus("fake")\n'
    )
    assert src is not None
    assert 'OrderStatus' not in src
    assert 'OMEGA_FORBIDDEN_COMPONENT' in errs

    bad_html, html_errs = sanitize_omega_source('root = Text("<script>alert(1)</script>")')
    assert bad_html is None
    assert 'OMEGA_UNSAFE_HTML' in html_errs

    bad_proto, proto_errs = sanitize_omega_source('root = Text("__proto__: 1")')
    assert bad_proto is None
    assert 'OMEGA_PROTO_POLLUTION' in proto_errs

    # Regression: legitimate identifiers ending in "on..." (cons=, one=, onlyStore=) MUST NOT false-positive as HTML event attributes
    ok_cons, cons_errs = sanitize_omega_source(
        'root = Stack([cons, one], "md")\n'
        'cons = ConstraintSummary("筛选条件", [{"label":"预算","value":"30元","met":true}])\n'
        'one = ProductCard("sku-1", "优选", "主推", 1, false, true)\n'
    )
    assert ok_cons is not None, f'Unexpected errors on cons=/one= identifiers: {cons_errs}'
    assert 'cons = ConstraintSummary' in ok_cons

    bad_ev, ev_errs = sanitize_omega_source('root = Text("hi onclick=\\"alert(1)\\"")')
    assert bad_ev is None
    assert 'OMEGA_UNSAFE_HTML' in ev_errs


def test_omega_unclosed_stream_drops_cleanly_without_dsl_leak() -> None:
    parser = GenUiBlockStreamParser(valid_sku_ids=['sku-1'])
    ev = parser.feed('先看结论。\n:::ui[omega_ui]\nroot = Stack([a], "md")\na = ProductCard("sku-1"')
    ev.extend(parser.finalize())
    md_text = ''.join(e.text for e in ev if e.event_type == 'block_delta')
    assert 'root = Stack' not in md_text
    assert 'ProductCard' not in md_text
    assert any(e.event_type == 'block_end' and e.status == 'dropped' for e in ev)


def test_omega_catalog_and_prompt_consistency() -> None:
    assert len(OMEGA_COMPONENT_CATALOG) == len(OMEGA_ALLOWED_COMPONENTS)
    for comp in OMEGA_COMPONENT_CATALOG:
        assert f'{comp}(' in EXPLAIN_GENUI_OMEGA_SYSTEM, f'{comp} missing from EXPLAIN_GENUI_OMEGA_SYSTEM'
