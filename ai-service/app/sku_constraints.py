"""从用户原文与服务端SKU规格核实明确要求；不读取评测标签或信任模型改写。"""
from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass, field


def normalize(text):
    return re.sub(r'\s+', '', unicodedata.normalize('NFKC', text).casefold())


def values(spec):
    # 兼容单值和“颜色:黑色;包装:标准装”；描述/标题不是SKU规格证据。
    return {part.rsplit(':', 1)[-1] for part in re.split(r'[,，;；/|、]', normalize(spec)) if part}

def offer_values(offer):
    actual = values(offer.get('specKey', ''))
    for key, value in (offer.get('attributes') or {}).items():
        if value:
            actual.add(normalize(str(value)))
            actual.add(normalize(str(key) + ':' + str(value)))
    return actual


def dimension(value, axes):
    if value in axes: return axes[value]
    if value.endswith('装'): return 'pack'
    if value.endswith('色'): return 'color'
    if value.endswith('杯'): return 'cup'
    if value.endswith(('号', '型')): return 'size'
    for units, axis in ((r'(?:ml|l)', 'volume'), (r'(?:kg|g)', 'mass'), (r'(?:cm|mm)', 'length'), (r'码', 'size')):
        if re.fullmatch(r'\d+(?:\.\d+)?' + units, value): return axis
    if value.endswith('糖'): return 'sweetness'
    if value.endswith('味'): return 'flavor'
    if value in {'xs', 's', 'm', 'l', 'xl', 'xxl'}: return 'size'
    return value


NEGATIVE = r'不要推荐|不想要|不想选|不想买|不需要|不要选|不推荐|不接受|不喜欢|不要|不选|不买|不用|别推荐|别选|别买|排除|不考虑|不含|不是|拒绝|非'
CUES = re.compile(r'(' + NEGATIVE + r'|只要|想要|规格为|规格是|要|选择|选|换成|改成|改为)')
# 商户范围由服务端 merchant 白名单执行，不是SKU属性；不能因否定线索误判为未知规格。
MERCHANT_SCOPE = re.compile(r'(?:商户|商家)')
# 预算上限和主观价格偏好属于价格约束而非SKU规格，不能在“不要超过50元买台灯/不要太贵”中误判为未知规格。
PRICE_CLAUSE = re.compile(r'^(?:(?:超过|高于|大于|多于|贵于)\s*[\d零〇一二两三四五六七八九十百千万点.]+\s*(?:元|块钱|块)?(?:(?:的|买|购买|挑|挑选|找|看|看看|推荐|下单|加购|来).*)?|(?:太|很|过|偏)?(?:贵|便宜|高价|低价)(?:的.*)?)$')
SHOPPING_VERB = re.compile(r'^(?:买|购买|挑|挑选|找|看|看看|推荐|下单|加购|来)+')
QUANTITY_UNIT=r'(?:[大小](?=[包袋盒瓶杯]))?[个件份瓶盒包本支杯袋斤条双把台张根套箱桶罐卷只副对](?!装|(?:整?[盒箱袋瓶筒]|家庭|组合|独立|便携|分享|补充|旅行|科目)装|筒(?:装|[、，。！？,!?的]|$))'
QTY_PREFIX = re.compile(r'^[0-9一二两三四五六七八九十]+' + QUANTITY_UNIT)


@dataclass(frozen=True)
class SpecConstraints:
    required: frozenset = frozenset()
    forbidden: frozenset = frozenset()
    ambiguous: bool = False
    axes: dict = field(default_factory=dict, compare=False)

    @property
    def active(self):
        return bool(self.required or self.forbidden or self.ambiguous)

    def accepts(self, offer):
        actual = offer_values(offer)
        return (not self.ambiguous and self.required <= actual and not self.forbidden & actual
                and all(any(dimension(v, self.axes) == dimension(term, self.axes) for v in actual) for term in self.forbidden))


def extract(question, vocabulary, titles=()):
    text = normalize(question)
    terms = set(vocabulary)
    # 即使当前报价没有该规格，也不能悄悄用其他规格替代。
    terms.update(re.findall(r'(?<![a-z0-9.])\d+(?:\.\d+)?(?:ml|kg|cm|mm|l|g|码)(?![a-z0-9.])', text))
    # 显式属性前缀即使不在候选中也必须约束；数量/商品名称不当作属性。
    for match in re.finditer(r'(?<!需)(?:' + NEGATIVE + r'|只要|想要|规格为|规格是|换成|改成|改为|选择|要|选)([^,，。;；!?？]{1,40})', text):
        cue = CUES.match(match.group()).group()
        explicit_attribute = cue in ('规格为', '规格是')
        explicit_negative = re.fullmatch(NEGATIVE, cue) is not None
        token = re.split(CUES, match.group(1))[0]
        if not explicit_attribute and not explicit_negative:
            token = SHOPPING_VERB.sub('', token)
        original_token = token
        token = QTY_PREFIX.sub('', token)
        starts_attribute = any(token.startswith(v) for v in vocabulary) or re.match(r'^.{1,2}?(?:装|色|码|杯|号|型)|^\d+(?:\.\d+)?(?:ml|kg|cm|mm|l|g)', token)
        if original_token != token and not starts_attribute: continue
        for title in sorted(titles, key=len, reverse=True):
            token = token.split(normalize(title), 1)[0]
        token = token.rstrip('的')
        # 逐个消费组合属性，不能因第一个属性已知就丢掉后续未知维度。
        atoms = '|'.join(re.escape(v) for v in sorted(vocabulary, key=lambda v: (-len(v), v)))
        atom_pattern = (atoms + '|' if atoms else '') + r'\d+(?:\.\d+)?(?:ml|kg|cm|mm|l|g|码)|.{1,12}?(?:装|色|码|杯|号|型)'
        cursor = 0
        for attribute in re.finditer(atom_pattern, token):
            value = re.sub(r'^(?:和|及|与|并且|同时|的|也)+', '', attribute.group())
            if value: terms.add(value)
            cursor = attribute.end()
        remainder = re.sub(r'^(?:和|及|与|并且|同时|的|也)+', '', token[cursor:])
        product_name = any(remainder and remainder in normalize(title) for title in titles)
        is_price = bool(remainder and PRICE_CLAUSE.match(remainder))
        # 否定线索直接复用 NEGATIVE 字典，新增线索不会只在部分调用点生效；普通“我要买/我要宿舍用的...”不得误当规格。
        allow_remainder = explicit_attribute or (
            (explicit_negative or cue in ('只要', '换成', '改成', '改为') or (cue == '要' and cursor > 0))
            and len(remainder) <= 12
        )
        if remainder and not product_name and not is_price and not MERCHANT_SCOPE.search(remainder) and allow_remainder:
            terms.add(remainder)
    if not terms: return SpecConstraints()
    pattern = '|'.join(re.escape(v) for v in sorted(terms, key=lambda v: (-len(v), v)))
    required, forbidden = set(), set()
    ambiguous = bool(re.search(r'不是不要|并非不要', text))
    for match in re.finditer(pattern, text):
        term = match.group()
        if term.isascii() and (re.search(r'[a-z0-9.]$', text[:match.start()]) or re.match(r'[a-z0-9.]', text[match.end():])):
            continue
        clause = re.split(r'[,，。;；!?？]|但是|而是', text[:match.start()])[-1]
        cues = list(CUES.finditer(clause))
        negative = bool(cues and re.fullmatch(NEGATIVE, cues[-1].group()))
        if re.match(r'(?:不要|不选|不考虑)(?:[,，。;；!?？]|$)', text[match.end():]): negative = True
        suffix_clause = re.split(r'[,，。;；!?？]', text[match.end():])[0]
        if re.search(r'都(?:不要|不选|不考虑)$', suffix_clause): negative = True
        (forbidden if negative else required).add(term)
    return SpecConstraints(frozenset(required), frozenset(forbidden), ambiguous or bool(required & forbidden))


def spec_constraints(question, history, offers, followup):
    vocabulary = {v for offer in offers for v in offer_values(offer) if len(v) >= 2}
    titles = [offer['title'] for offer in offers]
    current = extract(question, vocabulary, titles)
    required, forbidden = set(current.required), set(current.forbidden)
    # 已标注的属性轴优先，旧版无标签规格仍按单位、颜色等字面证据判断。
    labels = {}
    for offer in offers:
        entries = list((offer.get('attributes') or {}).items())
        for part in re.split(r'[,，;；/|、]', normalize(offer.get('specKey', ''))):
            if ':' in part: entries.append(part.rsplit(':', 1))
        for name, value in entries:
            labels.setdefault(normalize(str(value)), set()).add(normalize(str(name)))
    catalog_axes = {v: next(iter(names)) for v, names in labels.items() if len(names) == 1}
    axes = {dimension(v, catalog_axes) for v in required | forbidden}
    ambiguous = current.ambiguous
    known_values = {value for offer in offers for value in offer_values(offer)}
    if followup.search(question):
        for previous in reversed([h['content'] for h in history if h['role'] == 'user']):
            inherited = extract(previous, vocabulary, titles)
            inherited_terms = inherited.required | inherited.forbidden
            new_axes = {dimension(v, catalog_axes) for v in inherited_terms} - axes
            required.update(v for v in inherited.required if dimension(v, catalog_axes) in new_axes)
            forbidden.update(v for v in inherited.forbidden if dimension(v, catalog_axes) in new_axes)
            if new_axes: ambiguous = ambiguous or inherited.ambiguous
            axes.update(new_axes)
            if not followup.search(previous): break
    # 当前和继承的硬否定条件统一在合并后检查，不能因换选而丢失澄清状态。
    ambiguous = ambiguous or bool(forbidden - known_values)
    return SpecConstraints(frozenset(required), frozenset(forbidden), ambiguous, catalog_axes)
