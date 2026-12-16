"""可插拔交叉重排器：支持零依赖本地多特征交叉重排与可选远端 Cross-Encoder HTTP 重排。

安全与韧性约束：
1. 严格执行外发白名单（external_allowed=False 的内部文档绝不发往远端重排接口）。
2. 远端调用具备连接池复用、有界 JSON 读取、脱敏与元数据审计、3次/30秒触发20秒熔断及本地平滑降级。
"""
from __future__ import annotations

from collections import Counter
from collections.abc import Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass, field
import math
import re
import threading
import time
from typing import Any
import unicodedata

import httpx

from .config import Settings
from .egress import audit, minimized
from .http_limits import bounded_json
from .observability import failure, observed
from .provider_http import (
    _REAL_HTTPX_CLIENT,
    build_outbound_headers,
    sanitized_http_error,
    tighten_deadline,
    validate_outbound_url,
)
from .provider_router import (
    build_rerank_payload,
    extract_rerank_results,
    extract_usage_tokens,
    resolve_rerank_url,
)

_DEFAULT_BOUNDED_JSON = bounded_json

_ASCII_SPEC_RE = re.compile(r"[a-z0-9]+(?:[.\-][a-z0-9]+)*")
_CJK_SEQ_RE = re.compile(r"[\u3400-\u9fff]+")
_BUDGET_QTY_NOISE_RE = re.compile(
    r"(?:预算|上限|不超过|不要超过|最多|不到|低于|少于)?\s*[\d零〇一二两三四五六七八九十百千万点.]+\s*(?:块钱|元|块)(?:\s*(?:以内|以下|之内|左右|内|整))?"
)
_STOP_PHRASES = (
    "帮我", "给我", "请问", "有没有", "我想", "我要", "想要", "想买", "想挑", "想找", "想入",
    "推荐", "挑选", "选购", "对比", "比一下", "比比", "横向比", "看看", "查下", "问下", "确认下",
    "顺便", "另外", "同时", "一下", "一款", "一个", "一样", "一件", "一家", "哪家", "那个", "这个",
    "便宜点", "便宜一些", "更便宜", "最便宜", "价格最低", "最划算", "最实惠", "性价比最高",
    "标价更低", "正常营业", "有现货", "有库存", "有货", "现货", "库存", "标价", "价格",
    "可以", "能否", "是否", "能不能", "下单", "自提", "平台", "校内", "门店", "商店", "店铺",
    "东西", "用品", "工具", "神器", "那种", "这种", "什么", "哪些", "怎么", "如何", "谢谢",
)
# 通用国际技术标准词（IEC 60529 IP 防护等级与标准无线/接口协议）：使用 ASCII 边界，避免中文邻接时 \b 失效。
_IP_RATING_RE = re.compile(r"(?<![a-z0-9])ip(?:x[0-9]|[0-6][0-9])(?![a-z0-9])", re.IGNORECASE)
_TECH_PROTOCOL_PATTERNS: tuple[tuple[re.Pattern[str], tuple[str, ...]], ...] = (
    (re.compile(r"(?<![a-z0-9])wi-?fi(?![a-z0-9])", re.IGNORECASE), ("wifi", "wi-fi", "无线网")),
    (re.compile(r"(?<![a-z0-9])nfc(?![a-z0-9])", re.IGNORECASE), ("nfc",)),
    (re.compile(r"(?<![a-z0-9])gps(?![a-z0-9])", re.IGNORECASE), ("gps", "北斗定位", "卫星定位")),
    (re.compile(r"(?<![a-z0-9])esim(?![a-z0-9])", re.IGNORECASE), ("esim", "e-sim")),
    (re.compile(r"(?<![a-z0-9])hdmi(?![a-z0-9])", re.IGNORECASE), ("hdmi",)),
)
_NEG_PREFIX_RE = re.compile(r"(?:不要|不用|不带|不含|无需|不要带|不要支持|不|无|别|免|非)\s*$")
_GENERIC_QUERY_BIGRAMS = frozenset({
    "校园", "学校", "宿舍", "寝室", "教室", "食堂", "图书馆", "同学", "室友", "老师", "学生",
    "平时", "日常", "方便", "好用", "耐用", "实用", "需要", "急需", "适合",
    "买个", "买一", "来一", "挑一", "选一", "配一", "搭一",
    "晚上", "早上", "中午", "下午", "周末", "明天", "今晚", "下周", "天气",
})
_STOP_MORPHEMES = frozenset(
    "的了是在有和与及或就也都把被给让去来到上下里外中大小多少好很太最能会要想买找选挑换看用做为"
    "这那它我你他她其个件只条种款类品物东西点子头面边方时天年日早晚间前后左右又还但可否吗呢吧啊呀"
    "哦嗯啦嘛一二两三四五六七八九十百千万几每各别从向往对跟比着过得地之所因由而则且并却已正将刚"
    "常平总全半整真假新旧高低长短轻重快慢容易难需急求帮请推单双"
)
_GENERIC_CONTAINER_HEADS = frozenset("盒袋瓶罐桶包套组箱装款件个器机品物液水油粉膏")
_GENERIC_LOCATION_WORDS = ("超市", "商店", "小卖部", "便利店", "专卖店")
_GENERIC_HEAD_TAILS = (
    "求推荐", "帮我推荐", "推荐一下", "推荐", "谢谢", "东西", "用品", "工具", "神器",
    "款式", "商品", "产品", "玩意", "一下", "那种", "这种",
)
_SOFT_NEG_SPAN_RE = re.compile(
    r"(?:(?<!有)没有|无处放|没地方放|放不下|不用|不要|不想|别用|别给|不带|不含|不占|无需)"
    r"((?:(?![的了着和与或且但能可想要买找来去给把让])[\u3400-\u9fff]){2,6})"
)
_POWER_CUT_HINT_RE = re.compile(r"断电|停电|拉闸|没插座|无插座")
_NEG_SWEET_QUERY_RE = re.compile(r"别太甜|别这么甜|别甜|不要太甜|不要甜|不想吃太?甜|不爱吃太?甜|不甜|不太甜|少糖|低糖|控糖|戒糖")
_SUGAR_FREE_EXEMPT_RE = re.compile(r"无糖|0糖|零糖|不加糖|无蔗糖|0蔗糖")
_SWEET_PENALTY_TERMS: tuple[str, ...] = (
    "瑞士卷", "蛋糕", "铜锣烧", "八宝粥", "甜辣", "甜味", "甜", "糖", "蜜",
    "蜂蜜", "焦糖", "巧克力", "奶油", "果酱", "奶昔", "布丁", "甜甜圈",
    "冰糖", "红糖", "糖果", "曲奇", "奶茶", "果汁", "威化", "蛋黄派",
)


class RerankerCircuitOpenError(httpx.HTTPError):
    """远端重排服务软熔断开启，调用方自动降级为本地多特征重排。"""


def _is_real_httpx_client() -> bool:
    return getattr(httpx.Client, "__module__", "").startswith("httpx")


def _norm(text: str) -> str:
    return unicodedata.normalize("NFKC", text or "").casefold()


def _clean_query_for_product(text: str) -> str:
    cleaned = _norm(text)
    cleaned = _BUDGET_QTY_NOISE_RE.sub(" ", cleaned)
    for phrase in _STOP_PHRASES:
        cleaned = cleaned.replace(phrase, " ")
    return cleaned


def _extract_terms(text: str) -> tuple[list[str], list[str], list[str]]:
    """返回 (ascii/数字词, CJK二元组, CJK三至四字连续短语)。"""
    cleaned = _clean_query_for_product(text)
    ascii_terms: list[str] = []
    for tok in _ASCII_SPEC_RE.findall(cleaned):
        if len(tok) >= 2 and not tok.isdigit():
            ascii_terms.append(tok)
        elif len(tok) >= 2 and tok.isdigit() and len(tok) >= 3:
            ascii_terms.append(tok)
    bigrams: list[str] = []
    phrases: list[str] = []
    for seq in _CJK_SEQ_RE.findall(cleaned):
        n = len(seq)
        if n < 2:
            continue
        for i in range(n - 1):
            bg = seq[i:i + 2]
            if bg not in _GENERIC_QUERY_BIGRAMS:
                bigrams.append(bg)
        if n >= 3:
            for span in (3, 4):
                if n >= span:
                    for i in range(n - span + 1):
                        phrases.append(seq[i:i + span])
    return ascii_terms, bigrams, phrases


def _has_hard_capability_mismatch(query: str, candidate_text: str) -> bool:
    q_norm = _norm(query)
    c_norm = _norm(candidate_text)
    for m in _IP_RATING_RE.finditer(q_norm):
        if _NEG_PREFIX_RE.search(q_norm[max(0, m.start() - 6):m.start()]):
            continue
        token = m.group(0).lower()
        if token not in c_norm:
            return True
    for pattern, aliases in _TECH_PROTOCOL_PATTERNS:
        m = pattern.search(q_norm)
        if not m:
            continue
        if _NEG_PREFIX_RE.search(q_norm[max(0, m.start() - 6):m.start()]):
            continue
        if not any(term in c_norm for term in aliases):
            return True
    return False


def _extract_negated_features(query: str) -> tuple[set[str], set[str]]:
    """提取查询中局部否定/缺失语境下的特征词（如“没地方放底座”“不用插电”“别太甜”），避免把被排除特征当作正向匹配。"""
    q_norm = _norm(query)
    neg_bigrams: set[str] = set()
    neg_spec_cues: set[str] = set()
    for match in _SOFT_NEG_SPAN_RE.finditer(q_norm):
        span = match.group(1)
        if len(span) >= 2:
            for i in range(len(span) - 1):
                bg = span[i:i + 2]
                neg_bigrams.add(bg)
            neg_spec_cues.add(span[:2])
    if _POWER_CUT_HINT_RE.search(q_norm):
        neg_spec_cues.add("插电")
    if _NEG_SWEET_QUERY_RE.search(q_norm):
        neg_bigrams.update({"太甜", "别太", "甜味", "低糖", "少糖"})
        neg_spec_cues.add("太甜")
    return neg_bigrams, neg_spec_cues


def _extract_content_morphemes(text: str, *, exclude_chars: set[str] | None = None) -> list[str]:
    """提取中文实义单字词根，先剔除通用背景/场所词与局部否定字，避免背景词和否定特征制造伪命中。"""
    cleaned = _clean_query_for_product(text)
    for bg in _GENERIC_QUERY_BIGRAMS:
        cleaned = cleaned.replace(bg, " ")
    for loc in _GENERIC_LOCATION_WORDS:
        cleaned = cleaned.replace(loc, " ")
    blocked = exclude_chars or set()
    morphemes: list[str] = []
    seen: set[str] = set()
    for seq in _CJK_SEQ_RE.findall(cleaned):
        for idx, ch in enumerate(seq):
            if ch in _STOP_MORPHEMES or ch in blocked or ch in seen:
                continue
            # 通用汉语否定前缀规则：紧随“不/无/非/免”后的首字处于否定极性（如“不透光”“无糖”“免插电”），不提取为正向单字词根。
            if idx > 0 and seq[idx - 1] in ("不", "无", "非", "免"):
                continue
            seen.add(ch)
            morphemes.append(ch)
    return morphemes


def _extract_head_noun_morphemes(demand_clause: str) -> tuple[str, ...]:
    """从清洗后的核心诉求短语末端提取中心名词词根（如“盒装替代奶”→“奶”，“两轮电动代步车”→“车/步”），排除下单/自提等动作尾词。"""
    cleaned = _clean_query_for_product(demand_clause)
    cleaned = re.sub(r"[，,。；;！？!?\s]+$", "", cleaned)
    for tail in _GENERIC_HEAD_TAILS:
        cleaned = re.sub(re.escape(tail) + r"[吗呢吧呀啊了]*$", "", cleaned).strip(" ，,。；;！？!?的")
    if not cleaned:
        return ()
    if "的" in cleaned:
        tail_seg = cleaned.rsplit("的", 1)[-1].strip()
        if 1 <= len(tail_seg) <= 8:
            cleaned = tail_seg
    cjk_parts = _CJK_SEQ_RE.findall(cleaned)
    if not cjk_parts:
        return ()
    last_seq = cjk_parts[-1]
    roots: list[str] = []
    for ch in reversed(last_seq):
        if ch not in _STOP_MORPHEMES and ch not in roots:
            roots.append(ch)
        if len(roots) >= 2:
            break
    return tuple(roots)


def _ordered_char_match_ratio(query_cjk: str, title_cjk: str) -> float:
    """温和的容错字符匹配（处理单字口语错别字，如“充点线”→“充电线”）。"""
    if len(query_cjk) < 3 or len(title_cjk) < 3:
        return 0.0
    # 检查长度为 3..5 的查询片段在标题中是否有 >=n-1 字的有序窗口匹配。
    best = 0.0
    for i in range(len(query_cjk) - 2):
        window = query_cjk[i:i + 4] if i + 4 <= len(query_cjk) else query_cjk[i:i + 3]
        hits = sum(1 for ch in set(window) if ch in title_cjk)
        if len(window) >= 4 and hits >= 3:
            # 验证命中字符在标题中出现在紧密区间内，避免远距离巧合。
            positions = [title_cjk.find(ch) for ch in window if ch in title_cjk]
            if positions and (max(positions) - min(positions)) <= len(window) + 2:
                best = max(best, hits / len(window))
    return best


@dataclass(frozen=True)
class RerankCandidate:
    """重排候选统一载体；external_allowed=False 的内部资料禁止外发。"""
    item_id: str
    title: str
    text: str = ""
    spec_key: str = ""
    attributes: Mapping[str, str] = field(default_factory=dict)
    base_score: float = 0.0
    external_allowed: bool = True
    price_cent: int = 0
    category: str = ""


@dataclass(frozen=True)
class RerankResult:
    """单条重排结果，携带归一化相关度与硬不匹配标志供上层门控。"""
    item_id: str
    score: float
    relevance: float
    source: str
    matched_terms: int = 0
    title_coverage: float = 0.0
    spec_coverage: float = 0.0
    hard_mismatch: bool = False


class LocalCrossFeatureReranker:
    """零外部依赖的本地多特征交叉重排器。

    综合标题/规格/描述覆盖度、核心诉求子句权重、连续短语命中、属性邻近度及
    域外通用词碰撞惩罚，在保持确定性的同时提升 Top-K 排序质量与无匹配拒答准确率。
    """

    def rerank(
        self,
        query: str,
        candidates: Sequence[RerankCandidate],
        *,
        top_k: int | None = None,
        demand_clause: str = "",
        taste_keywords: Sequence[str] = (),
    ) -> list[RerankResult]:
        if not candidates:
            return []

        q_ascii, q_bigrams, q_phrases = _extract_terms(query)
        d_ascii, d_bigrams, d_phrases = _extract_terms(demand_clause) if demand_clause else ([], [], [])
        neg_bigrams, neg_spec_cues = _extract_negated_features(query)
        if neg_bigrams:
            q_bigrams = [bg for bg in q_bigrams if bg not in neg_bigrams]
            d_bigrams = [bg for bg in d_bigrams if bg not in neg_bigrams]
            q_phrases = [ph for ph in q_phrases if not any(nb in ph for nb in neg_bigrams)]
            d_phrases = [ph for ph in d_phrases if not any(nb in ph for nb in neg_bigrams)]
        demand_term_set = set(d_ascii) | set(d_bigrams)
        demand_phrase_set = set(d_phrases)
        has_distinct_demand = bool(
            demand_clause
            and len(demand_term_set) >= 2
            and len(demand_clause) < len(query) * 0.85
        )

        # 构建查询词项权重：若识别出核心诉求子句，诉求词权重 2.2，背景场景词权重 0.55。
        term_weights: dict[str, float] = {}
        for tok in q_ascii:
            w = 2.4 if (not has_distinct_demand or tok in demand_term_set) else 0.9
            term_weights[tok] = max(term_weights.get(tok, 0.0), w)
        for bg in q_bigrams:
            w = 1.8 if (has_distinct_demand and bg in demand_term_set) else (0.55 if has_distinct_demand else 1.0)
            term_weights[bg] = max(term_weights.get(bg, 0.0), w)
        for tok in d_ascii:
            term_weights[tok] = max(term_weights.get(tok, 0.0), 2.5)
        for bg in d_bigrams:
            term_weights[bg] = max(term_weights.get(bg, 0.0), 2.0)

        all_phrases = list(dict.fromkeys(d_phrases + q_phrases))[:20]

        # 提取实义单字词根及中心名词词根，用于口语意译场景与细粒度规格对齐。
        neg_sweet_active = bool(_NEG_SWEET_QUERY_RE.search(_norm(query)))
        neg_chars = {ch for cue in neg_spec_cues for ch in cue if ch not in _STOP_MORPHEMES}
        if neg_sweet_active:
            neg_chars.update({"甜", "糖"})
        q_morphs = _extract_content_morphemes(query, exclude_chars=neg_chars)
        d_morphs = _extract_content_morphemes(demand_clause, exclude_chars=neg_chars) if demand_clause else []
        d_morph_set = set(d_morphs)
        morph_weights: dict[str, float] = {}
        for ch in q_morphs:
            morph_weights[ch] = 1.6 if (not has_distinct_demand or ch in d_morph_set) else 0.55
        for ch in d_morphs:
            morph_weights[ch] = max(morph_weights.get(ch, 0.0), 1.6)
        head_morphs = _extract_head_noun_morphemes(demand_clause or query)

        # 预处理候选各字段并在当前候选池上计算轻量 IDF，压制所有商品共有的泛化词。
        cand_fields: list[tuple[str, str, str, str]] = []
        for cand in candidates:
            title_n = _norm(cand.title)
            attr_str = " ".join(f"{k} {v}" for k, v in (cand.attributes or {}).items() if v)
            spec_n = _norm(f"{cand.spec_key} {attr_str}".strip())
            desc_n = _norm(cand.text)
            full_n = f"{title_n} {spec_n} {desc_n}"
            cand_fields.append((title_n, spec_n, desc_n, full_n))

        n_cands = len(candidates)
        term_idfs: dict[str, float] = {}
        for term in term_weights:
            df = sum(1 for _, _, _, full_n in cand_fields if term in full_n)
            # 候选池较小时保留温和 IDF 区分，不让全池命中词权重归零。
            term_idfs[term] = 0.65 + math.log(1.0 + (n_cands + 0.5) / (df + 0.5))

        morph_idfs: dict[str, float] = {}
        spec_morph_idfs: dict[str, float] = {}
        for ch in morph_weights:
            df = sum(1 for _, _, _, full_n in cand_fields if ch in full_n)
            morph_idfs[ch] = 0.35 + math.log(1.0 + (n_cands + 0.5) / (df + 0.5))
            df_spec = sum(1 for _, spec_n, _, _ in cand_fields if ch in spec_n)
            spec_morph_idfs[ch] = 0.25 + math.log(1.0 + (n_cands + 0.5) / (df_spec + 0.5))
        total_morph_weight = sum(morph_weights[c] * morph_idfs[c] for c in morph_weights) or 1.0

        total_weight = sum(term_weights[t] * term_idfs[t] for t in term_weights) or 1.0
        demand_total_weight = (
            sum(term_weights[t] * term_idfs[t] for t in term_weights if t in demand_term_set)
            if has_distinct_demand else total_weight
        ) or 1.0

        base_scores = [float(c.base_score) for c in candidates]
        max_base = max(base_scores) if base_scores else 0.0
        min_base = min(base_scores) if base_scores else 0.0
        base_span = max_base - min_base

        # 提取查询中 CJK 片段用于单字错别字容错（如“充点线”）。
        q_cjk_seqs = _CJK_SEQ_RE.findall(_clean_query_for_product(demand_clause or query))

        scored_rows: list[tuple[int, RerankResult]] = []
        for idx, (cand, (title_n, spec_n, desc_n, full_n)) in enumerate(zip(candidates, cand_fields)):
            hard_mismatch = _has_hard_capability_mismatch(query, full_n)

            title_w_hit = 0.0
            spec_w_hit = 0.0
            desc_w_hit = 0.0
            any_w_hit = 0.0
            demand_w_hit = 0.0
            matched_terms = 0
            title_matched_terms = 0
            spec_matched_terms = 0

            for term, base_w in term_weights.items():
                tw = base_w * term_idfs[term]
                in_title = term in title_n
                in_spec = term in spec_n
                in_desc = term in desc_n
                if in_title:
                    title_w_hit += tw
                    title_matched_terms += 1
                if in_spec:
                    spec_w_hit += tw
                    spec_matched_terms += 1
                if in_desc:
                    desc_w_hit += tw
                if in_title or in_spec or in_desc:
                    any_w_hit += tw
                    matched_terms += 1
                    if not has_distinct_demand or term in demand_term_set:
                        # 区分核心诉求词的字段归属：标题/规格命中权重远高于正文偶发命中，避免正文单二元组碰撞压过标题多词根匹配。
                        field_mult = 1.0 if in_title else (0.88 if in_spec else 0.42)
                        demand_w_hit += tw * field_mult

            title_cov = title_w_hit / total_weight
            spec_cov = spec_w_hit / total_weight
            desc_cov = desc_w_hit / total_weight
            demand_cov = demand_w_hit / demand_total_weight

            # 实义中文词根 IDF 覆盖（解决口语意译二元组不重合问题，如“遮蔽布/光线”↔“遮光床帘”，“抽干潮气”↔“防潮除湿袋”）。
            m_title_w = 0.0
            m_spec_w = 0.0
            m_desc_w = 0.0
            morph_title_hits = 0
            morph_spec_hits = 0
            morph_ts_hits = 0
            demand_morph_ts_hits = 0
            demand_spec_high_idf_hits = 0
            for ch, mw in morph_weights.items():
                w_eff = mw * morph_idfs[ch]
                in_t = ch in title_n
                in_s = ch in spec_n
                in_d = ch in desc_n
                if in_t:
                    m_title_w += w_eff
                    morph_title_hits += 1
                if in_s:
                    m_spec_w += w_eff
                    morph_spec_hits += 1
                    # 规格区分度基于 spec 字段独立 IDF（同一商品不同变体的正文描述常共享同一领域词，唯有规格字段能区分变体）。
                    if (not has_distinct_demand or ch in d_morph_set) and spec_morph_idfs[ch] >= 1.20:
                        demand_spec_high_idf_hits += 1
                if in_d:
                    m_desc_w += w_eff
                if in_t or in_s:
                    morph_ts_hits += 1
                    if not has_distinct_demand or ch in d_morph_set:
                        demand_morph_ts_hits += 1
            title_morph_cov = m_title_w / total_morph_weight
            spec_morph_cov = m_spec_w / total_morph_weight
            desc_morph_cov = m_desc_w / total_morph_weight
            # 中心名词词根对齐奖励：要求命中短语末位中心语（若末位为“盒/袋/瓶/液”等泛容器词，则须同时命中紧邻修饰语），
            # 防止仅靠修饰语（如“代步车”里的“步”）或泛容器词（如“伴侣盒”里的“盒”）触发跨品类伪匹配。
            head_noun_matched = False
            head_bonus = 0.0
            if head_morphs:
                primary_head = head_morphs[0]
                if primary_head in _GENERIC_CONTAINER_HEADS:
                    if len(head_morphs) >= 2 and primary_head in title_n and head_morphs[1] in title_n:
                        head_noun_matched = True
                        head_bonus = 0.24
                elif primary_head in title_n:
                    head_noun_matched = True
                    head_hits = sum(1 for ch in head_morphs if ch in title_n)
                    head_bonus = 0.24 * (head_hits / len(head_morphs))

            # 仅当中心名词命中，或标题+规格同时命中 >=3 个高区分度词根且涵盖核心诉求时，才赋予意译词根奖励，
            # 防止域外词仅凭零散单字碰撞逃逸无匹配拒答门控。
            morpheme_bonus = 0.0
            if morph_ts_hits >= 3 and (head_noun_matched or demand_morph_ts_hits >= 3):
                morpheme_bonus = 0.62 * title_morph_cov + 0.55 * spec_morph_cov + 0.14 * desc_morph_cov
            elif morph_ts_hits >= 2 and (head_noun_matched or matched_terms >= 1):
                morpheme_bonus = 0.45 * title_morph_cov + 0.48 * spec_morph_cov + 0.10 * desc_morph_cov
            elif morph_spec_hits >= 1 and matched_terms >= 1:
                morpheme_bonus = 0.30 * spec_morph_cov
            if demand_spec_high_idf_hits >= 1 and (matched_terms >= 1 or morph_title_hits >= 2):
                # 规格变体精准对齐：同一商品不同变体靠高 IDF 规格词根区分。
                morpheme_bonus += min(0.36, 0.20 * demand_spec_high_idf_hits)

            # 局部软否定惩罚：若用户明确排除某规格特征、处于断电/无插座场景或明确“别太甜/少糖”，对冲突候选强力降权。
            soft_neg_penalty = 0.0
            if neg_spec_cues:
                for cue in neg_spec_cues:
                    if cue == "太甜":
                        continue
                    if cue in spec_n:
                        if cue == "插电" and "充电" in spec_n:
                            continue
                        soft_neg_penalty += 0.42
            if neg_sweet_active and not _SUGAR_FREE_EXEMPT_RE.search(full_n):
                if any(st in full_n for st in _SWEET_PENALTY_TERMS):
                    soft_neg_penalty += 0.90

            # 连续短语命中（标题与规格权重最高，描述次之）。
            phrase_bonus = 0.0
            for ph in all_phrases:
                ph_mult = 1.5 if (has_distinct_demand and ph in demand_phrase_set) else 1.0
                if ph in title_n:
                    phrase_bonus += (0.28 if len(ph) >= 4 else 0.18) * ph_mult
                elif ph in spec_n:
                    phrase_bonus += (0.24 if len(ph) >= 4 else 0.15) * ph_mult
                elif ph in desc_n:
                    phrase_bonus += (0.10 if len(ph) >= 4 else 0.06) * ph_mult
            phrase_bonus = min(phrase_bonus, 1.2)

            # 属性/标题多维共现邻近奖励：要求标题有实质覆盖或中心名词对齐，避免单个跨品类修饰词（如“顺滑+盒装”）虚高。
            proximity_bonus = 0.0
            if title_matched_terms >= 1 and spec_matched_terms >= 1 and (
                title_matched_terms >= 2 or title_cov >= 0.14 or head_noun_matched
            ):
                proximity_bonus += 0.22
            if title_matched_terms >= 2:
                proximity_bonus += 0.12

            # 单字错别字温和补偿（仅在标题精确命中偏低时检查，避免噪声放大）。
            typo_bonus = 0.0
            if title_cov < 0.25 and q_cjk_seqs:
                title_cjk = "".join(_CJK_SEQ_RE.findall(title_n))
                for seq in q_cjk_seqs:
                    ratio = _ordered_char_match_ratio(seq, title_cjk)
                    if ratio >= 0.75:
                        typo_bonus = max(typo_bonus, 0.25 * ratio)

            norm_base = ((cand.base_score - min_base) / base_span) if base_span > 1e-12 else (1.0 if cand.base_score > 0 else 0.0)

            # 软口味/场景偏好加分（如“偏咸口”、“无糖”、“饱腹”），不作为硬门控但提升贴合口味的商品排位。
            taste_bonus = 0.0
            taste_hits = 0
            if taste_keywords:
                for kw in taste_keywords:
                    kw_n = _norm(kw)
                    if not kw_n:
                        continue
                    if kw_n in title_n:
                        taste_bonus += 0.24
                        taste_hits += 1
                    elif kw_n in spec_n:
                        taste_bonus += 0.18
                        taste_hits += 1
                    elif kw_n in desc_n:
                        taste_bonus += 0.10
                        taste_hits += 1
                taste_bonus = min(taste_bonus, 0.55)

            # 域外通用词碰撞惩罚：查询包含有效多字词，但候选既无核心词/多词根覆盖又无短语/错别字命中时大幅降权。
            strong_morpheme_hit = (
                (
                    morph_ts_hits >= 3
                    and demand_morph_ts_hits >= 3
                    and (title_morph_cov + spec_morph_cov) >= 0.16
                    and (morph_title_hits >= 2 or morph_spec_hits >= 2)
                )
                or (head_noun_matched and morph_ts_hits >= 2 and (title_morph_cov + spec_morph_cov) >= 0.20)
                or taste_hits >= 1
            )
            demand_term_count = len(demand_term_set) if has_distinct_demand else len(term_weights)
            collision_penalty = 0.0
            if term_weights:
                if matched_terms == 0 and typo_bonus == 0.0 and not strong_morpheme_hit:
                    collision_penalty = 0.65
                elif has_distinct_demand and demand_cov == 0.0 and typo_bonus == 0.0 and not strong_morpheme_hit:
                    # 仅命中背景场景词而核心诉求子句零命中时强力压制。
                    collision_penalty = 0.55
                elif (
                    demand_term_count >= 5
                    and not head_noun_matched
                    and title_matched_terms <= 1
                    and spec_matched_terms == 0
                    and title_cov < 0.14
                    and phrase_bonus == 0.0
                    and typo_bonus == 0.0
                    and not strong_morpheme_hit
                ):
                    # 长复合商品诉求（如“隐形眼镜护理液和双联伴侣盒”）中心名词零命中且仅标题偶发 1 个修饰词碰撞时压制伪匹配。
                    collision_penalty = 0.50
                elif (
                    demand_term_count >= 4
                    and title_matched_terms == 0
                    and spec_matched_terms == 0
                    and matched_terms <= 1
                    and phrase_bonus == 0.0
                    and typo_bonus == 0.0
                    and not strong_morpheme_hit
                ):
                    # 长复合商品/功能诉求中标题与规格零命中、仅正文偶发单二元组碰撞时压制伪匹配。
                    collision_penalty = 0.45
                elif (
                    matched_terms == 1
                    and title_matched_terms == 0
                    and spec_matched_terms == 0
                    and phrase_bonus == 0.0
                    and not strong_morpheme_hit
                ):
                    collision_penalty = 0.30

            relevance = (
                0.95 * title_cov
                + 0.75 * spec_cov
                + 0.45 * desc_cov
                + 0.55 * demand_cov
                + 0.45 * phrase_bonus
                + morpheme_bonus
                + head_bonus
                + proximity_bonus
                + typo_bonus
                + taste_bonus
                - soft_neg_penalty
                - collision_penalty
            )
            if hard_mismatch:
                relevance = -1.0

            # 将交叉特征相关度与基础 RRF 分数融合，保持在基础分数无区分时的稳定排序。
            final_score = (0.24 * norm_base + relevance) if not hard_mismatch else (-10.0 + 0.01 * norm_base)
            reported_title_cov = max(title_cov, 0.55 * title_morph_cov if strong_morpheme_hit else 0.0)
            result = RerankResult(
                item_id=cand.item_id,
                score=final_score,
                relevance=max(0.0, relevance) if not hard_mismatch else 0.0,
                source="LOCAL_CROSS_FEATURE",
                matched_terms=matched_terms + (taste_hits if taste_hits > 0 else 0) + (morph_ts_hits if strong_morpheme_hit and matched_terms == 0 else 0),
                title_coverage=round(reported_title_cov, 4),
                spec_coverage=round(spec_cov, 4),
                hard_mismatch=hard_mismatch,
            )
            scored_rows.append((idx, result))

        scored_rows.sort(key=lambda pair: (-pair[1].score, pair[0]))
        ordered = [res for _, res in scored_rows]
        return ordered if top_k is None else ordered[:top_k]


class CrossEncoderReranker:
    """可插拔 Cross-Encoder 重排器：默认使用本地多特征重排，可选接入标准 /rerank HTTP 服务。"""

    _CB_THRESHOLD = 3
    _CB_WINDOW_SECONDS = 30.0
    _CB_OPEN_SECONDS = 20.0

    def __init__(self, settings: Settings, *, provider_router: Any = None):
        self.settings = settings
        self._router = provider_router
        self.local = LocalCrossFeatureReranker()
        self._client_lock = threading.Lock()
        self._http_client: httpx.Client | None = None
        self._cb_lock = threading.Lock()
        self._failure_times: list[float] = []
        self._circuit_open_until: float = 0.0

    @property
    def remote_enabled(self) -> bool:
        if self._router is not None:
            return bool(self._router.is_capability_configured("RERANKER"))
        s = self.settings
        return bool(s.reranker_url and s.reranker_key and s.reranker_model)

    @property
    def circuit_open(self) -> bool:
        with self._cb_lock:
            return time.monotonic() < self._circuit_open_until

    @contextmanager
    def _client(self):
        if _is_real_httpx_client():
            with self._client_lock:
                if self._http_client is None or self._http_client.is_closed:
                    self._http_client = httpx.Client(
                        timeout=10.0,
                        follow_redirects=False,
                        trust_env=False,
                        limits=httpx.Limits(max_connections=16, max_keepalive_connections=8),
                    )
                client = self._http_client
            yield client
            return
        with httpx.Client(timeout=10.0, follow_redirects=False, trust_env=False) as client:
            yield client

    def close(self) -> None:
        with self._client_lock:
            if self._http_client is not None and not self._http_client.is_closed:
                try:
                    self._http_client.close()
                except Exception:
                    pass
            self._http_client = None

    def _check_circuit(self) -> None:
        now = time.monotonic()
        with self._cb_lock:
            if now < self._circuit_open_until:
                raise RerankerCircuitOpenError("远端重排服务软熔断开启")

    def _record_success(self) -> None:
        with self._cb_lock:
            self._failure_times.clear()
            self._circuit_open_until = 0.0

    def _record_failure(self) -> None:
        now = time.monotonic()
        with self._cb_lock:
            cutoff = now - self._CB_WINDOW_SECONDS
            self._failure_times = [t for t in self._failure_times if t >= cutoff]
            self._failure_times.append(now)
            if len(self._failure_times) >= self._CB_THRESHOLD:
                self._circuit_open_until = now + self._CB_OPEN_SECONDS
                self._failure_times.clear()

    @staticmethod
    def _parse_remote_scores(data: Any, egress_candidates: Sequence[RerankCandidate]) -> dict[str, float]:
        raw_results = extract_rerank_results(data)
        remote_scores: dict[str, float] = {}
        for item in raw_results:
            if not isinstance(item, dict):
                continue
            idx = item.get("index")
            raw_score = item.get("relevance_score", item.get("score"))
            if (
                isinstance(idx, bool)
                or not isinstance(idx, int)
                or not (0 <= idx < len(egress_candidates))
                or isinstance(raw_score, bool)
                or not isinstance(raw_score, (int, float))
                or not math.isfinite(raw_score)
            ):
                continue
            remote_scores[egress_candidates[idx].item_id] = float(raw_score)
        if not remote_scores:
            raise ValueError("远端重排未返回有效得分")
        return remote_scores

    @observed("reranker")
    def _remote_rerank_egress(self, query: str, egress_candidates: Sequence[RerankCandidate]) -> dict[str, float]:
        """仅对已获外发许可的候选调用远端重排接口（兼容 OpenAI/Cohere/BGE/SiliconFlow/DashScope），支持多供应商故障转移与 SSRF 防护。"""
        docs = [
            minimized(f"{c.title} {c.spec_key} {c.text}".strip(), "content")
            for c in egress_candidates
        ]
        clean_query = minimized(query, "question")

        if self._router is not None:
            plan = self._router.resolve_plan("RERANKER")
            if plan.mode == "UNCONFIGURED":
                raise RerankerCircuitOpenError("远端重排未配置")
            if plan.mode == "ROUTED":
                if not plan.candidates:
                    raise RerankerCircuitOpenError("远端重排候选池均处于冷却或熔断状态")
                max_attempts = max(1, plan.policy.max_attempts)
                selected = plan.candidates[:max_attempts]
                overall_started = time.perf_counter()
                hops_meta: list[tuple[str, int]] = []
                failed_cats: list[str] = []
                last_error: BaseException | None = None
                for idx, cand in enumerate(selected):
                    try:
                        is_probe, gen = self._router.acquire_candidate(
                            cand, lambda: RerankerCircuitOpenError("远端重排服务软熔断开启")
                        )
                    except RerankerCircuitOpenError as cb_err:
                        last_error = cb_err
                        continue
                    recorded_outcome = False
                    attempt_start = time.perf_counter()
                    try:
                        url = resolve_rerank_url(
                            cand.base_url,
                            cand.endpoint_paths,
                            cand.compat_options,
                            trusted_http_hosts=self.settings.trusted_http_hosts,
                            label="Reranker",
                        )
                        headers = build_outbound_headers(cand.api_key, extra=cand.extra_headers or None)
                        payload = build_rerank_payload(
                            cand.upstream_model,
                            clean_query,
                            docs,
                            top_n=len(docs),
                            compat_options=cand.compat_options,
                        )
                        audit(url, "rerank", len(docs), payload)
                        cand_connect_sec = max(0.5, float(cand.connect_timeout_ms) / 1000.0)
                        cand_read_sec = max(1.0, float(cand.read_timeout_ms) / 1000.0)
                        cand_deadline = tighten_deadline(time.monotonic() + cand_read_sec, clock=time.monotonic)
                        with self._router.http_client_for(cand, read_timeout=cand_read_sec, client_cls=httpx.Client) as client:
                            call_kwargs: dict[str, Any] = {
                                "limit": 2_097_152,
                                "headers": headers,
                                "json": payload,
                            }
                            if bounded_json is _DEFAULT_BOUNDED_JSON:
                                call_kwargs["deadline"] = cand_deadline
                                call_kwargs["clock"] = time.monotonic
                                if isinstance(client, _REAL_HTTPX_CLIENT) and _is_real_httpx_client():
                                    rem = max(0.05, cand_deadline - time.monotonic())
                                    call_kwargs["timeout"] = httpx.Timeout(
                                        connect=min(cand_connect_sec, rem),
                                        read=rem,
                                        write=rem,
                                        pool=min(cand_connect_sec, rem),
                                    )
                            data = bounded_json(client, "POST", url, **call_kwargs)
                        remote_scores = self._parse_remote_scores(data, egress_candidates)
                        pt, ct, tt = extract_usage_tokens(data)
                        elapsed_ms = (time.perf_counter() - attempt_start) * 1000.0
                        self._router.record_success(
                            cand,
                            is_probe=is_probe,
                            generation=gen,
                            ttft_ms=elapsed_ms,
                            prompt_tokens=pt,
                            completion_tokens=ct,
                            total_tokens=tt,
                        )
                        recorded_outcome = True
                        hops_meta.append((cand.provider_name, 200))
                        failover_occurred = len(hops_meta) > 1
                        self._router.record_route_event(
                            capability=plan.capability,
                            strategy=plan.policy.strategy,
                            outcome="FAILOVER_OK" if failover_occurred else "OK",
                            failover_occurred=failover_occurred,
                            total_ms=(time.perf_counter() - overall_started) * 1000.0,
                            ttft_ms=elapsed_ms,
                            prompt_tokens=pt,
                            completion_tokens=ct,
                            winning_provider_name=cand.provider_name,
                            winning_key_mask=cand.key_mask,
                            winning_model=cand.upstream_model,
                            attempts_count=len(hops_meta),
                            hops=hops_meta,
                            failed_categories=failed_cats,
                        )
                        return remote_scores
                    except Exception as err:
                        decision = self._router.record_failure(cand, err, is_probe=is_probe, generation=gen)
                        recorded_outcome = True
                        last_error = err
                        hops_meta.append((cand.provider_name, decision.http_status))
                        failed_cats.append(decision.category)
                        if decision.should_failover and (idx + 1) < len(selected):
                            self._router.record_failover(cand)
                            continue
                        self._router.record_route_event(
                            capability=plan.capability,
                            strategy=plan.policy.strategy,
                            outcome="FAILED",
                            failover_occurred=len(hops_meta) > 1,
                            total_ms=(time.perf_counter() - overall_started) * 1000.0,
                            ttft_ms=None,
                            error_category=decision.category,
                            attempts_count=len(hops_meta),
                            hops=hops_meta,
                            failed_categories=failed_cats,
                        )
                        if isinstance(err, httpx.HTTPError):
                            raise sanitized_http_error(err, "reranker") from None
                        raise
                    finally:
                        if not recorded_outcome:
                            self._router.release_candidate_probe(cand, is_probe=is_probe, generation=gen)
                self._router.record_route_event(
                    capability=plan.capability,
                    strategy=plan.policy.strategy,
                    outcome="FAILED",
                    failover_occurred=len(hops_meta) > 1,
                    total_ms=(time.perf_counter() - overall_started) * 1000.0,
                    ttft_ms=None,
                    error_category=failed_cats[-1] if failed_cats else "TRANSIENT",
                    attempts_count=max(1, len(hops_meta)),
                    hops=hops_meta,
                    failed_categories=failed_cats,
                )
                if isinstance(last_error, httpx.HTTPError):
                    raise sanitized_http_error(last_error, "reranker") from None
                if last_error is not None:
                    raise last_error
                raise RerankerCircuitOpenError("远端重排服务软熔断开启")

        self._check_circuit()
        s = self.settings
        suffix = "" if s.reranker_url.rstrip("/").endswith("/rerank") else "/rerank"
        url = validate_outbound_url(
            s.reranker_url,
            suffix,
            trusted_http_hosts=s.trusted_http_hosts,
            label="Reranker",
        )
        headers = build_outbound_headers(s.reranker_key)
        payload = {
            "model": s.reranker_model,
            "query": clean_query,
            "documents": docs,
            "top_n": len(docs),
        }
        # 审计仅记录元数据，绝不写入文档正文或密钥。
        audit(url, "rerank", len(docs), payload)
        try:
            with self._client() as client:
                data = bounded_json(
                    client,
                    "POST",
                    url,
                    limit=2_097_152,
                    headers=headers,
                    json=payload,
                )
        except httpx.HTTPError as err:
            self._record_failure()
            raise sanitized_http_error(err, "reranker") from None
        except (ValueError, OSError):
            self._record_failure()
            raise

        try:
            remote_scores = self._parse_remote_scores(data, egress_candidates)
        except ValueError:
            self._record_failure()
            raise

        self._record_success()
        return remote_scores

    def rerank(
        self,
        query: str,
        candidates: Sequence[RerankCandidate],
        *,
        top_k: int | None = None,
        demand_clause: str = "",
        taste_keywords: Sequence[str] = (),
    ) -> list[RerankResult]:
        if not candidates:
            return []

        local_results = self.local.rerank(
            query, candidates, top_k=None, demand_clause=demand_clause, taste_keywords=taste_keywords
        )
        if not self.remote_enabled:
            return local_results if top_k is None else local_results[:top_k]

        # 严格外发闸门：绝不将 external_allowed=False 的内部文档发送至外部重排 API。
        egress_candidates = [c for c in candidates if c.external_allowed]
        if not egress_candidates:
            return local_results if top_k is None else local_results[:top_k]

        local_by_id = {res.item_id: res for res in local_results}
        idx_map = {c.item_id: idx for idx, c in enumerate(candidates)}
        try:
            remote_scores = self._remote_rerank_egress(query, egress_candidates)
        except Exception as error:
            if not getattr(error, "_observed_recorded", False):
                failure("reranker.fallback", error)
            degraded = [
                RerankResult(
                    item_id=res.item_id,
                    score=res.score,
                    relevance=res.relevance,
                    source="LOCAL_FALLBACK",
                    matched_terms=res.matched_terms,
                    title_coverage=res.title_coverage,
                    spec_coverage=res.spec_coverage,
                    hard_mismatch=res.hard_mismatch,
                )
                for res in local_results
            ]
            return degraded if top_k is None else degraded[:top_k]

        merged: list[RerankResult] = []
        for cand in candidates:
            loc = local_by_id[cand.item_id]
            if cand.external_allowed and cand.item_id in remote_scores:
                r_score = remote_scores[cand.item_id]
                # 硬规格不匹配仍由本地硬门控压制，防止远端重排忽略硬约束。
                blended = -10.0 if loc.hard_mismatch else (0.75 * r_score + 0.25 * loc.score)
                merged.append(
                    RerankResult(
                        item_id=cand.item_id,
                        score=blended,
                        relevance=max(loc.relevance, r_score) if not loc.hard_mismatch else 0.0,
                        source="REMOTE_RERANKER",
                        matched_terms=loc.matched_terms,
                        title_coverage=loc.title_coverage,
                        spec_coverage=loc.spec_coverage,
                        hard_mismatch=loc.hard_mismatch,
                    )
                )
            else:
                merged.append(loc)

        merged.sort(key=lambda item: (-item.score, idx_map[item.item_id]))
        return merged if top_k is None else merged[:top_k]
