"""从用户原文与服务端SKU规格核实明确要求；不读取评测标签或信任模型改写。"""
from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass, field


_WS_RE = re.compile(r'\s+')
_SPEC_SPLIT_RE = re.compile(r'[,，;；/|、]')
_UNIT_PATTERNS = (
    (re.compile(r'\d+(?:\.\d+)?(?:ml|l)'), 'volume'),
    (re.compile(r'\d+(?:\.\d+)?(?:kg|g)'), 'mass'),
    (re.compile(r'\d+(?:\.\d+)?(?:cm|mm)'), 'length'),
    (re.compile(r'\d+(?:\.\d+)?码'), 'size'),
)
_SIZE_CODES = frozenset({'xs', 's', 'm', 'l', 'xl', 'xxl'})


def normalize(text):
    return _WS_RE.sub('', unicodedata.normalize('NFKC', text).casefold())


def values(spec):
    # 兼容单值和“颜色:黑色;包装:标准装”；描述/标题不是SKU规格证据。
    return {part.rsplit(':', 1)[-1] for part in _SPEC_SPLIT_RE.split(normalize(spec)) if part}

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
    for pattern, axis in _UNIT_PATTERNS:
        if pattern.fullmatch(value): return axis
    if value.endswith('糖'): return 'sweetness'
    if value.endswith('味'): return 'flavor'
    if value in _SIZE_CODES: return 'size'
    return value


NEGATIVE = r'不要推荐|不想要|不想选|不想买|不需要|不要选|不推荐|不接受|不喜欢|不要|不选|不买|不用|别推荐|别选|别买|别拿|别给|排除|不考虑|不含|不是|拒绝|非'
NEGATIVE_RE = re.compile(NEGATIVE)
CUES = re.compile(r'(' + NEGATIVE + r'|只要|想要|规格为|规格是|要|选择|选|换成|改成|改为)')
# 商户范围由服务端 merchant 白名单执行，不是SKU属性；不能因否定线索误判为未知规格。
MERCHANT_SCOPE = re.compile(r'(?:商户|商家|门店|店铺|店家|商铺)')
# 预算上限和主观价格偏好属于价格约束而非SKU规格，不能在“不要超过50元买台灯/不要太贵”中误判为未知规格。
PRICE_CLAUSE = re.compile(r'^(?:(?:超过|高于|大于|多于|贵于)\s*[\d零〇一二两三四五六七八九十百千万点.]+\s*(?:元|块钱|块)?(?:(?:的|买|购买|挑|挑选|找|看|看看|推荐|下单|加购|来).*)?|(?:太|很|过|偏)?(?:贵|便宜|高价|低价)(?:的.*)?)$')
SHOPPING_VERB = re.compile(r'^(?:买|购买|挑|挑选|找|看|看看|推荐|下单|加购|来)+')
DEMONSTRATIVE_PREFIX = re.compile(r'^(?:这个|那个|这款|那款|这种|那种|这些|那些)+')
QUANTITY_UNIT = (
    r'(?:[大小](?=[包袋盒瓶杯]))?[个件份瓶盒包本支杯袋斤条双把台张根套箱桶罐卷只副对枚盏筒]'
    r'(?!装|(?:整?[盒箱袋瓶筒包]|家庭|组合|独立|便携|分享|补充|旅行|科目|提|大袋|小袋|替换|备用)[装袋盒包筒]'
    r'|(?<=只)筒'
    r'|(?<=个)(?:小时|月|星期|周|礼拜|季度|世纪|分钟|秒|点))'
)
QTY_PREFIX = re.compile(r'^[0-9一二两三四五六七八九十]+' + QUANTITY_UNIT)
_UNIT_TERM_RE = re.compile(r'(?<![a-z0-9.])\d+(?:\.\d+)?(?:ml|kg|cm|mm|l|g|码)(?![a-z0-9.])')
_STARTS_ATTR_RE = re.compile(r'^.{1,2}?(?:装|色|码|杯|号|型)|^\d+(?:\.\d+)?(?:ml|kg|cm|mm|l|g)')
_CONJ_PREFIX_RE = re.compile(r'^(?:或者|并且|同时|以及|和|及|与|或|的|也)+')
_WRAPPER_SUFFIX_RE = re.compile(r'^(?:配色|颜色|款式|款|版本|版|规格|型号|口味|味|包装|的|也|(?:那种|这种|这样|那样|一样|之类).*)$')
_TRAILING_BUY_QTY_RE = re.compile(r'^(?:买|购买|来|拿|要|选|入)\s*[0-9一二两三四五六七八九十]+' + QUANTITY_UNIT + r'$')
_META_SPEC_WORDS = frozenset({'配色', '颜色', '款式', '规格', '型号', '包装', '口味'})
_INGREDIENT_MOD_RE = re.compile(r'^([\u3400-\u9fffA-Za-z0-9]{1,8})的([\u3400-\u9fffA-Za-z0-9]{2,20})$')
_PACK_COUNT_ALIAS_RE = re.compile(r'^(\d+[包袋盒瓶支只颗筒条本件份个])(?:大?袋|大?盒|大?包|大?箱|分享|组合|整[盒箱袋包]|家庭|独立)?[装袋盒箱]$')
_TITLE_OVERLAP_TOK_RE = re.compile(r'[a-z0-9]{2,}|[\u3400-\u9fff]{2}')
_AMBIG_NEG_RE = re.compile(r'不是不要|并非不要')


def _is_false_lexical_cue(text: str, start: int, end: int, cue: str) -> bool:
    """排除汉语固定复合词中的假线索（需要/是不是/并非/无非/除非/非常），避免误触发规格或否定约束。"""
    if cue == '要' and start > 0 and text[start - 1] == '需':
        return True
    if cue == '不是' and start > 0 and text[start - 1] == '是':
        return True
    if cue == '非':
        if start > 0 and text[start - 1] in ('并', '无', '除'):
            return True
        if end < len(text) and text[end] == '常':
            return True
    return False


def _looks_like_catalog_product_name(remainder: str, norm_titles: list[str] | tuple[str, ...]) -> bool:
    """判断“<已知规格>的<商品名>”尾部的名词短语是否与在售商品标题高度重合，防止因品牌词/修饰词差异误判为未知规格。"""
    if not remainder or not norm_titles:
        return False
    if any(remainder in nt for nt in norm_titles):
        return True
    tokens = _TITLE_OVERLAP_TOK_RE.findall(remainder)
    # 同时纳入连续汉字二元组以兼容“tpe防滑瑜伽垫”与“星澜tpe防滑隔音瑜伽垫”之间的语序或插词差异。
    cjk_seqs = re.findall(r'[\u3400-\u9fff]+', remainder)
    for seq in cjk_seqs:
        for idx in range(len(seq) - 1):
            bg = seq[idx:idx + 2]
            if bg not in tokens:
                tokens.append(bg)
    if len(tokens) < 2:
        return False
    needed = max(2, int((len(tokens) * 0.6) + 0.999))
    return any(sum(1 for tok in tokens if tok in nt) >= needed for nt in norm_titles)


def _resolve_pack_count_aliases(
    terms: set[str],
    known_values: set[str],
    scoped_values: set[str] | None = None,
) -> set[str]:
    """当口语化规格表达（如“10包大袋装”“香辣味”）未在当前商品候选规格中字面命中，但在同商品族规格中存在唯一规范值时，映射到唯一目录值。"""
    if not terms or not known_values:
        return terms
    primary_pool = scoped_values if scoped_values else known_values
    resolved: set[str] = set()
    for term in terms:
        if term in primary_pool:
            resolved.add(term)
            continue
        # 1) 口语化数量包装表达（如“10包大袋装”→同商品族唯一的“10包分享袋”）。
        m = _PACK_COUNT_ALIAS_RE.fullmatch(term)
        if m:
            prefix = m.group(1)
            matches = {v for v in primary_pool if v.startswith(prefix) and len(v) >= len(prefix)}
            if not matches and primary_pool is not known_values:
                matches = {v for v in known_values if v.startswith(prefix) and len(v) >= len(prefix)}
            if len(matches) == 1:
                resolved.add(next(iter(matches)))
                continue
        # 2) 口语化口味后缀（如“香辣味”→同商品族存在“香辣”且不含“香辣味”时，避免被其他品类的“香辣味”跨轴污染）。
        if scoped_values and term.endswith('味') and len(term) >= 3 and term[:-1] in primary_pool:
            resolved.add(term[:-1])
            continue
        if term in known_values:
            resolved.add(term)
            continue
        resolved.add(term)
    return resolved


def _sibling_scope_values(required: set[str], offers: list[dict], all_offer_vals: list[set[str]]) -> set[str]:
    """根据已明确命中的正向规格锁定所属商品族的兄弟 SKU 规格集合，供口语规格别名消歧。"""
    if not required or not offers:
        return set()
    matched_products: set[str] = set()
    for offer, vals in zip(offers, all_offer_vals):
        if required <= vals:
            pid = offer.get('productId')
            if isinstance(pid, str) and pid:
                matched_products.add(pid)
            elif offer.get('title'):
                matched_products.add(normalize(offer['title']))
    if not matched_products:
        return set()
    scoped: set[str] = set()
    for offer, vals in zip(offers, all_offer_vals):
        pid = offer.get('productId')
        key = pid if (isinstance(pid, str) and pid) else normalize(offer.get('title', ''))
        if key in matched_products:
            attrs = offer.get('attributes') or {}
            if attrs:
                for val in attrs.values():
                    if val:
                        scoped.add(normalize(str(val)))
            else:
                scoped.update(v for v in vals if ':' not in v)
    return scoped
_ASCII_LEFT_RE = re.compile(r'[a-z0-9.]$')
_ASCII_RIGHT_RE = re.compile(r'[a-z0-9.]')
_CLAUSE_SPLIT_RE = re.compile(r'[,，。;；!?？]|但是|而是')
_PUNCT_SPLIT_RE = re.compile(r'[,，。;；!?？]')
_NEG_FOLLOW_RE = re.compile(r'(?:不要|不选|不考虑)(?:[,，。;；!?？]|$)')
_NEG_ALL_SUFFIX_RE = re.compile(r'都(?:不要|不选|不考虑)$')


@dataclass(frozen=True)
class SpecConstraints:
    required: frozenset = frozenset()
    forbidden: frozenset = frozenset()
    ambiguous: bool = False
    axes: dict = field(default_factory=dict, compare=False)
    corpus_free_of: frozenset = frozenset()

    @property
    def active(self):
        return bool(self.required or self.forbidden or self.ambiguous)

    def accepts_values(self, actual: set[str]):
        return (not self.ambiguous and self.required <= actual and not self.forbidden & actual
                and all(any(dimension(v, self.axes) == dimension(term, self.axes) for v in actual) for term in self.forbidden))

    def accepts_offer_corpus(self, offer: dict) -> bool:
        if not self.corpus_free_of:
            return True
        doc = normalize((offer.get('title') or '') + ' ' + (offer.get('description') or ''))
        for ingredient in self.corpus_free_of:
            if not (
                f'不含{ingredient}' in doc
                or f'无{ingredient}' in doc
                or f'零{ingredient}' in doc
                or f'0{ingredient}' in doc
                or f'{ingredient}友好' in doc
            ):
                return False
        return True

    def accepts(self, offer):
        return self.accepts_values(offer_values(offer)) and self.accepts_offer_corpus(offer)


def extract(question, vocabulary, titles=(), *, _norm_titles=None, _atom_regex=None, _norm_corpus=()):
    text = normalize(question)
    terms = set(vocabulary)
    corpus_free_of: set[str] = set()
    # 即使当前报价没有该规格，也不能悄悄用其他规格替代。
    terms.update(_UNIT_TERM_RE.findall(text))
    norm_titles = _norm_titles if _norm_titles is not None else sorted({normalize(title) for title in titles if title}, key=len, reverse=True)
    atom_regex = _atom_regex
    # 逐个线索扫描至下一线索或标点，避免“我要规格是XXX”里前一个“要”吞掉后续显式“规格是”。
    for cue_match in CUES.finditer(text):
        cue = cue_match.group()
        if _is_false_lexical_cue(text, cue_match.start(), cue_match.end(), cue):
            continue
        explicit_attribute = cue in ('规格为', '规格是')
        explicit_negative = NEGATIVE_RE.fullmatch(cue) is not None
        tail = text[cue_match.end():cue_match.end() + 40]
        tail = _PUNCT_SPLIT_RE.split(tail, 1)[0]
        token = CUES.split(tail, 1)[0]
        if not token:
            continue
        if not explicit_attribute and not explicit_negative:
            token = SHOPPING_VERB.sub('', token)
            token = DEMONSTRATIVE_PREFIX.sub('', token)
        elif explicit_negative:
            token = DEMONSTRATIVE_PREFIX.sub('', token)
        original_token = token
        token = QTY_PREFIX.sub('', token)
        starts_attribute = any(token.startswith(v) for v in vocabulary) or bool(_STARTS_ATTR_RE.match(token))
        if original_token != token and not starts_attribute: continue
        for norm_title in norm_titles:
            if norm_title and norm_title in token:
                token = token.split(norm_title, 1)[0]
        token = token.rstrip('的也')
        if not token:
            continue
        # 处理“不含<成分>的<商品>”这类无添加特征修饰语：当在售商品标题/描述显式标注该特性且非SKU规格轴时，
        # 转为语料级过滤约束而非误判为未知SKU规格，确保仅保留明确声明无该成分的商品。
        if cue == '不含' and _norm_corpus:
            ing_match = _INGREDIENT_MOD_RE.fullmatch(token)
            if ing_match:
                ingredient = ing_match.group(1)
                if ingredient not in vocabulary and any(
                    (f'不含{ingredient}' in doc or f'无{ingredient}' in doc or f'零{ingredient}' in doc
                     or f'0{ingredient}' in doc or f'{ingredient}友好' in doc)
                    for doc in _norm_corpus
                ):
                    corpus_free_of.add(ingredient)
                    continue
        # 逐个消费组合属性，不能因第一个属性已知就丢掉后续未知维度。
        if atom_regex is None:
            atoms = '|'.join(re.escape(v) for v in sorted(vocabulary, key=lambda v: (-len(v), v)))
            atom_regex = re.compile((atoms + '|' if atoms else '') + r'\d+(?:\.\d+)?(?:ml|kg|cm|mm|l|g|码)|.{1,12}?(?:装|色(?!温)|码|杯|号|型)')
        cursor = 0
        for attribute in atom_regex.finditer(token):
            value = _CONJ_PREFIX_RE.sub('', attribute.group())
            if value and value not in _META_SPEC_WORDS: terms.add(value)
            cursor = attribute.end()
        raw_remainder = token[cursor:]
        remainder = _CONJ_PREFIX_RE.sub('', raw_remainder).rstrip('的也')
        if cursor > 0 and remainder and (_WRAPPER_SUFFIX_RE.fullmatch(remainder) or _TRAILING_BUY_QTY_RE.fullmatch(remainder)):
            remainder = ''
        product_name = any(remainder and remainder in norm_title for norm_title in norm_titles)
        if not product_name and cursor > 0 and not explicit_attribute and not explicit_negative and raw_remainder.startswith('的'):
            product_name = _looks_like_catalog_product_name(remainder, norm_titles)
        is_price = bool(remainder and PRICE_CLAUSE.match(remainder))
        # 否定线索直接复用 NEGATIVE 字典，新增线索不会只在部分调用点生效；普通“我要买/我要宿舍用的...”不得误当规格。
        allow_remainder = explicit_attribute or (
            (explicit_negative or cue in ('只要', '换成', '改成', '改为') or (cue == '要' and cursor > 0))
            and len(remainder) <= 12
        )
        if remainder and not product_name and not is_price and not MERCHANT_SCOPE.search(remainder) and allow_remainder:
            terms.add(remainder)
    if not terms:
        return SpecConstraints(corpus_free_of=frozenset(corpus_free_of))
    pattern = re.compile('|'.join(re.escape(v) for v in sorted(terms, key=lambda v: (-len(v), v))))
    required, forbidden = set(), set()
    ambiguous = bool(_AMBIG_NEG_RE.search(text))
    for match in pattern.finditer(text):
        term = match.group()
        if term.isascii() and (_ASCII_LEFT_RE.search(text[:match.start()]) or _ASCII_RIGHT_RE.match(text[match.end():])):
            continue
        clause = _CLAUSE_SPLIT_RE.split(text[:match.start()])[-1]
        cues = [
            cm for cm in CUES.finditer(clause)
            if not _is_false_lexical_cue(clause, cm.start(), cm.end(), cm.group())
        ]
        negative = bool(cues and NEGATIVE_RE.fullmatch(cues[-1].group()))
        if _NEG_FOLLOW_RE.match(text[match.end():]): negative = True
        suffix_clause = _PUNCT_SPLIT_RE.split(text[match.end():])[0]
        if _NEG_ALL_SUFFIX_RE.search(suffix_clause): negative = True
        (forbidden if negative else required).add(term)
    return SpecConstraints(frozenset(required), frozenset(forbidden), ambiguous or bool(required & forbidden), corpus_free_of=frozenset(corpus_free_of))


def spec_constraints(question, history, offers, followup, *, _precomputed_values=None):
    all_offer_vals = _precomputed_values if _precomputed_values is not None else [offer_values(offer) for offer in offers]
    known_values = set().union(*all_offer_vals) if all_offer_vals else set()
    atomic_known_values: set[str] = set()
    for offer, vals in zip(offers, all_offer_vals):
        attrs = offer.get('attributes') or {}
        if attrs:
            for val in attrs.values():
                if val:
                    atomic_known_values.add(normalize(str(val)))
        else:
            atomic_known_values.update(v for v in vals if ':' not in v)
    alias_known = atomic_known_values or known_values
    vocabulary = {v for v in known_values if len(v) >= 2}
    norm_titles = sorted({normalize(offer['title']) for offer in offers if offer.get('title')}, key=len, reverse=True)
    norm_corpus = tuple({
        normalize((offer.get('title') or '') + ' ' + (offer.get('description') or ''))
        for offer in offers
        if offer.get('title') or offer.get('description')
    })
    atoms = '|'.join(re.escape(v) for v in sorted(vocabulary, key=lambda v: (-len(v), v)))
    atom_regex = re.compile((atoms + '|' if atoms else '') + r'\d+(?:\.\d+)?(?:ml|kg|cm|mm|l|g|码)|.{1,12}?(?:装|色(?!温)|码|杯|号|型)')
    current = extract(question, vocabulary, (), _norm_titles=norm_titles, _atom_regex=atom_regex, _norm_corpus=norm_corpus)
    req_known = set(current.required) & known_values
    scoped_vals = _sibling_scope_values(req_known, offers, all_offer_vals)
    required = _resolve_pack_count_aliases(set(current.required), alias_known, scoped_vals)
    new_known = (required & known_values) - req_known
    if new_known:
        scoped_vals = _sibling_scope_values(new_known, offers, all_offer_vals) or scoped_vals
        required = _resolve_pack_count_aliases(required, alias_known, scoped_vals)
    forbidden = _resolve_pack_count_aliases(set(current.forbidden), alias_known, scoped_vals)
    corpus_free_of = set(current.corpus_free_of)
    # 已标注的属性轴优先，旧版无标签规格仍按单位、颜色等字面证据判断。
    labels = {}
    for offer in offers:
        entries = list((offer.get('attributes') or {}).items())
        for part in _SPEC_SPLIT_RE.split(normalize(offer.get('specKey', ''))):
            if ':' in part: entries.append(part.rsplit(':', 1))
        for name, value in entries:
            labels.setdefault(normalize(str(value)), set()).add(normalize(str(name)))
    catalog_axes = {v: next(iter(names)) for v, names in labels.items() if len(names) == 1}
    axes = {dimension(v, catalog_axes) for v in required | forbidden}
    ambiguous = current.ambiguous or bool(required & forbidden)
    if followup.search(question):
        for previous in reversed([h['content'] for h in history if h['role'] == 'user']):
            inherited = extract(previous, vocabulary, (), _norm_titles=norm_titles, _atom_regex=atom_regex, _norm_corpus=norm_corpus)
            inh_scope = scoped_vals or _sibling_scope_values(set(inherited.required) & known_values, offers, all_offer_vals)
            inh_req = _resolve_pack_count_aliases(set(inherited.required), alias_known, inh_scope)
            inh_forb = _resolve_pack_count_aliases(set(inherited.forbidden), alias_known, inh_scope)
            inherited_terms = inh_req | inh_forb
            new_axes = {dimension(v, catalog_axes) for v in inherited_terms} - axes
            required.update(v for v in inh_req if dimension(v, catalog_axes) in new_axes)
            forbidden.update(v for v in inh_forb if dimension(v, catalog_axes) in new_axes)
            corpus_free_of.update(inherited.corpus_free_of)
            if new_axes: ambiguous = ambiguous or inherited.ambiguous or bool(inh_req & inh_forb)
            axes.update(new_axes)
            if not followup.search(previous): break
    # 当前和继承的硬否定条件统一在合并后检查，不能因换选而丢失澄清状态。
    ambiguous = ambiguous or bool(forbidden - known_values)
    return SpecConstraints(frozenset(required), frozenset(forbidden), ambiguous, catalog_axes, frozenset(corpus_free_of))
