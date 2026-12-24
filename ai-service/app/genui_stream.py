"""流式穿插生成式 UI（Streamed Interleaved GenUI）单流内联指令解析器。

解析 LLM 单流 Markdown 中行首独占的 fenced UI 指令：
    :::ui[component_name]
    {"title":"...", "skuIds":["sku_1","sku_2"]}
    :::

核心安全与体验保证：
1. 零裸 JSON 泄漏：命中行首 `:::ui[` 前缀即进入受控缓冲，组件 JSON 正文绝不流入文本 delta；
2. 骨架平滑水合：解析完指令头立即发射 `block_start(kind="ui", status="skeleton")`，闭合后发射 `ui_block` 与 `block_end`；
3. 严守白名单与体积上限：未知组件（含 order_status）静默丢弃，畸形/未闭合/超限 JSON 仅发射 `block_end(status="dropped")`；
4. 防御性剥离交易敏感字段：剥离模型夹带的 priceCent/available/merchantId/orders 等字段，强制交由 Java/MySQL 权威水合。
"""
from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
import json
import re
from typing import Any

from .genui_omega import (
    MAX_OMEGA_SOURCE_BYTES,
    OMEGA_PROTOCOL_VERSION,
    is_omega_enabled,
    sanitize_omega_source,
)

ALLOWED_UI_COMPONENTS = frozenset({
    'proposal_cards',
    'compare_matrix',
    'budget_meter',
    'clarify_selector',
    'citation_cards',
    'omega_ui',
    'intelligent_ui',
})
_KNOWN_BARE_UI_COMPONENTS = ALLOWED_UI_COMPONENTS | frozenset({'order_status'})
_PRODUCT_UI_COMPONENTS = frozenset({'proposal_cards', 'compare_matrix', 'budget_meter'})

MAX_UI_BLOCKS = 6
MAX_UI_BLOCK_BYTES = 4096
MAX_HEADER_CHARS = 80
MAX_INLINE_CHIP_CHARS = 160
_OPEN_PREFIX = ':::ui['
_HEADER_RE = re.compile(r'^\s*:::ui\[([a-z][a-z0-9_]{1,31})\]\s*$')
_BARE_HEADER_RE = re.compile(r'^\s*:::([a-z][a-z0-9_]{1,31})\s*$')
_SINGLE_LINE_UI_RE = re.compile(r'^\s*:::ui\[([a-z][a-z0-9_]{1,31})\]\s*(\{.*\})\s*:::\s*$')
_SINGLE_LINE_BARE_RE = re.compile(r'^\s*:::([a-z][a-z0-9_]{1,31})\s+(\{.*\})\s*:::\s*$')
_CLOSE_RE = re.compile(r'^\s*:::\s*$')
_CODE_FENCE_OPEN_RE = re.compile(r'^```(?:json|JSON)?\s*\n?')
_CODE_FENCE_CLOSE_RE = re.compile(r'\n?\s*```\s*$')
_TRAILING_COMMA_RE = re.compile(r',\s*([}\]])')
_COMPARE_INTENT_RE = re.compile(r'对比|比较|区别|哪个好|哪款好|性价比|横向|pk|PK')
_GIFT_CLARIFY_RE = re.compile(r'送室友|送同学|送朋友|送礼|礼物|生日|伴手礼')
_FOOD_CLARIFY_RE = re.compile(r'早餐|早八|下午茶|夜宵|零食|水果|面包|喝|饮料|酸奶|牛奶|咖啡|吃|口渴|饿')
_DORM_CLARIFY_RE = re.compile(r'宿舍|寝室|日用|文具|学习|数码|充电|台灯|风扇|纸巾|笔|本子')
_CONTROL_CHARS_RE = re.compile(r'[\x00-\x1f\x7f\ud800-\udfff\ufeff\u200b-\u200d\u202a-\u202e\u2066-\u2069]')
_BADGE_STRIP_RE = re.compile(r'[<>`"\'\[\]{}\r\n\t]+')
_FORBIDDEN_BADGE_RE = re.compile(r'已下单|已付款|已支付|已扣款|已退款|取件码|自提码|核销码|sk-|Bearer', re.IGNORECASE)
_INLINE_CHIP_TOKEN_RE = re.compile(r'\[\[([^\[\]\r\n]{1,156})\]\]')
_INLINE_CHIP_UNCLOSED_RE = re.compile(r'\[\[([^\[\]\r\n]*?)(?=\[\[|$)')
_INLINE_CHIP_VALID_INNER_RE = re.compile(r'^\s*(sku|cite)\s*:\s*([^|\r\n]*?)\s*\|\s*([^\r\n]*?)\s*$', re.IGNORECASE)
_INLINE_CHIP_ATTEMPT_RE = re.compile(r'^\s*(?:sku|cite|product|item|doc|card)\s*:', re.IGNORECASE)

# 纵深防御：模型只允许传递文案维度、标题与 skuId 引用；所有交易事实字段一律在 Python 入口先剥离，Java 侧再做权威覆写。
_FORBIDDEN_DRAFT_KEYS = frozenset({
    'priceCent', 'price', 'unitPriceCent', 'totalCent', 'selectedCent', 'remainingCent',
    'budgetMaxCent', 'budgetCent', 'available', 'stock', 'onHand', 'reserved',
    'merchantId', 'merchantName', 'quoteVersion', 'proposalId', 'proposalStatus',
    'commitReady', 'orders', 'pickupPin', 'pickupCode', 'pinCode',
})


@dataclass
class StreamBlockEvent:
    event_type: str  # block_start | block_delta | ui_block | block_end
    block_id: str
    index: int
    kind: str  # markdown | ui
    component: str | None = None
    status: str = 'streaming'
    text: str = ''
    props: dict[str, Any] | None = None

    def to_payload(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            'blockId': self.block_id,
            'index': self.index,
            'kind': self.kind,
            'status': self.status,
        }
        if self.component:
            payload['component'] = self.component
        if self.event_type == 'block_delta':
            payload['text'] = self.text
        if self.props is not None:
            payload['props'] = self.props
        return payload


def _clean_badge_text(raw: Any) -> str:
    """清洗并裁剪单个决策角标（最多 8 个安全字符），剔除伪造交易与危险字符。"""
    if not isinstance(raw, str):
        return ''
    cleaned = _BADGE_STRIP_RE.sub('', _CONTROL_CHARS_RE.sub('', raw))
    cleaned = ' '.join(cleaned.split()).strip()
    if not cleaned or _FORBIDDEN_BADGE_RE.search(cleaned):
        return ''
    return cleaned[:8]


def _clean_chip_label(raw: str) -> str:
    cleaned = _CONTROL_CHARS_RE.sub('', raw).replace('[', '').replace(']', '').replace('|', '')
    return ' '.join(cleaned.split()).strip()[:60]


def _resolve_inline_chip(
    token: str,
    *,
    valid_sku_ids: frozenset[str] | None,
    valid_doc_ids: frozenset[str] | None,
    allow_citation_cards: bool,
) -> str:
    """校验 [[sku:ID|Label]] 与 [[cite:ID|Label]]；未授权或畸形标签安全降级为纯文本 Label。"""
    inner = token[2:-2]
    matched = _INLINE_CHIP_VALID_INNER_RE.match(inner)
    if matched:
        kind = matched.group(1).lower()
        item_id = _CONTROL_CHARS_RE.sub('', matched.group(2)).strip()
        label = _clean_chip_label(matched.group(3))
        if not label:
            return ''
        if not item_id or len(item_id) > 64 or any(ch.isspace() for ch in item_id):
            return label
        if kind == 'sku':
            if valid_sku_ids is not None and item_id not in valid_sku_ids:
                return label
            return f'[[sku:{item_id}|{label}]]'
        if not allow_citation_cards:
            return label
        if valid_doc_ids is not None and item_id not in valid_doc_ids:
            return label
        return f'[[cite:{item_id}|{label}]]'

    if '|' in inner:
        return _clean_chip_label(inner.split('|', 1)[1])
    if _INLINE_CHIP_ATTEMPT_RE.match(inner):
        return ''
    if valid_sku_ids is None and valid_doc_ids is None:
        return token
    return _clean_chip_label(inner)


def _downgrade_incomplete_chip(
    raw_pending: str,
    *,
    valid_sku_ids: frozenset[str] | None,
    valid_doc_ids: frozenset[str] | None,
) -> str:
    """处理流终态或跨行未闭合的 [[... 前缀：提取可用 Label 或剥离残缺语法，绝不泄漏半截 [[sku:。"""
    if not raw_pending.startswith('[['):
        return raw_pending
    body = raw_pending[2:]
    if '|' in body:
        return _clean_chip_label(body.split('|', 1)[1])
    lower_body = body.strip().lower()
    if _INLINE_CHIP_ATTEMPT_RE.match(body) or (
        lower_body == '' or 'sku:'.startswith(lower_body) or 'cite:'.startswith(lower_body)
    ):
        return ''
    if valid_sku_ids is None and valid_doc_ids is None:
        return raw_pending
    return _clean_chip_label(body)


def sanitize_inline_chips(
    text: str,
    *,
    valid_sku_ids: Iterable[str] | None = None,
    valid_doc_ids: Iterable[str] | None = None,
    allow_citation_cards: bool = True,
) -> str:
    """对完整 Markdown 文本执行内联芯片白名单复核与残缺语法降级。"""
    if not text or '[[' not in text:
        return text
    sku_set = frozenset(s.strip() for s in valid_sku_ids if isinstance(s, str) and s.strip()) if valid_sku_ids is not None else None
    doc_set = frozenset(d.strip() for d in valid_doc_ids if isinstance(d, str) and d.strip()) if valid_doc_ids is not None else None
    cleaned_lines: list[str] = []
    for line in text.split('\n'):
        resolved = _INLINE_CHIP_TOKEN_RE.sub(
            lambda m: _resolve_inline_chip(
                m.group(0),
                valid_sku_ids=sku_set,
                valid_doc_ids=doc_set,
                allow_citation_cards=allow_citation_cards,
            ),
            line,
        )
        resolved = _INLINE_CHIP_UNCLOSED_RE.sub(
            lambda m: _downgrade_incomplete_chip(
                m.group(0),
                valid_sku_ids=sku_set,
                valid_doc_ids=doc_set,
            ),
            resolved,
        )
        cleaned_lines.append(resolved)
    return '\n'.join(cleaned_lines)


def sanitize_ui_draft_props(component: str, raw: Any) -> dict[str, Any]:
    """清洗模型输出的 UI 草稿字典：剔除交易事实键并做容量裁剪。"""
    if not isinstance(raw, dict):
        return {}
    cleaned: dict[str, Any] = {}
    for k, v in raw.items():
        if not isinstance(k, str) or not k or k in _FORBIDDEN_DRAFT_KEYS:
            continue
        if k == 'title' and isinstance(v, str):
            cleaned['title'] = v.strip()[:60]
        elif k == 'view' and isinstance(v, str) and v.strip().lower() in ('cards', 'compare'):
            cleaned['view'] = v.strip().lower()
        elif k == 'skuIds' and isinstance(v, list):
            cleaned['skuIds'] = [s.strip() for s in v if isinstance(s, str) and s.strip() and len(s.strip()) <= 64][:6]
        elif k == 'documentIds' and isinstance(v, list):
            cleaned['documentIds'] = [s.strip() for s in v if isinstance(s, str) and s.strip() and len(s.strip()) <= 64][:10]
        elif k == 'dimensions' and isinstance(v, list):
            cleaned['dimensions'] = [s.strip()[:24] for s in v if isinstance(s, str) and s.strip()][:5]
        elif k == 'reasonBySku' and isinstance(v, dict):
            reasons: dict[str, str] = {}
            for rk, rv in v.items():
                if isinstance(rk, str) and rk.strip() and len(rk.strip()) <= 64 and isinstance(rv, str) and rv.strip():
                    reasons[rk.strip()] = rv.strip()[:120]
            if reasons:
                cleaned['reasonBySku'] = reasons
        elif k == 'badgeBySku' and component in ('proposal_cards', 'compare_matrix') and isinstance(v, dict):
            badges: dict[str, str] = {}
            for bk, bv in v.items():
                if isinstance(bk, str) and bk.strip() and len(bk.strip()) <= 64:
                    clean_badge = _clean_badge_text(bv)
                    if clean_badge:
                        badges[bk.strip()] = clean_badge
                        if len(badges) >= 6:
                            break
            if badges:
                cleaned['badgeBySku'] = badges
        elif k == 'winnerSkuId' and component == 'compare_matrix' and isinstance(v, str):
            winner = v.strip()
            if winner and len(winner) <= 64:
                cleaned['winnerSkuId'] = winner
        elif k == 'groups' and component == 'clarify_selector' and isinstance(v, list):
            groups: list[dict[str, Any]] = []
            for entry in v[:4]:
                if not isinstance(entry, dict):
                    continue
                label = str(entry.get('label', '')).strip()[:20]
                raw_opts = entry.get('options')
                if not label or not isinstance(raw_opts, list):
                    continue
                opts: list[dict[str, str]] = []
                for opt in raw_opts[:6]:
                    if isinstance(opt, str) and opt.strip():
                        val = opt.strip()[:36]
                        opts.append({'label': val[:24], 'value': val})
                    elif isinstance(opt, dict):
                        ol = str(opt.get('label', '')).strip()[:24]
                        ov = str(opt.get('value', ol)).strip()[:48]
                        if ol and ov:
                            opts.append({'label': ol, 'value': ov})
                if opts:
                    groups.append({
                        'key': str(entry.get('key', f'group-{len(groups)}')).strip()[:32] or f'group-{len(groups)}',
                        'label': label,
                        'options': opts,
                    })
            if groups:
                cleaned['groups'] = groups
    return cleaned


def build_clarify_groups(question: str = '') -> list[dict[str, Any]]:
    """根据提问语境确定性生成非空中文校园导购偏好选项组，杜绝 clarify_selector.groups 为空。"""
    q = (question or '').strip()
    if _GIFT_CLARIFY_RE.search(q):
        raw_groups = [
            ('category', '礼物方向', ['零食礼盒', '文具实用', '数码小物件', '日用好物']),
            ('budget', '预算范围', ['20元以内', '20-50元', '50-100元']),
        ]
    elif _FOOD_CLARIFY_RE.search(q):
        raw_groups = [
            ('taste', '口味偏好', ['偏咸口', '无糖清爽', '微甜解馋', '饱腹抗饿']),
            ('budget', '预算范围', ['15元以内', '15-30元', '30-50元']),
        ]
    elif _DORM_CLARIFY_RE.search(q):
        raw_groups = [
            ('category', '品类方向', ['宿舍日用', '学习文具', '数码配件', '零食饮料']),
            ('budget', '预算范围', ['20元以内', '20-50元', '50-100元']),
        ]
    else:
        raw_groups = [
            ('budget', '预算范围', ['15元以内', '15-30元', '30-50元']),
            ('category', '品类方向', ['零食饮料', '水果早餐', '文具日用', '数码配件']),
        ]
    return [
        {
            'key': key,
            'label': label,
            'options': [{'label': opt, 'value': opt} for opt in options],
        }
        for key, label, options in raw_groups
    ]


def _parse_ui_json_body(raw_body: str) -> dict[str, Any] | None:
    """容错解析 UI 块 JSON 正文：剥离可选 ```json 围栏并容忍对象/数组尾随逗号。"""
    text = (raw_body or '').strip()
    if not text:
        return {}
    if text.startswith('```'):
        text = _CODE_FENCE_OPEN_RE.sub('', text, count=1)
        text = _CODE_FENCE_CLOSE_RE.sub('', text, count=1).strip()
        if not text:
            return {}
    try:
        decoded = json.loads(text)
    except Exception:
        cleaned = _TRAILING_COMMA_RE.sub(r'\1', text)
        try:
            decoded = json.loads(cleaned)
        except Exception:
            return None
    return decoded if isinstance(decoded, dict) else None


def _is_potential_header_prefix(raw_prefix: str) -> bool:
    """判断当前行前导片段是否仍可能构成 :::ui[...] 或白名单裸 :::component 指令头。"""
    stripped = raw_prefix.lstrip(' \t')
    if not stripped:
        return True
    if len(stripped) < 3:
        return ':::'.startswith(stripped)
    if not stripped.startswith(':::'):
        return False
    after = stripped[3:]
    if not after:
        return True
    if 'ui['.startswith(after) or after.startswith('ui['):
        return True
    for comp in _KNOWN_BARE_UI_COMPONENTS:
        if comp.startswith(after):
            return True
        if after.startswith(comp) and (len(after) == len(comp) or after[len(comp)] in (' ', '\t', '{')):
            return True
    return False


def _is_known_directive_prefix(raw_line: str) -> bool:
    stripped = raw_line.lstrip(' \t')
    if stripped.startswith(_OPEN_PREFIX):
        return True
    for comp in _KNOWN_BARE_UI_COMPONENTS:
        prefix = ':::' + comp
        if stripped == prefix or (stripped.startswith(prefix) and stripped[len(prefix)] in (' ', '\t', '{', '[')):
            return True
    return False


def _match_single_line_directive(line: str) -> tuple[str, str] | None:
    m = _SINGLE_LINE_UI_RE.match(line)
    if m:
        return m.group(1), m.group(2)
    m = _SINGLE_LINE_BARE_RE.match(line)
    if m and m.group(1) in _KNOWN_BARE_UI_COMPONENTS:
        return m.group(1), m.group(2)
    return None


def _match_multiline_header(line: str) -> str | None:
    m = _HEADER_RE.match(line)
    if m:
        return m.group(1)
    m = _BARE_HEADER_RE.match(line)
    if m and m.group(1) in _KNOWN_BARE_UI_COMPONENTS:
        return m.group(1)
    return None


class GenUiBlockStreamParser:
    """跨分片增量的单流 fenced UI 指令解析器，保证零裸 JSON 泄漏。"""

    def __init__(
        self,
        *,
        max_ui_blocks: int = MAX_UI_BLOCKS,
        max_ui_bytes: int = MAX_UI_BLOCK_BYTES,
        question: str = '',
        allow_citation_cards: bool = True,
        allow_product_cards: bool = True,
        valid_sku_ids: Iterable[str] | None = None,
        valid_doc_ids: Iterable[str] | None = None,
    ) -> None:
        self._max_ui_blocks = max_ui_blocks
        self._max_ui_bytes = max_ui_bytes
        self._question = question or ''
        self._allow_citation_cards = bool(allow_citation_cards)
        self._allow_product_cards = bool(allow_product_cards)
        self._valid_sku_ids: frozenset[str] | None = (
            frozenset(s.strip() for s in valid_sku_ids if isinstance(s, str) and s.strip())
            if valid_sku_ids is not None
            else None
        )
        self._valid_doc_ids: frozenset[str] | None = (
            frozenset(d.strip() for d in valid_doc_ids if isinstance(d, str) and d.strip())
            if valid_doc_ids is not None
            else None
        )
        self._state = 'MARKDOWN'  # MARKDOWN | MAYBE_HEADER | UI_BODY | UI_SKIP
        self._at_line_start = True
        self._line_indent = ''
        self._pending_header = ''
        self._pending_chip = ''
        self._ui_line_buf = ''
        self._ui_body_lines: list[str] = []
        self._ui_body_bytes = 0
        self._ui_blocks_emitted = 0

        self._next_index = 0
        self._active_md_id: str | None = None
        self._active_md_index: int = -1
        self._active_md_buf: list[str] = []
        self._active_ui_id: str | None = None
        self._active_ui_index: int = -1
        self._active_ui_component: str | None = None

        self.blocks: list[dict[str, Any]] = []
        self._plain_segments: list[str] = []
        self._collected_badges: dict[str, str] = {}
        self.dropped_block_count: int = 0
        self.parse_errors: list[str] = []
        self._ui_skip_malformed_header: bool = False
        self._ui_skip_bytes: int = 0

    def _component_allowed(self, comp: str) -> bool:
        if comp not in ALLOWED_UI_COMPONENTS:
            return False
        if comp == 'citation_cards' and not self._allow_citation_cards:
            return False
        if comp in _PRODUCT_UI_COMPONENTS and not self._allow_product_cards:
            return False
        return self._ui_blocks_emitted < self._max_ui_blocks

    def _finalize_props(self, comp: str, raw_decoded: dict[str, Any]) -> dict[str, Any]:
        props = sanitize_ui_draft_props(comp, raw_decoded)
        if comp in _PRODUCT_UI_COMPONENTS and self._valid_sku_ids is not None:
            if isinstance(props.get('skuIds'), list):
                props['skuIds'] = [sid for sid in props['skuIds'] if sid in self._valid_sku_ids]
            if isinstance(props.get('reasonBySku'), dict):
                filtered_reasons = {k: v for k, v in props['reasonBySku'].items() if k in self._valid_sku_ids}
                if filtered_reasons:
                    props['reasonBySku'] = filtered_reasons
                else:
                    props.pop('reasonBySku', None)
            if isinstance(props.get('badgeBySku'), dict):
                filtered_badges = {k: v for k, v in props['badgeBySku'].items() if k in self._valid_sku_ids}
                if filtered_badges:
                    props['badgeBySku'] = filtered_badges
                else:
                    props.pop('badgeBySku', None)
            if isinstance(props.get('winnerSkuId'), str) and props['winnerSkuId'] not in self._valid_sku_ids:
                props.pop('winnerSkuId', None)
        if comp in ('compare_matrix', 'proposal_cards'):
            cur_badges = dict(props.get('badgeBySku') or {})
            for bk, bv in cur_badges.items():
                self._collected_badges.setdefault(bk, bv)
            sku_list = [sid for sid in (props.get('skuIds') or []) if isinstance(sid, str)]
            if comp == 'proposal_cards' and not cur_badges and self._collected_badges and sku_list:
                filled = {sid: self._collected_badges[sid] for sid in sku_list if sid in self._collected_badges}
                if filled:
                    props['badgeBySku'] = filled
            elif comp == 'compare_matrix' and not cur_badges and self._collected_badges and sku_list:
                filled = {sid: self._collected_badges[sid] for sid in sku_list if sid in self._collected_badges}
                if filled:
                    props['badgeBySku'] = filled
        if comp == 'citation_cards' and self._valid_doc_ids is not None and isinstance(props.get('documentIds'), list):
            props['documentIds'] = [did for did in props['documentIds'] if did in self._valid_doc_ids]
        if comp == 'clarify_selector' and not props.get('groups'):
            props['groups'] = build_clarify_groups(self._question)
            if not props.get('title'):
                props['title'] = '先选一下你的偏好'
        return props

    @property
    def plain_text(self) -> str:
        joined = '\n\n'.join(seg.strip() for seg in self._plain_segments if seg and seg.strip())
        return joined.strip()

    @property
    def ui_block_count(self) -> int:
        return self._ui_blocks_emitted

    def feed(self, chunk: str) -> list[StreamBlockEvent]:
        if not chunk:
            return []
        events: list[StreamBlockEvent] = []
        md_acc: list[str] = []

        def _flush_md_acc() -> None:
            if not md_acc:
                return
            piece = ''.join(md_acc)
            md_acc.clear()
            if not piece:
                return
            if self._active_md_id is None:
                # 跳过块开头的纯空白换行，避免产生空 markdown 气泡
                if not piece.strip():
                    return
                idx = self._next_index
                self._next_index += 1
                self._active_md_id = f'blk-md-{idx}'
                self._active_md_index = idx
                self._active_md_buf = []
                events.append(StreamBlockEvent(
                    event_type='block_start',
                    block_id=self._active_md_id,
                    index=idx,
                    kind='markdown',
                    status='streaming',
                ))
            self._active_md_buf.append(piece)
            events.append(StreamBlockEvent(
                event_type='block_delta',
                block_id=self._active_md_id,
                index=self._active_md_index,
                kind='markdown',
                status='streaming',
                text=piece,
            ))

        def _close_md_block() -> None:
            _flush_md_acc()
            if self._active_md_id is None:
                return
            text = ''.join(self._active_md_buf).strip()
            block_id = self._active_md_id
            idx = self._active_md_index
            self._active_md_id = None
            self._active_md_index = -1
            self._active_md_buf = []
            if text:
                self._plain_segments.append(text)
                self.blocks.append({
                    'id': block_id,
                    'kind': 'markdown',
                    'text': text,
                    'status': 'done',
                })
                events.append(StreamBlockEvent(
                    event_type='block_end',
                    block_id=block_id,
                    index=idx,
                    kind='markdown',
                    status='done',
                ))
            else:
                events.append(StreamBlockEvent(
                    event_type='block_end',
                    block_id=block_id,
                    index=idx,
                    kind='markdown',
                    status='dropped',
                ))

        def _record_rejected_component(comp: str) -> None:
            self.dropped_block_count += 1
            if comp not in ALLOWED_UI_COMPONENTS:
                self.parse_errors.append(f'FORBIDDEN_COMPONENT:{comp}')
            elif self._ui_blocks_emitted >= self._max_ui_blocks:
                self.parse_errors.append(f'QUOTA_EXCEEDED:{comp}')
            else:
                self.parse_errors.append(f'DISALLOWED_COMPONENT:{comp}')

        def _emit_single_line_ui(comp: str, raw_body: str) -> None:
            if not self._component_allowed(comp):
                _record_rejected_component(comp)
                return
            _close_md_block()
            idx = self._next_index
            self._next_index += 1
            self._ui_blocks_emitted += 1
            block_id = f'blk-ui-{idx}'
            events.append(StreamBlockEvent(
                event_type='block_start',
                block_id=block_id,
                index=idx,
                kind='ui',
                component=comp,
                status='skeleton',
            ))
            decoded = _parse_ui_json_body(raw_body) if len(raw_body.encode('utf-8', errors='replace')) <= self._max_ui_bytes else None
            if decoded is not None:
                props = self._finalize_props(comp, decoded)
                self.blocks.append({
                    'id': block_id,
                    'kind': 'ui',
                    'component': comp,
                    'status': 'hydrated',
                    'props': props,
                })
                events.append(StreamBlockEvent(
                    event_type='ui_block',
                    block_id=block_id,
                    index=idx,
                    kind='ui',
                    component=comp,
                    status='hydrated',
                    props=props,
                ))
                events.append(StreamBlockEvent(
                    event_type='block_end',
                    block_id=block_id,
                    index=idx,
                    kind='ui',
                    component=comp,
                    status='done',
                ))
            else:
                self.dropped_block_count += 1
                self.parse_errors.append(f'INVALID_JSON:{comp}')
                events.append(StreamBlockEvent(
                    event_type='block_end',
                    block_id=block_id,
                    index=idx,
                    kind='ui',
                    component=comp,
                    status='dropped',
                ))

        def _handle_ui_line(line: str) -> None:
            if _CLOSE_RE.match(line):
                if self._state == 'UI_BODY' and self._active_ui_id is not None and self._active_ui_component is not None:
                    raw_body = '\n'.join(self._ui_body_lines).strip()
                    block_id = self._active_ui_id
                    idx = self._active_ui_index
                    comp = self._active_ui_component
                    self._reset_ui_state()
                    if comp == 'omega_ui':
                        clean_src, omega_errs = sanitize_omega_source(
                            raw_body,
                            allow_citations=self._allow_citation_cards,
                            max_bytes=MAX_OMEGA_SOURCE_BYTES,
                        )
                        if clean_src is not None:
                            props = {
                                'protocolVersion': OMEGA_PROTOCOL_VERSION,
                                'openuiSource': clean_src,
                                'streaming': False,
                            }
                            self.blocks.append({
                                'id': block_id,
                                'kind': 'ui',
                                'component': comp,
                                'status': 'hydrated',
                                'props': props,
                            })
                            events.append(StreamBlockEvent(
                                event_type='ui_block',
                                block_id=block_id,
                                index=idx,
                                kind='ui',
                                component=comp,
                                status='hydrated',
                                props=props,
                            ))
                            events.append(StreamBlockEvent(
                                event_type='block_end',
                                block_id=block_id,
                                index=idx,
                                kind='ui',
                                component=comp,
                                status='done',
                            ))
                        else:
                            self.dropped_block_count += 1
                            self.parse_errors.append(f'INVALID_OMEGA_UI:{",".join(omega_errs[:3])}')
                            events.append(StreamBlockEvent(
                                event_type='block_end',
                                block_id=block_id,
                                index=idx,
                                kind='ui',
                                component=comp,
                                status='dropped',
                            ))
                    else:
                        decoded = _parse_ui_json_body(raw_body)
                        if decoded is not None:
                            props = self._finalize_props(comp, decoded)
                            self.blocks.append({
                                'id': block_id,
                                'kind': 'ui',
                                'component': comp,
                                'status': 'hydrated',
                                'props': props,
                            })
                            events.append(StreamBlockEvent(
                                event_type='ui_block',
                                block_id=block_id,
                                index=idx,
                                kind='ui',
                                component=comp,
                                status='hydrated',
                                props=props,
                            ))
                            events.append(StreamBlockEvent(
                                event_type='block_end',
                                block_id=block_id,
                                index=idx,
                                kind='ui',
                                component=comp,
                                status='done',
                            ))
                        else:
                            self.dropped_block_count += 1
                            self.parse_errors.append(f'INVALID_JSON:{comp}')
                            events.append(StreamBlockEvent(
                                event_type='block_end',
                                block_id=block_id,
                                index=idx,
                                kind='ui',
                                component=comp,
                                status='dropped',
                            ))
                else:
                    self._reset_ui_state()
                self._ui_skip_malformed_header = False
                self._ui_skip_bytes = 0
                self._state = 'MARKDOWN'
                self._at_line_start = True
                return

            if self._state == 'UI_SKIP':
                if self._ui_skip_malformed_header:
                    stripped = line.strip()
                    # 畸形指令头未闭合时，仅当后续行明确不是 JSON/键值/敏感协议载荷时才恢复正文，绝不泄漏非法 JSON 或敏感字段
                    looks_like_payload = bool(
                        stripped
                        and (
                            stripped.startswith(('{', '[', '"', '}', ']', ',', ':'))
                            or _is_known_directive_prefix(stripped)
                            or re.match(r'^(?:true|false|null|-?\d+(?:\.\d+)?)\s*,?$', stripped, re.IGNORECASE)
                            or re.match(r'^[A-Za-z_][A-Za-z0-9_.-]{0,40}\s*:', stripped)
                            or re.search(
                                r'(?:"?(?:skuId|priceCent|available|merchantId|proposalId|commitReady|apiKey|authorization|systemPrompt)"?\s*:|\{\s*"[A-Za-z_])',
                                stripped,
                                re.IGNORECASE,
                            )
                        )
                    )
                    if not stripped or not looks_like_payload:
                        self._ui_skip_malformed_header = False
                        self._ui_skip_bytes = 0
                        self._state = 'MARKDOWN'
                        self._at_line_start = True
                        if stripped:
                            md_acc.append(line + '\n')
                        return
                self._ui_skip_bytes += len(line.encode('utf-8', errors='replace')) + 1
                if self._ui_skip_bytes > self._max_ui_bytes * 2:
                    self._ui_skip_malformed_header = False
                    self._ui_skip_bytes = 0
                    self._state = 'MARKDOWN'
                    self._at_line_start = True
                return

            line_bytes = len(line.encode('utf-8', errors='replace')) + 1
            self._ui_body_bytes += line_bytes
            effective_byte_cap = MAX_OMEGA_SOURCE_BYTES if self._active_ui_component == 'omega_ui' else self._max_ui_bytes
            if self._ui_body_bytes > effective_byte_cap:
                block_id = self._active_ui_id
                idx = self._active_ui_index
                comp = self._active_ui_component
                self._reset_ui_state()
                self._state = 'UI_SKIP'
                self._ui_skip_malformed_header = False
                self._ui_skip_bytes = 0
                self.dropped_block_count += 1
                self.parse_errors.append(f'BLOCK_BYTES_EXCEEDED:{comp}')
                if block_id is not None:
                    events.append(StreamBlockEvent(
                        event_type='block_end',
                        block_id=block_id,
                        index=idx,
                        kind='ui',
                        component=comp,
                        status='dropped',
                    ))
                return
            self._ui_body_lines.append(line)
            # GenUI Ω 渐进式流式增量更新：每收到一条合法 OpenUI 语句行即推送局部可渲染快照（streaming=True）
            if self._active_ui_component == 'omega_ui' and self._active_ui_id is not None:
                partial_src, _ = sanitize_omega_source(
                    '\n'.join(self._ui_body_lines),
                    allow_citations=self._allow_citation_cards,
                    max_bytes=MAX_OMEGA_SOURCE_BYTES,
                )
                if partial_src is not None:
                    events.append(StreamBlockEvent(
                        event_type='ui_block',
                        block_id=self._active_ui_id,
                        index=self._active_ui_index,
                        kind='ui',
                        component='omega_ui',
                        status='streaming',
                        props={
                            'protocolVersion': OMEGA_PROTOCOL_VERSION,
                            'openuiSource': partial_src,
                            'streaming': True,
                        },
                    ))

        for ch in chunk:
            if ch == '\r':
                continue
            if self._state == 'MARKDOWN':
                if self._pending_chip:
                    if self._pending_chip == '[':
                        if ch == '[':
                            self._pending_chip = '[['
                        elif ch == '\n':
                            md_acc.append('[\n')
                            self._pending_chip = ''
                            self._at_line_start = True
                        else:
                            md_acc.append('[' + ch)
                            self._pending_chip = ''
                            self._at_line_start = False
                        continue
                    if ch == '\n':
                        resolved_tail = _downgrade_incomplete_chip(
                            self._pending_chip,
                            valid_sku_ids=self._valid_sku_ids,
                            valid_doc_ids=self._valid_doc_ids,
                        )
                        if resolved_tail:
                            md_acc.append(resolved_tail)
                        md_acc.append('\n')
                        self._pending_chip = ''
                        self._at_line_start = True
                        continue
                    if self._pending_chip == '[[' and ch == '[':
                        md_acc.append('[')
                        continue
                    self._pending_chip += ch
                    if self._pending_chip.endswith(']]'):
                        resolved_chip = _resolve_inline_chip(
                            self._pending_chip,
                            valid_sku_ids=self._valid_sku_ids,
                            valid_doc_ids=self._valid_doc_ids,
                            allow_citation_cards=self._allow_citation_cards,
                        )
                        if resolved_chip:
                            md_acc.append(resolved_chip)
                        self._pending_chip = ''
                    elif len(self._pending_chip) >= MAX_INLINE_CHIP_CHARS:
                        resolved_tail = _downgrade_incomplete_chip(
                            self._pending_chip,
                            valid_sku_ids=self._valid_sku_ids,
                            valid_doc_ids=self._valid_doc_ids,
                        )
                        if resolved_tail:
                            md_acc.append(resolved_tail)
                        self._pending_chip = ''
                    self._at_line_start = False
                    continue

                if self._at_line_start and ch in (' ', '\t'):
                    self._line_indent += ch
                elif self._at_line_start and ch == ':':
                    _flush_md_acc()
                    self._state = 'MAYBE_HEADER'
                    self._pending_header = self._line_indent + ':'
                    self._line_indent = ''
                    self._at_line_start = False
                elif ch == '[':
                    if self._line_indent:
                        md_acc.append(self._line_indent)
                        self._line_indent = ''
                    self._pending_chip = '['
                    self._at_line_start = False
                else:
                    if self._line_indent:
                        md_acc.append(self._line_indent)
                        self._line_indent = ''
                    md_acc.append(ch)
                    self._at_line_start = (ch == '\n')
            elif self._state == 'MAYBE_HEADER':
                if ch == '\n':
                    header = self._pending_header
                    self._pending_header = ''
                    single_match = _match_single_line_directive(header)
                    if single_match is not None:
                        _emit_single_line_ui(single_match[0], single_match[1])
                        self._state = 'MARKDOWN'
                        self._at_line_start = True
                        continue
                    comp = _match_multiline_header(header)
                    if comp is not None:
                        if self._component_allowed(comp):
                            _close_md_block()
                            idx = self._next_index
                            self._next_index += 1
                            self._ui_blocks_emitted += 1
                            self._active_ui_id = f'blk-ui-{idx}'
                            self._active_ui_index = idx
                            self._active_ui_component = comp
                            self._ui_body_lines = []
                            self._ui_body_bytes = 0
                            self._ui_line_buf = ''
                            self._state = 'UI_BODY'
                            events.append(StreamBlockEvent(
                                event_type='block_start',
                                block_id=self._active_ui_id,
                                index=idx,
                                kind='ui',
                                component=comp,
                                status='skeleton',
                            ))
                        else:
                            # 未知或禁止组件（如 order_status）、空证据 citation_cards 或超出单回合配额：静默吞掉整段并计入解析失败统计
                            self._reset_ui_state()
                            self._state = 'UI_SKIP'
                            self._ui_skip_malformed_header = False
                            self._ui_skip_bytes = 0
                            _record_rejected_component(comp)
                    elif _is_known_directive_prefix(header):
                        # 畸形指令头：记录解析错误并仅在后续行确为 JSON 体时吞噬，遇空行或自然语言立即恢复，避免吞噬整篇回答
                        self._reset_ui_state()
                        self._state = 'UI_SKIP'
                        self._ui_skip_malformed_header = True
                        self._ui_skip_bytes = 0
                        self.dropped_block_count += 1
                        self.parse_errors.append('MALFORMED_DIRECTIVE_HEADER')
                    else:
                        md_acc.append(header + '\n')
                        self._state = 'MARKDOWN'
                        self._at_line_start = True
                else:
                    self._pending_header += ch
                    cur = self._pending_header
                    if not _is_potential_header_prefix(cur):
                        md_acc.append(cur)
                        self._pending_header = ''
                        self._state = 'MARKDOWN'
                        self._at_line_start = False
                    elif len(cur) > self._max_ui_bytes + MAX_HEADER_CHARS:
                        if _is_known_directive_prefix(cur):
                            self._pending_header = ''
                            self._reset_ui_state()
                            self._state = 'UI_SKIP'
                            self._ui_skip_malformed_header = True
                            self._ui_skip_bytes = 0
                            self.dropped_block_count += 1
                            self.parse_errors.append('HEADER_BYTES_EXCEEDED')
                        else:
                            md_acc.append(cur)
                            self._pending_header = ''
                            self._state = 'MARKDOWN'
                            self._at_line_start = False
            elif self._state in ('UI_BODY', 'UI_SKIP'):
                if ch == '\n':
                    line = self._ui_line_buf
                    self._ui_line_buf = ''
                    _handle_ui_line(line)
                else:
                    if len(self._ui_line_buf) <= self._max_ui_bytes:
                        self._ui_line_buf += ch

        _flush_md_acc()
        return events

    def finalize(self) -> list[StreamBlockEvent]:
        events: list[StreamBlockEvent] = []
        if self._line_indent:
            self._line_indent = ''
        if self._state == 'MAYBE_HEADER' and self._pending_header:
            pending = self._pending_header
            self._pending_header = ''
            if _match_single_line_directive(pending) is not None:
                self._state = 'MAYBE_HEADER'
                self._pending_header = pending
                events.extend(self.feed('\n'))
            elif not _is_potential_header_prefix(pending) and not _is_known_directive_prefix(pending):
                self._state = 'MARKDOWN'
                events.extend(self.feed(pending))
            else:
                self._state = 'MARKDOWN'

        if self._state == 'UI_BODY':
            # 若最后一行正好是闭合 :::（无末尾换行），允许正常收口
            if self._ui_line_buf and _CLOSE_RE.match(self._ui_line_buf):
                self._ui_line_buf = ''
                events.extend(self.feed(':::\n'))
            else:
                block_id = self._active_ui_id
                idx = self._active_ui_index
                comp = self._active_ui_component
                self._reset_ui_state()
                self._state = 'MARKDOWN'
                self.dropped_block_count += 1
                self.parse_errors.append(f'UNCLOSED_DIRECTIVE:{comp}')
                if block_id is not None:
                    events.append(StreamBlockEvent(
                        event_type='block_end',
                        block_id=block_id,
                        index=idx,
                        kind='ui',
                        component=comp,
                        status='dropped',
                    ))
        elif self._state == 'UI_SKIP':
            self._reset_ui_state()
            self._state = 'MARKDOWN'

        if self._pending_chip:
            rem = self._pending_chip
            self._pending_chip = ''
            text_tail = '[' if rem == '[' else _downgrade_incomplete_chip(
                rem,
                valid_sku_ids=self._valid_sku_ids,
                valid_doc_ids=self._valid_doc_ids,
            )
            if text_tail:
                if self._active_md_id is None and text_tail.strip():
                    idx = self._next_index
                    self._next_index += 1
                    self._active_md_id = f'blk-md-{idx}'
                    self._active_md_index = idx
                    self._active_md_buf = []
                    events.append(StreamBlockEvent(
                        event_type='block_start',
                        block_id=self._active_md_id,
                        index=idx,
                        kind='markdown',
                        status='streaming',
                    ))
                if self._active_md_id is not None:
                    self._active_md_buf.append(text_tail)
                    events.append(StreamBlockEvent(
                        event_type='block_delta',
                        block_id=self._active_md_id,
                        index=self._active_md_index,
                        kind='markdown',
                        status='streaming',
                        text=text_tail,
                    ))

        if self._active_md_id is not None:
            text = ''.join(self._active_md_buf).strip()
            block_id = self._active_md_id
            idx = self._active_md_index
            self._active_md_id = None
            self._active_md_index = -1
            self._active_md_buf = []
            if text:
                self._plain_segments.append(text)
                self.blocks.append({
                    'id': block_id,
                    'kind': 'markdown',
                    'text': text,
                    'status': 'done',
                })
                events.append(StreamBlockEvent(
                    event_type='block_end',
                    block_id=block_id,
                    index=idx,
                    kind='markdown',
                    status='done',
                ))
            else:
                events.append(StreamBlockEvent(
                    event_type='block_end',
                    block_id=block_id,
                    index=idx,
                    kind='markdown',
                    status='dropped',
                ))
        return events

    def _reset_ui_state(self) -> None:
        self._active_ui_id = None
        self._active_ui_index = -1
        self._active_ui_component = None
        self._ui_body_lines = []
        self._ui_body_bytes = 0
        self._ui_line_buf = ''


def build_deterministic_blocks(
    answer_text: str,
    recommendations: list[dict[str, Any]],
    *,
    budget_cent: int | None = None,
    citations: list[dict[str, Any]] | None = None,
    question: str = '',
    clarify_hint: bool = False,
    notice_title: str = '',
    notice_tone: str = 'info',
    conflict_constraints: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """无 LLM / 本地检索 / 回退重置 / 规则快路径时确定性组装穿插块草稿，供 Java 权威水合。"""
    blocks: list[dict[str, Any]] = []
    idx = 0
    clean_text = (answer_text or '').strip()
    if clean_text:
        blocks.append({
            'id': f'blk-md-{idx}',
            'kind': 'markdown',
            'text': clean_text,
            'status': 'done',
        })
        idx += 1

    sku_ids = [r['skuId'] for r in (recommendations or []) if isinstance(r, dict) and isinstance(r.get('skuId'), str) and r['skuId']]
    reason_by_sku = {
        r['skuId']: str(r.get('reason', '')).strip()[:120]
        for r in (recommendations or [])
        if isinstance(r, dict) and isinstance(r.get('skuId'), str) and r.get('reason')
    }

    # 规则快路径 / 冲突提示 / 安全拒绝场景：在 Omega 启用且显式提供 notice_title 时输出受控 omega_ui，确保体验与商城一致
    if not sku_ids and is_omega_enabled() and notice_title:
        lines: list[str] = []
        children: list[str] = []
        safe_tone = notice_tone if notice_tone in ('info', 'warning', 'error', 'success') else 'info'
        lines.append(f'notice = Notice({json.dumps(safe_tone)}, {json.dumps(notice_title, ensure_ascii=False)}, {json.dumps(clean_text[:180], ensure_ascii=False)})')
        children.append('notice')
        if conflict_constraints:
            lines.append(f'cons = ConstraintSummary("约束核验结果", {json.dumps(conflict_constraints[:6], ensure_ascii=False)})')
            children.append('cons')
        if clarify_hint:
            groups = build_clarify_groups(question)
            lines.append(f'clarify = ClarifySelector("下一步可选调整", {json.dumps(groups, ensure_ascii=False)})')
            children.append('clarify')
        source = '\n'.join([f'root = Stack([{", ".join(children)}], "md")', *lines])
        blocks.append({
            'id': f'blk-ui-{idx}',
            'kind': 'ui',
            'component': 'omega_ui',
            'status': 'hydrated',
            'props': {'protocolVersion': 'genui-omega-v1', 'openuiSource': source, 'streaming': False},
        })
        idx += 1
        return blocks

    if sku_ids and budget_cent is not None and budget_cent > 0:
        blocks.append({
            'id': f'blk-ui-{idx}',
            'kind': 'ui',
            'component': 'budget_meter',
            'status': 'hydrated',
            'props': {'title': '实时预算核验', 'skuIds': sku_ids},
        })
        idx += 1

    if len(sku_ids) >= 2 and _COMPARE_INTENT_RE.search(question or ''):
        blocks.append({
            'id': f'blk-ui-{idx}',
            'kind': 'ui',
            'component': 'compare_matrix',
            'status': 'hydrated',
            'props': {
                'title': '校内现货横向对比',
                'dimensions': ['实时单价', '规格', '实时库存', '自提门店'],
                'skuIds': sku_ids,
                'reasonBySku': reason_by_sku,
                'winnerSkuId': sku_ids[0],
            },
        })
        idx += 1

    if sku_ids:
        blocks.append({
            'id': f'blk-ui-{idx}',
            'kind': 'ui',
            'component': 'proposal_cards',
            'status': 'hydrated',
            'props': {
                'title': '已核验校内现货方案',
                'skuIds': sku_ids,
                'reasonBySku': reason_by_sku,
            },
        })
        idx += 1
    elif clarify_hint:
        blocks.append({
            'id': f'blk-ui-{idx}',
            'kind': 'ui',
            'component': 'clarify_selector',
            'status': 'hydrated',
            'props': {
                'title': '补充预算与偏好，立即核验校内现货',
                'groups': build_clarify_groups(question),
            },
        })
        idx += 1

    doc_ids = [c['documentId'] for c in (citations or []) if isinstance(c, dict) and isinstance(c.get('documentId'), str) and c['documentId']]
    if doc_ids:
        blocks.append({
            'id': f'blk-ui-{idx}',
            'kind': 'ui',
            'component': 'citation_cards',
            'status': 'hydrated',
            'props': {'title': '已核验门店规则说明', 'documentIds': doc_ids},
        })
    return blocks
