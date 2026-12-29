"""Single-truth OpenUI Lang authority guard & NFKC desensitize-only sanitizer.

Core invariant:
- Never guess-substitute a different price or stock number into prose, string literals,
  `swapHint`, variables, or `Chart` data arrays.
- Verified values matching authoritative Java/MySQL snapshots (or live `@Auth*`/`@LineTotal`
  host calls) stay intact; unverified values are stripped or desensitized to
  `"实时锁定价"` / `"实时库存"`, and unverified `Chart` rows are dropped.
"""
from __future__ import annotations

import json
import re
import unicodedata
from typing import Any, Callable

_STR_PAT = r'"(?:\\.|[^"\\])*"|\'(?:\\.|[^\'\\])*\''
_STR_RE = re.compile(_STR_PAT)
_STR_SPLIT_RE = re.compile(rf"({_STR_PAT})")
_TOK_RE = re.compile(rf"{_STR_PAT}|[()\[\]{{}},]")
_AUTO_TOK_RE = re.compile(rf"{_STR_PAT}|[\"']|[()\[\]{{}}]")
_CALL_OR_STR_RE = re.compile(
    rf"{_STR_PAT}|(?<![A-Za-z0-9_.$@])(@?[A-Za-z_][A-Za-z0-9_]*)\("
)

_NUM_RE = re.compile(r"^-?\d+(?:\.\d+)?$")
_INT_RE = re.compile(r"^\d+$")
_PURE_NUM_RE = re.compile(r"^-?\d+(?:\.\d+)?(?:\s*[+\-*/]\s*-?\d+(?:\.\d+)?)*$")
_UNIT_NUM_RE = re.compile(r"(\d+(?:\.\d+)?)")
_IDENT_RE = re.compile(r"\$?[A-Za-z_][A-Za-z0-9_]*")
_QVAR_RE = re.compile(r"\$[A-Za-z_][A-Za-z0-9_]*")
_Q_SLOT_RE = re.compile(r"^\$q\d+$")
_Q_VAR_ARG_RE = re.compile(r"^\$q[A-Za-z0-9_]*$")
_PEOPLE_VARS = frozenset({"$people", "people"})
_PLAIN_NUM_STR_RE = re.compile(r"^\d+(?:,\d{3})*(?:\.\d+)?$")

_PRICE_ASSIGN_RE = re.compile(
    r"^(\s*)(\$?[A-Za-z_][A-Za-z0-9_]*)(\s*=\s*)"
    r"(-?\d+(?:\.\d+)?(?:\s*[+\-*/]\s*-?\d+(?:\.\d+)?)*)(\s*)$"
)
_ANY_ASSIGN_RE = re.compile(r"^(\s*)(\$?[A-Za-z_][A-Za-z0-9_]*)(\s*=\s*)(.+?)(\s*)$")

_NON_PRICE_VARS = frozenset(
    {"$budget", "$people", "$sleepHour", "budget", "people", "sleepHour"}
)
_ZERO_WIDTH_CHARS = frozenset({"\u200b", "\u200c", "\u200d", "\u2060", "\ufeff"})
_SENTENCE_SEPS = frozenset({"。", "！", "？", "!", "?", "；", ";"})
_PACK_UNITS = frozenset(
    {"瓶", "杯", "件", "份", "包", "盒", "袋", "罐", "个", "支", "提", "组", "桶", "听", "张", "本"}
)
_CURRENCY_PREFIXES = frozenset({"¥", "￥", "RMB", "CNY", "rmb", "cny"})

_AGGREGATE_KW_RE = re.compile(
    r"合计|总计|总价|小计|共|人均|分摊|AA|预算|差额|还差|超支", re.IGNORECASE
)
_AA_KW_RE = re.compile(r"人均|AA|平摊|分摊|/[ \t]*\d+[ \t]*人", re.IGNORECASE)
_DISCOUNT_KW_RE = re.compile(r"立减|折扣|秒杀|特价|特惠|仅需|只要|惊爆|折后|券后")
_BUDGET_SUFFIXES = frozenset({"以内", "以下", "预算", "上限", "内"})

_CHART_UNIT_KEY_PAT = (
    r"unitprice|unitpriceyuan|unityuan|unit_yuan|unit_price|"
    r"(?:每\s*100\s*(?:ml|g|毫升|克))?(?:折算|折合|单位)(?:单)?价(?:[（(]元[)）])?|"
    r"每\s*100\s*(?:ml|g|毫升|克)(?:单价|价格|成本)(?:[（(]元[)）])?"
)
_CHART_SINGLE_PRICE_KEY_PAT = (
    r"price|priceyuan|price_yuan|"
    r"(?:实时|当前|单瓶|单杯|单件)?(?:售价|现价|单价|价格)(?:[（(]元[)）])?"
)
_CHART_AGGREGATE_KEY_PAT = (
    r"amount|cost|total|subtotal|linetotal|totalyuan|"
    r"(?:金额|总价|小计|合计)(?:[（(]元[)）])?"
)
_CHART_GENERIC_KEY_PAT = r"value|val|y"

_CHART_UNIT_KEY_RE = re.compile(rf"^(?:{_CHART_UNIT_KEY_PAT})$", re.IGNORECASE)
_CHART_SINGLE_PRICE_KEY_RE = re.compile(rf"^(?:{_CHART_SINGLE_PRICE_KEY_PAT})$", re.IGNORECASE)
_CHART_AGGREGATE_KEY_RE = re.compile(rf"^(?:{_CHART_AGGREGATE_KEY_PAT})$", re.IGNORECASE)
_CHART_GENERIC_KEY_RE = re.compile(rf"^(?:{_CHART_GENERIC_KEY_PAT})$", re.IGNORECASE)
_CHART_METRIC_KEY_RE = re.compile(
    rf"^(?:{_CHART_UNIT_KEY_PAT}|{_CHART_SINGLE_PRICE_KEY_PAT}"
    rf"|{_CHART_AGGREGATE_KEY_PAT}|{_CHART_GENERIC_KEY_PAT})$",
    re.IGNORECASE,
)
_CHART_NON_PRICE_ATTR_KEY_RE = re.compile(
    r"^(?:caffeinemg|caffeine_mg|caffeine|sugarscore|sugar_score|"
    r"caffeinescore|caffeine_score|sugarg|sugar_g|proteing|protein_g|"
    r"calories|kcal|ml|volumeml|weightg|hours|hour|咖啡因|糖分|热量|卡路里|容量|克重|小时)$",
    re.IGNORECASE,
)
_CHART_LABEL_KEY_RE = re.compile(
    r"^(?:name|title|label|skuid|product|item|category|group|color|fill|"
    r"名称|商品|品名|分类)$",
    re.IGNORECASE,
)

_BTN_VARIANT_MAP: dict[str, str] = {
    '"secondary"': '"outline", "primary"',
    '"primary"': '"solid", "primary"',
    '"danger"': '"solid", "danger"',
    '"success"': '"solid", "success"',
}
_BTN_SIZES = frozenset({'"sm"', '"md"', '"lg"'})
_BTN_VARIANTS = frozenset({'"solid"', '"outline"', '"soft"', '"ghost"'})

_MUL_OP = (
    r"(?:@?[A-Za-z_][A-Za-z0-9_]*\([^()]*\)|\([^()]*\)"
    r"|\$?[A-Za-z_][A-Za-z0-9_]*|\d+(?:\.\d+)?)"
)
_INFIX_MUL_RE = re.compile(rf"{_MUL_OP}(?:\s*\*\s*{_MUL_OP})+")

_AUTH_HOST_FNS = frozenset(
    {
        "@AuthTitle",
        "@AuthPrice",
        "@AuthUnitPrice",
        "@AuthUnitPriceLabel",
        "@AuthUnitLabel",
        "@AuthStock",
        "@AuthStore",
        "@AuthSpec",
        "@AuthImage",
        "@LineTotal",
        "@CartTotal",
    }
)
_AUTH_ZERO_FNS = frozenset({"@AuthPrice", "@AuthUnitPrice", "@AuthStock"})
_AUTH_EMPTY_STR_FNS = frozenset(
    {
        "@AuthTitle",
        "@AuthUnitPriceLabel",
        "@AuthUnitLabel",
        "@AuthStore",
        "@AuthSpec",
        "@AuthImage",
    }
)
_PRE_PASS_TARGETS = frozenset({"CampusBudgetSummary", "Chart"})
_PASS1_TARGETS = frozenset(
    {
        "CampusProductRow",
        "QtyStepper",
        "ProductThumb",
        "@Mul",
        "@LineTotal",
        "@CartTotal",
        "@AuthTitle",
        "@AuthPrice",
        "@AuthUnitPrice",
        "@AuthUnitPriceLabel",
        "@AuthUnitLabel",
        "@AuthStock",
        "@AuthStore",
        "@AuthSpec",
        "@AuthImage",
        "@Sum",
        "Table",
        "Row",
        "Col",
        "Text",
    }
)
_EXEMPT_LITERAL_TARGETS = frozenset(
    {
        "CampusProductRow",
        "QtyStepper",
        "ProductThumb",
        "Table",
        "Chart",
        "@AuthTitle",
        "@AuthPrice",
        "@AuthUnitPrice",
        "@AuthUnitPriceLabel",
        "@AuthUnitLabel",
        "@AuthStock",
        "@AuthStore",
        "@AuthSpec",
        "@AuthImage",
        "@LineTotal",
        "@CartTotal",
    }
)
_AUTH_SOURCE_CALLS = frozenset({"@AuthPrice", "@AuthUnitPrice", "@LineTotal"})
_AUTH_LIST_CALLS = frozenset({"@Sum", "@Avg", "@Min", "@Max"})
_AUTH_PAIR_CALLS = frozenset({"@Sub", "@Clamp", "@Default"})
_SAFE_TEXT_NODE_FNS = frozenset({"Label", "Caption", "Text"})

_UNIT_SUFFIX_PAT = (
    r"\s*/\s*(?:100ml|100g|500ml|500g|1000ml|1kg|kg|ml|g|L|l|"
    r"件|瓶|包|支|盒|袋|罐|杯|份|个|桶|提|箱|组|听|张|本)"
    r"(?![A-Za-z0-9\u4e00-\u9fa5])"
)
_NON_COLLOQ_MEASURES = (
    r"\d|\.|寸|公分|厘米|毫米|米|公里|分钟|小时|秒|天|斤|两|克|千克|公斤"
    r"|升|毫升|平|平米|倍|折|层|楼|号|路|街|栋|单元|室|人|次|个|位|名"
    r"|家|店|门|款|种|步|轮|项|条|页"
)
_NON_STOCK_GE_NOUNS = (
    r"人|名额|座|座位|位置|月|星期|礼拜|周|小时|钟头|世纪|季度|学期|学年"
    r"|点|日|问题|理由|原因|办法|方案|选项|选择|条件|步骤|阶段|部分|方面"
    r"|维度|指标|字|字符|字节|词|句|段|页|赞|评|商品|品|推荐|组合|搭配"
    r"|套餐|口味|规格|档口|门店|店铺|窗口"
)
_NON_STOCK_NEXT_PAT = (
    r"\d|[一二两兩三四五六七八九十百千]|\s*(?:分钟|小时|秒|天|米|公里|人|元|块|折|%"
    r"|次|款|种|家|店|门|位|名|步|轮|项|条|页|张\s*(?:优惠)?券"
    rf"|个\s*(?:{_NON_STOCK_GE_NOUNS}))"
)
_STOCK_UNIT_PAT = (
    rf"\s*(?:[件瓶包份盒袋罐支杯桶提箱听]|个(?!\s*(?:{_NON_STOCK_GE_NOUNS})))"
)
_NFKC_TOKEN_RE = re.compile(
    r"(?:库存量?|存货|仅剩|还剩|剩余|只剩|余量)\s*:?\s*"
    r"(?P<stock_val>\d+|[一二两兩三四五六七八九十百千]+)"
    rf"(?:{_STOCK_UNIT_PAT}|(?!{_NON_STOCK_NEXT_PAT}))"
    r"|(?:还有|现货)\s*(?P<stock_alt>\d+|[一二两兩三四五六七八九十百千]+)"
    rf"{_STOCK_UNIT_PAT}"
    r"|(?:(?P<usd_pre>(?:[Uu][Ss])?\$)(?=\s*\d)|¥)\s*"
    r"(?P<cnum>\d+(?:[,、]\d{3})*(?:\.\d+)?)(?:\s*[元块]钱?)?"
    rf"(?P<cunit>{_UNIT_SUFFIX_PAT})?"
    r"|(?P<rcur>[Rr][Mm][Bb]|[Cc][Nn][Yy]|[Uu][Ss][Dd])\s*"
    r"(?P<rnum>\d+(?:[,、]\d{3})*(?:\.\d+)?)(?:\s*[元块]钱?)?"
    rf"(?P<runit>{_UNIT_SUFFIX_PAT})?"
    r"|(?P<rsuf_num>\d+(?:[,、]\d{3})*(?:\.\d+)?)\s*"
    r"(?P<rsuf_cur>[Rr][Mm][Bb]|[Cc][Nn][Yy]|[Uu][Ss][Dd])\b"
    r"|(?<!第)(?<!第 )(?P<colloq_num>\d+\s*[块元]\s*\d{1,2}"
    r"(?:\s*(?:[毛角]|分(?!钟)))?钱?)"
    rf"(?!\s*(?:{_NON_COLLOQ_MEASURES}))"
    r"|(?<!第)(?<!第 )(?P<ynum>\d+(?:[,、]\d{3})*(?:\.\d+)?)\s*"
    rf"(?:元|块(?!\s*\d+\s*(?:{_NON_COLLOQ_MEASURES})))钱?"
    rf"(?:(?P<yunit>{_UNIT_SUFFIX_PAT})"
    r"|(?P<ysuf>以内|以下|左右|预算|上限|内))?"
    r"|(?P<cn_yuan>[一二两兩三四五六七八九十百千]+[块元]"
    r"(?:(?:[一二两兩三四五六七八九毛角]|分(?!钟))+"
    r"|[零〇](?:[一二两兩三四五六七八九]|分(?!钟))+)?钱?)"
    r"(?!/|[A-Za-z])"
)
# Sentence boundary separator guaranteed disjoint from _NFKC_TOKEN_RE and _scrub_text context.
_PROSE_CLAUSE_BOUNDARY_RE = re.compile(r"[。！？!?；;]")
_ANY_PRICE_LABEL_PREFIX_RE = re.compile(
    r'"[^"]*(?<!总)价[ \t]*[:：]?[ \t]*"[ \t]*\+[ \t]*$'
)
_STRIKE_PRICE_PREFIX_RE = re.compile(
    r'"[^"]*(?:原|日常|划线|市场|门市|吊牌|专柜|官方|指导|参考|零售|建议|平时|标|定|原售)价'
    r'[ \t]*[:：]?[ \t]*"[ \t]*\+[ \t]*$'
)
_TEXT_STRIKE_BEFORE_RE = re.compile(
    r"(?:原|日常|划线|市场|门市|吊牌|专柜|官方|指导|参考|零售|建议|平时|标|定|原售)价"
    r"\s*[:：]?\s*$"
)
_TEXT_ANY_PRICE_BEFORE_RE = re.compile(r"(?<!总)价\s*[:：]?\s*$")
_IDENT_PLUS_PREFIX_RE = re.compile(r"([A-Za-z_][A-Za-z0-9_]*)[ \t]*\+[ \t]*$")
_CJK_RUN_RE = re.compile(r"[\u4e00-\u9fff]+")

_CN_DIGIT_MAP: dict[str, int] = {
    "零": 0,
    "〇": 0,
    "一": 1,
    "二": 2,
    "两": 2,
    "兩": 2,
    "三": 3,
    "四": 4,
    "五": 5,
    "六": 6,
    "七": 7,
    "八": 8,
    "九": 9,
}
_CN_UNIT_MAP: dict[str, int] = {"十": 10, "百": 100, "千": 1000}


def _nfkc_with_index_map(text: str) -> tuple[str, list[int]]:
    norm_chars: list[str] = []
    idx_map: list[int] = []
    for orig_idx, ch in enumerate(text):
        if ch in _ZERO_WIDTH_CHARS:
            continue
        for mapped in unicodedata.normalize("NFKC", ch):
            if mapped in _ZERO_WIDTH_CHARS:
                continue
            norm_chars.append(mapped)
            idx_map.append(orig_idx)
    return "".join(norm_chars), idx_map


def _parse_cn_number(raw: str) -> int | None:
    if not raw:
        return None
    if _INT_RE.fullmatch(raw):
        return int(raw)
    total = 0
    current = 0
    seen_any = False
    for ch in raw:
        if ch in _CN_DIGIT_MAP:
            current = _CN_DIGIT_MAP[ch]
            seen_any = True
        elif ch in _CN_UNIT_MAP:
            unit = _CN_UNIT_MAP[ch]
            factor = current if current > 0 else 1
            total += factor * unit
            current = 0
            seen_any = True
        else:
            return None
    if not seen_any:
        return None
    return total + current


def _find_close(text: str, open_idx: int) -> int:
    depth = 0
    for match in _TOK_RE.finditer(text, open_idx):
        tok = match.group(0)
        if tok == "(":
            depth += 1
        elif tok == ")":
            depth -= 1
            if depth == 0:
                return match.start()
    return -1


def _split_args(segment: str) -> list[str]:
    if not segment.strip():
        return []
    args: list[str] = []
    start = 0
    depth = 0
    for match in _TOK_RE.finditer(segment):
        tok = match.group(0)
        if tok in "([{":
            depth += 1
        elif tok in ")]}" and depth > 0:
            depth -= 1
        elif tok == "," and depth == 0:
            args.append(segment[start : match.start()].strip())
            start = match.end()
    args.append(segment[start:].strip())
    return args


def _unquote(raw: str) -> str | None:
    text = (raw or "").strip()
    if len(text) < 2 or text[0] != text[-1] or text[0] not in ('"', "'"):
        return None
    if text[0] == '"':
        try:
            loaded = json.loads(text)
            if isinstance(loaded, str):
                return loaded
        except ValueError:
            pass
    return text[1:-1]


def _quote(text: str) -> str:
    return json.dumps(text, ensure_ascii=False)


def _rewrite_calls(
    text: str,
    targets: frozenset[str],
    rewriter: Callable[[str, list[str]], str | None],
) -> str:
    if "(" not in text:
        return text
    out: list[str] = []
    pos = 0
    while pos < len(text):
        match = _CALL_OR_STR_RE.search(text, pos)
        if match is None:
            break
        name = match.group(1)
        if name and name in targets:
            close_idx = _find_close(text, match.end() - 1)
            if close_idx != -1:
                inner = _rewrite_calls(text[match.end() : close_idx], targets, rewriter)
                replacement = rewriter(name, _split_args(inner))
                out.append(text[pos : match.start()])
                if replacement is not None:
                    out.append(replacement)
                else:
                    out.append(f"{name}({inner})")
                pos = close_idx + 1
                continue
        out.append(text[pos : match.end()])
        pos = match.end()
    out.append(text[pos:])
    return "".join(out)


def _outside_strings(text: str, transform: Callable[[str], str]) -> str:
    parts = _STR_SPLIT_RE.split(text)
    out: list[str] = []
    for idx, part in enumerate(parts):
        if idx % 2 == 0:
            out.append(transform(part))
        else:
            out.append(part)
    return "".join(out)


def _strip_strings(text: str) -> str:
    return _STR_RE.sub('""', text)


def _parse_single_call(expr: str) -> tuple[str, list[str]] | None:
    stripped = (expr or "").strip()
    match = re.match(r"^(@?[A-Za-z_][A-Za-z0-9_]*)\(", stripped)
    if match is None:
        return None
    open_idx = match.end() - 1
    close_idx = _find_close(stripped, open_idx)
    if close_idx != len(stripped) - 1:
        return None
    inner = stripped[open_idx + 1 : close_idx]
    return match.group(1), _split_args(inner)


def _is_positive_int(val: Any) -> bool:
    return isinstance(val, int) and not isinstance(val, bool) and val > 0


def _valid_price_cent(item: dict[str, Any] | None) -> int | None:
    if not isinstance(item, dict):
        return None
    if item.get("tradable", True) is False:
        return None
    raw = item.get("priceCent")
    if isinstance(raw, bool) or raw is None:
        return None
    raw_str = str(raw).strip()
    if not raw_str.lstrip("-").isdigit():
        return None
    value = int(raw_str)
    if value <= 0:
        return None
    return value


def _unit_cent(item: dict[str, Any]) -> int | None:
    label = str(item.get("unitPriceLabel") or "").strip()
    raw = item.get("unitPriceCent")
    if _is_positive_int(raw):
        if label:
            return raw
        price_cent = _valid_price_cent(item)
        if price_cent is None or raw != price_cent:
            return raw
        return None
    if not label:
        return None
    match = _UNIT_NUM_RE.search(label)
    if match is None:
        return None
    try:
        parsed = int(round(float(match.group(1)) * 100))
    except ValueError:
        return None
    if parsed <= 0:
        return None
    return parsed


def _item_stock(item: dict[str, Any]) -> int:
    raw = item.get("available")
    if isinstance(raw, bool) or raw is None:
        return 0
    try:
        return max(0, int(raw))
    except (TypeError, ValueError):
        return 0


def _build_ctx(
    authority: dict[str, Any] | None,
    *,
    user_budget_cent: int | None = None,
) -> dict[str, Any]:
    auth = authority if isinstance(authority, dict) else {}
    raw_items: list[dict[str, Any]] = []
    for entry in auth.get("items") or []:
        if isinstance(entry, dict):
            raw_items.append(entry)

    by_sku: dict[str, dict[str, Any]] = {}
    if isinstance(auth.get("itemsBySku"), dict):
        for key, val in auth["itemsBySku"].items():
            if isinstance(val, dict):
                by_sku[str(key)] = val
    else:
        for entry in raw_items:
            if entry.get("skuId"):
                by_sku[str(entry["skuId"])] = entry

    budget_max = auth.get("budgetMaxCent")
    total_cent = auth.get("totalCent")
    remaining: int | None = None
    if _is_positive_int(budget_max) and _is_positive_int(total_cent) and budget_max > total_cent:
        remaining = budget_max - total_cent

    summaries: set[int] = set()
    for candidate in (total_cent, budget_max, auth.get("remainingBudgetCent"), remaining, user_budget_cent):
        if _is_positive_int(candidate):
            summaries.add(candidate)

    valid_items: list[dict[str, Any]] = []
    prices = set(summaries)
    single_prices: set[int] = set()
    units: set[int] = set()
    stocks: set[int] = set()
    for entry in by_sku.values():
        pc = _valid_price_cent(entry)
        if pc is None:
            continue
        valid_items.append(entry)
        prices.add(pc)
        single_prices.add(pc)
        uc = _unit_cent(entry)
        if uc is not None:
            units.add(uc)
            single_prices.add(uc)
        stocks.add(_item_stock(entry))

    t_cent = total_cent if _is_positive_int(total_cent) else 0
    aa_cents: set[int] = set()
    if t_cent > 0:
        for p_count in range(2, 21):
            aa_cents.add(int(round(t_cent / p_count)))

    ub: int | None = None
    if _is_positive_int(user_budget_cent):
        ub = user_budget_cent
    elif _is_positive_int(budget_max):
        ub = budget_max
    return {
        "by_sku": by_sku,
        "raw": raw_items,
        "valid": valid_items,
        "summaries": summaries,
        "prices": prices,
        "single_prices": single_prices,
        "aa_cents": aa_cents,
        "units": units,
        "stocks": stocks,
        "ub": ub,
        "total_cent": t_cent,
    }


def _has_shared_cjk_run(text: str, title: str, min_len: int = 3) -> bool:
    for match in _CJK_RUN_RE.finditer(title):
        run = match.group(0)
        if len(run) < min_len:
            continue
        for idx in range(0, len(run) - min_len + 1):
            if run[idx : idx + min_len] in text:
                return True
    return False


def _match_item(text: str, valid_items: list[dict[str, Any]]) -> dict[str, Any] | None:
    hits: dict[str, dict[str, Any]] = {}
    for entry in valid_items:
        title = str(entry.get("title") or "").strip()
        sku_id = str(entry.get("skuId") or "")
        if len(title) >= 2 and title in text and sku_id:
            hits[sku_id] = entry
    if len(hits) == 1:
        return next(iter(hits.values()))
    if len(hits) > 1:
        ordered = sorted(
            hits.values(),
            key=lambda it: len(str(it.get("title") or "").strip()),
            reverse=True,
        )
        longest = str(ordered[0].get("title") or "").strip()
        if all(str(other.get("title") or "").strip() in longest for other in ordered[1:]):
            return ordered[0]
        return None
    sub_hits: dict[str, dict[str, Any]] = {}
    for entry in valid_items:
        title = str(entry.get("title") or "").strip()
        sku_id = str(entry.get("skuId") or "")
        if len(title) >= 3 and sku_id and _has_shared_cjk_run(text, title, 3):
            sub_hits[sku_id] = entry
    if len(sub_hits) == 1:
        return next(iter(sub_hits.values()))
    return None


def _sentence_bounds(norm: str, start: int, end: int) -> tuple[int, int]:
    s_idx = start
    while s_idx > 0 and norm[s_idx - 1] not in _SENTENCE_SEPS:
        s_idx -= 1
    e_idx = end
    n_len = len(norm)
    while e_idx < n_len and norm[e_idx] not in _SENTENCE_SEPS:
        e_idx += 1
    return s_idx, e_idx


def _resolve_stock_replacement(
    raw_val: str,
    orig: str,
    has_fw_digit: bool,
    ctx: dict[str, Any],
    bound_item: dict[str, Any] | None,
    *,
    force_desensitize: bool,
) -> str:
    if force_desensitize or has_fw_digit:
        return "实时库存"
    stock_num = _parse_cn_number(raw_val)
    if stock_num is None:
        return "实时库存"
    if bound_item is not None:
        if stock_num == _item_stock(bound_item):
            return orig
        return "实时库存"
    if stock_num in ctx["stocks"]:
        return orig
    return "实时库存"


def _resolve_currency_replacement(
    match: re.Match[str],
    orig: str,
    full_text: str,
    has_fw_digit: bool,
    ctx: dict[str, Any],
    bound_item: dict[str, Any] | None,
    *,
    force_desensitize: bool,
    in_openui_literal: bool,
) -> str:
    is_usd = bool(
        match.group("usd_pre")
        or (match.group("rcur") or "").upper() == "USD"
        or (match.group("rsuf_cur") or "").upper() == "USD"
    )
    sent_start, sent_end = _sentence_bounds(full_text, match.start(), match.end())
    sent_slice = full_text[sent_start:sent_end]
    before_norm = full_text[max(sent_start, match.start() - 16) : match.start()]
    if (
        force_desensitize
        or has_fw_digit
        or is_usd
        or match.group("cn_yuan") is not None
        or match.group("colloq_num") is not None
        or _TEXT_STRIKE_BEFORE_RE.search(before_norm) is not None
    ):
        return "实时锁定价"

    num_raw = (
        match.group("cnum")
        or match.group("rnum")
        or match.group("rsuf_num")
        or match.group("ynum")
    )
    if num_raw is None:
        return "实时锁定价"
    try:
        cleaned_num = num_raw.replace(",", "").replace("、", "")
        cent = int(round(float(cleaned_num) * 100))
    except ValueError:
        return "实时锁定价"

    unit_raw = match.group("cunit") or match.group("runit") or match.group("yunit") or ""
    ysuf = match.group("ysuf") or ""
    ub = ctx["ub"]

    if _TEXT_ANY_PRICE_BEFORE_RE.search(before_norm) is not None:
        if bound_item is not None:
            bp = _valid_price_cent(bound_item)
            bu = _unit_cent(bound_item)
            if (bp is not None and cent == bp) or (bu is not None and cent == bu):
                return orig
            return "实时锁定价"
        if cent in ctx["single_prices"]:
            return orig
        return "实时锁定价"

    if ysuf == "左右" and ub is not None and abs(int(round(cent * 1.25)) - ub) <= 100:
        return orig

    clean_unit = unit_raw.strip().lstrip("/").strip().lower()
    is_unit_metric = clean_unit in ("100ml", "100g")
    if is_unit_metric:
        if bound_item is not None:
            uc = _unit_cent(bound_item)
            if uc is not None and cent == uc:
                return orig
            return "实时锁定价"
        if cent in ctx["units"]:
            return orig
        return "实时锁定价"

    if bound_item is not None:
        if (
            (ysuf in _BUDGET_SUFFIXES or any(k in before_norm for k in ("预算", "上限", "控制在", "不超过")))
            and ub is not None
            and cent == ub
        ):
            return orig
        bp = _valid_price_cent(bound_item)
        if bp is not None and cent == bp:
            return orig
        return "实时锁定价"

    if cent in ctx["aa_cents"] and _AA_KW_RE.search(sent_slice) is not None:
        return orig

    if in_openui_literal:
        if _DISCOUNT_KW_RE.search(sent_slice):
            return "实时锁定价"
        if cent in ctx["summaries"]:
            return orig
        return "实时锁定价"

    if cent in ctx["prices"]:
        return orig
    return "实时锁定价"


def _scrub_text(
    text: str,
    ctx: dict[str, Any],
    *,
    item: dict[str, Any] | None = None,
    force_desensitize: bool = False,
    auto_bind: bool = False,
    in_openui_literal: bool = False,
) -> str:
    if not text:
        return text
    norm, idx_map = _nfkc_with_index_map(text)
    if not _NFKC_TOKEN_RE.search(norm):
        return text

    bound_item = item
    if bound_item is None and auto_bind and not _AGGREGATE_KW_RE.search(norm):
        bound_item = _match_item(text, ctx["valid"])

    out: list[str] = []
    last = 0
    for match in _NFKC_TOKEN_RE.finditer(norm):
        start_orig = idx_map[match.start()]
        end_orig = idx_map[match.end() - 1] + 1
        orig = text[start_orig:end_orig]
        has_fw_digit = any("\uff10" <= ch <= "\uff19" for ch in orig)
        stock_val = match.group("stock_val") or match.group("stock_alt")
        if stock_val is not None:
            rep = _resolve_stock_replacement(
                stock_val,
                orig,
                has_fw_digit,
                ctx,
                bound_item,
                force_desensitize=force_desensitize,
            )
        else:
            rep = _resolve_currency_replacement(
                match,
                orig,
                norm,
                has_fw_digit,
                ctx,
                bound_item,
                force_desensitize=force_desensitize,
                in_openui_literal=in_openui_literal,
            )
        out.append(text[last:start_orig])
        out.append(rep)
        last = end_orig
    out.append(text[last:])
    return "".join(out)


def sanitize_prose_with_authority(
    text: str,
    authority: dict[str, Any] | None,
    *,
    user_budget_cent: int | None = None,
) -> str:
    """Unified NFKC prose sanitizer for pre-lock lead_md, tail_md, and Round 1 prose."""
    ctx = _build_ctx(authority, user_budget_cent=user_budget_cent)
    return _scrub_text(text, ctx, auto_bind=False, in_openui_literal=False)


def _scrub_expr_strings(
    expr: str,
    ctx: dict[str, Any],
    *,
    item: dict[str, Any] | None = None,
    force_desensitize: bool = False,
) -> str:
    if '"' not in expr and "'" not in expr:
        return expr

    def _replace_str(match: re.Match[str]) -> str:
        decoded = _unquote(match.group(0))
        if decoded is None:
            return match.group(0)
        scrubbed = _scrub_text(
            decoded,
            ctx,
            item=item,
            force_desensitize=force_desensitize,
            auto_bind=(item is None and not force_desensitize),
            in_openui_literal=True,
        )
        if scrubbed != decoded:
            return _quote(scrubbed)
        return match.group(0)

    return _STR_RE.sub(_replace_str, expr)


def _collect_campus_row_var_bindings(text: str) -> dict[str, str]:
    bindings: dict[str, str] = {}

    def _capture(name: str, args: list[str]) -> str | None:
        if name == "CampusProductRow":
            if len(args) < 6:
                return None
            sku_id = _unquote(args[0])
            qty_var = args[5].strip()
            if sku_id and qty_var.startswith("$") and len(qty_var) >= 2:
                bindings[qty_var] = sku_id
        elif name == "QtyStepper":
            if len(args) < 2:
                return None
            sku_id = _unquote(args[0])
            qty_var = args[1].strip()
            if sku_id and qty_var.startswith("$") and len(qty_var) >= 2:
                bindings[qty_var] = sku_id
        elif name == "@CartTotal" and len(args) >= 2 and len(args) % 2 == 0:
            for idx in range(0, len(args), 2):
                sku_id = _unquote(args[idx])
                qty_var = args[idx + 1].strip()
                if sku_id and qty_var.startswith("$") and len(qty_var) >= 2:
                    bindings.setdefault(qty_var, sku_id)
        return None

    _rewrite_calls(text, frozenset({"CampusProductRow", "QtyStepper", "@CartTotal"}), _capture)
    return bindings


def _collect_numeric_price_assignments(
    text: str,
    *,
    excluded_vars: set[str] | frozenset[str] = frozenset(),
) -> dict[str, str]:
    result: dict[str, str] = {}
    for line in (text or "").splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        match = _PRICE_ASSIGN_RE.match(line)
        if match is None:
            continue
        var_name = match.group(2)
        if var_name in _NON_PRICE_VARS or var_name in excluded_vars:
            continue
        if _Q_SLOT_RE.fullmatch(var_name):
            continue
        result[var_name] = match.group(4)
    return result


def _collect_budget_summary_total_vars(text: str) -> set[str]:
    total_vars: set[str] = set()

    def _capture(_name: str, args: list[str]) -> str | None:
        if len(args) < 2:
            return None
        candidate = args[1].strip()
        if re.fullmatch(r"\$?[A-Za-z_][A-Za-z0-9_]*", candidate):
            if candidate not in _NON_PRICE_VARS:
                total_vars.add(candidate)
        return None

    _rewrite_calls(text, frozenset({"CampusBudgetSummary"}), _capture)
    return total_vars


def _collect_direct_yuan_or_format_vars(text: str, pvars: dict[str, str]) -> set[str]:
    direct_vars: set[str] = set()

    def _capture(_name: str, args: list[str]) -> str | None:
        if not args:
            return None
        candidate = args[0].strip()
        if candidate in pvars:
            direct_vars.add(candidate)
        return None

    _rewrite_calls(text, frozenset({"@Yuan", "@Format"}), _capture)
    return direct_vars


def _extract_mul_pvars(
    line: str,
    pvars: dict[str, str],
    var_to_sku: dict[str, str],
    invalid_vars: set[str],
) -> tuple[set[str], set[str]]:
    found_pvars: set[str] = set()
    found_qvars: set[str] = set()
    code_only = _strip_strings(line)
    if "@Mul" not in code_only and "*" not in code_only:
        return found_pvars, found_qvars

    def _scan_expr(expr: str) -> None:
        for qvar in _QVAR_RE.findall(expr):
            if qvar in var_to_sku or qvar in invalid_vars:
                found_qvars.add(qvar)
        for ident in _IDENT_RE.findall(expr):
            if ident in pvars:
                found_pvars.add(ident)

    def _capture_mul(_name: str, args: list[str]) -> str | None:
        for arg in args:
            _scan_expr(arg)
        return None

    _rewrite_calls(code_only, frozenset({"@Mul"}), _capture_mul)
    for match in _INFIX_MUL_RE.finditer(code_only):
        _scan_expr(match.group(0))
    return found_pvars, found_qvars


def _is_auth_derived_expr(
    expr: str,
    auth_vars: set[str] | frozenset[str],
    *,
    invalid_people: bool = False,
) -> bool:
    stripped = (expr or "").strip()
    if not stripped:
        return False
    if _PURE_NUM_RE.fullmatch(stripped):
        return False
    if stripped == "$budget" or stripped in auth_vars:
        return True
    if stripped.startswith("(") and stripped.endswith(")"):
        if _find_close(stripped, 0) == len(stripped) - 1:
            return _is_auth_derived_expr(
                stripped[1:-1],
                auth_vars,
                invalid_people=invalid_people,
            )

    parsed = _parse_single_call(stripped)
    if parsed is None:
        return False
    name, args = parsed
    if name in ("@AuthPrice", "@AuthUnitPrice") and len(args) == 1:
        return True
    if name == "@LineTotal" and len(args) == 2:
        q_arg = args[1].strip()
        return bool(
            _Q_VAR_ARG_RE.fullmatch(q_arg) and f"__qbound__:{q_arg}" in auth_vars
        )
    if name == "@CartTotal" and len(args) >= 2 and len(args) % 2 == 0:
        for idx in range(0, len(args), 2):
            sid = _unquote(args[idx])
            q_arg = args[idx + 1].strip()
            if not sid:
                return False
            if not (_Q_VAR_ARG_RE.fullmatch(q_arg) and f"__qbound__:{q_arg}" in auth_vars):
                return False
        return True
    if name in _AUTH_LIST_CALLS and len(args) == 1:
        raw_list = args[0].strip()
        if not (raw_list.startswith("[") and raw_list.endswith("]")):
            return False
        elems = _split_args(raw_list[1:-1])
        if not elems:
            return False
        saw_auth = False
        seen_auth_prices: set[str] = set()
        for elem in elems:
            e_str = elem.strip()
            if e_str == "0":
                return False
            p_elem = _parse_single_call(e_str)
            if p_elem is not None and p_elem[0] == "@AuthPrice":
                if e_str in seen_auth_prices:
                    return False
                seen_auth_prices.add(e_str)
            if not _is_auth_derived_expr(
                e_str,
                auth_vars,
                invalid_people=invalid_people,
            ):
                return False
            saw_auth = True
        return saw_auth
    if name in _AUTH_PAIR_CALLS and len(args) == 2:
        left, right = args[0].strip(), args[1].strip()
        if left == "0" and right == "0":
            return False
        left_ok = left == "0" or _is_auth_derived_expr(
            left,
            auth_vars,
            invalid_people=invalid_people,
        )
        right_ok = right == "0" or _is_auth_derived_expr(
            right,
            auth_vars,
            invalid_people=invalid_people,
        )
        return left_ok and right_ok
    if name == "@Div" and len(args) == 2:
        num, den = args[0].strip(), args[1].strip()
        if not _is_auth_derived_expr(num, auth_vars, invalid_people=invalid_people):
            return False
        if den == "$people":
            return not invalid_people
        if _INT_RE.fullmatch(den):
            try:
                return int(den) >= 1
            except ValueError:
                return False
        return False
    if name == "@Round" and len(args) in (1, 2):
        if not _is_auth_derived_expr(
            args[0],
            auth_vars,
            invalid_people=invalid_people,
        ):
            return False
        if len(args) == 2:
            return bool(_INT_RE.fullmatch(args[1].strip()))
        return True
    return False


def _has_invalid_people_decl(text: str) -> bool:
    for line in (text or "").splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        match = _ANY_ASSIGN_RE.match(line)
        if match is None or match.group(2) not in _PEOPLE_VARS:
            continue
        rhs = match.group(4).strip()
        if not _INT_RE.fullmatch(rhs):
            return True
        if int(rhs) < 1:
            return True
    return False


def collect_auth_derived_vars(
    text: str,
    *,
    seed_vars: set[str] | frozenset[str] = frozenset(),
) -> set[str]:
    """Fixed-point scan of assignments whose RHS is strictly derived from authoritative sources."""
    auth_vars: set[str] = set(seed_vars)
    single_vars: set[str] = set()
    invalid_people = _has_invalid_people_decl(text)
    assignments: list[tuple[str, str]] = []
    for line in (text or "").splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        match = _ANY_ASSIGN_RE.match(line)
        if match is None:
            continue
        var_name = match.group(2)
        if var_name in _NON_PRICE_VARS or _Q_SLOT_RE.fullmatch(var_name):
            continue
        rhs = match.group(4).strip()
        assignments.append((var_name, rhs))
        parsed = _parse_single_call(rhs)
        if parsed is not None and parsed[0] in ("@AuthPrice", "@AuthUnitPrice"):
            single_vars.add(var_name)

    changed = True
    while changed:
        changed = False
        for var_name, rhs in assignments:
            if var_name in auth_vars:
                continue
            if _is_auth_derived_expr(rhs, auth_vars, invalid_people=invalid_people):
                auth_vars.add(var_name)
                if rhs in single_vars:
                    single_vars.add(var_name)
                changed = True
    if invalid_people:
        auth_vars.add("__invalid_people__")
    for sv in single_vars:
        auth_vars.add(f"__single__:{sv}")
    return auth_vars


def _extract_simple_text_elem(elem: str) -> tuple[str | None, str] | None:
    stripped = elem.strip()
    unq = _unquote(stripped)
    if unq is not None:
        return None, unq
    parsed = _parse_single_call(stripped)
    if parsed is None:
        return None
    fn_name, args = parsed
    if fn_name not in _SAFE_TEXT_NODE_FNS or len(args) != 1:
        return None
    inner = _unquote(args[0])
    if inner is None:
        return None
    return fn_name, inner


def _wrap_simple_text_elem(fn_name: str | None, value: str) -> str:
    lit = _quote(value)
    if fn_name is None:
        return lit
    return f"{fn_name}({lit})"


def _scrub_split_currency_array(raw_list: str) -> str | None:
    stripped = raw_list.strip()
    if not (stripped.startswith("[") and stripped.endswith("]")):
        return None
    elems = _split_args(stripped[1:-1])
    if len(elems) < 2:
        return None
    updated = list(elems)
    changed = False
    idx = 0
    while idx < len(updated) - 1:
        prev_parsed = _extract_simple_text_elem(updated[idx])
        next_parsed = _extract_simple_text_elem(updated[idx + 1])
        if prev_parsed is not None and next_parsed is not None:
            prev_fn, prev_txt = prev_parsed
            next_fn, next_txt = next_parsed
            prev_norm = unicodedata.normalize("NFKC", prev_txt).strip()
            next_norm = unicodedata.normalize("NFKC", next_txt).strip()
            if prev_norm in _CURRENCY_PREFIXES and _PLAIN_NUM_STR_RE.fullmatch(next_norm):
                updated[idx] = _wrap_simple_text_elem(prev_fn, "")
                updated[idx + 1] = _wrap_simple_text_elem(next_fn, "实时锁定价")
                changed = True
                idx += 2
                continue
        idx += 1
    if not changed:
        return None
    return "[" + ", ".join(updated) + "]"


def _allowed_generic_chart_values(item: dict[str, Any]) -> list[float]:
    values: list[float] = []
    pc = _valid_price_cent(item)
    if pc is not None:
        values.append(round(pc / 100.0, 2))
    uc = _unit_cent(item)
    if uc is not None:
        values.append(round(uc / 100.0, 2))
    for field in ("caffeineMg", "sugarScore", "caffeineScore", "available"):
        raw = item.get(field)
        if isinstance(raw, (int, float)) and not isinstance(raw, bool) and raw > 0:
            values.append(float(raw))
    return values


def _validate_chart_non_price_attr(
    key_name: str,
    val_raw: str,
    matched_item: dict[str, Any] | None,
) -> bool:
    try:
        num_val = float(val_raw)
    except ValueError:
        return False
    if num_val < 0 or num_val > 2000:
        return False
    if matched_item is None:
        return True
    key_norm = key_name.lower().replace("_", "")
    attr_map = {
        "caffeinemg": "caffeineMg",
        "caffeine": "caffeineMg",
        "咖啡因": "caffeineMg",
        "sugarscore": "sugarScore",
        "糖分": "sugarScore",
        "caffeinescore": "caffeineScore",
    }
    target_field = attr_map.get(key_norm)
    if not target_field:
        return True
    raw = matched_item.get(target_field)
    if raw is None and isinstance(matched_item.get("attributes"), dict):
        raw = matched_item["attributes"].get(target_field)
    if isinstance(raw, (int, float)) and not isinstance(raw, bool) and raw > 0:
        return abs(num_val - float(raw)) <= 0.011
    return True


def _scrub_chart_object(raw_obj: str, ctx: dict[str, Any]) -> str | None:
    stripped = raw_obj.strip()
    if not (stripped.startswith("{") and stripped.endswith("}")):
        return stripped
    pairs: list[tuple[str, str | None]] = []
    for part in _split_args(stripped[1:-1]):
        colon_idx = _find_top_level_colon(part)
        if colon_idx != -1:
            pairs.append((part[:colon_idx].strip(), part[colon_idx + 1 :].strip()))
        else:
            pairs.append((part.strip(), None))

    sku_val: str | None = None
    name_val = ""
    has_metric_field = False
    for key_raw, val_raw in pairs:
        if val_raw is None:
            continue
        k_clean = key_raw.strip("\"'")
        k_low = k_clean.lower()
        if not _CHART_LABEL_KEY_RE.fullmatch(k_clean):
            has_metric_field = True
        if k_low == "skuid":
            sku_val = _unquote(val_raw)
        elif k_low in ("name", "title", "label", "名称", "商品", "品名"):
            parsed_name = _unquote(val_raw)
            if parsed_name and not name_val:
                name_val = parsed_name

    if not has_metric_field:
        return stripped

    matched_item: dict[str, Any] | None = None
    if sku_val:
        cand = ctx["by_sku"].get(sku_val)
        if _valid_price_cent(cand) is not None:
            matched_item = cand
    if matched_item is None and name_val:
        matched_item = _match_item(name_val, ctx["valid"])

    rebuilt_pairs: list[str] = []
    for key_raw, val_raw in pairs:
        if val_raw is None:
            rebuilt_pairs.append(key_raw)
            continue
        k_clean = key_raw.strip("\"'")
        if _CHART_LABEL_KEY_RE.fullmatch(k_clean):
            scrubbed_lbl = _scrub_expr_strings(val_raw, ctx, item=matched_item)
            rebuilt_pairs.append(f"{key_raw}: {scrubbed_lbl}")
            continue
        if _CHART_METRIC_KEY_RE.fullmatch(k_clean):
            new_val = _validate_chart_metric_value(k_clean, val_raw, matched_item, ctx)
            if new_val is None:
                return None
            rebuilt_pairs.append(f"{key_raw}: {new_val}")
            continue
        if _CHART_NON_PRICE_ATTR_KEY_RE.fullmatch(k_clean):
            if _NUM_RE.fullmatch(val_raw) and _validate_chart_non_price_attr(
                k_clean,
                val_raw,
                matched_item,
            ):
                rebuilt_pairs.append(f"{key_raw}: {val_raw}")
                continue
            return None
        return None
    return "{" + ", ".join(rebuilt_pairs) + "}"


def _find_top_level_colon(segment: str) -> int:
    depth = 0
    in_quote: str | None = None
    escaped = False
    for idx, ch in enumerate(segment):
        if in_quote is not None:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == in_quote:
                in_quote = None
            continue
        if ch in ('"', "'"):
            in_quote = ch
        elif ch in "([{":
            depth += 1
        elif ch in ")]}" and depth > 0:
            depth -= 1
        elif ch == ":" and depth == 0:
            return idx
    return -1


def _validate_chart_metric_value(
    key_name: str,
    val_raw: str,
    matched_item: dict[str, Any] | None,
    ctx: dict[str, Any],
) -> str | None:
    parsed_call = _parse_single_call(val_raw)
    if parsed_call is not None and parsed_call[0] in ("@AuthPrice", "@AuthUnitPrice"):
        _fn_name, fn_args = parsed_call
        if len(fn_args) != 1:
            return None
        sid = _unquote(fn_args[0])
        if not sid or _valid_price_cent(ctx["by_sku"].get(sid)) is None:
            return None
        return val_raw
    if parsed_call is not None and parsed_call[0] == "@CaffeineAt" and len(parsed_call[1]) == 2:
        return val_raw

    if _NUM_RE.fullmatch(val_raw):
        if matched_item is None:
            return None
        try:
            num_val = float(val_raw)
        except ValueError:
            return None
        if num_val <= 0:
            return None
        val_cent = int(round(num_val * 100))
        if _CHART_UNIT_KEY_RE.fullmatch(key_name):
            uc = _unit_cent(matched_item)
            if uc is not None and abs(val_cent - uc) <= 1:
                return val_raw
            return None
        if _CHART_SINGLE_PRICE_KEY_RE.fullmatch(key_name):
            pc = _valid_price_cent(matched_item)
            if pc is not None and abs(val_cent - pc) <= 1:
                return val_raw
            return None
        if _CHART_AGGREGATE_KEY_RE.fullmatch(key_name):
            pc = _valid_price_cent(matched_item)
            if pc is None:
                return None
            avail = max(1, min(int(matched_item.get("available") or 1), 99))
            for mult in range(1, avail + 1):
                if abs(val_cent - mult * pc) <= 1:
                    return val_raw
            return None
        if _CHART_GENERIC_KEY_RE.fullmatch(key_name):
            for allowed in _allowed_generic_chart_values(matched_item):
                if abs(num_val - allowed) <= 1e-6:
                    return val_raw
            return None
        return None
    return None


def _scrub_chart_call(args: list[str], ctx: dict[str, Any]) -> str:
    if len(args) < 2:
        return "Chart(" + ", ".join(args) + ")"
    data_arg = args[1].strip()
    if not (data_arg.startswith("[") and data_arg.endswith("]")):
        return "Chart(" + ", ".join(args) + ")"
    raw_elems = _split_args(data_arg[1:-1])
    kept: list[str] = []
    for elem in raw_elems:
        if not elem.strip():
            continue
        checked = _scrub_chart_object(elem, ctx)
        if checked is not None:
            kept.append(checked)
    if not kept:
        return 'Caption("")'
    rebuilt_args = [args[0], "[" + ", ".join(kept) + "]", *args[2:]]
    return "Chart(" + ", ".join(rebuilt_args) + ")"


def _resolve_binding_maps(
    openui_line: str,
    ctx: dict[str, Any],
    var_sku_overrides: dict[str, str] | None,
) -> tuple[dict[str, str], set[str], str]:
    by_sku: dict[str, dict[str, Any]] = ctx["by_sku"]
    raw_items: list[dict[str, Any]] = ctx["raw"]
    explicit_b = dict(_collect_campus_row_var_bindings(openui_line))
    if var_sku_overrides:
        explicit_b.update(var_sku_overrides)

    var_to_sku: dict[str, str] = {}
    invalid_vars: set[str] = set()
    for idx, item in enumerate(raw_items, start=1):
        slot_keys = [f"$q{idx}"]
        slot_num = item.get("slot")
        if isinstance(slot_num, int) and not isinstance(slot_num, bool) and slot_num >= 1:
            slot_keys.append(f"$q{slot_num}")
        for qk in slot_keys:
            if qk in explicit_b:
                continue
            if _valid_price_cent(item) is not None and item.get("skuId"):
                var_to_sku[qk] = str(item["skuId"])
            else:
                invalid_vars.add(qk)

    for qvar, sku_id in explicit_b.items():
        if _valid_price_cent(by_sku.get(sku_id)) is not None:
            var_to_sku[qvar] = sku_id
            invalid_vars.discard(qvar)
        else:
            var_to_sku.pop(qvar, None)
            invalid_vars.add(qvar)

    row_pairs: list[tuple[str, str]] = []
    if explicit_b:
        for qvar, sku_id in explicit_b.items():
            if var_to_sku.get(qvar) == sku_id:
                row_pairs.append((qvar, sku_id))
    else:
        for idx, item in enumerate(raw_items, start=1):
            if _valid_price_cent(item) is not None and item.get("skuId"):
                row_pairs.append((f"$q{idx}", str(item["skuId"])))

    if row_pairs:
        terms = [f"@LineTotal({_quote(sid)}, {qvar})" for qvar, sid in row_pairs]
        canon_total = "@Sum([" + ", ".join(terms) + "])"
    else:
        canon_total = "0"
    return var_to_sku, invalid_vars, canon_total


def _rewrite_table_call(args: list[str], ctx: dict[str, Any]) -> str | None:
    if len(args) < 2:
        return None
    body_arg = args[1].strip()
    if not (body_arg.startswith("[") and body_arg.endswith("]")):
        return None
    rows = _split_args(body_arg[1:-1])
    new_rows: list[str] = []
    for row in rows:
        r_strip = row.strip()
        if not (r_strip.startswith("[") and r_strip.endswith("]")):
            new_rows.append(row)
            continue
        cells = _split_args(r_strip[1:-1])
        row_text_parts: list[str] = []
        for cell in cells:
            decoded = _unquote(cell)
            if decoded is not None:
                row_text_parts.append(decoded)
        row_text = " ".join(row_text_parts)
        row_item: dict[str, Any] | None = None
        if not _AGGREGATE_KW_RE.search(row_text):
            row_item = _match_item(row_text, ctx["valid"])
        scrubbed_cells = [_scrub_expr_strings(cell, ctx, item=row_item) for cell in cells]
        new_rows.append("[" + ", ".join(scrubbed_cells) + "]")
    if new_rows == rows:
        return None
    return "Table(" + ", ".join([args[0], "[" + ", ".join(new_rows) + "]", *args[2:]]) + ")"


def _rewrite_campus_product_row(args: list[str], ctx: dict[str, Any]) -> str:
    if len(args) < 6:
        return 'Caption("")'
    sku_id = _unquote(args[0])
    item = ctx["by_sku"].get(sku_id) if sku_id else None
    if not sku_id or _valid_price_cent(item) is None or item is None:
        return 'Caption("")'
    sku_lit = _quote(sku_id)
    title_raw = item.get("title") or (_unquote(args[1]) or "")
    title_lit = _quote(str(title_raw))
    subtitle = _scrub_expr_strings(args[2], ctx, item=item, force_desensitize=False)
    img_url = str(item.get("imageUrl") or "")
    out_args = [
        sku_lit,
        title_lit,
        subtitle,
        f"@AuthPrice({sku_lit})",
        f"@AuthStock({sku_lit})",
        args[5].strip(),
    ]
    if img_url or len(args) >= 8:
        out_args.append(_quote(img_url))
    if len(args) >= 8:
        swap_hint = _scrub_expr_strings(args[7], ctx, item=item, force_desensitize=True)
        out_args.append(swap_hint)
    return "CampusProductRow(" + ", ".join(out_args) + ")"


def _compile_quantity_mul(
    expr: str,
    var_to_sku: dict[str, str],
    invalid_vars: set[str],
) -> str | None:
    dvars = _QVAR_RE.findall(expr)
    if set(dvars) & _NON_PRICE_VARS:
        return None
    qvars: set[str] = set()
    for var in dvars:
        if var in var_to_sku or var in invalid_vars or _Q_SLOT_RE.fullmatch(var):
            qvars.add(var)
    if len(qvars) != 1:
        return None
    qv = next(iter(qvars))
    if qv in var_to_sku:
        return f"@LineTotal({_quote(var_to_sku[qv])}, {qv})"
    return "0"


def _rewrite_qty_stepper(args: list[str], ctx: dict[str, Any]) -> str | None:
    if len(args) < 2:
        return 'Caption("")'
    sku_id = _unquote(args[0])
    item = ctx["by_sku"].get(sku_id) if sku_id else None
    if not sku_id or _valid_price_cent(item) is None:
        return 'Caption("")'
    return None


def _rewrite_product_thumb(args: list[str], ctx: dict[str, Any]) -> str | None:
    if len(args) < 1:
        return 'Caption("")'
    sku_id = _unquote(args[0])
    item = ctx["by_sku"].get(sku_id) if sku_id else None
    if not sku_id or _valid_price_cent(item) is None:
        return 'Caption("")'
    return None


def _rewrite_auth_call(
    name: str,
    args: list[str],
    ctx: dict[str, Any],
    var_to_sku: dict[str, str],
    invalid_vars: set[str],
) -> str | None:
    by_sku: dict[str, dict[str, Any]] = ctx["by_sku"]
    if name == "@CartTotal":
        if len(args) < 2 or len(args) % 2 != 0:
            return "0"
        kept_args: list[str] = []
        changed = False
        for idx in range(0, len(args), 2):
            sid = _unquote(args[idx])
            qv = args[idx + 1].strip()
            valid_sku = bool(sid and _valid_price_cent(by_sku.get(sid)) is not None)
            valid_q = bool(
                _Q_VAR_ARG_RE.fullmatch(qv)
                and qv not in invalid_vars
                and (qv not in var_to_sku or var_to_sku[qv] == sid)
            )
            if valid_sku and valid_q:
                kept_args.extend([args[idx], args[idx + 1]])
            else:
                changed = True
        if not kept_args:
            return "0"
        if changed:
            return "@CartTotal(" + ", ".join(kept_args) + ")"
        return None
    if name == "@LineTotal" and len(args) == 2:
        sid = _unquote(args[0])
        qv = args[1].strip()
        if not _Q_VAR_ARG_RE.fullmatch(qv):
            return "0"
        if qv in invalid_vars or qv not in var_to_sku:
            return "0"
        target_sku = var_to_sku[qv]
        if not sid or target_sku != sid:
            return "0"
        if _valid_price_cent(by_sku.get(target_sku)) is None:
            return "0"
        return None

    if len(args) != 1:
        return None
    sid = _unquote(args[0])
    is_valid = bool(sid and _valid_price_cent(by_sku.get(sid)) is not None)
    if name in _AUTH_ZERO_FNS:
        if not is_valid:
            return "0"
        return None
    if name in _AUTH_EMPTY_STR_FNS:
        if not is_valid:
            return '""'
        return None
    return None


def _rewrite_numeric_assignment(
    line_match: re.Match[str],
    pvar_skus: dict[str, set[str]],
    budget_summary_vars: set[str],
    direct_yuan_vars: set[str],
    canon_total: str,
) -> str | None:
    var_name = line_match.group(2)
    raw_rhs = line_match.group(4)
    if var_name in _NON_PRICE_VARS or _Q_SLOT_RE.fullmatch(var_name):
        return None
    skus = pvar_skus.get(var_name)
    if skus and len(skus) == 1 and var_name not in direct_yuan_vars:
        sid = next(iter(skus))
        if sid:
            rhs = f"@AuthPrice({_quote(sid)})"
        else:
            rhs = "0"
        return f"{line_match.group(1)}{var_name}{line_match.group(3)}{rhs}{line_match.group(5)}"
    if var_name in budget_summary_vars:
        return (
            f"{line_match.group(1)}{var_name}{line_match.group(3)}"
            f"{canon_total}{line_match.group(5)}"
        )
    if (skus or var_name in direct_yuan_vars) and raw_rhs != "0":
        return f"{line_match.group(1)}{var_name}{line_match.group(3)}0{line_match.group(5)}"
    return None


def _collect_string_var_assignments(text: str) -> dict[str, str]:
    str_vars: dict[str, str] = {}
    for line in (text or "").splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        match = _ANY_ASSIGN_RE.match(line)
        if match is None:
            continue
        unq = _unquote(match.group(4).strip())
        if unq is not None:
            str_vars[match.group(2)] = unq
    return str_vars


def _rewrite_yuan_or_format_calls(
    line: str,
    auth_vars: set[str],
    str_vars: dict[str, str] | None = None,
) -> str:
    def _rw_with_prefix(cur_line: str) -> str:
        out_chunks: list[str] = []
        pos = 0
        n = len(cur_line)
        in_quote: str | None = None
        escaped = False
        while pos < n:
            ch = cur_line[pos]
            if in_quote is not None:
                if escaped:
                    escaped = False
                elif ch == "\\":
                    escaped = True
                elif ch == in_quote:
                    in_quote = None
                pos += 1
                continue
            if ch in ('"', "'"):
                in_quote = ch
                pos += 1
                continue
            matched_fn = ""
            for fn in ("@Yuan", "@Format", "@AASplit"):
                if cur_line.startswith(fn, pos):
                    after = pos + len(fn)
                    ws = after
                    while ws < n and cur_line[ws].isspace():
                        ws += 1
                    if ws < n and cur_line[ws] == "(":
                        matched_fn = fn
                        break
            if not matched_fn:
                pos += 1
                continue
            open_idx = cur_line.find("(", pos + len(matched_fn))
            close_idx = _find_close(cur_line, open_idx)
            if close_idx == -1:
                pos += 1
                continue
            inner = cur_line[open_idx + 1 : close_idx].strip()
            call_args = _split_args(inner)
            target = call_args[0].strip() if call_args else ""
            prefix_slice = cur_line[:pos]
            eff_prefix = prefix_slice
            if str_vars:
                id_m = _IDENT_PLUS_PREFIX_RE.search(prefix_slice)
                if id_m is not None and id_m.group(1) in str_vars:
                    eff_prefix = (
                        prefix_slice[: id_m.start()]
                        + _quote(str_vars[id_m.group(1)])
                        + " + "
                    )
            is_strike_label = _STRIKE_PRICE_PREFIX_RE.search(eff_prefix) is not None
            is_any_price_label = (
                _ANY_PRICE_LABEL_PREFIX_RE.search(eff_prefix) is not None
            )
            p_inner = _parse_single_call(target)
            is_single_auth = bool(
                (p_inner is not None and p_inner[0] in ("@AuthPrice", "@AuthUnitPrice"))
                or f"__single__:{target}" in auth_vars
            )
            invalid_people = "__invalid_people__" in auth_vars
            people_ok = True
            if matched_fn == "@AASplit":
                if len(call_args) < 2:
                    people_ok = False
                else:
                    p_arg = call_args[1].strip()
                    if p_arg in _PEOPLE_VARS:
                        people_ok = not invalid_people
                    elif _INT_RE.fullmatch(p_arg):
                        people_ok = int(p_arg) >= 1
                    else:
                        people_ok = p_arg.startswith("$") and not invalid_people
            keep_call = (
                not is_strike_label
                and bool(target)
                and target != "0"
                and not _PURE_NUM_RE.fullmatch(target)
                and people_ok
                and _is_auth_derived_expr(
                    target,
                    auth_vars,
                    invalid_people=invalid_people,
                )
                and (matched_fn == "@AASplit" or not is_any_price_label or is_single_auth)
            )
            if keep_call:
                out_chunks.append(cur_line[: close_idx + 1])
            else:
                out_chunks.append(cur_line[:pos] + '"实时锁定价"')
            cur_line = cur_line[close_idx + 1 :]
            n = len(cur_line)
            pos = 0
        out_chunks.append(cur_line)
        return "".join(out_chunks)

    return _rw_with_prefix(line)


def _scrub_literals_with_exemptions(line: str, ctx: dict[str, Any]) -> str:
    held: list[str] = []

    def _hold(name: str, args: list[str]) -> str:
        rebuilt = f"{name}({', '.join(args)})"
        placeholder = f"\x01E{len(held)}\x01"
        held.append(rebuilt)
        return placeholder

    masked = _rewrite_calls(line, _EXEMPT_LITERAL_TARGETS, _hold)
    scrubbed = _scrub_expr_strings(masked, ctx)
    for idx in range(len(held) - 1, -1, -1):
        scrubbed = scrubbed.replace(f"\x01E{idx}\x01", held[idx])
    return scrubbed


def enforce_authoritative_campus_rows(
    openui_line: str,
    authority: dict[str, Any],
    *,
    var_sku_overrides: dict[str, str] | None = None,
    price_var_overrides: dict[str, str] | None = None,
    known_auth_vars: set[str] | frozenset[str] | None = None,
) -> str:
    """Two-pass provenance compiler: `@Auth*`/`@LineTotal` + desensitize-only NFKC guard."""
    if not openui_line or not isinstance(authority, dict):
        return openui_line
    ctx = _build_ctx(authority)
    if not ctx["by_sku"]:
        return openui_line

    var_to_sku, invalid_vars, canon_total = _resolve_binding_maps(
        openui_line,
        ctx,
        var_sku_overrides,
    )
    excluded_vars = set(var_to_sku) | invalid_vars
    pvars: dict[str, str] = {}
    if price_var_overrides:
        pvars.update(price_var_overrides)
    pvars.update(
        _collect_numeric_price_assignments(openui_line, excluded_vars=excluded_vars)
    )
    budget_summary_vars = _collect_budget_summary_total_vars(openui_line)
    direct_yuan_vars = _collect_direct_yuan_or_format_vars(openui_line, pvars)

    pvar_skus: dict[str, set[str]] = {}
    for line in openui_line.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        found_pvars, found_qvars = _extract_mul_pvars(line, pvars, var_to_sku, invalid_vars)
        if len(found_qvars) != 1:
            continue
        qv = next(iter(found_qvars))
        sku_or_empty = var_to_sku.get(qv, "")
        for pvar in found_pvars:
            pvar_skus.setdefault(pvar, set()).add(sku_or_empty)

    def _pre_pass_rewrite(name: str, args: list[str]) -> str | None:
        if name == "Chart":
            return _scrub_chart_call(args, ctx)
        if name == "CampusBudgetSummary" and len(args) >= 2:
            second = args[1].strip()
            if _PURE_NUM_RE.fullmatch(second) and second != "0":
                return (
                    "CampusBudgetSummary("
                    + ", ".join([args[0], canon_total, *args[2:]])
                    + ")"
                )
            parsed_sum = _parse_single_call(second)
            if parsed_sum is not None and parsed_sum[0] == "@Sum" and len(parsed_sum[1]) == 1:
                arr = parsed_sum[1][0].strip()
                if arr.startswith("[") and arr.endswith("]"):
                    elems = _split_args(arr[1:-1])
                    if elems and all(_PURE_NUM_RE.fullmatch(e) for e in elems):
                        return (
                            "CampusBudgetSummary("
                            + ", ".join([args[0], canon_total, *args[2:]])
                            + ")"
                        )
        return None

    def _pass1_rewrite(name: str, args: list[str]) -> str | None:
        if name == "CampusProductRow":
            return _rewrite_campus_product_row(args, ctx)
        if name == "QtyStepper":
            return _rewrite_qty_stepper(args, ctx)
        if name == "ProductThumb":
            return _rewrite_product_thumb(args, ctx)
        if name == "@Mul":
            return _compile_quantity_mul(", ".join(args), var_to_sku, invalid_vars)
        if name in _AUTH_HOST_FNS:
            return _rewrite_auth_call(name, args, ctx, var_to_sku, invalid_vars)
        if name == "@Sum" and len(args) == 1:
            arr = args[0].strip()
            if not (arr.startswith("[") and arr.endswith("]")):
                return None
            elems = _split_args(arr[1:-1])
            if not elems:
                return None
            all_unverified = all(
                _PURE_NUM_RE.fullmatch(e) or (e in pvars and e not in pvar_skus)
                for e in elems
            )
            if all_unverified:
                if all(e == "0" for e in elems):
                    return None
                return "0"
            cleaned = [
                "0" if (_PURE_NUM_RE.fullmatch(e) and e != "0") else e for e in elems
            ]
            if cleaned != elems:
                return "@Sum([" + ", ".join(cleaned) + "])"
            return None
        if name == "Table":
            return _rewrite_table_call(args, ctx)
        if name in ("Row", "Col", "Text") and args:
            updated_arr = _scrub_split_currency_array(args[0])
            if updated_arr is not None:
                return f"{name}(" + ", ".join([updated_arr, *args[1:]]) + ")"
        return None

    stage1_lines: list[tuple[str, str, bool]] = []
    zeroed_lt_vars: set[str] = set()
    cur_line_zeroed_lt = False

    def _pass1_rewrite_tracked(name: str, args: list[str]) -> str | None:
        nonlocal cur_line_zeroed_lt
        if name == "@LineTotal" and len(args) == 2:
            sid = _unquote(args[0])
            qv = args[1].strip()
            if (
                _Q_VAR_ARG_RE.fullmatch(qv)
                and qv not in invalid_vars
                and qv in var_to_sku
                and sid
                and var_to_sku[qv] != sid
                and _valid_price_cent(ctx["by_sku"].get(var_to_sku[qv])) is not None
            ):
                cur_line_zeroed_lt = True
                return "0"
        return _pass1_rewrite(name, args)

    for raw_line in openui_line.splitlines(keepends=True):
        body = raw_line.rstrip("\r\n")
        newline = raw_line[len(body) :]
        stripped = body.strip()
        if not stripped or stripped.startswith("#"):
            stage1_lines.append((body, newline, True))
            continue

        assign_match = _PRICE_ASSIGN_RE.match(body)
        if assign_match is not None:
            rewritten_assign = _rewrite_numeric_assignment(
                assign_match,
                pvar_skus,
                budget_summary_vars,
                direct_yuan_vars,
                canon_total,
            )
            if rewritten_assign is not None:
                stage1_lines.append((rewritten_assign, newline, False))
                continue

        any_match = _ANY_ASSIGN_RE.match(body)
        if any_match is not None and any_match.group(2) in budget_summary_vars:
            parsed_rhs = _parse_single_call(any_match.group(4))
            if parsed_rhs is not None and parsed_rhs[0] == "@Sum" and len(parsed_rhs[1]) == 1:
                arr = parsed_rhs[1][0].strip()
                if arr.startswith("[") and arr.endswith("]"):
                    elems = _split_args(arr[1:-1])
                    all_lit_or_pvar = bool(elems) and all(
                        _PURE_NUM_RE.fullmatch(e) or (e in pvars and e not in pvar_skus)
                        for e in elems
                    )
                    if all_lit_or_pvar:
                        rewritten_sum = (
                            f"{any_match.group(1)}{any_match.group(2)}"
                            f"{any_match.group(3)}{canon_total}{any_match.group(5)}"
                        )
                        stage1_lines.append((rewritten_sum, newline, False))
                        continue

        # Run Chart / CampusBudgetSummary before inner @Auth* or @Sum stripping
        cur_line_zeroed_lt = False
        cur = _rewrite_calls(body, _PRE_PASS_TARGETS, _pre_pass_rewrite)
        cur = _rewrite_calls(cur, _PASS1_TARGETS, _pass1_rewrite_tracked)
        if cur_line_zeroed_lt and any_match is not None:
            rhs_orig = any_match.group(4).strip()
            p_orig = _parse_single_call(rhs_orig)
            if p_orig is not None and p_orig[0] == "@LineTotal":
                zeroed_lt_vars.add(any_match.group(2))
        if cur_line_zeroed_lt and canon_total != "0":
            def _rebuild_sum_inline(name: str, args: list[str]) -> str | None:
                if name == "@Sum" and len(args) == 1:
                    return canon_total
                return None

            cur = _rewrite_calls(cur, frozenset({"@Sum"}), _rebuild_sum_inline)

        def _compile_infix(segment: str) -> str:
            if "*" not in segment:
                return segment
            return _INFIX_MUL_RE.sub(
                lambda m: _compile_quantity_mul(m.group(0), var_to_sku, invalid_vars)
                or m.group(0),
                segment,
            )

        _non_price_spans: list[str] = []

        def _mask_non_price_call(match_name: str, match_args: list[str]) -> str:
            idx = len(_non_price_spans)
            _non_price_spans.append(f"{match_name}({', '.join(match_args)})")
            return f"__IUI_NP_{idx}__"

        _non_price_targets = frozenset(
            {
                "@CaffeineAt",
                "@CaffeineSafeHour",
                "Circle",
                "Ellipse",
                "Line",
                "Path",
                "Polygon",
                "Polyline",
                "Rect",
                "SvgText",
            }
        )
        masked = _rewrite_calls(cur, _non_price_targets, _mask_non_price_call)
        masked = _outside_strings(masked, _compile_infix)
        for _np_idx, _np_raw in reversed(list(enumerate(_non_price_spans))):
            masked = masked.replace(f"__IUI_NP_{_np_idx}__", _np_raw)
        cur = masked
        stage1_lines.append((cur, newline, False))

    if zeroed_lt_vars and canon_total != "0":
        def _rebuild_sum_zeroed(name: str, args: list[str]) -> str | None:
            if name == "@Sum" and len(args) == 1:
                arr = args[0].strip()
                if arr.startswith("[") and arr.endswith("]"):
                    elems = [e.strip() for e in _split_args(arr[1:-1])]
                    if any(e in zeroed_lt_vars for e in elems):
                        return canon_total
            return None

        sum_target = frozenset({"@Sum"})
        stage1_lines = [
            (
                body
                if is_comment
                else _rewrite_calls(body, sum_target, _rebuild_sum_zeroed),
                newline,
                is_comment,
            )
            for body, newline, is_comment in stage1_lines
        ]

    stage1_text = "\n".join(body for body, _nl, _skip in stage1_lines)
    qbound_seeds = {f"__qbound__:{qv}" for qv in var_to_sku}
    merged_seeds = set(known_auth_vars or frozenset()) | qbound_seeds
    auth_vars = collect_auth_derived_vars(
        stage1_text,
        seed_vars=merged_seeds,
    )
    str_vars = _collect_string_var_assignments(stage1_text)

    out_parts: list[str] = []
    for body, newline, is_comment in stage1_lines:
        if is_comment:
            out_parts.append(body + newline)
            continue
        cur = _rewrite_yuan_or_format_calls(body, auth_vars, str_vars)
        cur = _scrub_literals_with_exemptions(cur, ctx)
        out_parts.append(cur + newline)
    return "".join(out_parts)


def _auto_close_unbalanced_delimiters(line: str) -> str:
    stack: list[str] = []
    open_to_close = {"(": ")", "[": "]", "{": "}"}
    close_to_open = {")": "(", "]": "[", "}": "{"}
    for match in _AUTO_TOK_RE.finditer(line):
        tok = match.group(0)
        if tok in ('"', "'"):
            closers = "".join(open_to_close[ch] for ch in reversed(stack))
            return line + tok + closers
        if tok in open_to_close:
            stack.append(tok)
        elif tok in close_to_open and stack and stack[-1] == close_to_open[tok]:
            stack.pop()
    closers = "".join(open_to_close[ch] for ch in reversed(stack))
    return line + closers


def _hotpatch_ui_call(name: str, args: list[str]) -> str | None:
    if name in ("HtmlView", "YouTube"):
        return 'Caption("")'
    if name == "Card" and len(args) >= 2:
        a1 = args[1].strip()
        if _NUM_RE.fullmatch(a1):
            return f"Card({args[0]})"
        if len(args) >= 3:
            has_oversized = False
            for extra in args[2:]:
                e_strip = extra.strip()
                if _NUM_RE.fullmatch(e_strip) and float(e_strip) > 6:
                    has_oversized = True
                    break
            if has_oversized:
                if a1 == "null":
                    return f"Card({args[0]})"
                return f"Card({args[0]}, {args[1]})"
        return None
    if name == "Button" and len(args) >= 3:
        a2 = args[2].strip()
        a3 = args[3].strip() if len(args) >= 4 else ""
        if len(args) == 4 and a3 in _BTN_SIZES:
            if a2 in _BTN_VARIANT_MAP:
                return f"Button({args[0]}, {args[1]}, {_BTN_VARIANT_MAP[a2]}, {a3})"
            if a2 in _BTN_VARIANTS:
                return f'Button({args[0]}, {args[1]}, {a2}, "primary", {a3})'
            return None
        if len(args) == 3 and a2 in _BTN_VARIANT_MAP and a2 != '"success"':
            return f"Button({args[0]}, {args[1]}, {_BTN_VARIANT_MAP[a2]})"
        if len(args) >= 5 and a2 in ('"secondary"', '"primary"'):
            mapped_variant = '"outline"' if a2 == '"secondary"' else '"solid"'
            return "Button(" + ", ".join([args[0], args[1], mapped_variant, *args[3:]]) + ")"
    return None


def _delimiter_depth_delta(text: str) -> int:
    """统计引号外成对括号 `()[]{}` 的净深度变化（多行 statement 合并用）。"""
    depth = 0
    quote: str | None = None
    escaped = False
    for ch in text:
        if escaped:
            escaped = False
            continue
        if quote is not None:
            if ch == "\\":
                escaped = True
            elif ch == quote:
                quote = None
            continue
        if ch in ('"', "'"):
            quote = ch
        elif ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth -= 1
    return depth


_NEW_STMT_RE = re.compile(r"^[A-Za-z_$][A-Za-z0-9_]*\s*=(?!=)")
_CONT_END_CHARS = (",", "(", "[", "{", "+", "-", "*", "/", "?", ":", "&", "|")


def _strip_js_line_comments(raw_lines: list[str]) -> list[str]:
    """剥离 OpenUI 行内/整行 `//` 与非指令 `#` 注释（保留引号内 `https://`/`#10a37f` 与 `# @lock`）。"""
    cleaned: list[str] = []
    for line in raw_lines:
        stripped = line.lstrip()
        if stripped.startswith("#") and stripped[1:].lstrip().lower().startswith("@lock"):
            cleaned.append(line)
            continue
        if "//" not in line and "#" not in line:
            cleaned.append(line)
            continue
        quote: str | None = None
        escaped = False
        cut_idx: int | None = None
        i = 0
        n = len(line)
        while i < n:
            ch = line[i]
            if quote is not None:
                if escaped:
                    escaped = False
                elif ch == "\\":
                    escaped = True
                elif ch == quote:
                    quote = None
            else:
                if ch in ('"', "'"):
                    quote = ch
                elif ch == "#":
                    cut_idx = i
                    break
                elif ch == "/" and i + 1 < n and line[i + 1] == "/":
                    cut_idx = i
                    break
            i += 1
        if cut_idx is None:
            cleaned.append(line)
        else:
            prefix = line[:cut_idx].rstrip()
            if prefix:
                cleaned.append(prefix)
    return cleaned


def _coalesce_multiline_statements(raw_lines: list[str]) -> list[str]:
    """合并缩进/跨行未闭合的 OpenUI Lang 语句，避免逐行补括号把 `Col([` 截成 `Col([])`。

    若前一句末尾非续行符号且新行以顶格 `ident =` 开启新语句，则视为截断语句提前封口。
    """
    raw_lines = _strip_js_line_comments(raw_lines)
    statements: list[str] = []
    buf: list[str] = []
    depth = 0
    for line in raw_lines:
        stripped = line.strip()
        if depth <= 0 and (not stripped or stripped.startswith("#")):
            statements.append(line)
            continue
        if depth > 0:
            prev_tail = buf[-1].rstrip() if buf else ""
            is_new_top_stmt = (
                not line[:1].isspace()
                and bool(_NEW_STMT_RE.match(line))
                and not prev_tail.endswith(_CONT_END_CHARS)
            )
            if is_new_top_stmt:
                statements.append(" ".join(buf) if len(buf) > 1 else buf[0])
                buf = [line]
                depth = _delimiter_depth_delta(line)
            else:
                if stripped:
                    buf.append(stripped)
                depth += _delimiter_depth_delta(line)
        else:
            buf = [line]
            depth = _delimiter_depth_delta(line)
        if depth <= 0:
            statements.append(" ".join(buf) if len(buf) > 1 else buf[0])
            buf = []
            depth = 0
    if buf:
        statements.append(" ".join(buf))
    return statements


def verify_and_hotpatch_openui_program(
    openui_code: str,
    authority: dict[str, Any],
    *,
    var_sku_overrides: dict[str, str] | None = None,
    price_var_overrides: dict[str, Any] | None = None,
) -> tuple[str, list[str]]:
    """End-of-stream static structural hotpatch + full authoritative rewrite."""
    if not openui_code:
        return "", []
    ends_nl = openui_code.endswith("\n")
    raw_lines = _coalesce_multiline_statements(openui_code.splitlines())

    closed_lines: list[str] = []
    for line in raw_lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            closed_lines.append(line)
        else:
            closed_lines.append(_auto_close_unbalanced_delimiters(line))

    joined = "\n".join(closed_lines)
    merged_vars: dict[str, str] = {}
    if var_sku_overrides:
        merged_vars.update(var_sku_overrides)
    merged_vars.update(_collect_campus_row_var_bindings(joined))

    merged_pvars: dict[str, Any] = {}
    if price_var_overrides:
        merged_pvars.update(price_var_overrides)
    merged_pvars.update(
        _collect_numeric_price_assignments(joined, excluded_vars=set(merged_vars))
    )

    hotpatch_targets = frozenset({"HtmlView", "YouTube", "Card", "Button"})
    mid_lines: list[str] = []
    for orig_line, closed_line in zip(raw_lines, closed_lines):
        stripped = orig_line.strip()
        if not stripped or stripped.startswith("#"):
            mid_lines.append(closed_line)
        else:
            renamed = _outside_strings(
                closed_line,
                lambda seg: seg.replace("@FormatNumber(", "@Format("),
            )
            mid_lines.append(_rewrite_calls(renamed, hotpatch_targets, _hotpatch_ui_call))

    patched_lines = enforce_authoritative_campus_rows(
        "\n".join(mid_lines),
        authority,
        var_sku_overrides=merged_vars,
        price_var_overrides=merged_pvars,
    ).splitlines()

    changed_lines: list[str] = []
    for orig_line, new_line in zip(raw_lines, patched_lines):
        stripped = orig_line.strip()
        if stripped and not stripped.startswith("#") and new_line != orig_line:
            changed_lines.append(new_line.strip())

    suffix = "\n" if ends_nl else ""
    return "\n".join(patched_lines) + suffix, changed_lines
