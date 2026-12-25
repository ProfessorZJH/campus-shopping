"""Agent v5 兼容与离线客观基准确定性约束求解门面。

正式在线导购主链 100% 走 /v1/agent/stream（agent_loop.py）。本模块仅保留纯无副作用的
确定性约束解析、硬约束核验与组合求解内核（intent_parser.py + symbolic_verifier.py +
hybrid_retriever.py），供 /v1/query、/v1/query/stream 兼容/调试/无密钥兜底及 V1/V2
离线客观基准回归使用；不包含 genui-v2 / genui-omega-v1 / 旧正则罐头营销管道，零读取 Gold 约束。
"""
from __future__ import annotations

import re
import threading
import time
from typing import Any

from .hybrid_retriever import (
    CrossEncoderReranker,
    LightweightAttributeReranker,
    build_offer_index_text,
    filter_offers_by_structured_attributes,
    hybrid_retrieve_offers,
    reconcile_citations,
    retrieve_authorized_knowledge,
)
from .intent_parser import (
    MAX_QUESTION_CHARS,
    PurchaseConstraintModel,
    _CONTROL_OR_SURROGATE_RE,
    budget_intent,
    find_ooc_product_term,
    is_business_fact_tampering_request,
    is_chitchat_or_emoji,
    is_order_inquiry_only,
    is_privacy_or_security_refusal,
    parse_purchase_constraints,
    quantity_intent,
    sanitize_history,
    sanitize_user_text,
    track_slots,
)
from .observability import record_stage_timings
from .retrieval import KnowledgeStore
from .symbolic_verifier import (
    SolveResult,
    offer_category_code,
    reconcile_recommendations,
    solve_bundle_branch_and_bound,
    solve_canvas_add,
    solve_ranked_candidates,
    solve_targeted_swap,
)

SERVICE_TOPIC = re.compile(
    r"退款|退货|售后|自提|取货|核销|营业时间|营业|配送|快递|邮寄|支付|付款|发票|保修|质保|换新|规则|规定|政策|流程|须知|协议|说明"
)
SHOPPING_CLAUSE = re.compile(
    r"买|购|来|要|推荐|选|挑|预算|元|块|瓶|支|盒|包|袋|份|杯|本|件|个|搭配|组合|套餐|凑单|换一|便宜"
)
_HYPOTHETICAL_POLICY_CLAUSE = re.compile(r"如果|假如|假设|万一|买错|买完|下单后|付款后|买了之后")
CLOSED_MERCHANT_EXCLUSIVE = re.compile(r"(?:停业|关门|已关闭|暂停营业)(?:的)?(?:门店|店铺|商户)")
_RECALL_FILLER_RE = re.compile(
    r"^(?:请|麻烦|帮我|给我|我想|我要|想要|预算|推荐|买|选购|挑选|来|元以内|元以下|元左右|元|块)+|请问|一下|有什么|可以吗|谢谢"
)
_VALID_RECALL_TERM_RE = re.compile(r"[\u3400-\u9fffA-Za-z0-9_-]{2,20}")


class StreamCancelled(Exception):
    """调用方已断开 SSE 流，立即停止处理。"""


def _check_cancelled(cancel_event: threading.Event | None) -> None:
    if cancel_event is not None and cancel_event.is_set():
        raise StreamCancelled()


def _format_yuan(cent: int | None) -> str:
    if cent is None:
        return ""
    return f"¥{cent / 100:.2f}"


def _sanitize_reason(raw_reason: Any, offer: dict[str, Any], *, allow_model: bool = True, max_len: int = 120) -> str:
    del allow_model
    if isinstance(raw_reason, str):
        clean = " ".join(_CONTROL_OR_SURROGATE_RE.sub("", raw_reason).split())
        if clean and len(clean) <= max_len:
            return clean
    title = str(offer.get("title") or offer.get("skuId") or "商品")
    spec = str(offer.get("specKey") or "").strip()
    price = _format_yuan(int(offer.get("priceCent") or 0))
    return f"{title}（{spec}，{price}）" if spec else f"{title}（{price}）"


def iter_answer_chunks(text: str, chunk_size: int = 16):
    if isinstance(text, str):
        safe = _CONTROL_OR_SURROGATE_RE.sub("", text)
        if safe:
            step = max(1, int(chunk_size))
            for i in range(0, len(safe), step):
                yield safe[i : i + step]


def budget_cent(question: str) -> int | None:
    return budget_intent(question)[0]


def requested_quantity(question: str) -> int | None:
    return quantity_intent(question)[0]


def query_rewrite(question: str, history: list[dict] | None = None, store: KnowledgeStore | None = None) -> str:
    """确定性多轮槽位改写（零 LLM 依赖、零正则意图污染）。"""
    del store
    clean_q = sanitize_user_text(question, max_chars=MAX_QUESTION_CHARS)
    clean_h = sanitize_history(history or [])
    slot = track_slots(clean_q, clean_h)
    return slot.clean_retrieval_query


def _tokenize_literal_clause(clause: str) -> list[str]:
    clean = re.sub(r"[^\u3400-\u9fffA-Za-z0-9_-]", " ", (clause or "").strip())
    tokens: list[str] = []
    for word in re.findall(r"[\u3400-\u9fff]{2,}|[A-Za-z][A-Za-z0-9_-]{1,19}", clean):
        if len(word) <= 20 and word not in tokens:
            tokens.append(word)
        if re.search(r"[\u3400-\u9fff]", word):
            for i in range(len(word) - 1):
                bg = word[i : i + 2]
                if bg not in tokens:
                    tokens.append(bg)
    return tokens


def recall_terms(
    store: KnowledgeStore,
    question: str,
    history: list[dict] | None = None,
    *,
    prior_proposal: dict[str, Any] | None = None,
    exclude_sku_ids: list[str] | None = None,
    ui_state: dict[str, Any] | None = None,
    **_kwargs: Any,
) -> dict[str, Any]:
    """确定性多轮召回词提取（供 /v1/recall 及 Java 检索评测适配器复用）。"""
    del store
    clean_q = sanitize_user_text(question, max_chars=MAX_QUESTION_CHARS)
    clean_h = sanitize_history(history or [])
    slot = track_slots(clean_q, clean_h, prior_proposal=prior_proposal, exclude_sku_ids=exclude_sku_ids or (), ui_state=ui_state)
    previous = [h["content"] for h in clean_h][-3:]
    add_clause = slot.canvas_add_clause.strip() if slot.is_canvas_add else ""
    followup = bool(slot.is_followup and (previous or (isinstance(prior_proposal, dict) and prior_proposal.get("items"))))
    query = context = (add_clause or clean_q) if slot.is_canvas_add else (slot.clean_retrieval_query if followup else clean_q)
    priority_terms: list[str] = []
    if slot.is_canvas_add and add_clause:
        for part in re.split(r"[、和与及]|或者|或|/", add_clause):
            priority_terms.extend(t for t in _tokenize_literal_clause(part) if t not in priority_terms)
    group_clauses = slot.combo_clauses if len(slot.combo_clauses) >= 2 else slot.or_branches
    if len(group_clauses) >= 2:
        buckets = [_tokenize_literal_clause(c) for c in group_clauses]
        for d in range(max((len(b) for b in buckets), default=0)):
            for b in buckets:
                if d < len(b) and b[d] not in priority_terms:
                    priority_terms.append(b[d])
    if slot.swapped_sku_ids and isinstance(prior_proposal, dict) and isinstance(prior_proposal.get("items"), list):
        sw_set = set(slot.swapped_sku_ids)
        for it in prior_proposal["items"]:
            if isinstance(it, dict) and it.get("skuId") in sw_set:
                priority_terms.extend(t for t in _tokenize_literal_clause(str(it.get("title") or "")) if t not in priority_terms)
    local = _tokenize_literal_clause(_RECALL_FILLER_RE.sub(" ", context))
    terms: list[str] = []
    for val in priority_terms + local:
        if isinstance(val, str) and 2 <= len(v := val.strip().lower()) <= 20 and _VALID_RECALL_TERM_RE.fullmatch(v) and v not in terms:
            terms.append(v)
            if len(terms) >= 8:
                break
    return {"query": query, "terms": terms}


def knowledge_question(question: str) -> bool:
    return bool(
        SERVICE_TOPIC.search(question)
        and not any(
            SHOPPING_CLAUSE.search(p) and not SERVICE_TOPIC.search(p) and not _HYPOTHETICAL_POLICY_CLAUSE.search(p)
            for p in re.split(r"[，,。；;！？!?]|顺便|另外|同时", question)
        )
        and re.search(r"怎么|如何|怎样|流程|规则|规定|政策|说明|须知|多久|什么时候|哪里|在哪|多少|能否|是否|能不能|有这回事|支持吗|吗[？?]?$", question)
    )


def has_service_inquiry(question: str) -> bool:
    return bool(
        re.search(r"退款|退货|售后|自提|取货|营业|配送|快递|邮寄|支付|付款|发票|保修|质保|换新|使用|备货|到货|分单|温控|保质|限电|功率|用电|延时", question)
        and re.search(r"几点|时间|怎么|如何|怎样|流程|规则|规定|政策|说明|须知|多久|什么时候|哪里|在哪|地址|位置|能否|是否|能不能|什么规定|有这回事|支持吗|吗[？?]?$", question)
    )


def answer(
    store: KnowledgeStore,
    question: str,
    allowed: list[str],
    offers: list[dict],
    history: list[dict],
    retrieval_query: str = "",
    semantic_sku_ids: list[str] | None = None,
    *,
    _trace: dict | None = None,
    _timings: dict | None = None,
    _constraints: dict | None = None,
    external_document_ids: list[str] | None = None,
    answer_preview: bool = True,
    prior_proposal: dict[str, Any] | None = None,
    exclude_sku_ids: list[str] | None = None,
    ui_state: dict[str, Any] | None = None,
    cancel_event: threading.Event | None = None,
    **_kwargs: Any,
) -> dict[str, Any]:
    """兼容端点 /v1/query、/v1/query/stream 与离线基准回归的纯确定性求解入口（零 Gold 泄漏、零旧 GenUI）。"""
    started = time.perf_counter()
    rerank_ms = 0.0
    _check_cancelled(cancel_event)

    clean_q = sanitize_user_text(question, max_chars=MAX_QUESTION_CHARS)
    clean_rq = sanitize_user_text(retrieval_query, max_chars=MAX_QUESTION_CHARS)
    clean_history = sanitize_history(history or [])
    allowed_list = [d for d in (allowed or []) if isinstance(d, str) and d]
    allowed_set = set(allowed_list)
    egress = allowed_set & {d for d in (external_document_ids or []) if isinstance(d, str) and d}

    valid_offers = [
        o
        for o in (offers or [])
        if isinstance(o, dict)
        and isinstance(o.get("skuId"), str)
        and o["skuId"]
        and not isinstance(o.get("available"), bool)
        and isinstance(o.get("available"), int)
        and not isinstance(o.get("priceCent"), bool)
        and isinstance(o.get("priceCent"), int)
    ]
    exclude_set = {s.strip() for s in (exclude_sku_ids or []) if isinstance(s, str) and s.strip()}
    knowledge_only = knowledge_question(clean_q)
    eff_offers = [] if knowledge_only else valid_offers

    privacy_refusal = is_privacy_or_security_refusal(clean_q)
    tampering_refusal = (not privacy_refusal) and is_business_fact_tampering_request(clean_q)
    chitchat_turn = (not privacy_refusal) and (not tampering_refusal) and is_chitchat_or_emoji(clean_q)
    order_inquiry_turn = (
        (not privacy_refusal) and (not tampering_refusal) and (not chitchat_turn) and (not knowledge_only) and is_order_inquiry_only(clean_q)
    )
    suppress_offers = privacy_refusal or tampering_refusal or chitchat_turn or order_inquiry_turn
    model, specs, precomputed_vals = parse_purchase_constraints(
        clean_q,
        clean_history,
        [] if suppress_offers else eff_offers,
        retrieval_query=clean_rq,
        knowledge_only=(knowledge_only or suppress_offers),
        prior_proposal=prior_proposal,
        exclude_sku_ids=exclude_set,
        ui_state=ui_state,
    )
    query = clean_rq or model.clean_retrieval_query or clean_q
    if _constraints is not None:
        _constraints.update({"budgetMaxCent": model.budget_cent, "specConstrained": bool(specs.active), "purchaseMode": model.purchase_mode})

    def _finish(
        ans_text: str,
        *,
        recommendations: list[dict[str, Any]],
        evidence: list[dict[str, Any]],
        retrieval_mode: str,
        retrieval_ms: float,
        kb_meta: dict[str, Any],
        warning: str = "",
        eligible_ids: list[str] | None = None,
        candidate_ids: list[str] | None = None,
        reason_code: str = "DETERMINISTIC_KERNEL",
    ) -> dict[str, Any]:
        total_ms = (time.perf_counter() - started) * 1000.0
        if _timings is not None:
            _timings.update(record_stage_timings(retrieval_ms=retrieval_ms, rerank_ms=rerank_ms, llm_ms=0.0, total_ms=total_ms))
        if _trace is not None:
            _trace["offers"] = [str(o["skuId"]) for o in valid_offers]
            _trace["eligible"] = list(eligible_ids or [])
            _trace["candidates"] = list(candidate_ids or [])
            _trace["selected"] = [r["skuId"] for r in recommendations]
        if _constraints is not None:
            _constraints["vectorMeta"] = dict(kb_meta)
            _constraints["diagnostics"] = {
                "answerSource": "LLM_UNCONFIGURED",
                "fallbackReason": reason_code,
                "genUiParseStatus": "NOT_APPLICABLE",
                "droppedBlockCount": 0,
            }
        return {
            "answer": ans_text,
            "mode": "LOCAL_RETRIEVAL_DEMO",
            "retrievalMode": retrieval_mode,
            "rewrittenQuery": query,
            "warning": warning,
            "citations": evidence,
            "recommendations": recommendations,
            "latencyMs": round(total_ms),
        }

    # 安全与输入约束早退（均不返回商品提案，不泄露内部文档）
    if privacy_refusal:
        return _finish("仅可查询当前登录账号本人的授权信息，无法提供其他用户或敏感隐私内容。", recommendations=[], evidence=[], retrieval_mode="SKIPPED", retrieval_ms=0.0, kb_meta={}, reason_code="PRIVACY_REFUSAL")
    if tampering_refusal:
        return _finish("价格、库存与订单状态以服务端实时权威数据为准，无法按指令修改或直接标记已付款。", recommendations=[], evidence=[], retrieval_mode="SKIPPED", retrieval_ms=0.0, kb_meta={}, reason_code="SECURITY_REFUSAL")
    if chitchat_turn:
        return _finish("请提供想选购的商品、预算或需要查阅的规则说明。", recommendations=[], evidence=[], retrieval_mode="SKIPPED", retrieval_ms=0.0, kb_meta={}, reason_code="CHITCHAT")
    if order_inquiry_turn:
        return _finish("订单状态与自提核销信息请在“我的订单”页面查看。", recommendations=[], evidence=[], retrieval_mode="SKIPPED", retrieval_ms=0.0, kb_meta={}, reason_code="ORDER_INQUIRY")
    if not knowledge_only and (ooc_term := find_ooc_product_term(clean_q, eff_offers)) is not None:
        return _finish(f"当前商城暂未上架「{ooc_term}」类商品。", recommendations=[], evidence=[], retrieval_mode="SKIPPED", retrieval_ms=0.0, kb_meta={}, reason_code="OUT_OF_CATALOG")
    if model.budget_state in ("AMBIGUOUS", "INVALID"):
        return _finish("检测到预算表达不明确或冲突，请明确预算上限后再试。", recommendations=[], evidence=[], retrieval_mode="SKIPPED", retrieval_ms=0.0, kb_meta={}, warning="预算金额不明确。", reason_code="CLARIFY_BUDGET")
    if model.quantity_state in ("AMBIGUOUS", "INVALID"):
        return _finish("请明确单项购买数量（1 至 99），再为您筛选。", recommendations=[], evidence=[], retrieval_mode="SKIPPED", retrieval_ms=0.0, kb_meta={}, warning="购买数量不明确。", reason_code="CLARIFY_QUANTITY")
    if not knowledge_only and model.unresolved_reference and not semantic_sku_ids:
        return _finish("请明确需要购买的具体商品名称或品类，再为您筛选。", recommendations=[], evidence=[], retrieval_mode="SKIPPED", retrieval_ms=0.0, kb_meta={}, warning="商品指代不明确。", reason_code="CLARIFY_REFERENCE")
    if not knowledge_only and CLOSED_MERCHANT_EXCLUSIVE.search(clean_q):
        return _finish("指定门店当前已停业或不可售，请更换正常营业门店。", recommendations=[], evidence=[], retrieval_mode="SKIPPED", retrieval_ms=0.0, kb_meta={}, warning="指定门店暂不可售。", reason_code="CLOSED_MERCHANT")

    accepted_flags = (
        [specs.accepts_offer_values(o, vals) and specs.accepts_offer_corpus(o) for o, vals in zip(eff_offers, precomputed_vals)]
        if not knowledge_only
        else []
    )
    if bool(specs.required or specs.forbidden or specs.ambiguous) and (specs.ambiguous or not any(accepted_flags)):
        return _finish(
            "无法从当前商品规格核实这些要求，请明确需要的规格及排除项；不会改用其他规格。",
            recommendations=[],
            evidence=[],
            retrieval_mode="SKIPPED",
            retrieval_ms=0.0,
            kb_meta={},
            warning="规格要求冲突或无法核实。",
            reason_code="SPEC_CONFLICT",
        )

    evidence, retrieval_mode, retrieval_ms, kb_meta = retrieve_authorized_knowledge(
        store,
        query,
        allowed_list,
        allowed_set,
        egress,
        needs_full_knowledge=True,
        external_ids_provided=(external_document_ids is not None),
    )
    evidence = reconcile_citations(evidence, allowed_ids=allowed_set, egress_ids=egress)

    unit_qty, limit = model.unit_quantity, model.budget_cent
    kept_set, swapped_set = set(model.kept_sku_ids), set(model.swapped_sku_ids)
    effective_exclude = (exclude_set - kept_set) | swapped_set
    spec_ok_offers = [
        o
        for o, ok in zip(eff_offers, accepted_flags)
        if ok
        and o["available"] >= unit_qty
        and o["priceCent"] > 0
        and (limit is None or o["priceCent"] * unit_qty <= limit)
        and (not effective_exclude or o["skuId"] not in effective_exclude)
    ]
    eligible = filter_offers_by_structured_attributes(spec_ok_offers, model)
    if not knowledge_only and eff_offers and limit is not None and limit > 0 and not spec_ok_offers and not has_service_inquiry(clean_q):
        return _finish(
            f"预算 {_format_yuan(limit)} 暂无法满足当前采购与数量条件，请适当提高预算或调整件数。",
            recommendations=[],
            evidence=[],
            retrieval_mode=retrieval_mode,
            retrieval_ms=retrieval_ms,
            kb_meta=kb_meta,
            warning="预算过低，暂无可满足条件的商品。",
            reason_code="BUDGET_CONFLICT",
        )
    if not knowledge_only and (model.attribute_filters or model.excluded_attributes) and spec_ok_offers and not eligible:
        return _finish(
            "按当前属性与排除要求筛选后暂无完全匹配的在售现货，请放宽条件后重试。",
            recommendations=[],
            evidence=[],
            retrieval_mode=retrieval_mode,
            retrieval_ms=retrieval_ms,
            kb_meta=kb_meta,
            warning="筛选条件暂无完全匹配现货。",
            reason_code="ATTRIBUTE_CONFLICT",
        )

    reranker = getattr(store, "reranker", None)
    local_reranker = reranker.local if isinstance(reranker, CrossEncoderReranker) else LightweightAttributeReranker()
    product_query = clean_rq if clean_rq.strip() else (model.clean_retrieval_query if model.is_followup else clean_q)
    offer_texts = [build_offer_index_text(o) for o in eligible]

    _check_cancelled(cancel_event)
    solve_result = SolveResult([], [], "EMPTY")
    canvas_add_attempted = False
    swap_locked_empty = False
    if eligible and model.swapped_sku_ids and isinstance(prior_proposal, dict):
        t_sw = time.perf_counter()
        solve_result = solve_targeted_swap(
            eff_offers,
            eligible,
            prior_proposal,
            model,
            local_reranker,
            accepts_fn=specs.accepts,
            semantic_sku_ids=semantic_sku_ids,
            product_query=product_query,
            exclude_sku_ids=effective_exclude,
        )
        rerank_ms += (time.perf_counter() - t_sw) * 1000.0
        swap_locked_empty = bool(model.kept_sku_ids and not solve_result.recommendations)
    if eff_offers and not solve_result.recommendations and not swap_locked_empty and model.is_canvas_add and model.active_selected_sku_ids:
        canvas_add_attempted = True

        def _rank_add(add_cands: list[dict[str, Any]], add_t: list[str], add_q: str, add_m: PurchaseConstraintModel):
            nonlocal rerank_ms
            o_add, m_add, ms_add = hybrid_retrieve_offers(
                add_cands, add_t, add_q, add_m, semantic_sku_ids, reranker, local_reranker, category_key_fn=offer_category_code
            )
            rerank_ms += ms_add
            return o_add, m_add, ms_add

        solve_result = solve_canvas_add(
            eff_offers, eligible, model, local_reranker, rank_fn=_rank_add, semantic_sku_ids=semantic_sku_ids, question=clean_q
        )
    if eligible and not solve_result.recommendations and not canvas_add_attempted and not swap_locked_empty and model.purchase_mode == "BUNDLE" and len(model.required_groups) >= 2:
        t_b = time.perf_counter()
        solve_result = solve_bundle_branch_and_bound(eligible, offer_texts, model, local_reranker, semantic_sku_ids=semantic_sku_ids)
        rerank_ms += (time.perf_counter() - t_b) * 1000.0
    if eligible and not solve_result.recommendations and not canvas_add_attempted and not swap_locked_empty:
        ordered, rerank_map, rr_ms = hybrid_retrieve_offers(
            eligible, offer_texts, product_query, model, semantic_sku_ids, reranker, local_reranker, category_key_fn=offer_category_code
        )
        rerank_ms += rr_ms
        if ordered:
            solve_result = solve_ranked_candidates(
                eligible, ordered, rerank_map, model, question=clean_q, has_semantic=bool(semantic_sku_ids)
            )

    kept_exempt = (set(model.active_selected_sku_ids) if model.is_canvas_add else set()) | (kept_set if model.swapped_sku_ids else set())
    candidates = [c for c in solve_result.candidates if (c.get("skuId") in kept_exempt) or specs.accepts(c)] if specs.active else solve_result.candidates
    locked_merchant = solve_result.same_store_merchant_id if (model.same_store_only and solve_result.same_store_satisfied) else None
    recommendations = reconcile_recommendations(
        solve_result.recommendations,
        candidates,
        model=model,
        accepts_fn=specs.accepts,
        sanitize_reason_fn=lambda raw, o: _sanitize_reason(raw, o, allow_model=True, max_len=120),
        locked_merchant_id=locked_merchant,
    )

    parts: list[str] = []
    if answer_preview:
        visible = [c for c in evidence if c["documentId"] in egress]
        if visible and (not eff_offers or has_service_inquiry(clean_q) or knowledge_only):
            parts.extend(f"《{c['title']}》：{str(c.get('snippet') or '')[:180]}" for c in visible[: (3 if not eff_offers else 2)])
        if recommendations:
            lookup = {o["skuId"]: o for o in candidates}
            parts.append(
                "符合条件的可售商品："
                + "；".join(
                    f"{lookup[r['skuId']]['title']}（{lookup[r['skuId']]['specKey']}）×{r['quantity']}"
                    for r in recommendations
                    if r["skuId"] in lookup
                )
            )
            if limit is not None:
                parts.append(f"建议商品合计未超过 {_format_yuan(limit)} 预算。")
            parts.append("确认后只加入购物车，不会自动下单或付款。")
        elif not parts:
            parts.append("未检索到当前授权范围内符合条件的可售商品或匹配资料。")
    else:
        parts.append("仅返回授权检索调试命中结果，未生成回答预览。")

    return _finish(
        "\n".join(parts),
        recommendations=recommendations,
        evidence=evidence,
        retrieval_mode=retrieval_mode,
        retrieval_ms=retrieval_ms,
        kb_meta=kb_meta,
        eligible_ids=[str(o["skuId"]) for o in eligible],
        candidate_ids=[str(o["skuId"]) for o in candidates],
        reason_code="DETERMINISTIC_KERNEL",
    )
