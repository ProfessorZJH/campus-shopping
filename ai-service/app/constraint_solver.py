"""神经符号导购确定性约束求解器（Phase 3.1）：统一 PurchaseConstraintModel、Branch-and-Bound 多组背包求解与防幻觉推荐核验。

设计分工（Neuro-Symbolic Architecture）：
1. Intent Parser（slot_tracker.parse_purchase_constraints）将自然语言与多轮历史解析为唯一真相源 PurchaseConstraintModel；
2. Retrieval + Ranker 产出带相关度分数的在售候选池；
3. 本模块纯确定性执行预算、库存、数量、规格、互斥商品组覆盖（Branch-and-Bound 有界搜索）与单品比价最优解；
4. LLM 仅对已求解的推荐结果生成自然语言解释与理由，绝不允许自行编造交易事实或破坏组合/单品数量契约。
"""
from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass, field, replace
import re
import time
from typing import Any

from .ranking import mmr_category_rerank, reciprocal_rank_contribution
from .reranker import LocalCrossFeatureReranker, RerankCandidate, RerankResult
from .retrieval import bm25

_GROUP_OR_SPLIT_RE = re.compile(r'\s*(?:或者|或|/)\s*')
_TITLE_PACK_NOISE_RE = re.compile(
    r'(?:\d+(?:\.\d+)?\s*(?:ml|l|kg|g|克|毫升|升|片|粒|颗|袋|包|瓶|盒|支|根|张|抽|卷|罐|桶|只))'
    r'|(?:[大小中]?(?:瓶|盒|包|袋|桶|罐|箱|杯|支|条)装?)|(?:家庭装|标准装|便携装|独立装|分享装|整箱装|组合装|精选|旗舰|升级款|经典款)'
    r'|[\s\-_/·・（）()【】\[\]，,。!！?？]+'
)

_TITLE_COHERENCE_STOP_CHARS = frozenset(
    '的一是在不了有和与及或就也都把被给让去来到上下里外中大小多少好很太最能会要想买找选挑换看用做为'
    '这那它我你他她其个件只条种款类品物东西点子头面边方时天年日早晚间前后左右又还但可否吗呢吧啊呀'
    '一二两三四五六七八九十百千万几每各别防加厚轻便便携标准升级精选经典简约清新原装旗舰高端通用日常校园宿舍寝室'
    '护眼静音顺滑速干耐磨淡彩安全温和舒适'
)
_GENERIC_COMBO_RE = re.compile(r'搭配|套餐|组合|配一|配齐|搭一份|搭一套|帮我配|帮我搭|同时买|各一件|各来一|两样|几样')
_FOOD_DRINK_CLAUSE_RE = re.compile(
    r'水果|青提|苹果|橙子|香蕉|番茄|圣女果|葡萄|提子|草莓|蓝莓|芒果|果切|果干|'
    r'面包|吐司|贝果|三明治|全麦|欧包|可颂|酸奶|牛奶|乳酸菌|豆浆|燕麦奶|'
    r'矿泉水|纯净水|饮用水|苏打水|气泡水|饮料|饮品|乌龙茶|绿茶|红茶|咖啡|黑咖啡|美式|可乐|奶茶|柠檬茶|'
    r'零食|薯片|牛肉干|辣条|饼干|苏打饼干|坚果|海苔|蟹味棒|鸡胸|凤爪|小鱼干|锅巴|豆干|肉脯|魔芋|瓜子|'
    r'早餐|夜宵|下午茶|泡面|方便面|鸡蛋|卤蛋|火腿|香肠|饭团|米线|螺蛳粉|'
    r'食品|食物|吃的|喝的|顶饱|扛饿|管饱|饱腹|抗饿|早餐饼'
)
_DRINK_CLAUSE_RE = re.compile(r'饮品|饮料|苏打水|气泡水|矿泉水|纯净水|饮用水|乌龙茶|绿茶|红茶|纯茶|咖啡|黑咖啡|美式|奶茶|果汁|可乐|汽水')
_SUGAR_FREE_CLAUSE_RE = re.compile(r'无糖|0糖|零糖')
_SUGAR_FREE_OFFER_RE = re.compile(r'无糖|0糖|零糖|不加糖|无蔗糖|0蔗糖|矿泉水|纯净水|饮用水|天然水|黑咖啡|美式')
_SUGARY_DRINK_OFFER_RE = re.compile(r'含糖|加糖|可乐|雪碧|芬达|奶茶|果茶|冰红茶|柠檬茶|果汁|糖浆|蜜桃茶|酸梅汤|乳酸菌')
_DRINK_OFFER_RE = re.compile(r'苏打水|气泡水|矿泉水|纯净水|饮用水|天然水|乌龙茶|绿茶|红茶|纯茶|咖啡|美式|拿铁|可乐|雪碧|芬达|汽水|果汁|果茶|奶茶|柠檬茶|酸梅汤|乳酸菌|饮品|饮料|橙汁|苹果汁|芒果汁|葡萄汁|柠檬汁|西瓜汁|果蔬汁|果醋|椰汁')
_FRUIT_CLAUSE_RE = re.compile(r'水果|鲜果|果切|水果杯|生鲜水果')
_FRUIT_NON_FRUIT_TITLE_RE = re.compile(
    r'蛋糕|瑞士卷|曲奇|饼干|面包|吐司|三明治|贝果|牛角包|蛋黄派|威化|麻薯|慕斯|华夫饼|'
    r'糖果|果冻|布丁|果干|蜜饯|果脯|薯片|辣条|泡面|方便面|酸奶|牛奶|乳酸菌|奶茶|果茶|果汁|'
    r'橙汁|苹果汁|芒果汁|葡萄汁|柠檬汁|西瓜汁|果蔬汁|果醋|果味'
)
_SAVORY_SNACK_CLAUSE_RE = re.compile(r'(?:咸口|咸味|偏咸).{0,4}零食')
_SNACK_SOLID_OFFER_RE = re.compile(r'饼干|薯片|牛肉干|辣条|面包|吐司|蛋糕|瑞士卷|卤蛋|蟹味棒|坚果|锅巴|豆干|肉脯|魔芋|瓜子|花生|泡面|方便面|海苔|鸡胸|凤爪|小鱼干|糖果|巧克力')
_SWEET_DESSERT_OFFER_RE = re.compile(r'蛋糕|瑞士卷|曲奇|巧克力|糖果|布丁|果干|威化|蛋黄派|麻薯|慕斯|华夫饼|甜甜圈|果酱|蜂蜜|奶昔')
_NON_FOOD_QUERY_RE = re.compile(
    r'日用|百货|文具|数码|挂篮|收纳|衣架|拖把|垃圾袋|牙刷|牙膏|洗发|沐浴|毛巾|'
    r'纸巾|抽纸|湿巾|洗衣液|雨伞|中性笔|签字笔|笔记本|橡皮|尺子|文件夹|便利贴|修正带|'
    r'充电|数据线|耳机|台灯|风扇|鼠标|键盘|插排|支架|床帘|眼罩|耳塞|抱枕|被子|拖鞋|水杯|保温杯|饭盒|餐盒'
)
_NON_FOOD_OFFER_RE = re.compile(
    r'挂篮|收纳盒|收纳篮|收纳袋|收纳架|衣架|拖把|扫把|垃圾袋|垃圾桶|牙刷|牙膏|'
    r'洗发水|洗发露|沐浴露|护发素|毛巾|抽纸|面巾纸|卫生纸|卷纸|湿巾|洗衣液|洗衣凝珠|'
    r'雨伞|晴雨伞|中性笔|签字笔|水笔|圆珠笔|铅笔|笔记本|活页本|错题本|橡皮|尺子|'
    r'文件夹|便利贴|修正带|替芯|笔芯|充电线|数据线|充电宝|移动电源|充电头|快充|'
    r'耳机|台灯|小风扇|风扇|鼠标|键盘|插排|排插|插座|支架|床帘|遮光帘|眼罩|耳塞|'
    r'抱枕|被子|拖鞋|晾衣|水杯|保温杯|马克杯|饭盒|餐盒|爽肤水|化妆水|洗面奶|护肤'
)
_SWAP_BOILERPLATE_RE = re.compile(
    r'保留其余搭配|保留其余|其余不变|把第[1-4一二两三四][个款件样项]?|把最后一[个款件样项]?|'
    r'换成另一[款个种样]|换一款|换一个|换掉|替换|性价比更高的?|校内现货替代品|现货替代品|替代品|'
    r'总价不要超出当前预算|不要超出当前预算|不超当前预算|当前预算'
)
_SWAP_LOWER_PRICE_RE = re.compile(r'换更实惠|更实惠|实惠一点|实惠点|更划算|性价比更高|最实惠|最划算|最便宜|更便宜|便宜一点|便宜点|低价')
_SWAP_SIMILAR_PRICE_RE = re.compile(r'同价位|差不多价|价位相[当近]|相近价')


def is_non_food_offer(offer: dict[str, Any]) -> bool:
    """判断商品标题/规格是否属于日用、文具、数码等非食品类目，防止混入食品/饮品槽位。"""
    title_spec = f"{offer.get('title') or ''} {offer.get('specKey') or ''}"
    return bool(_NON_FOOD_OFFER_RE.search(title_spec))


def is_food_only_query(text: str) -> bool:
    """判断需求是否为纯食品/饮料/水果/零食诉求（未提及日用/文具/数码等非食品词）。"""
    return bool(_FOOD_DRINK_CLAUSE_RE.search(text or '')) and not bool(_NON_FOOD_QUERY_RE.search(text or ''))


@dataclass(frozen=True)
class PurchaseConstraintModel:
    """统一结构化采购需求模型（Python 唯一 NLP 约束真相源）。"""

    purchase_mode: str  # "SINGLE" | "BUNDLE" | "EXPLORE"
    budget_cent: int | None
    budget_state: str  # "NONE" | "UNSPECIFIED" | "VALID" | "AMBIGUOUS" | "INVALID"
    quantity: int | None  # SINGLE/EXPLORE 为显式单品件数；BUNDLE 为每组份数（默认 1，不截断组合条数）
    quantity_state: str
    required_groups: tuple[str, ...] = ()
    required_specs: frozenset[str] = frozenset()
    forbidden_specs: frozenset[str] = frozenset()
    corpus_free_of: frozenset[str] = frozenset()
    spec_ambiguous: bool = False
    spec_axes: dict[str, str] = field(default_factory=dict, compare=False)
    price_sort_asc: bool = False
    is_comparison: bool = False
    is_followup: bool = False
    is_topic_switch: bool = False
    unresolved_reference: bool = False
    clean_retrieval_query: str = ''
    demand_clause: str = ''
    same_store_only: bool = False
    budget_min_cent: int | None = None
    dietary_exclusions: frozenset[str] = frozenset()
    taste_preferences: tuple[str, ...] = ()
    or_branches: tuple[str, ...] = ()
    requested_item_count: int | None = None
    kept_sku_ids: tuple[str, ...] = ()
    swapped_sku_ids: tuple[str, ...] = ()
    relative_budget_delta_cent: int | None = None
    prior_total_cent: int | None = None
    live_selected_total_cent: int | None = None
    active_selected_sku_ids: tuple[str, ...] = ()
    active_item_quantities: dict[str, int] = field(default_factory=dict, compare=False)
    is_canvas_add: bool = False
    canvas_add_clause: str = ''

    @property
    def spec_active(self) -> bool:
        return bool(self.required_specs or self.forbidden_specs or self.spec_ambiguous or self.dietary_exclusions)

    @property
    def unit_quantity(self) -> int:
        return self.quantity if self.quantity is not None else 1

    @property
    def max_items(self) -> int:
        if self.is_canvas_add and self.active_selected_sku_ids:
            add_count = len(self.required_groups) if (self.purchase_mode == 'BUNDLE' and self.required_groups) else (
                self.requested_item_count if (self.requested_item_count is not None and 1 <= self.requested_item_count <= 6) else 1
            )
            return min(20, len(self.active_selected_sku_ids) + add_count)
        if self.purchase_mode == 'BUNDLE' and self.required_groups:
            return len(self.required_groups)
        if self.purchase_mode == 'SINGLE':
            return 1
        if self.requested_item_count is not None and 1 <= self.requested_item_count <= 6:
            return self.requested_item_count
        return 3

    def to_dict(self) -> dict[str, Any]:
        return {
            'purchaseMode': self.purchase_mode,
            'budgetCent': self.budget_cent,
            'quantity': self.unit_quantity if self.purchase_mode == 'BUNDLE' else self.quantity,
            'requiredGroups': list(self.required_groups),
            'requiredSpecs': sorted(self.required_specs),
            'forbiddenSpecs': sorted(self.forbidden_specs),
            'priceSortAsc': self.price_sort_asc,
            'sameStoreOnly': self.same_store_only,
        }


@dataclass(frozen=True)
class SolveResult:
    """确定性约束求解结果与可观测剪枝统计。"""

    recommendations: list[dict[str, Any]]
    candidates: list[dict[str, Any]]
    solved_mode: str  # "BUNDLE_BNB" | "SINGLE_OPTIMAL" | "EXPLORE_MMR" | "EXPLORE_TOPK" | "EMPTY"
    total_price_cent: int = 0
    nodes_explored: int = 0
    pruned_branches: int = 0
    solve_ms: float = 0.0
    same_store_satisfied: bool = True
    same_store_merchant_id: str | None = None
    total_relevance: float = 0.0


def offer_category_key(offer: dict[str, Any]) -> str:
    """提取用于多样化与组合去重的产品/品类分组键。"""
    product_id = offer.get('productId')
    if isinstance(product_id, str) and product_id.strip():
        return product_id.strip()
    title = (offer.get('title') or '').strip()
    return title[:4] if title else str(offer.get('skuId') or '')


def _title_head_chars(title: str) -> set[str]:
    cjk = [ch for ch in (title or '') if '\u3400' <= ch <= '\u9fff']
    tail = cjk[-4:] if len(cjk) > 4 else cjk
    return {ch for ch in tail if ch not in _TITLE_COHERENCE_STOP_CHARS}


def _title_content_chars(title: str) -> set[str]:
    return {ch for ch in (title or '') if '\u3400' <= ch <= '\u9fff' and ch not in _TITLE_COHERENCE_STOP_CHARS}


def _normalized_title_dedup_key(title: str) -> str:
    """归一化商品标题去重键，识别同品近重复标题（如不同门店售卖同款商品）。"""
    cleaned = _TITLE_PACK_NOISE_RE.sub('', (title or '').casefold()).strip()
    return cleaned or (title or '').strip().casefold()


def _clause_category_synonyms(clause: str) -> tuple[str, ...]:
    """为组合槽位匹配校园品类同义词（精确品类优先，其次按末位品类词根回退）。"""
    from .slot_tracker import CAMPUS_CATEGORY_SYNONYMS

    clean = (clause or '').strip()
    if not clean:
        return ()
    if clean in CAMPUS_CATEGORY_SYNONYMS:
        return CAMPUS_CATEGORY_SYNONYMS[clean]
    for key in sorted(CAMPUS_CATEGORY_SYNONYMS.keys(), key=len, reverse=True):
        if clean.endswith(key) and len(clean) <= len(key) + 3:
            return CAMPUS_CATEGORY_SYNONYMS[key]
    return ()


def _build_group_pools(
    eligible: list[dict[str, Any]],
    offer_texts: list[str],
    required_groups: tuple[str, ...],
    local_reranker: LocalCrossFeatureReranker,
    *,
    per_group_limit: int = 8,
    semantic_sku_ids: list[str] | None = None,
) -> list[list[tuple[int, float]]]:
    """为每个必选组合槽位召回并精排严格相关的互补候选；支持品类同义词扩展、非食品硬门控与每产品最高相关/最低价保留。"""
    from .slot_tracker import CAMPUS_CATEGORY_SYNONYMS

    semantic_rank = {sku_id: rank for rank, sku_id in enumerate(semantic_sku_ids or [], 1)}
    pools: list[list[tuple[int, float]]] = []
    for clause in required_groups:
        sub_clauses = [part.strip() for part in _GROUP_OR_SPLIT_RE.split(clause) if part.strip()] or [clause]
        best_by_idx: dict[int, float] = {}
        for sub in sub_clauses:
            food_clause = is_food_only_query(sub)
            exact_cat = sub in CAMPUS_CATEGORY_SYNONYMS
            syns = _clause_category_synonyms(sub)
            clause_bm25 = bm25(sub, offer_texts)[:24]
            bm25_map = {idx: float(sc) for idx, sc in clause_bm25}
            use_syns = bool(syns) and (exact_cat or not bm25_map)
            if use_syns:
                for idx, sc in bm25(' '.join(syns), offer_texts)[:24]:
                    if idx not in bm25_map:
                        bm25_map[idx] = float(sc) * 0.85
                for idx, offer in enumerate(eligible):
                    if idx in bm25_map:
                        continue
                    hay = f"{offer.get('title') or ''} {offer.get('specKey') or ''}"
                    if any(syn in hay for syn in syns):
                        bm25_map[idx] = 0.5
            cand_indices = [
                idx for idx in bm25_map.keys()
                if not (food_clause and is_non_food_offer(eligible[idx]))
            ]
            if semantic_rank:
                for idx, offer in enumerate(eligible):
                    if offer['skuId'] in semantic_rank and idx not in bm25_map:
                        if food_clause and is_non_food_offer(offer):
                            continue
                        cand_indices.append(idx)
                        if len(cand_indices) >= 32:
                            break
            if cand_indices:
                is_drink_clause = bool(_DRINK_CLAUSE_RE.search(sub))
                is_sf_drink_clause = is_drink_clause and bool(_SUGAR_FREE_CLAUSE_RE.search(sub))
                is_savory_snack_clause = bool(_SAVORY_SNACK_CLAUSE_RE.search(sub))
                if is_sf_drink_clause:
                    filtered = [
                        idx for idx in cand_indices
                        if _SUGAR_FREE_OFFER_RE.search(offer_texts[idx])
                        and _DRINK_OFFER_RE.search(offer_texts[idx])
                        and not _SNACK_SOLID_OFFER_RE.search(eligible[idx].get('title') or '')
                        and not (_SUGARY_DRINK_OFFER_RE.search(offer_texts[idx]) and not re.search(r'无糖|0糖|零糖', offer_texts[idx]))
                    ]
                    if filtered:
                        cand_indices = filtered
                elif is_drink_clause:
                    filtered = [
                        idx for idx in cand_indices
                        if _DRINK_OFFER_RE.search(offer_texts[idx])
                        and not _SNACK_SOLID_OFFER_RE.search(eligible[idx].get('title') or '')
                    ]
                    if filtered:
                        cand_indices = filtered
                elif is_savory_snack_clause:
                    filtered = [
                        idx for idx in cand_indices
                        if not _DRINK_OFFER_RE.search(eligible[idx].get('title') or '')
                        and not _SWEET_DESSERT_OFFER_RE.search(eligible[idx].get('title') or '')
                    ]
                    if filtered:
                        cand_indices = filtered
            if not cand_indices:
                continue
            rr_cands = [
                RerankCandidate(
                    item_id=str(idx),
                    title=eligible[idx]['title'],
                    text=eligible[idx].get('description', ''),
                    spec_key=eligible[idx]['specKey'],
                    attributes=eligible[idx].get('attributes') or {},
                    base_score=bm25_map.get(idx, 0.0) + (
                        reciprocal_rank_contribution(semantic_rank[eligible[idx]['skuId']])
                        if eligible[idx]['skuId'] in semantic_rank
                        else 0.0
                    ),
                    external_allowed=True,
                    price_cent=eligible[idx]['priceCent'],
                    category=offer_category_key(eligible[idx]),
                )
                for idx in cand_indices
            ]
            reranked = local_reranker.rerank(
                sub,
                rr_cands,
                top_k=16,
                demand_clause=sub,
                taste_keywords=syns if use_syns else (),
            )
            for r in reranked:
                if r.hard_mismatch or r.matched_terms < 1 or r.relevance < 0.14:
                    continue
                idx = int(r.item_id)
                if food_clause and is_non_food_offer(eligible[idx]):
                    continue
                sem_boost = (
                    0.12 * reciprocal_rank_contribution(semantic_rank[eligible[idx]['skuId']])
                    if eligible[idx]['skuId'] in semantic_rank
                    else 0.0
                )
                fused = r.score + sem_boost
                if idx not in best_by_idx or fused > best_by_idx[idx]:
                    best_by_idx[idx] = fused
        if not best_by_idx:
            pools.append([])
            continue
        ordered_hits = sorted(best_by_idx.items(), key=lambda pair: (-pair[1], eligible[pair[0]]['priceCent'], pair[0]))
        by_group: dict[str, list[tuple[int, float]]] = {}
        for idx, sc in ordered_hits:
            by_group.setdefault(offer_category_key(eligible[idx]), []).append((idx, sc))
        pool: list[tuple[int, float]] = []
        seen_idx: set[int] = set()
        for grp_items in by_group.values():
            top_item = grp_items[0]
            if top_item[0] not in seen_idx:
                seen_idx.add(top_item[0])
                pool.append(top_item)
            cheapest = min(grp_items, key=lambda pair: (eligible[pair[0]]['priceCent'], -pair[1]))
            if cheapest[0] not in seen_idx:
                seen_idx.add(cheapest[0])
                pool.append(cheapest)
            if len(pool) >= per_group_limit:
                break
        pool.sort(key=lambda pair: (-pair[1], eligible[pair[0]]['priceCent'], pair[0]))
        pools.append(pool[:per_group_limit])
    return pools


def solve_bundle_branch_and_bound(
    eligible: list[dict[str, Any]],
    offer_texts: list[str],
    model: PurchaseConstraintModel,
    local_reranker: LocalCrossFeatureReranker,
    *,
    max_nodes: int = 4096,
    semantic_sku_ids: list[str] | None = None,
) -> SolveResult:
    """确定性 Branch-and-Bound 多组覆盖求解器：保证总价<=预算、库存充足、SKU/产品组互不重复且总相关度最优。
    当 model.same_store_only=True 时，按 merchantId 分组独立求解每家门店最优单店解；
    若有可行单店解则 100% 锁定同一门店，若全校单店均无完整解则诚实回退并标记 same_store_satisfied=False。
    """
    t0 = time.perf_counter()
    if not eligible or len(model.required_groups) < 2:
        return SolveResult([], [], 'EMPTY', solve_ms=(time.perf_counter() - t0) * 1000.0)

    if model.same_store_only:
        merchant_buckets: dict[str, list[int]] = {}
        for idx, offer in enumerate(eligible):
            mid = str(offer.get('merchantId') or '').strip()
            if not mid:
                continue
            merchant_buckets.setdefault(mid, []).append(idx)

        relaxed_model = PurchaseConstraintModel(
            purchase_mode=model.purchase_mode,
            budget_cent=model.budget_cent,
            budget_state=model.budget_state,
            quantity=model.quantity,
            quantity_state=model.quantity_state,
            required_groups=model.required_groups,
            required_specs=model.required_specs,
            forbidden_specs=model.forbidden_specs,
            corpus_free_of=model.corpus_free_of,
            spec_ambiguous=model.spec_ambiguous,
            spec_axes=model.spec_axes,
            price_sort_asc=model.price_sort_asc,
            is_comparison=model.is_comparison,
            is_followup=model.is_followup,
            is_topic_switch=model.is_topic_switch,
            unresolved_reference=model.unresolved_reference,
            clean_retrieval_query=model.clean_retrieval_query,
            demand_clause=model.demand_clause,
            same_store_only=False,
            budget_min_cent=model.budget_min_cent,
            dietary_exclusions=model.dietary_exclusions,
            taste_preferences=model.taste_preferences,
            or_branches=model.or_branches,
        )

        best_store_res: SolveResult | None = None
        best_store_mid: str | None = None
        best_store_rank: tuple[int, float, int] | None = None
        total_nodes = 0
        total_pruned = 0
        for mid, idxs in merchant_buckets.items():
            if len(idxs) < len(model.required_groups):
                continue
            sub_eligible = [eligible[i] for i in idxs]
            sub_texts = [offer_texts[i] for i in idxs]
            sub_res = solve_bundle_branch_and_bound(
                sub_eligible, sub_texts, relaxed_model, local_reranker, max_nodes=max_nodes, semantic_sku_ids=semantic_sku_ids
            )
            total_nodes += sub_res.nodes_explored
            total_pruned += sub_res.pruned_branches
            if sub_res.recommendations:
                rank_key = (-len(sub_res.recommendations), -round(sub_res.total_relevance, 4), sub_res.total_price_cent)
                if best_store_rank is None or rank_key < best_store_rank:
                    best_store_rank = rank_key
                    best_store_res = sub_res
                    best_store_mid = mid

        if best_store_res is not None and best_store_mid is not None:
            return SolveResult(
                recommendations=best_store_res.recommendations,
                candidates=best_store_res.candidates,
                solved_mode='BUNDLE_BNB',
                total_price_cent=best_store_res.total_price_cent,
                nodes_explored=total_nodes,
                pruned_branches=total_pruned,
                solve_ms=(time.perf_counter() - t0) * 1000.0,
                same_store_satisfied=True,
                same_store_merchant_id=best_store_mid,
                total_relevance=best_store_res.total_relevance,
            )

        # 全校没有任何单店同时满足所有品类组合 -> 回退全局求解并显式标记 same_store_satisfied=False
        cross_res = solve_bundle_branch_and_bound(
            eligible, offer_texts, relaxed_model, local_reranker, max_nodes=max_nodes, semantic_sku_ids=semantic_sku_ids
        )
        return SolveResult(
            recommendations=cross_res.recommendations,
            candidates=cross_res.candidates,
            solved_mode=cross_res.solved_mode,
            total_price_cent=cross_res.total_price_cent,
            nodes_explored=total_nodes + cross_res.nodes_explored,
            pruned_branches=total_pruned + cross_res.pruned_branches,
            solve_ms=(time.perf_counter() - t0) * 1000.0,
            same_store_satisfied=False,
            same_store_merchant_id=None,
            total_relevance=cross_res.total_relevance,
        )

    unit_qty = model.unit_quantity
    limit = model.budget_cent
    pools = _build_group_pools(
        eligible, offer_texts, model.required_groups, local_reranker, semantic_sku_ids=semantic_sku_ids
    )
    if not all(pools):
        return SolveResult([], [], 'EMPTY', solve_ms=(time.perf_counter() - t0) * 1000.0)

    n_groups = len(pools)
    # 预计算每层后缀最小可行花费与最大可能得分上界，用于可行性剪枝与最优性剪枝。
    min_rem_cost = [0] * (n_groups + 1)
    max_rem_score = [0.0] * (n_groups + 1)
    for g in range(n_groups - 1, -1, -1):
        min_rem_cost[g] = min_rem_cost[g + 1] + min(eligible[i]['priceCent'] * unit_qty for i, _ in pools[g])
        max_rem_score[g] = max_rem_score[g + 1] + max(sc for _, sc in pools[g])

    best_combo: list[tuple[int, float]] | None = None
    best_key: tuple[float, int] | None = None
    best_score: float | None = None
    best_cost = 0
    nodes = 0
    pruned = 0

    used_indices: set[int] = set()
    used_skus: set[str] = set()
    used_groups: set[str] = set()
    chosen: list[tuple[int, float]] = []

    def dfs(depth: int, cur_cost: int, cur_score: float) -> None:
        nonlocal best_combo, best_key, best_score, best_cost, nodes, pruned
        if nodes >= max_nodes:
            pruned += 1
            return
        if limit is not None and cur_cost + min_rem_cost[depth] > limit:
            pruned += 1
            return
        if best_score is not None and cur_score + max_rem_score[depth] < best_score - 1e-6:
            pruned += 1
            return
        if depth == n_groups:
            cand_key = (-round(cur_score, 6), cur_cost)
            if best_key is None or cand_key < best_key:
                best_key = cand_key
                best_score = cur_score
                best_cost = cur_cost
                best_combo = list(chosen)
            return
        for idx, sc in pools[depth]:
            nodes += 1
            if nodes > max_nodes:
                pruned += 1
                return
            offer = eligible[idx]
            sku_id = offer['skuId']
            grp = offer_category_key(offer)
            if idx in used_indices or sku_id in used_skus or grp in used_groups:
                continue
            item_cost = offer['priceCent'] * unit_qty
            next_cost = cur_cost + item_cost
            if limit is not None and next_cost + min_rem_cost[depth + 1] > limit:
                pruned += 1
                continue
            next_score = cur_score + sc
            if best_score is not None and next_score + max_rem_score[depth + 1] < best_score - 1e-6:
                pruned += 1
                continue
            used_indices.add(idx)
            used_skus.add(sku_id)
            used_groups.add(grp)
            chosen.append((idx, sc))
            dfs(depth + 1, next_cost, next_score)
            chosen.pop()
            used_indices.remove(idx)
            used_skus.remove(sku_id)
            used_groups.remove(grp)

    dfs(0, 0, 0.0)
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    if best_combo is None:
        return SolveResult([], [], 'EMPTY', nodes_explored=nodes, pruned_branches=pruned, solve_ms=elapsed_ms)

    recs = [
        {
            'skuId': eligible[idx]['skuId'],
            'quantity': unit_qty,
            'reason': '组合搭配互补项，数量、库存和总预算已校验',
        }
        for idx, _ in best_combo
    ]
    extra_indices: list[int] = [idx for idx, _ in best_combo]
    for pool in pools:
        for idx, _ in pool[:3]:
            if idx not in extra_indices:
                extra_indices.append(idx)
    return SolveResult(
        recommendations=recs,
        candidates=[eligible[i] for i in extra_indices[:12]],
        solved_mode='BUNDLE_BNB',
        total_price_cent=best_cost,
        nodes_explored=nodes,
        pruned_branches=pruned,
        solve_ms=elapsed_ms,
        total_relevance=float(best_score or 0.0),
    )


def solve_ranked_candidates(
    eligible: list[dict[str, Any]],
    ordered_results: list[RerankResult],
    rerank_map: dict[str, RerankResult],
    model: PurchaseConstraintModel,
    *,
    question: str,
    has_semantic: bool,
) -> SolveResult:
    """对精排后的候选执行确定性单品最优/跨店比价/泛化组合 MMR/常规备选求解。"""
    t0 = time.perf_counter()
    if not eligible or not ordered_results:
        return SolveResult([], [], 'EMPTY', solve_ms=(time.perf_counter() - t0) * 1000.0)

    ranked = list(ordered_results)
    # 跨店最低价优先：先锁定高相关同款梯队，再按单价升序排布，杜绝低价无关商品插队。
    if model.price_sort_asc and ranked:
        top_rel = ranked[0].relevance
        if top_rel >= 0.25:
            rel_floor = max(0.28, top_rel * 0.72)
            matched_tier = [r for r in ranked if r.relevance >= rel_floor]
            rest_tier = [r for r in ranked if r.relevance < rel_floor]
            matched_tier.sort(key=lambda r: (eligible[int(r.item_id)]['priceCent'], -r.score, int(r.item_id)))
            ranked = matched_tier + rest_tier

    if model.same_store_only and len(ranked) > 1:
        # 按门店分组执行单店约束筛选，优先选出可凑齐 >=2 款且相关度最高的同一门店候选池
        by_merchant: dict[str, list[RerankResult]] = {}
        for r in ranked[:24]:
            mid = str(eligible[int(r.item_id)].get('merchantId') or '').strip()
            if not mid:
                continue
            by_merchant.setdefault(mid, []).append(r)

        relaxed_model = PurchaseConstraintModel(
            purchase_mode=model.purchase_mode,
            budget_cent=model.budget_cent,
            budget_state=model.budget_state,
            quantity=model.quantity,
            quantity_state=model.quantity_state,
            required_groups=model.required_groups,
            required_specs=model.required_specs,
            forbidden_specs=model.forbidden_specs,
            corpus_free_of=model.corpus_free_of,
            spec_ambiguous=model.spec_ambiguous,
            spec_axes=model.spec_axes,
            price_sort_asc=model.price_sort_asc,
            is_comparison=model.is_comparison,
            is_followup=model.is_followup,
            is_topic_switch=model.is_topic_switch,
            unresolved_reference=model.unresolved_reference,
            clean_retrieval_query=model.clean_retrieval_query,
            demand_clause=model.demand_clause,
            same_store_only=False,
            budget_min_cent=model.budget_min_cent,
            dietary_exclusions=model.dietary_exclusions,
            taste_preferences=model.taste_preferences,
            or_branches=model.or_branches,
            requested_item_count=model.requested_item_count,
        )
        best_mid: str | None = None
        best_res: SolveResult | None = None
        best_rank: tuple[int, float, int] | None = None
        for mid, sub_ranked in by_merchant.items():
            sub_res = solve_ranked_candidates(
                eligible, sub_ranked, rerank_map, relaxed_model, question=question, has_semantic=has_semantic
            )
            if not sub_res.recommendations:
                continue
            score_sum = sum(
                rerank_map[r['skuId']].score for r in sub_res.recommendations if r['skuId'] in rerank_map
            )
            rank_key = (-min(2, len(sub_res.recommendations)), -round(score_sum, 4), sub_res.total_price_cent)
            if best_rank is None or rank_key < best_rank:
                best_rank = rank_key
                best_res = sub_res
                best_mid = mid

        if best_res is not None and best_mid is not None:
            return SolveResult(
                recommendations=best_res.recommendations,
                candidates=best_res.candidates,
                solved_mode=best_res.solved_mode,
                total_price_cent=best_res.total_price_cent,
                solve_ms=(time.perf_counter() - t0) * 1000.0,
                same_store_satisfied=True,
                same_store_merchant_id=best_mid,
            )

    top_results = ranked[:12]
    candidates = [eligible[int(r.item_id)] for r in top_results]
    unit_qty = model.unit_quantity
    limit = model.budget_cent
    top_rel = top_results[0].relevance if top_results else 0.0

    recs: list[dict[str, Any]] = []
    seen_skus: set[str] = set()
    total = 0

    generic_combo = (
        model.purchase_mode == 'EXPLORE'
        and model.quantity is None
        and not model.is_comparison
        and bool(_GENERIC_COMBO_RE.search(question))
    )
    bundle_fallback = model.purchase_mode == 'BUNDLE' and not model.is_comparison
    if (generic_combo or bundle_fallback) and len(candidates) > 1:
        cand_scores = {o['skuId']: rerank_map[o['skuId']].score for o in candidates if o['skuId'] in rerank_map}
        cand_lookup = {o['skuId']: o for o in candidates}
        diverse_skus = mmr_category_rerank(
            [o['skuId'] for o in candidates],
            cand_scores,
            category_fn=lambda sid: offer_category_key(cand_lookup[sid]),
            limit=len(candidates),
            lambda_param=0.65,
        )
        seen_groups: set[str] = set()
        for idx_g, sid in enumerate(diverse_skus):
            if len(recs) >= 3:
                break
            o = cand_lookup[sid]
            if sid in seen_skus:
                continue
            if idx_g > 0 and not has_semantic and top_rel >= 0.30:
                r_info = rerank_map.get(sid)
                if r_info is not None and (r_info.hard_mismatch or r_info.relevance < max(0.24, top_rel * 0.58)):
                    continue
            grp = offer_category_key(o)
            if grp in seen_groups:
                continue
            if limit is not None and total + o['priceCent'] * unit_qty > limit:
                continue
            seen_groups.add(grp)
            seen_skus.add(sid)
            recs.append({'skuId': sid, 'quantity': unit_qty, 'reason': '与当前需求相关，数量、库存和预算已校验'})
            total += o['priceCent'] * unit_qty
        return SolveResult(
            recs,
            candidates,
            'BUNDLE_FALLBACK_MMR' if bundle_fallback else 'EXPLORE_MMR',
            total_price_cent=total,
            solve_ms=(time.perf_counter() - t0) * 1000.0,
        )

    max_recs = model.max_items
    top_head_chars = _title_head_chars(candidates[0].get('title', '')) if candidates else set()
    distinct_title_keys = {_normalized_title_dedup_key(o.get('title', '')) for o in candidates}
    dedup_titles = (not model.is_comparison) and (len(distinct_title_keys) >= 2)
    seen_title_keys: set[str] = set()

    # 多品类 “A或B” 并列探索（如“文具或零食”、“水果或面包”）：优先从各分支各选 1 款，避免单一品类垄断全部坑位。
    ordered_candidates = list(candidates)
    if (
        len(model.or_branches) >= 2
        and model.purchase_mode == 'EXPLORE'
        and not model.is_comparison
        and len(candidates) >= 2
    ):
        from .slot_tracker import CAMPUS_CATEGORY_SYNONYMS
        branch_picks: list[dict[str, Any]] = []
        picked_ids: set[str] = set()
        for br in model.or_branches:
            syns = (br,) + CAMPUS_CATEGORY_SYNONYMS.get(br, ())
            for o in candidates:
                sid = o['skuId']
                if sid in picked_ids:
                    continue
                hay = f"{o.get('title') or ''} {o.get('specKey') or ''} {o.get('description') or ''}"
                if any(s in hay for s in syns):
                    branch_picks.append(o)
                    picked_ids.add(sid)
                    break
        if len(branch_picks) >= 2:
            ordered_candidates = branch_picks + [o for o in candidates if o['skuId'] not in picked_ids]

    # 当用户按已知大类/显式款数选品（如“两款面包”）时，允许同品类异标题候选（如“全麦面包”+“奶香吐司”）通过头字一致性检查。
    from .slot_tracker import CAMPUS_CATEGORY_SYNONYMS
    matched_cat_syns: tuple[str, ...] = ()
    for cat_key, syns in CAMPUS_CATEGORY_SYNONYMS.items():
        if cat_key in question:
            matched_cat_syns = matched_cat_syns + (cat_key,) + syns

    for idx_c, o in enumerate(ordered_candidates):
        if len(recs) >= max_recs:
            break
        sid = o['skuId']
        if sid in seen_skus:
            continue
        tkey = _normalized_title_dedup_key(o.get('title', ''))
        raw_title = (o.get('title') or '').strip()
        exact_title_asked = bool(raw_title and raw_title in question)
        if dedup_titles and not exact_title_asked and tkey in seen_title_keys:
            continue
        in_requested_cat = bool(matched_cat_syns and any(s in raw_title for s in matched_cat_syns))
        if idx_c > 0 and not has_semantic and top_rel >= 0.30 and not model.or_branches:
            r_info = rerank_map.get(sid)
            if r_info is not None:
                min_rel = max(0.16, top_rel * 0.45) if (model.requested_item_count and in_requested_cat) else max(0.24, top_rel * 0.62)
                if r_info.hard_mismatch or r_info.relevance < min_rel:
                    continue
                if (
                    top_rel >= 0.35
                    and top_head_chars
                    and r_info.relevance < top_rel * 0.85
                    and not in_requested_cat
                ):
                    cand_title_chars = _title_content_chars(o.get('title', ''))
                    if cand_title_chars and not (top_head_chars & cand_title_chars):
                        continue
        if limit is not None and total + o['priceCent'] * unit_qty > limit:
            continue
        seen_skus.add(sid)
        seen_title_keys.add(tkey)
        recs.append({'skuId': sid, 'quantity': unit_qty, 'reason': '与当前需求相关，数量、库存和预算已校验'})
        total += o['priceCent'] * unit_qty

    solved_mode = 'SINGLE_OPTIMAL' if (model.purchase_mode == 'SINGLE' and recs) else ('EXPLORE_TOPK' if recs else 'EMPTY')
    total_rel = sum(rerank_map[r['skuId']].score for r in recs if r['skuId'] in rerank_map)
    return SolveResult(
        recs, candidates, solved_mode, total_price_cent=total, solve_ms=(time.perf_counter() - t0) * 1000.0, total_relevance=total_rel
    )


def solve_targeted_swap(
    offers: list[dict[str, Any]],
    eligible: list[dict[str, Any]],
    prior_proposal: dict[str, Any] | None,
    model: PurchaseConstraintModel,
    local_reranker: LocalCrossFeatureReranker,
    *,
    accepts_fn: Callable[[dict[str, Any]], bool] | None = None,
    semantic_sku_ids: list[str] | None = None,
    product_query: str = '',
    exclude_sku_ids: Iterable[str] = (),
) -> SolveResult:
    """多轮定向换款求解器：锁定保留项（经实时库存与数量复验），为被替换槽位选出预算内最匹配替代品。"""
    t0 = time.perf_counter()
    if not isinstance(prior_proposal, dict) or not model.swapped_sku_ids:
        return SolveResult([], [], 'EMPTY', solve_ms=(time.perf_counter() - t0) * 1000.0)
    raw_items = prior_proposal.get('items')
    if not isinstance(raw_items, list) or not raw_items:
        return SolveResult([], [], 'EMPTY', solve_ms=(time.perf_counter() - t0) * 1000.0)

    offer_by_sku = {
        o['skuId']: o for o in offers
        if isinstance(o, dict) and isinstance(o.get('skuId'), str) and o['skuId']
    }
    swapped_set = set(model.swapped_sku_ids)
    kept_set = set(model.kept_sku_ids)
    excluded_set = ({
        str(s).strip() for s in exclude_sku_ids if isinstance(s, str) and str(s).strip()
    } - kept_set) | swapped_set
    unit_qty = model.unit_quantity

    # 按原始槽位顺序拆分保留项与被替换项，实时复验保留项在售库存并保留 uiState.itemQuantities 自定义数量。
    slot_plan: list[tuple[str, dict[str, Any]]] = []
    verified_kept: list[tuple[dict[str, Any], int]] = []
    swapped_meta: list[dict[str, Any]] = []
    kept_total_cent = 0
    for it in raw_items:
        if not isinstance(it, dict):
            continue
        sid = str(it.get('skuId') or '').strip()
        if not sid:
            continue
        if sid in swapped_set:
            slot_plan.append(('swap', it))
            swapped_meta.append(it)
        elif sid in kept_set:
            live = offer_by_sku.get(sid)
            raw_qty = model.active_item_quantities.get(sid, it.get('quantity', 1))
            qty = raw_qty if (isinstance(raw_qty, int) and not isinstance(raw_qty, bool) and 1 <= raw_qty <= 99) else 1
            if live is not None and live['available'] >= qty and live['priceCent'] > 0:
                slot_plan.append(('keep', {'offer': live, 'quantity': qty}))
                verified_kept.append((live, qty))
                kept_total_cent += live['priceCent'] * qty

    if not swapped_meta:
        return SolveResult([], [], 'EMPTY', solve_ms=(time.perf_counter() - t0) * 1000.0)
    if model.budget_cent is not None and kept_total_cent >= model.budget_cent:
        return SolveResult([], [], 'EMPTY', solve_ms=(time.perf_counter() - t0) * 1000.0)

    remaining_budget = (model.budget_cent - kept_total_cent) if model.budget_cent is not None else None
    kept_ids = {o['skuId'] for o, _ in verified_kept}
    kept_groups = {offer_category_key(o) for o, _ in verified_kept}
    kept_title_keys = {_normalized_title_dedup_key(o.get('title', '')) for o, _ in verified_kept}
    kept_merchants = {str(o.get('merchantId') or '').strip() for o, _ in verified_kept if o.get('merchantId')}
    preferred_merchant = next(iter(kept_merchants)) if (model.same_store_only and len(kept_merchants) == 1) else None

    swapped_titles = ' '.join(str(it.get('title') or '').strip() for it in swapped_meta if it.get('title')).strip()
    food_swap = is_food_only_query(swapped_titles) or is_food_only_query(product_query)
    clean_ctx = _SWAP_BOILERPLATE_RE.sub(' ', product_query or '').strip()
    swap_query = f'{swapped_titles} {clean_ctx}'.strip() or swapped_titles or product_query

    from .slot_tracker import CAMPUS_CATEGORY_SYNONYMS
    swap_syns: list[str] = []
    for cat_key, syns in CAMPUS_CATEGORY_SYNONYMS.items():
        if cat_key in swap_query or any(s in swapped_titles for s in syns[:6]):
            for kw in (cat_key,) + syns[:8]:
                if kw not in swap_syns:
                    swap_syns.append(kw)

    pool = [
        o for o in eligible
        if o['skuId'] not in excluded_set
        and o['skuId'] not in kept_set
        and o['skuId'] not in kept_ids
        and o.get('available', 0) >= unit_qty
        and o.get('priceCent', 0) > 0
        and (remaining_budget is None or o['priceCent'] * unit_qty <= remaining_budget)
        and (not food_swap or not is_non_food_offer(o))
    ]
    if not pool:
        return SolveResult([], [], 'EMPTY', solve_ms=(time.perf_counter() - t0) * 1000.0)

    if model.same_store_only and kept_merchants:
        same_store_pool = [o for o in pool if str(o.get('merchantId') or '').strip() in kept_merchants]
        if same_store_pool:
            pool = same_store_pool

    pool_texts = [f"{o.get('title', '')} {o.get('specKey', '')} {o.get('description', '')}" for o in pool]
    bm25_hits = dict(bm25(swap_query, pool_texts))
    if swap_syns:
        for idx, sc in bm25(' '.join(swap_syns), pool_texts):
            bm25_hits[idx] = bm25_hits.get(idx, 0.0) + float(sc) * 0.65
    semantic_rank = {sku_id: rank for rank, sku_id in enumerate(semantic_sku_ids or [], 1)}

    rr_cands = [
        RerankCandidate(
            item_id=str(i),
            title=o['title'],
            text=o.get('description', ''),
            spec_key=o['specKey'],
            attributes=o.get('attributes') or {},
            base_score=(
                bm25_hits.get(i, 0.0)
                + (
                    reciprocal_rank_contribution(semantic_rank[o['skuId']])
                    if o['skuId'] in semantic_rank
                    else 0.0
                )
                + (0.15 if str(o.get('merchantId') or '').strip() in kept_merchants else 0.0)
            ),
            external_allowed=True,
            price_cent=o['priceCent'],
            category=offer_category_key(o),
        )
        for i, o in enumerate(pool)
    ]
    reranked = local_reranker.rerank(
        swap_query,
        rr_cands,
        top_k=min(16, len(rr_cands)),
        demand_clause=swapped_titles or swap_query,
        taste_keywords=tuple(swap_syns[:12]),
    )
    ranked_pool = [r for r in reranked if not r.hard_mismatch] or list(reranked)
    swapped_prices: list[int] = []
    for it in swapped_meta:
        sid = str(it.get('skuId') or '').strip()
        live_swapped = offer_by_sku.get(sid)
        raw_p = live_swapped['priceCent'] if (live_swapped is not None and live_swapped.get('priceCent', 0) > 0) else it.get('priceCent')
        if not isinstance(raw_p, bool) and isinstance(raw_p, int) and raw_p > 0:
            swapped_prices.append(raw_p)
    target_price_cent = round(sum(swapped_prices) / len(swapped_prices)) if swapped_prices else None
    lower_price_pref = model.price_sort_asc or bool(_SWAP_LOWER_PRICE_RE.search(product_query or ''))
    similar_price_pref = (not lower_price_pref) and bool(_SWAP_SIMILAR_PRICE_RE.search(product_query or ''))
    if (lower_price_pref or similar_price_pref) and ranked_pool:
        top_rel = ranked_pool[0].relevance
        if top_rel >= 0.15:
            floor = max(0.14, top_rel * 0.60)
            hi = [r for r in ranked_pool if r.relevance >= floor]
            lo = [r for r in ranked_pool if r.relevance < floor]
        else:
            hi = list(ranked_pool)
            lo = []
        if lower_price_pref:
            hi.sort(key=lambda r: (
                0 if (target_price_cent is not None and pool[int(r.item_id)]['priceCent'] <= target_price_cent) else 1,
                pool[int(r.item_id)]['priceCent'],
                0 if str(pool[int(r.item_id)].get('merchantId') or '').strip() in kept_merchants else 1,
                -r.score,
                int(r.item_id),
            ))
        elif target_price_cent is not None:
            hi.sort(key=lambda r: (
                abs(pool[int(r.item_id)]['priceCent'] - target_price_cent),
                0 if str(pool[int(r.item_id)].get('merchantId') or '').strip() in kept_merchants else 1,
                -r.score,
                pool[int(r.item_id)]['priceCent'],
                int(r.item_id),
            ))
        ranked_pool = hi + lo

    # 为每个被替换槽位选出 1 款预算内且不与保留项重复的替代商品。
    picked_replacements: list[dict[str, Any]] = []
    used_skus = set(kept_ids)
    used_groups = set(kept_groups)
    used_title_keys = set(kept_title_keys)
    spent_cent = kept_total_cent
    for _ in swapped_meta:
        chosen: dict[str, Any] | None = None
        for prefer_distinct in (True, False):
            for r in ranked_pool:
                cand = pool[int(r.item_id)]
                sid = cand['skuId']
                if sid in used_skus:
                    continue
                if model.budget_cent is not None and spent_cent + cand['priceCent'] * unit_qty > model.budget_cent:
                    continue
                if prefer_distinct:
                    if offer_category_key(cand) in used_groups or _normalized_title_dedup_key(cand.get('title', '')) in used_title_keys:
                        continue
                chosen = cand
                break
            if chosen is not None:
                break
        if chosen is not None:
            picked_replacements.append(chosen)
            used_skus.add(chosen['skuId'])
            used_groups.add(offer_category_key(chosen))
            used_title_keys.add(_normalized_title_dedup_key(chosen.get('title', '')))
            spent_cent += chosen['priceCent'] * unit_qty

    if not picked_replacements:
        return SolveResult([], [], 'EMPTY', solve_ms=(time.perf_counter() - t0) * 1000.0)

    # 按原始位置拼装最终推荐清单（替代项 + 保留项）。
    recs: list[dict[str, Any]] = []
    cand_list: list[dict[str, Any]] = []
    seen_cand_ids: set[str] = set()
    rep_iter = iter(picked_replacements)
    for kind, payload in slot_plan:
        if kind == 'swap':
            rep = next(rep_iter, None)
            if rep is not None:
                recs.append({
                    'skuId': rep['skuId'],
                    'quantity': unit_qty,
                    'reason': '已按要求替换原搭配项，库存与预算已实时核验',
                })
                if rep['skuId'] not in seen_cand_ids:
                    cand_list.append(rep)
                    seen_cand_ids.add(rep['skuId'])
        else:
            live_offer = payload['offer']
            qty = payload['quantity']
            recs.append({
                'skuId': live_offer['skuId'],
                'quantity': qty,
                'reason': '保留上一轮已选搭配，实时库存与预算已复验',
            })
            if live_offer['skuId'] not in seen_cand_ids:
                cand_list.append(live_offer)
                seen_cand_ids.add(live_offer['skuId'])

    for r in ranked_pool[:6]:
        extra = pool[int(r.item_id)]
        if extra['skuId'] not in seen_cand_ids:
            cand_list.append(extra)
            seen_cand_ids.add(extra['skuId'])

    rec_cand_map = {c['skuId']: c for c in cand_list if isinstance(c, dict) and c.get('skuId')}
    rec_merchants = {
        str(rec_cand_map[r['skuId']].get('merchantId') or '').strip()
        for r in recs
        if r.get('skuId') in rec_cand_map and rec_cand_map[r['skuId']].get('merchantId')
    }
    same_store_ok = (not model.same_store_only) or (len(rec_merchants) <= 1)
    same_store_mid = next(iter(rec_merchants)) if len(rec_merchants) == 1 else preferred_merchant
    return SolveResult(
        recommendations=recs,
        candidates=cand_list[:12],
        solved_mode='SWAP_LOCKED',
        total_price_cent=spent_cent,
        solve_ms=(time.perf_counter() - t0) * 1000.0,
        same_store_satisfied=same_store_ok,
        same_store_merchant_id=same_store_mid,
    )


def _offer_category_code(offer: dict[str, Any]) -> str:
    raw = offer.get('categoryCode')
    if not raw and isinstance(offer.get('attributes'), Mapping):
        attrs = offer['attributes']
        raw = attrs.get('categoryCode') or attrs.get('category') or ''
    return str(raw or '').strip().lower()


def _filter_canvas_add_candidates(
    add_eligible: list[dict[str, Any]],
    add_clause: str,
    local_reranker: LocalCrossFeatureReranker,
    semantic_sku_ids: list[str] | None = None,
) -> tuple[list[dict[str, Any]], tuple[str, ...]]:
    """严格按当前轮画布增量诉求过滤新增候选池（如“水果”绝不允许被三明治/面包占位），返回 (过滤后候选, 同义词)。"""
    from .slot_tracker import CAMPUS_CATEGORY_SYNONYMS

    clause = (add_clause or '').strip()
    if not clause:
        return list(add_eligible), ()

    sub_clauses = [part.strip() for part in _GROUP_OR_SPLIT_RE.split(clause) if part.strip()] or [clause]
    matched_idx: list[int] = []
    seen_idx: set[int] = set()
    collected_syns: list[str] = []
    semantic_rank = {sku_id: rank for rank, sku_id in enumerate(semantic_sku_ids or [], 1)}

    for sub in sub_clauses:
        food_clause = is_food_only_query(sub)
        syns = _clause_category_synonyms(sub)
        for s in syns:
            if s not in collected_syns:
                collected_syns.append(s)
        is_fruit_clause = bool(_FRUIT_CLAUSE_RE.search(sub))
        is_drink_clause = bool(_DRINK_CLAUSE_RE.search(sub))
        is_sf_drink_clause = is_drink_clause and bool(_SUGAR_FREE_CLAUSE_RE.search(sub))
        is_savory_snack_clause = bool(_SAVORY_SNACK_CLAUSE_RE.search(sub))
        fruit_syns = syns or CAMPUS_CATEGORY_SYNONYMS.get('水果', ())

        # 1. 类目结构化门控（如水果/无糖饮品/咸口零食/纯食品），严防跨类目无关品混入
        struct_indices: list[int] = []
        for idx, offer in enumerate(add_eligible):
            if food_clause and is_non_food_offer(offer):
                continue
            title_only = str(offer.get('title') or '')
            spec_only = str(offer.get('specKey') or '')
            desc_only = str(offer.get('description') or '')
            title_spec = f'{title_only} {spec_only}'
            hay = f'{title_spec} {desc_only}'
            cat_code = _offer_category_code(offer)

            if is_fruit_clause:
                if cat_code == 'fruit':
                    struct_indices.append(idx)
                    continue
                if cat_code in ('drink', 'stationery', 'daily', 'digital', 'food'):
                    continue
                if _NON_FOOD_OFFER_RE.search(title_spec):
                    continue
                if not _FRUIT_CLAUSE_RE.search(title_only) and (
                    _DRINK_OFFER_RE.search(title_only) or _FRUIT_NON_FRUIT_TITLE_RE.search(title_only)
                ):
                    continue
                if (
                    _FRUIT_CLAUSE_RE.search(hay)
                    or 'fruit' in hay.lower()
                    or any(tok in title_spec for tok in fruit_syns)
                ):
                    struct_indices.append(idx)
                continue

            if is_sf_drink_clause:
                if not (
                    _SUGAR_FREE_OFFER_RE.search(hay)
                    and _DRINK_OFFER_RE.search(hay)
                    and not _SNACK_SOLID_OFFER_RE.search(title_only)
                    and not (_SUGARY_DRINK_OFFER_RE.search(hay) and not re.search(r'无糖|0糖|零糖', hay))
                ):
                    continue
            elif is_drink_clause:
                if not (_DRINK_OFFER_RE.search(hay) and not _SNACK_SOLID_OFFER_RE.search(title_only)):
                    continue
            elif is_savory_snack_clause:
                if _DRINK_OFFER_RE.search(title_only) or _SWEET_DESSERT_OFFER_RE.search(title_only):
                    continue
            struct_indices.append(idx)

        if not struct_indices:
            continue

        if is_fruit_clause:
            for idx in struct_indices:
                if idx not in seen_idx:
                    seen_idx.add(idx)
                    matched_idx.append(idx)
            continue

        # 2. 非水果类增量诉求：要求命中直白词面、品类同义词、BM25 或本地精排相关性门槛，零命中时不降级填塞无关品
        sub_offers = [add_eligible[idx] for idx in struct_indices]
        sub_texts = [f"{o.get('title', '')} {o.get('specKey', '')} {o.get('description', '')}" for o in sub_offers]
        bm25_scores = {struct_indices[pos]: float(sc) for pos, sc in bm25(sub, sub_texts)}
        if syns:
            for pos, sc in bm25(' '.join(syns), sub_texts):
                orig_idx = struct_indices[pos]
                if orig_idx not in bm25_scores:
                    bm25_scores[orig_idx] = float(sc) * 0.85

        rr_cands = [
            RerankCandidate(
                item_id=str(idx),
                title=add_eligible[idx]['title'],
                text=add_eligible[idx].get('description', ''),
                spec_key=add_eligible[idx]['specKey'],
                attributes=add_eligible[idx].get('attributes') or {},
                base_score=bm25_scores.get(idx, 0.0) + (
                    reciprocal_rank_contribution(semantic_rank[add_eligible[idx]['skuId']])
                    if add_eligible[idx]['skuId'] in semantic_rank
                    else 0.0
                ),
                external_allowed=True,
                price_cent=add_eligible[idx]['priceCent'],
                category=offer_category_key(add_eligible[idx]),
            )
            for idx in struct_indices
        ]
        reranked = local_reranker.rerank(
            sub,
            rr_cands,
            top_k=len(rr_cands),
            demand_clause=sub,
            taste_keywords=syns,
        )
        rr_by_idx = {int(r.item_id): r for r in reranked}
        for idx in struct_indices:
            o = add_eligible[idx]
            hay = f"{o.get('title') or ''} {o.get('specKey') or ''} {o.get('description') or ''}"
            direct_hit = (sub in hay) or (bool(syns) and any(s in hay for s in syns))
            r_info = rr_by_idx.get(idx)
            rr_hit = bool(r_info is not None and not r_info.hard_mismatch and r_info.matched_terms >= 1 and r_info.relevance >= 0.14)
            if direct_hit or bm25_scores.get(idx, 0.0) > 0.0 or rr_hit:
                if idx not in seen_idx:
                    seen_idx.add(idx)
                    matched_idx.append(idx)

    return [add_eligible[idx] for idx in matched_idx], tuple(collected_syns)


def solve_canvas_add(
    offers: list[dict[str, Any]],
    eligible: list[dict[str, Any]],
    model: PurchaseConstraintModel,
    local_reranker: LocalCrossFeatureReranker,
    *,
    rank_fn: Callable[[list[dict[str, Any]], list[str], str, PurchaseConstraintModel], tuple[list[RerankResult], dict[str, RerankResult], float]] | None = None,
    semantic_sku_ids: list[str] | None = None,
    question: str = '',
) -> SolveResult:
    """画布增量加购求解器：锁定用户当前已选 SKU 与实时数量，在剩余预算内严格按新增诉求选出最佳追加商品（同店优先）。"""
    t0 = time.perf_counter()
    if not offers or not model.is_canvas_add or not model.active_selected_sku_ids:
        return SolveResult([], [], 'EMPTY', solve_ms=(time.perf_counter() - t0) * 1000.0)

    offer_by_sku_live = {o['skuId']: o for o in offers if isinstance(o, dict) and o.get('skuId')}
    verified_canvas_kept: list[tuple[dict[str, Any], int]] = []
    canvas_kept_cent = 0
    for sid in model.active_selected_sku_ids:
        live_o = offer_by_sku_live.get(sid)
        qty = model.active_item_quantities.get(sid, 1)
        if live_o is not None and live_o['available'] >= qty and live_o['priceCent'] > 0:
            verified_canvas_kept.append((live_o, qty))
            canvas_kept_cent += live_o['priceCent'] * qty

    effective_canvas_cent = canvas_kept_cent if verified_canvas_kept else (model.live_selected_total_cent or 0)
    limit = model.budget_cent
    remaining_add_budget = (limit - effective_canvas_cent) if limit is not None else None
    if remaining_add_budget is not None and remaining_add_budget <= 0:
        return SolveResult([], [], 'EMPTY', solve_ms=(time.perf_counter() - t0) * 1000.0)

    kept_id_set = set(model.active_selected_sku_ids)
    unit_qty = model.unit_quantity
    add_eligible = [
        o for o in eligible
        if o['skuId'] not in kept_id_set
        and (remaining_add_budget is None or o['priceCent'] * unit_qty <= remaining_add_budget)
    ]
    if not add_eligible:
        return SolveResult([], [], 'EMPTY', solve_ms=(time.perf_counter() - t0) * 1000.0)

    add_clause = (model.canvas_add_clause or '').strip()
    if not add_clause and question:
        from .slot_tracker import extract_canvas_add_clause
        add_clause = extract_canvas_add_clause(question)

    matched_pool, clause_syns = _filter_canvas_add_candidates(
        add_eligible,
        add_clause,
        local_reranker,
        semantic_sku_ids=semantic_sku_ids,
    )
    if not matched_pool:
        return SolveResult([], [], 'EMPTY', solve_ms=(time.perf_counter() - t0) * 1000.0)

    kept_merchants = {str(o.get('merchantId') or '').strip() for o, _ in verified_canvas_kept if o.get('merchantId')}
    same_store_pool = [
        o for o in matched_pool
        if str(o.get('merchantId') or '').strip() in kept_merchants
    ] if kept_merchants else []
    pools_to_try = [same_store_pool, matched_pool] if (same_store_pool and len(same_store_pool) < len(matched_pool)) else [same_store_pool or matched_pool]

    add_item_count = model.requested_item_count or 1
    add_mode = 'BUNDLE' if (model.purchase_mode == 'BUNDLE' and len(model.required_groups) >= 2) else 'EXPLORE'
    add_query = add_clause or model.clean_retrieval_query or question
    semantic_rank = {sku_id: rank for rank, sku_id in enumerate(semantic_sku_ids or [], 1)}

    chosen_solve = SolveResult([], [], 'EMPTY')
    for cand_pool in pools_to_try:
        add_texts = [f"{o.get('title', '')} {o.get('specKey', '')} {o.get('description', '')}" for o in cand_pool]
        add_model = replace(
            model,
            budget_cent=remaining_add_budget,
            requested_item_count=add_item_count,
            purchase_mode=add_mode,
            demand_clause=add_clause or model.demand_clause,
            clean_retrieval_query=add_query,
            is_canvas_add=False,
            same_store_only=False,
        )
        add_solve = SolveResult([], [], 'EMPTY')
        if add_mode == 'BUNDLE' and len(add_model.required_groups) >= 2:
            add_solve = solve_bundle_branch_and_bound(
                cand_pool, add_texts, add_model, local_reranker, semantic_sku_ids=semantic_sku_ids
            )
        if not add_solve.recommendations and rank_fn is not None:
            ordered_add, rerank_map_add, _ = rank_fn(cand_pool, add_texts, add_query, add_model)
            if ordered_add:
                add_solve = solve_ranked_candidates(
                    cand_pool, ordered_add, rerank_map_add, add_model, question=add_query, has_semantic=bool(semantic_sku_ids)
                )
        if not add_solve.recommendations:
            rr_cands = [
                RerankCandidate(
                    item_id=str(i),
                    title=o['title'],
                    text=o.get('description', ''),
                    spec_key=o['specKey'],
                    attributes=o.get('attributes') or {},
                    base_score=1.0 + (
                        reciprocal_rank_contribution(semantic_rank[o['skuId']])
                        if o['skuId'] in semantic_rank
                        else 0.0
                    ),
                    external_allowed=True,
                    price_cent=o['priceCent'],
                    category=offer_category_key(o),
                )
                for i, o in enumerate(cand_pool)
            ]
            direct_ordered = local_reranker.rerank(
                add_query,
                rr_cands,
                top_k=len(rr_cands),
                demand_clause=add_clause or add_query,
                taste_keywords=clause_syns,
            )
            direct_map = {cand_pool[int(r.item_id)]['skuId']: r for r in direct_ordered}
            if direct_ordered:
                add_solve = solve_ranked_candidates(
                    cand_pool, direct_ordered, direct_map, add_model, question=add_query, has_semantic=bool(semantic_sku_ids)
                )
        if not add_solve.recommendations and cand_pool:
            # 兜底：结构化加购过滤后已确认类目与预算合法，仅因纯标题词面稀疏未触发精排门槛时，按价格/顺序选出最佳匹配
            fallback_pool = sorted(cand_pool, key=lambda o: (o['priceCent'], cand_pool.index(o))) if model.price_sort_asc else cand_pool
            fb_recs: list[dict[str, Any]] = []
            fb_spent = 0
            for o in fallback_pool:
                if len(fb_recs) >= add_item_count:
                    break
                if remaining_add_budget is not None and fb_spent + o['priceCent'] * unit_qty > remaining_add_budget:
                    continue
                fb_recs.append({'skuId': o['skuId'], 'quantity': unit_qty, 'reason': '符合新增商品诉求，数量、库存与预算已校验'})
                fb_spent += o['priceCent'] * unit_qty
            if fb_recs:
                add_solve = SolveResult(fb_recs, fallback_pool[:12], 'EXPLORE_TOPK', total_price_cent=fb_spent)

        if add_solve.recommendations:
            chosen_solve = add_solve
            if len(add_solve.recommendations) >= add_item_count or not model.same_store_only:
                break

    if not chosen_solve.recommendations:
        return SolveResult([], [], 'EMPTY', solve_ms=(time.perf_counter() - t0) * 1000.0)

    take_n = len(model.required_groups) if add_mode == 'BUNDLE' else add_item_count
    added_recs = chosen_solve.recommendations[:take_n]
    merged_recs: list[dict[str, Any]] = [
        {
            'skuId': ko['skuId'],
            'quantity': kqty,
            'reason': '保留画布已选商品，实时库存与预算已复验',
        }
        for ko, kqty in verified_canvas_kept
    ]
    merged_recs.extend(added_recs)

    merged_cands: list[dict[str, Any]] = [ko for ko, _ in verified_canvas_kept]
    seen_merged = {ko['skuId'] for ko, _ in verified_canvas_kept}
    for ac in chosen_solve.candidates:
        if ac.get('skuId') and ac['skuId'] not in seen_merged:
            merged_cands.append(ac)
            seen_merged.add(ac['skuId'])

    cand_by_sku = {c['skuId']: c for c in merged_cands if isinstance(c, dict) and c.get('skuId')}
    all_rec_merchants = {
        str(cand_by_sku[r['skuId']].get('merchantId') or '').strip()
        for r in merged_recs
        if r.get('skuId') in cand_by_sku and cand_by_sku[r['skuId']].get('merchantId')
    }
    same_store_ok = len(all_rec_merchants) <= 1
    same_store_mid = next(iter(all_rec_merchants)) if len(all_rec_merchants) == 1 else None

    return SolveResult(
        recommendations=merged_recs,
        candidates=merged_cands[:12],
        solved_mode='CANVAS_ADD_LOCKED' if verified_canvas_kept else chosen_solve.solved_mode,
        total_price_cent=effective_canvas_cent + chosen_solve.total_price_cent,
        solve_ms=(time.perf_counter() - t0) * 1000.0,
        same_store_satisfied=same_store_ok,
        same_store_merchant_id=same_store_mid,
        total_relevance=chosen_solve.total_relevance,
    )


def reconcile_recommendations(
    recs: Any,
    candidates: list[dict[str, Any]],
    *,
    model: PurchaseConstraintModel,
    accepts_fn: Callable[[dict[str, Any]], bool] | None = None,
    sanitize_reason_fn: Callable[[Any, dict[str, Any]], str] | None = None,
    locked_merchant_id: str | None = None,
) -> list[dict[str, Any]]:
    """统一终审核验：严格验证 SKU 来自在售快照、满足规格/数量/库存/总预算、同店锁定与模式上限（SINGLE=1, BUNDLE=组数, EXPLORE<=3）。"""
    if not isinstance(recs, list) or not candidates:
        return []
    lookup = {
        o['skuId']: o
        for o in candidates
        if isinstance(o, dict)
        and isinstance(o.get('skuId'), str)
        and o['skuId']
        and not isinstance(o.get('available'), bool)
        and isinstance(o.get('available'), int)
        and not isinstance(o.get('priceCent'), bool)
        and isinstance(o.get('priceCent'), int)
        and o['priceCent'] > 0
    }
    max_items = model.max_items
    enforce_exact_qty = model.quantity if (model.quantity is not None and model.purchase_mode != 'BUNDLE') else None
    reconciled: list[dict[str, Any]] = []
    seen: set[str] = set()
    spent = 0
    enforced_merchant = str(locked_merchant_id or '').strip() or None
    for rec in recs:
        if not isinstance(rec, dict):
            continue
        sku_id = rec.get('skuId')
        if not isinstance(sku_id, str) or sku_id not in lookup or sku_id in seen:
            continue
        offer = lookup[sku_id]
        if enforced_merchant is not None and str(offer.get('merchantId') or '').strip() != enforced_merchant:
            continue
        is_kept_item = (
            (model.is_canvas_add and sku_id in model.active_selected_sku_ids)
            or (bool(model.swapped_sku_ids) and sku_id in model.kept_sku_ids)
        )
        if model.spec_active and not is_kept_item and accepts_fn is not None and not accepts_fn(offer):
            continue
        if sku_id in model.active_item_quantities and (model.is_canvas_add or sku_id in model.kept_sku_ids):
            qty = model.active_item_quantities[sku_id]
        elif enforce_exact_qty is not None:
            qty = enforce_exact_qty
        else:
            qty = rec.get('quantity', model.unit_quantity)
        if isinstance(qty, bool) or not isinstance(qty, int) or not 1 <= qty <= 99 or qty > offer['available']:
            continue
        if model.budget_cent is not None and spent + offer['priceCent'] * qty > model.budget_cent:
            continue
        reason = (
            sanitize_reason_fn(rec.get('reason'), offer)
            if sanitize_reason_fn is not None
            else '规格：' + str(offer.get('specKey', '')) + '；数量、库存和预算已校验'
        )
        seen.add(sku_id)
        spent += offer['priceCent'] * qty
        reconciled.append({'skuId': sku_id, 'quantity': qty, 'reason': reason})
        if len(reconciled) >= max_items:
            break
    return reconciled
