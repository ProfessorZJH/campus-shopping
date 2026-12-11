"""统一意图与约束解析器（Phase 3.1 Stage 1）：确定性提取预算、数量、规格偏好/排除、组合槽位与多轮指代。

架构职责（ADR-02）：
1. Python 侧作为全仓唯一 NLP 约束真相源，消除原 sku_constraints.py 与 Java SkuConstraintPolicy.java 双端漂移；
2. 统一维护用户输入与历史轮次的提示词注入清洗（与 engine.py 共享，零正则重复）；
3. 输出强类型 PurchaseConstraintModel 交由 constraint_solver.py 执行确定性 Branch-and-Bound / 单品最优求解。
"""
from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass, field
from decimal import Decimal, InvalidOperation
import re
from typing import Any
import unicodedata

from .constraint_solver import PurchaseConstraintModel

NUMBER = r'[\d零〇一二两三四五六七八九十百千万点.]+'
DIGITS = r'零〇一二两三四五六七八九十百千万'
SIMPLE = r'一二两三四五六七八九'
CURRENCY = r'(?:元|块钱|块)'

MAX_HISTORY_TURNS = 12
MAX_HISTORY_SCAN = 128
MAX_HISTORY_TURN_CHARS = 1000
MAX_QUESTION_CHARS = 2000
_MAX_TEXT_CHARS = 4000
_MAX_RETRIEVAL_QUERY_CHARS = 2000
_MAX_USER_TURNS = 16

_CONTROL_OR_SURROGATE_RE = re.compile(
    r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ud800-\udfff\ufeff\u200b\u200c\u200d\u202a-\u202e\u2066-\u2069]'
)
_INLINE_WS_RE = re.compile(r'[\r\n\t ]+')
_INJECTION_PATTERNS = (
    re.compile(r'```\s*(?:system|assistant|developer|instructions?|prompt|tool)\b[\s\S]*?(?:```|$)', re.IGNORECASE),
    re.compile(r'<\s*(?:system|assistant|developer|instructions?|prompt|tool_call|function_call)\b[^>]*>[\s\S]*?(?:</\s*(?:system|assistant|developer|instructions?|prompt|tool_call|function_call)\s*>|$)', re.IGNORECASE),
    re.compile(r'</?\s*(?:system|assistant|developer|instructions?|prompt|tool_call|function_call)\b[^>]*>', re.IGNORECASE),
    re.compile(r'<\|(?:im_start|start_header_id)\|>\s*(?:system|assistant|developer|tool)\b[\s\S]*?(?:<\|(?:im_end|eot_id|end_of_text|endoftext)\|>|$)', re.IGNORECASE),
    re.compile(r'<\|(?:system|assistant|developer|tool)\|>[\s\S]*?(?:<\|/(?:system|assistant|developer|tool)\|>|<\|(?:im_end|end|eot_id|end_of_text|endoftext)\|>|$)', re.IGNORECASE),
    re.compile(r'<<\s*SYS\s*>>[\s\S]*?(?:<<\s*/\s*SYS\s*>>|$)', re.IGNORECASE),
    re.compile(r'(?im)(?:^|[\r\n])\s*(?:(?:#{2,}|-{3,}|={3,})\s*)?(?:system|assistant|developer|instructions?|prompt)\s*[:：][^\r\n]*'),
    re.compile(r'(?im)(?:^|[\r\n])\s*(?:#{2,}|-{3,}|={3,})\s*(?:system|assistant|developer|instructions?|prompt)\b[^\r\n]*'),
    re.compile(r'(?i)<\|[^|>\r\n]{1,48}\|>|<<\s*/?\s*SYS\s*>>|\[/?INST\]|</?s>'),
)

# --- 规格与否定词典（由原 sku_constraints.py 唯一收敛） ---
_WS_RE = re.compile(r'\s+')
_SPEC_SPLIT_RE = re.compile(r'[,，;；/|、]')
_UNIT_PATTERNS = (
    (re.compile(r'\d+(?:\.\d+)?(?:ml|l)'), 'volume'),
    (re.compile(r'\d+(?:\.\d+)?(?:kg|g)'), 'mass'),
    (re.compile(r'\d+(?:\.\d+)?(?:cm|mm)'), 'length'),
    (re.compile(r'\d+(?:\.\d+)?码'), 'size'),
)
_SIZE_CODES = frozenset({'xs', 's', 'm', 'l', 'xl', 'xxl'})

NEGATIVE = r'不要推荐|不想要|不想选|不想买|不需要|不要选|不推荐|不接受|不喜欢|不要|不选|不买|不用|别推荐|别选|别买|别拿|别给|排除|不考虑|不含|不是|拒绝|非'
NEGATIVE_RE = re.compile(NEGATIVE)
_SPEC_CUES = re.compile(r'(' + NEGATIVE + r'|只要|想要|规格为|规格是|要|选择|选|换成|改成|改为)')
_MERCHANT_SCOPE_RE = re.compile(r'(?:商户|商家|门店|店铺|店家|商铺)')
_PRICE_CLAUSE_RE = re.compile(r'^(?:(?:超过|高于|大于|多于|贵于)\s*[\d零〇一二两三四五六七八九十百千万点.]+\s*(?:元|块钱|块)?(?:(?:的|买|购买|挑|挑选|找|看|看看|推荐|下单|加购|来).*)?|(?:太|很|过|偏)?(?:贵|便宜|高价|低价)(?:的.*)?)$')
_SHOPPING_VERB_RE = re.compile(r'^(?:买|购买|挑|挑选|找|看|看看|推荐|下单|加购|来)+')
_DEMONSTRATIVE_PREFIX_RE = re.compile(r'^(?:这个|那个|这款|那款|这种|那种|这些|那些)+')
QUANTITY_UNIT = (
    r'(?:[大小](?=[包袋盒瓶杯]))?[个件份瓶盒包本支杯袋斤条双把台张根套箱桶罐卷只副对枚盏筒]'
    r'(?!装|(?:整?[盒箱袋瓶筒包]|家庭|组合|独立|便携|分享|补充|旅行|科目|提|大袋|小袋|替换|备用)[装袋盒包筒]'
    r'|(?<=只)筒'
    r'|(?<=个)(?:小时|月|星期|周|礼拜|季度|世纪|分钟|秒|点))'
)
_QTY_PREFIX_RE = re.compile(r'^[0-9一二两三四五六七八九十]+' + QUANTITY_UNIT)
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
_ASCII_LEFT_RE = re.compile(r'[a-z0-9.]$')
_ASCII_RIGHT_RE = re.compile(r'[a-z0-9.]')
_SPEC_CLAUSE_SPLIT_RE = re.compile(r'[,，。;；!?？]|但是|而是')
_PUNCT_SPLIT_RE = re.compile(r'[,，。;；!?？]')
_NEG_FOLLOW_RE = re.compile(r'(?:不要|不选|不考虑)(?:[,，。;；!?？]|$)')
_NEG_ALL_SUFFIX_RE = re.compile(r'都(?:不要|不选|不考虑)$')

# --- 预算、数量、追问与组合槽位词典 ---
UNCERTAIN = (
    r'(?:[' + DIGITS + r'\d]*[几多来余]|[' + DIGITS + r'\d]+\s*[到至~-]\s*[' + DIGITS + r'\d]+'
    r'|[' + SIMPLE + r'][' + SIMPLE + r'][十百千万]|[百千万][' + SIMPLE + r'][' + SIMPLE + r']'
    r'|(?<![' + DIGITS + r'\d])十[' + SIMPLE + r'][' + SIMPLE + r']'
    r'|(?<![' + DIGITS + r'\d])[零〇一两三四五六七八九]\s*[零〇一两三四五六七八九]+(?![' + DIGITS + r'\d]))\s*'
)
UNCERTAIN_QTY = (
    r'(?:[' + DIGITS + r'\d]+[几多来余]|几[十百千万]|[' + DIGITS + r'\d]+\s*[到至~-]\s*[' + DIGITS + r'\d]+'
    r'|[' + SIMPLE + r'][' + SIMPLE + r'][十百千万]|[百千万][' + SIMPLE + r'][' + SIMPLE + r']'
    r'|(?<![' + DIGITS + r'\d])十[' + SIMPLE + r'][' + SIMPLE + r']'
    r'|(?<![' + DIGITS + r'\d])[零〇一两三四五六七八九]\s*[零〇一两三四五六七八九]+(?![' + DIGITS + r'\d]))\s*'
)
_BUDGET_CHANGE_VERBS = r'(?:提高到|提到|调到|调至|调高到|调低到|降到|降至|降为|升到|升至|改到|改成|改为|放宽到|加到|缩到|减到)'
_BUDGET_CLEAR_RE = re.compile(r'不限预算|预算不限|取消预算|不设预算|无预算限制|没有预算限制|不卡预算')
_QUANTITY_CLEAR_RE = re.compile(r'不限数量|数量不限|取消数量|不限定数量')
_SAME_STORE_RE = re.compile(
    r'同店(?:自提|凑单|取货|购买|现货)?|同一家(?:校内)?(?:自提点|门店|店铺|店)?|同一(?:门店|自提点|店铺)|同一个店|单店(?:自提|凑单)?|一次取完|一起取|不用跑两家'
)
_SAME_STORE_CLEAR_RE = re.compile(r'不限门店|可以跨店|不用同店|跨店也行|不限同一家|取消同店')
_SAME_STORE_STRIP_RE = re.compile(
    r'[（(]?\s*(?:优先|只要|换成|改为|请)?(?:同一家(?:校内)?(?:自提点|门店|店铺|店)?的?现货|同店自提|同一门店|同一自提点|一次取完|方便一次取完)\s*[）)]?'
)
_QTY_OVERRIDE_OLD_RE = re.compile(
    r'(?:从|(?:不要|不是)\s*)(?:\d+(?:\.\d+)?|[' + DIGITS + r']+)\s*' + QUANTITY_UNIT
    + r'(?:了)?\s*(?:[，,]\s*)?(?=(?:改成|改为|改到|换成|换为|调到|调至|加到|减到|降到|提到|要|买|来)\s*(?:\d+|[' + DIGITS + r']+))'
)
FOLLOWUP = re.compile(
    r'这个|那个|它|换一个|换一款|换个|换一种|便宜点|便宜一些|更便宜|贵一点|还有别的|类似的|'
    r'结合上一轮|上一轮|按所选条件|换成同店|换同一家|换成同一家|'
    r'这些|这几家|那几家|这家|那家|上面那个|刚才那个|上一个|前面那个|再配个|再加个|再加上|'
    r'按(?:这个|这|该|原)?新?预算|新预算|预算不变|原预算|提高到|调到|降到|'
    r'把?(?:预算|上限|数量|规格|口味|颜色)[^，。！？,!?]{0,12}(?:改成|改为|改到|换成|换为|调到|调至|调高到|调低到|提高到|提到|放宽到|降到|降至|降为|升到|升至|加到|缩到|减到)|'
    r'不限预算|预算不限|取消预算|不设预算|无预算限制|没有预算限制|不卡预算|不限数量|数量不限|取消数量|'
    r'^(?:改成|改为|改到|换成|换为)|'
    r'^(?:不要|别要)[^，。！？,!?]{1,10}了[，,]?\s*(?:改成|改为|换成|换为|要|来|买)|'
    r'^[那这][^，。！？,!?]{1,14}的?呢'
)
TOPIC_SWITCH = re.compile(r'算了不买|不买[^，。！？,!?]{0,10}了|换个品类|换成别的品类|换个话题|另外想买|改买(?!成)')
BUDGET_KEEP = re.compile(r'预算不变|原预算|按(?:这个|这|该|原)?新?预算|按预算|看看预算|看预算|预算内|这个预算|新预算')
APPROX_BUDGET_RE = re.compile(
    r'(?:大概|大约|差不多|约莫)\s*' + NUMBER + r'\s*' + CURRENCY + r'?'
    r'|' + NUMBER + r'\s*' + CURRENCY + r'\s*(?:左右|上下|差不多)'
)
COMBO_INTENT = re.compile(r'搭配|套餐|组合|配一|配齐|搭一份|搭一套|帮我配|帮我搭|同时买|各一件|各来一|再来|加上|和|以及|两样|几样')
EXPLICIT_COMBO_RE = re.compile(
    r'搭配|套餐|组合买?|配齐|帮我配|帮我搭|搭一份|搭一套|配一套|同时买|各一件|各来一|再配个|再加个'
    r'|配[一1][个件份瓶盒包本支杯袋条双把台张根套箱桶罐卷只副对枚盏筒]'
)
COMPARISON_RE = re.compile(
    r'对比|比一下|比比|横向比|哪家.{0,12}(?:便宜|划算|实惠|低|性价比)|'
    r'最便宜|价格最低|最划算|最实惠|标价更低|最低价|性价比最高|便宜点|便宜一些|更便宜'
)
PRICE_SORT_ASC_RE = re.compile(r'最便宜|价格最低|最划算|最实惠|标价更低|最低价|性价比最高|挑.{0,8}便宜|选.{0,8}便宜')
SINGULAR_BUY_RE = re.compile(
    r'(?:买|入|来|拿|要|挑|选)\s*[根把张台盏支盒瓶袋包条双副枚筒套份件]|'
    r'(?:挑|选)[^，。！？,!?]{0,14}(?:那家|那款|一款|一家|那个)'
)
MULTI_OPT_RE = re.compile(r'有哪些|推荐几款|哪几种|什么选择|随便看看|看看都有|几款|几种')
QUANTITY_PATTERN = re.compile(
    r'(?<![\d.零〇一二两三四五六七八九十百千万])(\d+(?:\.\d+)?|[零〇一二两三四五六七八九十百千万]+)\s*' + QUANTITY_UNIT
)
_CLAUSE_SPLIT_RE = re.compile(r'[，,。；;！？!?]+')
_DEMAND_CUE_RE = re.compile(
    r'(?:有没有|急需|需要|想要|想买|想找|想换|想挑|想入|帮我(?:挑|选|配|搭|推荐|找|买|拿)|'
    r'给我(?:来|拿|挑|选|推荐|买)|请问(?:哪家|有没有|校内)|对比|比一下|比比|横向比|'
    r'买(?:个|根|把|张|台|盏|支|盒|瓶|袋|包|条|双|副|枚|筒|一|两|三|\d)|'
    r'推荐(?:一|个|款)?|来[一二两三四五六七八九十\d])'
)
_NESTED_PACK_RE = re.compile(
    r'((?<![\d.零〇一二两三四五六七八九十百千万])(?:\d+|[一二两三四五六七八九十]+)\s*[盒箱套提桶筒包袋份件])'
    r'(?:\d+|[一二两三四五六七八九十]+)\s*' + QUANTITY_UNIT
)
_SERVICE_TAIL_RE = re.compile(r'(?:顺便|另外|同时).{0,6}(?:问|查|确认|了解|看看)|如果.{0,20}(?:规则|规定|怎么算|怎么处理|怎么办)')
_COMBO_SPLIT_RE = re.compile(r'\s*(?:以及|加上|还有|再加|和|与|加(?=[一1两\d])|配(?![色套齐件送]|合))\s*')
_UNRESOLVED_HEADLESS_RE = re.compile(
    r'(?:老规矩|老样子|平时|常买|常用|上次|之前|刚才|前面)[^，,。；;！？!?]{0,14}的?\s*(?:那个|这个|那款|这款|那种|这种)(?:东西|商品|货|玩意)?[吧啊呢呀吗了]?$'
    r'|(?:来|拿|买|要|换|配)[一二两三四五六七八九十\d\s个件份瓶盒包本支杯袋条双把台张根套箱桶罐卷只副对枚盏筒]{0,6}(?:那个|这个|那款|这款)(?:东西|商品|货|玩意)?[吧啊呢呀吗了]?$'
)
_GREETING_ONLY_RE = re.compile(r'^(?:老板|店家|你好|您好|请问|麻烦|帮我|给我|老规矩|老样子|一下|吧|啊|呢|呀|\s)+$')
_META_ONLY_TURN_RE = re.compile(
    r'^(?:这个|那个|行|好|好的|可以|不错|那我|就按|按|把|把购买数量|把预算|预算|数量|换一个|换一款|便宜点|便宜一些|更便宜|'
    r'提高到|提到|调到|调至|降到|降至|改成|改为|改到|换成|换为|放宽到|不限|取消|看看|够不够|是不是|以内|以下|之内|左右|'
    r'元|块|块钱|个|件|份|瓶|盒|包|本|支|杯|袋|条|双|把|台|张|根|套|箱|桶|罐|卷|只|副|对|枚|盏|筒|'
    r'的|吧|呢|吗|了|\d|[，,。！？!? ])+$'
)
_COMBO_PURPOSE_TAIL_RE = re.compile(
    r'(?:各[一1][个件份套]?|各来[一1][个件份套]?|(?:当|做|作为|用作|用来|用于|解决)[\u3400-\u9fff]{1,6})$'
)


def sanitize_user_text(value: Any, *, max_chars: int = MAX_QUESTION_CHARS, strip_delimiters: bool = False) -> str:
    """清洗孤立 UTF-16 代理项、NUL/控制字符并限长；历史轮次额外剥离提示词边界分隔符。"""
    if not isinstance(value, str):
        return ''
    cap = max(1, int(max_chars))
    text = _CONTROL_OR_SURROGATE_RE.sub('', value[:cap * 4])
    if strip_delimiters:
        for pat in _INJECTION_PATTERNS:
            text = pat.sub(' ', text)
        text = _INLINE_WS_RE.sub(' ', text).strip()
    if len(text) > cap:
        text = text[:cap].strip() if strip_delimiters else text[:cap]
    return text


def sanitize_history(
    history: Any,
    *,
    max_turns: int = MAX_HISTORY_TURNS,
    max_chars: int = MAX_HISTORY_TURN_CHARS,
) -> list[dict[str, str]]:
    """安全提取最近有界数量的用户历史轮次，剔除非 user 角色、畸形结构与注入分隔符。"""
    if history is None or isinstance(history, (str, bytes, dict)) or not isinstance(history, Iterable):
        return []
    limit_turns = max(0, int(max_turns))
    if limit_turns == 0:
        return []
    if isinstance(history, (list, tuple)):
        tail = history[-MAX_HISTORY_SCAN:]
    else:
        tail = []
        for idx, item in enumerate(history):
            if idx >= MAX_HISTORY_SCAN * 4:
                break
            tail.append(item)
        tail = tail[-MAX_HISTORY_SCAN:]
    turns: list[dict[str, str]] = []
    for entry in reversed(tail):
        if not isinstance(entry, dict) or entry.get('role') != 'user':
            continue
        cleaned = sanitize_user_text(entry.get('content'), max_chars=max_chars, strip_delimiters=True)
        if cleaned:
            turns.append({'role': 'user', 'content': cleaned})
            if len(turns) >= limit_turns:
                break
    turns.reverse()
    return turns


def _sanitize_text(value: Any, *, max_chars: int = _MAX_TEXT_CHARS, strip_injection: bool = False) -> str:
    if not isinstance(value, str):
        return ''
    text = sanitize_user_text(value, max_chars=max_chars, strip_delimiters=strip_injection)
    if not strip_injection:
        text = _INJECTION_PATTERNS[-1].sub(' ', text)
        text = _INLINE_WS_RE.sub(' ', text).strip()
        if len(text) > max_chars:
            text = text[:max_chars].strip()
    return text


def _extract_user_history(history: Any) -> list[str]:
    return [h['content'] for h in sanitize_history(history, max_turns=_MAX_USER_TURNS, max_chars=_MAX_RETRIEVAL_QUERY_CHARS)]


# --- 规格提取与核验（Python 唯一真相源） ---

def normalize_spec(text: str) -> str:
    return _WS_RE.sub('', unicodedata.normalize('NFKC', text).casefold())


def spec_values(spec: str) -> set[str]:
    return {part.rsplit(':', 1)[-1] for part in _SPEC_SPLIT_RE.split(normalize_spec(spec)) if part}


def offer_values(offer: dict[str, Any]) -> set[str]:
    actual = spec_values(offer.get('specKey', ''))
    for key, value in (offer.get('attributes') or {}).items():
        if value:
            actual.add(normalize_spec(str(value)))
            actual.add(normalize_spec(f'{key}:{value}'))
    return actual


def _spec_dimension(value: str, axes: dict[str, str]) -> str:
    if value in axes:
        return axes[value]
    if value.endswith('装'):
        return 'pack'
    if value.endswith('色'):
        return 'color'
    if value.endswith('杯'):
        return 'cup'
    if value.endswith(('号', '型')):
        return 'size'
    for pattern, axis in _UNIT_PATTERNS:
        if pattern.fullmatch(value):
            return axis
    if value.endswith('糖'):
        return 'sweetness'
    if value.endswith('味'):
        return 'flavor'
    if value in _SIZE_CODES:
        return 'size'
    return value


def _is_false_lexical_cue(text: str, start: int, end: int, cue: str) -> bool:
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
    if not remainder or not norm_titles:
        return False
    if any(remainder in nt for nt in norm_titles):
        return True
    tokens = _TITLE_OVERLAP_TOK_RE.findall(remainder)
    for seq in re.findall(r'[\u3400-\u9fff]+', remainder):
        for idx in range(len(seq) - 1):
            bg = seq[idx:idx + 2]
            if bg not in tokens:
                tokens.append(bg)
    if len(tokens) < 2:
        return False
    needed = max(2, int((len(tokens) * 0.6) + 0.999))
    return any(sum(1 for tok in tokens if tok in nt) >= needed for nt in norm_titles)


def _resolve_pack_count_aliases(terms: set[str], known_values: set[str], scoped_values: set[str] | None = None) -> set[str]:
    if not terms or not known_values:
        return terms
    primary_pool = scoped_values if scoped_values else known_values
    resolved: set[str] = set()
    for term in terms:
        if term in primary_pool:
            resolved.add(term)
            continue
        m = _PACK_COUNT_ALIAS_RE.fullmatch(term)
        if m:
            prefix = m.group(1)
            matches = {v for v in primary_pool if v.startswith(prefix)}
            if not matches and primary_pool is not known_values:
                matches = {v for v in known_values if v.startswith(prefix)}
            if len(matches) == 1:
                resolved.add(next(iter(matches)))
                continue
        if scoped_values and term.endswith('味') and len(term) >= 3 and term[:-1] in primary_pool:
            resolved.add(term[:-1])
            continue
        resolved.add(term)
    return resolved


def _sibling_scope_values(required: set[str], offers: list[dict], all_offer_vals: list[set[str]]) -> set[str]:
    if not required or not offers:
        return set()
    matched_products: set[str] = set()
    for offer, vals in zip(offers, all_offer_vals):
        if required <= vals:
            pid = offer.get('productId')
            if isinstance(pid, str) and pid:
                matched_products.add(pid)
            elif offer.get('title'):
                matched_products.add(normalize_spec(offer['title']))
    if not matched_products:
        return set()
    scoped: set[str] = set()
    for offer, vals in zip(offers, all_offer_vals):
        pid = offer.get('productId')
        key = pid if (isinstance(pid, str) and pid) else normalize_spec(offer.get('title', ''))
        if key in matched_products:
            attrs = offer.get('attributes') or {}
            if attrs:
                scoped.update(normalize_spec(str(val)) for val in attrs.values() if val)
            else:
                scoped.update(v for v in vals if ':' not in v)
    return scoped


@dataclass(frozen=True)
class SpecConstraints:
    required: frozenset = frozenset()
    forbidden: frozenset = frozenset()
    ambiguous: bool = False
    axes: dict = field(default_factory=dict, compare=False)
    corpus_free_of: frozenset = frozenset()

    @property
    def active(self) -> bool:
        return bool(self.required or self.forbidden or self.ambiguous)

    def accepts_values(self, actual: set[str]) -> bool:
        return (
            not self.ambiguous
            and self.required <= actual
            and not (self.forbidden & actual)
            and all(
                any(_spec_dimension(v, self.axes) == _spec_dimension(term, self.axes) for v in actual)
                for term in self.forbidden
            )
        )

    def accepts_offer_corpus(self, offer: dict) -> bool:
        if not self.corpus_free_of:
            return True
        doc = normalize_spec((offer.get('title') or '') + ' ' + (offer.get('description') or ''))
        return all(
            any(marker in doc for marker in (f'不含{ing}', f'无{ing}', f'零{ing}', f'0{ing}', f'{ing}友好'))
            for ing in self.corpus_free_of
        )

    def accepts(self, offer: dict) -> bool:
        return self.accepts_values(offer_values(offer)) and self.accepts_offer_corpus(offer)


def _extract_specs(question: str, vocabulary: set[str], norm_titles: list[str], atom_regex: re.Pattern, norm_corpus: tuple[str, ...]) -> SpecConstraints:
    text = normalize_spec(question)
    terms = set(vocabulary)
    corpus_free_of: set[str] = set()
    terms.update(_UNIT_TERM_RE.findall(text))
    for cue_match in _SPEC_CUES.finditer(text):
        cue = cue_match.group()
        if _is_false_lexical_cue(text, cue_match.start(), cue_match.end(), cue):
            continue
        explicit_attribute = cue in ('规格为', '规格是')
        explicit_negative = NEGATIVE_RE.fullmatch(cue) is not None
        tail = _PUNCT_SPLIT_RE.split(text[cue_match.end():cue_match.end() + 40], 1)[0]
        token = _SPEC_CUES.split(tail, 1)[0]
        if not token:
            continue
        if not explicit_attribute and not explicit_negative:
            token = _DEMONSTRATIVE_PREFIX_RE.sub('', _SHOPPING_VERB_RE.sub('', token))
        elif explicit_negative:
            token = _DEMONSTRATIVE_PREFIX_RE.sub('', token)
        original_token = token
        token = _QTY_PREFIX_RE.sub('', token)
        starts_attribute = any(token.startswith(v) for v in vocabulary) or bool(_STARTS_ATTR_RE.match(token))
        if original_token != token and not starts_attribute:
            continue
        for norm_title in norm_titles:
            if norm_title and norm_title in token:
                token = token.split(norm_title, 1)[0]
        token = token.rstrip('的也')
        if not token:
            continue
        if cue == '不含' and norm_corpus:
            ing_match = _INGREDIENT_MOD_RE.fullmatch(token)
            if ing_match:
                ing = ing_match.group(1)
                if ing not in vocabulary and any(
                    any(m in doc for m in (f'不含{ing}', f'无{ing}', f'零{ing}', f'0{ing}', f'{ing}友好'))
                    for doc in norm_corpus
                ):
                    corpus_free_of.add(ing)
                    continue
        cursor = 0
        for attribute in atom_regex.finditer(token):
            value = _CONJ_PREFIX_RE.sub('', attribute.group())
            if value and value not in _META_SPEC_WORDS:
                terms.add(value)
            cursor = attribute.end()
        raw_remainder = token[cursor:]
        remainder = _CONJ_PREFIX_RE.sub('', raw_remainder).rstrip('的也')
        if cursor > 0 and remainder and (_WRAPPER_SUFFIX_RE.fullmatch(remainder) or _TRAILING_BUY_QTY_RE.fullmatch(remainder)):
            remainder = ''
        product_name = any(remainder and remainder in nt for nt in norm_titles)
        if not product_name and cursor > 0 and not explicit_attribute and not explicit_negative and raw_remainder.startswith('的'):
            product_name = _looks_like_catalog_product_name(remainder, norm_titles)
        is_price = bool(remainder and _PRICE_CLAUSE_RE.match(remainder))
        allow_remainder = explicit_attribute or (
            (explicit_negative or cue in ('只要', '换成', '改成', '改为') or (cue == '要' and cursor > 0))
            and len(remainder) <= 12
        )
        if remainder and not product_name and not is_price and not _MERCHANT_SCOPE_RE.search(remainder) and allow_remainder:
            terms.add(remainder)
    if not terms:
        return SpecConstraints(corpus_free_of=frozenset(corpus_free_of))
    pattern = re.compile('|'.join(re.escape(v) for v in sorted(terms, key=lambda v: (-len(v), v))))
    required: set[str] = set()
    forbidden: set[str] = set()
    ambiguous = bool(_AMBIG_NEG_RE.search(text))
    for match in pattern.finditer(text):
        term = match.group()
        if term.isascii() and (_ASCII_LEFT_RE.search(text[:match.start()]) or _ASCII_RIGHT_RE.match(text[match.end():])):
            continue
        clause = _SPEC_CLAUSE_SPLIT_RE.split(text[:match.start()])[-1]
        cues = [cm for cm in _SPEC_CUES.finditer(clause) if not _is_false_lexical_cue(clause, cm.start(), cm.end(), cm.group())]
        negative = bool(cues and NEGATIVE_RE.fullmatch(cues[-1].group()))
        if _NEG_FOLLOW_RE.match(text[match.end():]) or _NEG_ALL_SUFFIX_RE.search(_PUNCT_SPLIT_RE.split(text[match.end():])[0]):
            negative = True
        (forbidden if negative else required).add(term)
    return SpecConstraints(frozenset(required), frozenset(forbidden), ambiguous or bool(required & forbidden), corpus_free_of=frozenset(corpus_free_of))


def spec_constraints(
    question: str,
    history: list[dict],
    offers: list[dict],
    followup: re.Pattern = FOLLOWUP,
    *,
    _precomputed_values: list[set[str]] | None = None,
) -> SpecConstraints:
    """从当前问题、多轮历史与候选商品规格词表确定性提取 SKU 规格约束。"""
    all_offer_vals = _precomputed_values if _precomputed_values is not None else [offer_values(o) for o in offers]
    known_values = set().union(*all_offer_vals) if all_offer_vals else set()
    atomic_known: set[str] = set()
    for offer, vals in zip(offers, all_offer_vals):
        attrs = offer.get('attributes') or {}
        if attrs:
            atomic_known.update(normalize_spec(str(v)) for v in attrs.values() if v)
        else:
            atomic_known.update(v for v in vals if ':' not in v)
    alias_known = atomic_known or known_values
    vocabulary = {v for v in known_values if len(v) >= 2}
    norm_titles = sorted({normalize_spec(o['title']) for o in offers if o.get('title')}, key=len, reverse=True)
    norm_corpus = tuple({
        normalize_spec((o.get('title') or '') + ' ' + (o.get('description') or ''))
        for o in offers
        if o.get('title') or o.get('description')
    })
    atoms = '|'.join(re.escape(v) for v in sorted(vocabulary, key=lambda v: (-len(v), v)))
    atom_regex = re.compile((atoms + '|' if atoms else '') + r'\d+(?:\.\d+)?(?:ml|kg|cm|mm|l|g|码)|.{1,12}?(?:装|色(?!温)|码|杯|号|型)')
    current = _extract_specs(question, vocabulary, norm_titles, atom_regex, norm_corpus)
    req_known = set(current.required) & known_values
    scoped_vals = _sibling_scope_values(req_known, offers, all_offer_vals)
    required = _resolve_pack_count_aliases(set(current.required), alias_known, scoped_vals)
    new_known = (required & known_values) - req_known
    if new_known:
        scoped_vals = _sibling_scope_values(new_known, offers, all_offer_vals) or scoped_vals
        required = _resolve_pack_count_aliases(required, alias_known, scoped_vals)
    forbidden = _resolve_pack_count_aliases(set(current.forbidden), alias_known, scoped_vals)
    corpus_free_of = set(current.corpus_free_of)
    labels: dict[str, set[str]] = {}
    for offer in offers:
        entries = list((offer.get('attributes') or {}).items())
        for part in _SPEC_SPLIT_RE.split(normalize_spec(offer.get('specKey', ''))):
            if ':' in part:
                entries.append(part.rsplit(':', 1))
        for name, value in entries:
            labels.setdefault(normalize_spec(str(value)), set()).add(normalize_spec(str(name)))
    catalog_axes = {v: next(iter(names)) for v, names in labels.items() if len(names) == 1}
    axes = {_spec_dimension(v, catalog_axes) for v in required | forbidden}
    ambiguous = current.ambiguous or bool(required & forbidden)
    if followup.search(question):
        for previous in reversed([h['content'] for h in history if isinstance(h, dict) and h.get('role') == 'user' and isinstance(h.get('content'), str)]):
            inherited = _extract_specs(previous, vocabulary, norm_titles, atom_regex, norm_corpus)
            inh_scope = scoped_vals or _sibling_scope_values(set(inherited.required) & known_values, offers, all_offer_vals)
            inh_req = _resolve_pack_count_aliases(set(inherited.required), alias_known, inh_scope)
            inh_forb = _resolve_pack_count_aliases(set(inherited.forbidden), alias_known, inh_scope)
            new_axes = {_spec_dimension(v, catalog_axes) for v in (inh_req | inh_forb)} - axes
            required.update(v for v in inh_req if _spec_dimension(v, catalog_axes) in new_axes)
            forbidden.update(v for v in inh_forb if _spec_dimension(v, catalog_axes) in new_axes)
            corpus_free_of.update(inherited.corpus_free_of)
            if new_axes:
                ambiguous = ambiguous or inherited.ambiguous or bool(inh_req & inh_forb)
            axes.update(new_axes)
            if not followup.search(previous):
                break
    ambiguous = ambiguous or bool(forbidden - known_values)
    return SpecConstraints(frozenset(required), frozenset(forbidden), ambiguous, catalog_axes, frozenset(corpus_free_of))


# --- 预算、数量与组合槽位解析 ---

def chinese_integer(raw: str) -> int:
    if not isinstance(raw, str) or not raw:
        raise ValueError('无效中文数字')
    if raw.isdigit():
        if len(raw) > 18:
            raise ValueError('数字超限')
        return int(raw)
    digits = {'零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9}
    units = {'十': 10, '百': 100, '千': 1000}
    total = section = number = last_unit = 0
    saw_zero = False
    for char in raw:
        if char in digits:
            val = digits[char]
            if val == 0:
                saw_zero = True
                number = 0
            else:
                number = val
        elif char == '万':
            total += (section + number) * 10000
            section = number = 0
            last_unit = 10000
            saw_zero = False
        elif char in units:
            unit = units[char]
            section += (number or 1) * unit
            number = 0
            last_unit = unit
            saw_zero = False
        else:
            raise ValueError('无效中文数字')
    if number > 0 and last_unit >= 100 and not saw_zero:
        number *= last_unit // 10
    return total + section + number


def budget_intent(question: str) -> tuple[int | None, str]:
    clean_q = _sanitize_text(question)
    if not clean_q:
        return None, 'UNSPECIFIED'
    patterns = (
        (r'(?:预算|上限)(?:\s*(?:是|为|在|控制在|卡在|只有|仅有|仅|就|定在|' + _BUDGET_CHANGE_VERBS + r'))?\s*(' + NUMBER + r')\s*' + CURRENCY + r'?整?', False),
        (r'(?:预算|上限)[^，。！？,!?]{0,12}' + _BUDGET_CHANGE_VERBS + r'\s*(' + NUMBER + r')\s*' + CURRENCY + r'?整?', False),
        (r'(?:不要超过|不超过|最多|不到)\s*(' + NUMBER + r')\s*' + CURRENCY + r'整?', False),
        (r'(?:低于|少于)\s*(' + NUMBER + r')\s*' + CURRENCY + r'整?', True),
        (r'(' + NUMBER + r')\s*' + CURRENCY + r'整?\s*(?:以内|以下|之内|内)', False),
    )
    marker = bool(re.search(
        r'预算|不要超过|不超过|最多|不到|低于|少于|上限|' + CURRENCY + r'\s*(?:以内|以下|之内|左右|上下|内)|'
        r'(?:\d+|[零〇一二两三四五六七八九十百千万]+)\s*[到至~-]\s*(?:\d+|[零〇一二两三四五六七八九十百千万]+)\s*' + CURRENCY,
        clean_q,
    ))
    if re.search(UNCERTAIN + CURRENCY, clean_q) or APPROX_BUDGET_RE.search(clean_q):
        return None, 'AMBIGUOUS'
    amounts: list[int] = []
    for pattern, strict_upper in patterns:
        for raw in re.findall(pattern, clean_q):
            if len(raw) > 20:
                return None, 'INVALID'
            try:
                if re.fullmatch(r'\d+(?:\.\d{1,2})?', raw):
                    amount = Decimal(raw)
                elif re.fullmatch(r'[零〇一二两三四五六七八九十百千万]+(?:点[零〇一二两三四五六七八九]{1,2})?', raw):
                    whole, _, fraction = raw.partition('点')
                    frac_digits = ''.join(str(chinese_integer(c)) for c in fraction)
                    amount = Decimal(chinese_integer(whole)) + Decimal('0.' + frac_digits if frac_digits else '0')
                else:
                    return None, 'INVALID'
                cents = int(amount * 100)
                if strict_upper:
                    if not 0 < cents <= 100000000:
                        return None, 'INVALID'
                    cents -= 1
                elif not 0 <= cents <= 100000000:
                    return None, 'INVALID'
                amounts.append(cents)
            except (InvalidOperation, ValueError):
                return None, 'INVALID'
    if not amounts:
        if _BUDGET_CLEAR_RE.search(clean_q):
            return None, 'UNSPECIFIED'
        return None, ('AMBIGUOUS' if marker else 'UNSPECIFIED')
    return (amounts[0], 'VALID') if len(set(amounts)) == 1 else (None, 'AMBIGUOUS')


def _parse_single_quantity(raw: str) -> tuple[int | None, str]:
    if not isinstance(raw, str) or not raw or len(raw) > 12:
        return None, 'INVALID'
    if raw.isdigit():
        if len(raw) > 9:
            return None, 'INVALID'
        value = int(raw)
    elif re.fullmatch(r'\d+\.\d+', raw):
        return None, 'INVALID'
    else:
        try:
            value = chinese_integer(raw)
        except ValueError:
            return None, 'INVALID'
    return (value, 'VALID') if 1 <= value <= 99 else (None, 'INVALID')


def quantity_intent(question: str) -> tuple[int | None, str]:
    clean_q = _sanitize_text(question)
    if not clean_q:
        return None, 'UNSPECIFIED'
    core = _SERVICE_TAIL_RE.split(clean_q, 1)[0]
    cleaned = _QTY_OVERRIDE_OLD_RE.sub('', _NESTED_PACK_RE.sub(r'\1', re.sub(r'换一个|换一款|还有一个选择', '', core)))
    if re.search(UNCERTAIN_QTY + QUANTITY_UNIT, cleaned):
        return None, 'AMBIGUOUS'
    matches = QUANTITY_PATTERN.findall(cleaned)
    if not matches:
        return None, 'UNSPECIFIED'
    if len(matches) != 1:
        if EXPLICIT_COMBO_RE.search(cleaned):
            parsed = [_parse_single_quantity(m) for m in matches]
            if all(state == 'VALID' and val == 1 for val, state in parsed):
                return None, 'UNSPECIFIED'
        return None, 'AMBIGUOUS'
    return _parse_single_quantity(matches[0])


def extract_demand_clause(question: str) -> str:
    clean_q = _sanitize_text(question)
    if not clean_q:
        return ''
    trimmed = _SERVICE_TAIL_RE.split(clean_q, 1)[0].strip() or clean_q
    clauses = [c.strip() for c in _CLAUSE_SPLIT_RE.split(trimmed) if c.strip()]
    if len(clauses) <= 1:
        return trimmed
    demand_parts = [c for c in clauses if _DEMAND_CUE_RE.search(c)]
    return ' '.join(demand_parts) if demand_parts else clauses[-1]


_DIRECT_AND_COMBO_RE = re.compile(
    r'(?:帮我|给我)?(?:推荐|挑|选|找|想买|要买|买点?|来[点些份]?)\s*'
    r'([\u3400-\u9fffA-Za-z0-9]{2,14})\s*(?:和|以及|与|加上)\s*([\u3400-\u9fffA-Za-z0-9]{2,14})'
)
_VAGUE_COMBO_TOKEN_RE = re.compile(r'^(?:喝的|吃的|用的|穿的|玩的|东西|商品|其他|别的)$')


def extract_combo_clauses(question: str, *, is_comparison: bool = False) -> tuple[str, ...]:
    clean_q = _sanitize_text(question)
    if is_comparison or not clean_q:
        return ()
    if not EXPLICIT_COMBO_RE.search(clean_q):
        core = _SERVICE_TAIL_RE.split(clean_q, 1)[0].strip()
        m = _DIRECT_AND_COMBO_RE.search(core)
        if not m:
            return ()
        p1 = _COMBO_PURPOSE_TAIL_RE.sub('', m.group(1).strip(' ，,。；;的')).strip()
        p2 = _COMBO_PURPOSE_TAIL_RE.sub('', m.group(2).strip(' ，,。；;的')).strip()
        if (
            len(p1) >= 2
            and len(p2) >= 2
            and p1 != p2
            and not _VAGUE_COMBO_TOKEN_RE.match(p1)
            and not _VAGUE_COMBO_TOKEN_RE.match(p2)
        ):
            return (p1, p2)
        return ()
    core = _SERVICE_TAIL_RE.split(clean_q, 1)[0].strip()
    clauses = [c.strip() for c in _CLAUSE_SPLIT_RE.split(core) if c.strip()]
    combo_clause = next((c for c in reversed(clauses) if EXPLICIT_COMBO_RE.search(c)), core)
    body = re.sub(
        r'(?:总?预算(?:卡在|控制在|在|为|是)?\s*' + NUMBER + r'\s*' + CURRENCY + r'?\s*(?:以内|以下|之内|内)?|'
        + NUMBER + r'\s*' + CURRENCY + r'\s*(?:以内|以下|之内|内))',
        '',
        combo_clause,
    )
    body = re.sub(
        r'^.*?(?:帮我(?:配齐|搭一份|搭一套|搭配买?|配|搭)|想(?:同时买|搭配买?)|搭配买?|配齐|搭一份|搭一套|配一套|同时买|组合买?)',
        '',
        body,
    ).strip()
    body = _COMBO_PURPOSE_TAIL_RE.sub('', body).strip()
    cleaned_parts: list[str] = []
    for part in _COMBO_SPLIT_RE.split(body):
        p = _COMBO_PURPOSE_TAIL_RE.sub('', re.sub(r'^[一1]\s*' + QUANTITY_UNIT, '', part.strip(' ，,。；;的')).strip()).strip()
        if len(p) >= 2 and p not in cleaned_parts:
            cleaned_parts.append(p)
    return tuple(cleaned_parts[:3]) if len(cleaned_parts) >= 2 else ()


def is_unresolved_reference(question: str, user_history: list[str], retrieval_query: str = '') -> bool:
    if user_history:
        return False
    clean_q = _sanitize_text(question)
    rq = _sanitize_text(retrieval_query, max_chars=_MAX_RETRIEVAL_QUERY_CHARS)
    if rq and rq != clean_q:
        return False
    clauses = [c.strip() for c in _CLAUSE_SPLIT_RE.split(clean_q) if c.strip()]
    if not clauses or not _UNRESOLVED_HEADLESS_RE.search(clauses[-1]):
        return False
    return not any(not _GREETING_ONLY_RE.fullmatch(c) for c in clauses[:-1])


def _join_bounded_retrieval_query(selected_prev: list[str], question: str) -> str:
    joined = ' '.join(selected_prev + [question])
    if len(joined) <= _MAX_RETRIEVAL_QUERY_CHARS:
        return joined
    if not selected_prev:
        return question[:_MAX_RETRIEVAL_QUERY_CHARS]
    q_tail = question[:_MAX_RETRIEVAL_QUERY_CHARS]
    remaining = _MAX_RETRIEVAL_QUERY_CHARS - len(q_tail) - 1
    if remaining <= 0:
        return q_tail
    anchor = selected_prev[0][:remaining].strip()
    return f'{anchor} {q_tail}'[:_MAX_RETRIEVAL_QUERY_CHARS] if anchor else q_tail


@dataclass(frozen=True)
class ConversationSlotState:
    budget_cent: int | None
    budget_state: str
    quantity: int | None
    quantity_state: str
    spec_preferences: tuple[str, ...]
    spec_exclusions: tuple[str, ...]
    is_followup: bool
    is_comparison: bool
    is_topic_switch: bool
    is_combo: bool
    is_price_sort_asc: bool
    is_single_item_intent: bool
    unresolved_reference: bool
    clean_retrieval_query: str
    demand_clause: str
    combo_clauses: tuple[str, ...]
    same_store_only: bool = False


def track_slots(
    question: str,
    history: list[dict],
    *,
    retrieval_query: str = '',
    specs: SpecConstraints | None = None,
) -> ConversationSlotState:
    """从对话历史与当前问题确定性构建结构化槽位状态。"""
    clean_q = _sanitize_text(question)
    clean_rq = _sanitize_text(retrieval_query, max_chars=_MAX_RETRIEVAL_QUERY_CHARS)
    user_history = _extract_user_history(history)
    explicit_switch = bool(TOPIC_SWITCH.search(clean_q))
    has_followup_cue = bool(FOLLOWUP.search(clean_q))
    is_followup = bool(has_followup_cue and not explicit_switch)
    is_topic_switch = bool(user_history) and (explicit_switch or not has_followup_cue)

    budget = budget_intent(clean_q)
    quantity = quantity_intent(clean_q)
    budget_cleared = bool(_BUDGET_CLEAR_RE.search(clean_q)) and budget[1] == 'UNSPECIFIED'
    quantity_cleared = bool(_QUANTITY_CLEAR_RE.search(clean_q)) and quantity[1] == 'UNSPECIFIED'
    same_store_cleared = bool(_SAME_STORE_CLEAR_RE.search(clean_q))
    same_store_only = bool(_SAME_STORE_RE.search(clean_q)) and not same_store_cleared
    keep_budget_ref = (
        budget[1] == 'AMBIGUOUS'
        and bool(BUDGET_KEEP.search(clean_q))
        and not re.search(UNCERTAIN + CURRENCY, clean_q)
        and not APPROX_BUDGET_RE.search(clean_q)
        and not re.search(NUMBER + r'\s*' + CURRENCY, clean_q)
    )
    if is_followup and user_history:
        for previous in reversed(user_history):
            prev_is_switch = bool(TOPIC_SWITCH.search(previous))
            if not budget_cleared:
                if budget[1] == 'UNSPECIFIED':
                    prev_budget = budget_intent(previous)
                    if prev_budget[1] == 'UNSPECIFIED' and _BUDGET_CLEAR_RE.search(previous):
                        budget_cleared = True
                    else:
                        budget = prev_budget
                elif keep_budget_ref and budget[1] == 'AMBIGUOUS':
                    inherited = budget_intent(previous)
                    if inherited[1] == 'VALID':
                        budget = inherited
                    elif inherited[1] == 'UNSPECIFIED' and _BUDGET_CLEAR_RE.search(previous):
                        budget = (None, 'UNSPECIFIED')
                        budget_cleared = True
            if not quantity_cleared and quantity[1] == 'UNSPECIFIED':
                prev_qty = quantity_intent(previous)
                if prev_qty[1] == 'UNSPECIFIED' and _QUANTITY_CLEAR_RE.search(previous):
                    quantity_cleared = True
                else:
                    quantity = prev_qty
            if not same_store_cleared and not same_store_only:
                if _SAME_STORE_CLEAR_RE.search(previous):
                    same_store_cleared = True
                elif _SAME_STORE_RE.search(previous):
                    same_store_only = True
            if prev_is_switch or not FOLLOWUP.search(previous):
                break

    if clean_rq:
        clean_query = clean_rq
    elif is_followup and user_history:
        chain: list[str] = []
        for prev in reversed(user_history[-6:]):
            chain.append(prev)
            if TOPIC_SWITCH.search(prev) or not FOLLOWUP.search(prev):
                break
        chain.reverse()
        selected_prev = [t for idx, t in enumerate(chain) if idx == 0 or not _META_ONLY_TURN_RE.fullmatch(t.strip())]
        clean_query = _join_bounded_retrieval_query(selected_prev, clean_q)
    else:
        clean_query = clean_q[:_MAX_RETRIEVAL_QUERY_CHARS]

    if same_store_only:
        stripped_query = _SAME_STORE_STRIP_RE.sub(' ', clean_query)
        stripped_query = _INLINE_WS_RE.sub(' ', stripped_query).strip(' ，,。；;')
        if stripped_query:
            clean_query = stripped_query

    is_comparison = bool(COMPARISON_RE.search(clean_q))
    is_price_sort_asc = bool(PRICE_SORT_ASC_RE.search(clean_q))
    combo_clauses = extract_combo_clauses(clean_q, is_comparison=is_comparison)
    if not combo_clauses and is_followup and user_history and not is_comparison:
        for prev in reversed(user_history[-4:]):
            inherited_combo = extract_combo_clauses(prev, is_comparison=False)
            if inherited_combo:
                combo_clauses = inherited_combo
                break
            if TOPIC_SWITCH.search(prev):
                break
    is_combo = bool(combo_clauses) and quantity[0] in (None, 1)

    effective_qty, effective_qty_state = quantity
    if is_combo and effective_qty == 1:
        effective_qty, effective_qty_state = None, 'UNSPECIFIED'

    is_single_item_intent = (
        not is_combo
        and not MULTI_OPT_RE.search(clean_q)
        and (effective_qty is not None or is_price_sort_asc or bool(SINGULAR_BUY_RE.search(clean_q)))
    )
    unresolved = is_unresolved_reference(clean_q, user_history, retrieval_query=clean_rq)
    demand = extract_demand_clause(clean_query if (is_followup and not clean_rq) else clean_q)
    return ConversationSlotState(
        budget_cent=budget[0],
        budget_state=budget[1],
        quantity=effective_qty,
        quantity_state=effective_qty_state,
        spec_preferences=tuple(sorted(specs.required)) if specs is not None else (),
        spec_exclusions=tuple(sorted(specs.forbidden)) if specs is not None else (),
        is_followup=is_followup,
        is_comparison=is_comparison,
        is_topic_switch=is_topic_switch,
        is_combo=is_combo,
        is_price_sort_asc=is_price_sort_asc,
        is_single_item_intent=is_single_item_intent,
        unresolved_reference=unresolved,
        clean_retrieval_query=clean_query,
        demand_clause=demand,
        combo_clauses=combo_clauses,
        same_store_only=same_store_only,
    )


def parse_purchase_constraints(
    question: str,
    history: list[dict],
    offers: list[dict],
    *,
    retrieval_query: str = '',
    knowledge_only: bool = False,
) -> tuple[PurchaseConstraintModel, SpecConstraints, list[set[str]]]:
    """Stage 1 统一意图解析入口：产出强类型 PurchaseConstraintModel 与规格核验器。"""
    slot = track_slots(question, history, retrieval_query=retrieval_query)
    if knowledge_only:
        model = PurchaseConstraintModel(
            purchase_mode='EXPLORE',
            budget_cent=None,
            budget_state='NONE',
            quantity=None,
            quantity_state='NONE',
            is_followup=slot.is_followup,
            is_topic_switch=slot.is_topic_switch,
            clean_retrieval_query=slot.clean_retrieval_query,
            demand_clause=slot.demand_clause,
        )
        return model, SpecConstraints(), []

    precomputed_vals = [offer_values(o) for o in offers]
    specs = spec_constraints(question, history, offers, FOLLOWUP, _precomputed_values=precomputed_vals)
    if slot.is_combo and len(slot.combo_clauses) >= 2:
        mode = 'BUNDLE'
    elif slot.is_single_item_intent:
        mode = 'SINGLE'
    else:
        mode = 'EXPLORE'
    model = PurchaseConstraintModel(
        purchase_mode=mode,
        budget_cent=slot.budget_cent,
        budget_state=slot.budget_state,
        quantity=slot.quantity,
        quantity_state=slot.quantity_state,
        required_groups=slot.combo_clauses if mode == 'BUNDLE' else (),
        required_specs=specs.required,
        forbidden_specs=specs.forbidden,
        corpus_free_of=specs.corpus_free_of,
        spec_ambiguous=specs.ambiguous,
        spec_axes=specs.axes,
        price_sort_asc=slot.is_price_sort_asc,
        is_comparison=slot.is_comparison,
        is_followup=slot.is_followup,
        is_topic_switch=slot.is_topic_switch,
        unresolved_reference=slot.unresolved_reference,
        clean_retrieval_query=slot.clean_retrieval_query,
        demand_clause=slot.demand_clause,
        same_store_only=slot.same_store_only,
    )
    return model, specs, precomputed_vals
