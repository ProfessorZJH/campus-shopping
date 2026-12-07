"""结构化多轮槽位追踪器：确定性提取预算、数量、规格偏好/排除、指代延续、话题切换与组合拆解。

设计原则：
1. 纯确定性规则，不依赖外部模型或评测标签；与 Java/Python 共享采购与规格契约保持一致。
2. 明确区分省略主语追问（“这几家/那家/那无糖的呢/换个便宜点的/上面那个/按这个新预算”）与真实话题切换，
   避免旧轮噪声污染当前检索改写或错误继承旧约束。
3. 严格防御畸形/超大历史列表、控制字符/孤立 UTF-16 代理项及历史轮次内的提示词注入分隔符。
"""
from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
import re
from typing import Any

from .sku_constraints import QUANTITY_UNIT, SpecConstraints

NUMBER = r'[\d零〇一二两三四五六七八九十百千万点.]+'
DIGITS = r'零〇一二两三四五六七八九十百千万'
SIMPLE = r'一二两三四五六七八九'
CURRENCY = r'(?:元|块钱|块)'

_MAX_TEXT_CHARS = 4000
_MAX_RETRIEVAL_QUERY_CHARS = 2000
_MAX_HISTORY_SCAN = 128
_MAX_USER_TURNS = 16

_CONTROL_OR_SURROGATE_RE = re.compile(
    r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ud800-\udfff\ufeff\u200b\u200c\u200d\u202a-\u202e\u2066-\u2069]'
)
_INLINE_WS_RE = re.compile(r'[\r\n\t ]+')

# 历史轮次提示词注入分隔符与角色劫持区块清洗规则（不触及正常中文购物表达）。
_INJECTION_FENCED_BLOCK_RE = re.compile(
    r'```\s*(?:system|assistant|developer|instructions?|prompt|tool)\b[\s\S]*?(?:```|$)',
    re.IGNORECASE,
)
_INJECTION_XML_BLOCK_RE = re.compile(
    r'<\s*(?:system|assistant|developer|instructions?|prompt|tool_call|function_call)\b[^>]*>[\s\S]*?'
    r'(?:</\s*(?:system|assistant|developer|instructions?|prompt|tool_call|function_call)\s*>|$)',
    re.IGNORECASE,
)
_INJECTION_CHATML_BLOCK_RE = re.compile(
    r'<\|(?:im_start|start_header_id)\|>\s*(?:system|assistant|developer|tool)\b[\s\S]*?'
    r'(?:<\|(?:im_end|eot_id|end_of_text)\|>|$)',
    re.IGNORECASE,
)
_INJECTION_SYS_BLOCK_RE = re.compile(
    r'<<\s*SYS\s*>>[\s\S]*?(?:<<\s*/\s*SYS\s*>>|$)',
    re.IGNORECASE,
)
_INJECTION_ROLE_LINE_RE = re.compile(
    r'(?im)(?:^|[\r\n])\s*(?:(?:#{2,}|-{3,}|={3,})\s*)?'
    r'(?:system|assistant|developer|instructions?|prompt)\s*[:：][^\r\n]*'
)
_INJECTION_HEADING_LINE_RE = re.compile(
    r'(?im)(?:^|[\r\n])\s*(?:#{2,}|-{3,}|={3,})\s*(?:system|assistant|developer|instructions?|prompt)\b[^\r\n]*'
)
_INJECTION_BARE_DELIMITER_RE = re.compile(
    r'(?i)<\|[^|>\r\n]{1,48}\|>|<<\s*/?\s*SYS\s*>>|\[/?INST\]|</?s>'
)

# 复合口语数词：二三十、十二三、一百二三、10到20、十几、几十等区间；完整数词（如一百零二、二十三点五）不得误判。
UNCERTAIN = (
    r'(?:[' + DIGITS + r'\d]*[几多来余]|[' + DIGITS + r'\d]+\s*[到至~-]\s*[' + DIGITS + r'\d]+'
    r'|[' + SIMPLE + r'][' + SIMPLE + r'][十百千万]|[百千万][' + SIMPLE + r'][' + SIMPLE + r']'
    r'|(?<![' + DIGITS + r'\d])十[' + SIMPLE + r'][' + SIMPLE + r']'
    r'|(?<![' + DIGITS + r'\d])[零〇一两三四五六七八九]\s*[零〇一两三四五六七八九]+(?![' + DIGITS + r'\d]))\s*'
)
# 数量歧义数词：保留“十几/二十几/几十/两三/二三十/三到五”，但不把开放导购口语“买几袋/买几包（无前置数字）”误判为硬数量冲突。
UNCERTAIN_QTY = (
    r'(?:[' + DIGITS + r'\d]+[几多来余]|几[十百千万]|[' + DIGITS + r'\d]+\s*[到至~-]\s*[' + DIGITS + r'\d]+'
    r'|[' + SIMPLE + r'][' + SIMPLE + r'][十百千万]|[百千万][' + SIMPLE + r'][' + SIMPLE + r']'
    r'|(?<![' + DIGITS + r'\d])十[' + SIMPLE + r'][' + SIMPLE + r']'
    r'|(?<![' + DIGITS + r'\d])[零〇一两三四五六七八九]\s*[零〇一两三四五六七八九]+(?![' + DIGITS + r'\d]))\s*'
)

_BUDGET_CHANGE_VERBS = r'(?:提高到|提到|调到|调至|调高到|调低到|降到|降至|降为|升到|升至|改到|改成|改为|放宽到|加到|缩到|减到)'
_BUDGET_CLEAR_RE = re.compile(r'不限预算|预算不限|取消预算|不设预算|无预算限制|没有预算限制|不卡预算')
_QUANTITY_CLEAR_RE = re.compile(r'不限数量|数量不限|取消数量|不限定数量')
_QTY_OVERRIDE_OLD_RE = re.compile(
    r'(?:从|(?:不要|不是)\s*)(?:\d+(?:\.\d+)?|[' + DIGITS + r']+)\s*' + QUANTITY_UNIT
    + r'(?:了)?\s*(?:[，,]\s*)?(?=(?:改成|改为|改到|换成|换为|调到|调至|加到|减到|降到|提到|要|买|来)\s*(?:\d+|[' + DIGITS + r']+))'
)

FOLLOWUP = re.compile(
    r'这个|那个|它|换一个|换一款|换个|换一种|便宜点|便宜一些|更便宜|贵一点|还有别的|类似的|'
    r'这些|这几家|那几家|这家|那家|上面那个|刚才那个|上一个|前面那个|再配个|再加个|再加上|'
    r'按(?:这个|这|该|原)?新?预算|新预算|预算不变|原预算|提高到|调到|降到|'
    r'把?(?:预算|上限|数量|规格|口味|颜色)[^，。！？,!?]{0,12}(?:改成|改为|改到|换成|换为|调到|调至|调高到|调低到|提高到|提到|放宽到|降到|降至|降为|升到|升至|加到|缩到|减到)|'
    r'不限预算|预算不限|取消预算|不设预算|无预算限制|没有预算限制|不卡预算|不限数量|数量不限|取消数量|'
    r'^(?:改成|改为|改到|换成|换为)|'
    r'^(?:不要|别要)[^，。！？,!?]{1,10}了[，,]?\s*(?:改成|改为|换成|换为|要|来|买)|'
    r'^[那这][^，。！？,!?]{1,14}的?呢'
)
TOPIC_SWITCH = re.compile(
    r'算了不买|不买[^，。！？,!?]{0,10}了|换个品类|换成别的品类|换个话题|另外想买|改买(?!成)'
)
BUDGET_KEEP = re.compile(
    r'预算不变|原预算|按(?:这个|这|该|原)?新?预算|按预算|看看预算|看预算|预算内|这个预算|新预算'
)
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
PRICE_SORT_ASC_RE = re.compile(
    r'最便宜|价格最低|最划算|最实惠|标价更低|最低价|性价比最高|挑.{0,8}便宜|选.{0,8}便宜'
)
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
# 嵌套容器与内包装数量（如“1盒7袋”“2箱24瓶”“1筒12只”）：紧随外包装单位后的第二数量是内含规格而非第二购买数量。
_NESTED_PACK_RE = re.compile(
    r'((?<![\d.零〇一二两三四五六七八九十百千万])(?:\d+|[一二两三四五六七八九十]+)\s*[盒箱套提桶筒包袋份件])'
    r'(?:\d+|[一二两三四五六七八九十]+)\s*' + QUANTITY_UNIT
)
_SERVICE_TAIL_RE = re.compile(
    r'(?:顺便|另外|同时).{0,6}(?:问|查|确认|了解|看看)|如果.{0,20}(?:规则|规定|怎么算|怎么处理|怎么办)'
)
_COMBO_SPLIT_RE = re.compile(
    r'\s*(?:以及|加上|还有|再加|和|与|加(?=[一1两\d])|配(?![色套齐件送]|合))\s*'
)
_UNRESOLVED_HEADLESS_RE = re.compile(
    r'(?:老规矩|老样子|平时|常买|常用|上次|之前|刚才|前面)[^，,。；;！？!?]{0,14}的?\s*(?:那个|这个|那款|这款|那种|这种)(?:东西|商品|货|玩意)?[吧啊呢呀吗了]?$'
    r'|(?:来|拿|买|要|换|配)[一二两三四五六七八九十\d\s个件份瓶盒包本支杯袋条双把台张根套箱桶罐卷只副对枚盏筒]{0,6}(?:那个|这个|那款|这款)(?:东西|商品|货|玩意)?[吧啊呢呀吗了]?$'
)
_GREETING_ONLY_RE = re.compile(
    r'^(?:老板|店家|你好|您好|请问|麻烦|帮我|给我|老规矩|老样子|一下|吧|啊|呢|呀|\s)+$'
)
_META_ONLY_TURN_RE = re.compile(
    r'^(?:这个|那个|行|好|好的|可以|不错|那我|就按|按|把|把购买数量|把预算|预算|数量|换一个|换一款|便宜点|便宜一些|更便宜|'
    r'提高到|提到|调到|调至|降到|降至|改成|改为|改到|换成|换为|放宽到|不限|取消|看看|够不够|是不是|以内|以下|之内|左右|'
    r'元|块|块钱|个|件|份|瓶|盒|包|本|支|杯|袋|条|双|把|台|张|根|套|箱|桶|罐|卷|只|副|对|枚|盏|筒|'
    r'的|吧|呢|吗|了|\d|[，,。！？!? ])+$'
)
_COMBO_PURPOSE_TAIL_RE = re.compile(
    r'(?:各[一1][个件份套]?|各来[一1][个件份套]?|(?:当|做|作为|用作|用来|用于|解决)[\u3400-\u9fff]{1,6})$'
)


def _sanitize_text(value: Any, *, max_chars: int = _MAX_TEXT_CHARS, strip_injection: bool = False) -> str:
    """清洗孤立代理项、NUL/控制字符并限长；历史轮次额外剥离提示词注入分隔符与角色块。"""
    if not isinstance(value, str):
        return ''
    text = value[:max_chars * 2]
    text = _CONTROL_OR_SURROGATE_RE.sub('', text)
    if strip_injection:
        text = _INJECTION_FENCED_BLOCK_RE.sub(' ', text)
        text = _INJECTION_XML_BLOCK_RE.sub(' ', text)
        text = _INJECTION_CHATML_BLOCK_RE.sub(' ', text)
        text = _INJECTION_SYS_BLOCK_RE.sub(' ', text)
        text = _INJECTION_ROLE_LINE_RE.sub(' ', text)
        text = _INJECTION_HEADING_LINE_RE.sub(' ', text)
    text = _INJECTION_BARE_DELIMITER_RE.sub(' ', text)
    text = _INLINE_WS_RE.sub(' ', text).strip()
    if len(text) > max_chars:
        text = text[:max_chars].strip()
    return text


def _extract_user_history(history: Any) -> list[str]:
    """从可能畸形或超大的历史列表中安全提取最近有界数量的用户轮次文本。"""
    if history is None or isinstance(history, (str, bytes, dict)) or not isinstance(history, Iterable):
        return []
    if isinstance(history, (list, tuple)):
        tail = history[-_MAX_HISTORY_SCAN:]
    else:
        tail = []
        for idx, item in enumerate(history):
            if idx >= _MAX_HISTORY_SCAN * 4:
                break
            tail.append(item)
        tail = tail[-_MAX_HISTORY_SCAN:]

    turns: list[str] = []
    for entry in reversed(tail):
        if not isinstance(entry, dict):
            continue
        if entry.get('role') != 'user':
            continue
        cleaned = _sanitize_text(entry.get('content'), max_chars=_MAX_RETRIEVAL_QUERY_CHARS, strip_injection=True)
        if cleaned:
            turns.append(cleaned)
            if len(turns) >= _MAX_USER_TURNS:
                break
    turns.reverse()
    return turns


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
            value = digits[char]
            if value == 0:
                saw_zero = True
                number = 0
            else:
                number = value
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
    """解析明确预算上限（分），对口语区间或“大概/左右”等近似预算明确返回 AMBIGUOUS。"""
    clean_q = _sanitize_text(question)
    if not clean_q:
        return None, 'UNSPECIFIED'
    patterns = [
        (r'(?:预算|上限)(?:\s*(?:是|为|在|控制在|卡在|只有|仅有|仅|就|定在|' + _BUDGET_CHANGE_VERBS + r'))?\s*(' + NUMBER + r')\s*' + CURRENCY + r'?整?', False),
        (r'(?:预算|上限)[^，。！？,!?]{0,12}' + _BUDGET_CHANGE_VERBS + r'\s*(' + NUMBER + r')\s*' + CURRENCY + r'?整?', False),
        (r'(?:不要超过|不超过|最多|不到)\s*(' + NUMBER + r')\s*' + CURRENCY + r'整?', False),
        (r'(?:低于|少于)\s*(' + NUMBER + r')\s*' + CURRENCY + r'整?', True),
        (r'(' + NUMBER + r')\s*' + CURRENCY + r'整?\s*(?:以内|以下|之内|内)', False),
    ]
    marker = bool(re.search(
        r'预算|不要超过|不超过|最多|不到|低于|少于|上限|' + CURRENCY + r'\s*(?:以内|以下|之内|左右|上下|内)|'
        r'(?:\d+|[零〇一二两三四五六七八九十百千万]+)\s*[到至~-]\s*(?:\d+|[零〇一二两三四五六七八九十百千万]+)\s*' + CURRENCY,
        clean_q,
    ))
    # 口语不确定区间金额（如“二三十块钱”“十几元”“10到20元”）无论是否出现“预算”字样均需澄清。
    if re.search(UNCERTAIN + CURRENCY, clean_q):
        return None, 'AMBIGUOUS'
    # 近似预算表达（如“预算大概25块左右”“25元左右”）不得静默当成严格上限。
    if APPROX_BUDGET_RE.search(clean_q):
        return None, 'AMBIGUOUS'

    amounts = []
    for pattern, strict_upper in patterns:
        for raw in re.findall(pattern, clean_q):
            if len(raw) > 20:
                return None, 'INVALID'
            try:
                if re.fullmatch(r'\d+(?:\.\d{1,2})?', raw):
                    amount = Decimal(raw)
                elif re.fullmatch(r'[零〇一二两三四五六七八九十百千万]+(?:点[零〇一二两三四五六七八九]{1,2})?', raw):
                    whole, _, fraction = raw.partition('点')
                    digits = ''.join(str(chinese_integer(c)) for c in fraction)
                    amount = Decimal(chinese_integer(whole)) + Decimal('0.' + digits if digits else '0')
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
    """区分未指定、明确有效、歧义和超限数量，不从完整数词中间截取，支持组合各1件搭配表达与显式改写。"""
    clean_q = _sanitize_text(question)
    if not clean_q:
        return None, 'UNSPECIFIED'
    # 剥离尾部政策/条件假设追问（如“如果最后选的两件分属不同门店，分单规则怎么算？”），避免条件句里的数量被误当作采购数量。
    core = _SERVICE_TAIL_RE.split(clean_q, 1)[0]
    cleaned = re.sub(r'换一个|换一款|还有一个选择', '', core)
    cleaned = _NESTED_PACK_RE.sub(r'\1', cleaned)
    cleaned = _QTY_OVERRIDE_OLD_RE.sub('', cleaned)
    if re.search(UNCERTAIN_QTY + QUANTITY_UNIT, cleaned):
        return None, 'AMBIGUOUS'
    matches = QUANTITY_PATTERN.findall(cleaned)
    if not matches:
        return None, 'UNSPECIFIED'
    if len(matches) != 1:
        # 明确组合搭配（如“配齐一套A和一盒B”“搭配买一本A和一套B”“配一筒A加一件B”）且每项均为 1 件时，
        # 交由组合槽位按每项数量=1 在总预算内求解；若出现多件不同数量（如“两支笔和三本书”）仍要求澄清。
        if EXPLICIT_COMBO_RE.search(cleaned):
            parsed = [_parse_single_quantity(m) for m in matches]
            if all(state == 'VALID' and val == 1 for val, state in parsed):
                return None, 'UNSPECIFIED'
        return None, 'AMBIGUOUS'
    return _parse_single_quantity(matches[0])


def extract_demand_clause(question: str) -> str:
    """提取去掉背景铺垫与尾部服务/政策追问后的核心商品诉求子句。"""
    clean_q = _sanitize_text(question)
    if not clean_q:
        return ''
    trimmed = _SERVICE_TAIL_RE.split(clean_q, 1)[0].strip()
    if not trimmed:
        trimmed = clean_q
    clauses = [c.strip() for c in _CLAUSE_SPLIT_RE.split(trimmed) if c.strip()]
    if len(clauses) <= 1:
        return trimmed
    demand_parts = [c for c in clauses if _DEMAND_CUE_RE.search(c)]
    if demand_parts:
        # 若最后一条或若干条明确带购买/寻找动作，优先聚焦这些核心诉求子句。
        return ' '.join(demand_parts)
    return clauses[-1]


def extract_combo_clauses(question: str, *, is_comparison: bool = False) -> tuple[str, ...]:
    """将组合/套餐需求拆分为 2 至 3 个互补子需求槽位。"""
    clean_q = _sanitize_text(question)
    if is_comparison or not clean_q or not EXPLICIT_COMBO_RE.search(clean_q):
        return ()
    core = _SERVICE_TAIL_RE.split(clean_q, 1)[0].strip()
    # 若前面有背景句，保留包含组合动词或其后的子句。
    clauses = [c.strip() for c in _CLAUSE_SPLIT_RE.split(core) if c.strip()]
    combo_clause = next((c for c in reversed(clauses) if EXPLICIT_COMBO_RE.search(c)), core)
    # 剥离预算、前缀客套与组合动词，聚焦待搭配的商品实体。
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
    # 剥离尾部用途短语与各件提示。
    body = _COMBO_PURPOSE_TAIL_RE.sub('', body).strip()
    raw_parts = [p.strip(' ，,。；;的') for p in _COMBO_SPLIT_RE.split(body) if p.strip(' ，,。；;的')]
    cleaned_parts: list[str] = []
    for part in raw_parts:
        # 剥离前缀单件量词（如“一套”“一盒”“一本”“一筒”“一件”）。
        p = re.sub(r'^[一1]\s*' + QUANTITY_UNIT, '', part).strip()
        p = _COMBO_PURPOSE_TAIL_RE.sub('', p).strip()
        if len(p) >= 2 and p not in cleaned_parts:
            cleaned_parts.append(p)
    return tuple(cleaned_parts[:3]) if len(cleaned_parts) >= 2 else ()


def is_unresolved_reference(question: str, user_history: list[str], retrieval_query: str = "") -> bool:
    """无历史上下文且无有效外部改写检索词时，识别无中心名词的纯空指代提问（如“来两包平时常买的那个”），触发澄清而非乱推。"""
    if user_history:
        return False
    clean_q = _sanitize_text(question)
    rq = _sanitize_text(retrieval_query, max_chars=_MAX_RETRIEVAL_QUERY_CHARS)
    if rq and rq != clean_q:
        return False
    clauses = [c.strip() for c in _CLAUSE_SPLIT_RE.split(clean_q) if c.strip()]
    if not clauses:
        return False
    last_clause = clauses[-1]
    if not _UNRESOLVED_HEADLESS_RE.search(last_clause):
        return False
    # 若前面存在非客套话的实义前置子句（可能已点明具体商品品类），则不判定为空指代。
    if any(not _GREETING_ONLY_RE.fullmatch(c) for c in clauses[:-1]):
        return False
    return True


def _join_bounded_retrieval_query(selected_prev: list[str], question: str) -> str:
    """合并主题锚点与当前追问，超长时优先保留首轮主题锚点与当前问题并严格限长 2000 字符。"""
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
    if not anchor:
        return q_tail
    return f'{anchor} {q_tail}'[:_MAX_RETRIEVAL_QUERY_CHARS]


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


def track_slots(
    question: str,
    history: list[dict],
    *,
    retrieval_query: str = "",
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
            if prev_is_switch or not FOLLOWUP.search(previous):
                break

    # 构造干净的检索改写：追问时沿历史回溯至首个非追问主题锚点或话题切换边界，
    # 话题切换时严格隔离旧轮噪声。
    if clean_rq:
        clean_query = clean_rq
    elif is_followup and user_history:
        chain: list[str] = []
        for prev in reversed(user_history[-6:]):
            chain.append(prev)
            if TOPIC_SWITCH.search(prev) or not FOLLOWUP.search(prev):
                break
        chain.reverse()
        # 优先保留主题锚点与含实义商品/规格词的轮次，减少纯元操作口水话干扰。
        selected_prev: list[str] = []
        for idx, turn in enumerate(chain):
            if idx == 0 or not _META_ONLY_TURN_RE.fullmatch(turn.strip()):
                selected_prev.append(turn)
        clean_query = _join_bounded_retrieval_query(selected_prev, clean_q)
    else:
        clean_query = clean_q[:_MAX_RETRIEVAL_QUERY_CHARS]

    is_comparison = bool(COMPARISON_RE.search(clean_q))
    is_price_sort_asc = bool(PRICE_SORT_ASC_RE.search(clean_q))
    combo_clauses = extract_combo_clauses(clean_q, is_comparison=is_comparison)
    is_combo = bool(combo_clauses) and quantity[0] in (None, 1)

    # 若组合搭配中写“搭一份A配B”或“同时买A和B各一件”，每项数量为1，不把推荐条数限制为单品1条。
    effective_qty = quantity[0]
    effective_qty_state = quantity[1]
    if is_combo and effective_qty == 1:
        effective_qty = None
        effective_qty_state = 'UNSPECIFIED'

    is_single_item_intent = (
        not is_combo
        and not MULTI_OPT_RE.search(clean_q)
        and (
            effective_qty is not None
            or is_price_sort_asc
            or bool(SINGULAR_BUY_RE.search(clean_q))
        )
    )

    unresolved = is_unresolved_reference(clean_q, user_history, retrieval_query=clean_rq)
    demand = extract_demand_clause(clean_query if (is_followup and not clean_rq) else clean_q)

    spec_prefs = tuple(sorted(specs.required)) if specs is not None else ()
    spec_excls = tuple(sorted(specs.forbidden)) if specs is not None else ()

    return ConversationSlotState(
        budget_cent=budget[0],
        budget_state=budget[1],
        quantity=effective_qty,
        quantity_state=effective_qty_state,
        spec_preferences=spec_prefs,
        spec_exclusions=spec_excls,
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
    )
