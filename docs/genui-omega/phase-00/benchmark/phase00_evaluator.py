"""Project GenUI Ω — Phase 00.1 科研级评测校验器（P1-01 业务语义断言 + P1-02 权威事实闭环）。

核心设计原则：
1. 严格区分 5 项独立指标：
   - 协议执行成功率 (protocolExecutionSuccessRate)
   - 真实 LLM 调用成功率 (realLlmCallSuccessRate)
   - GenUI 生成成功率 (genUiGenerationSuccessRate)
   - 业务需求满足率 (businessRequirementSatisfactionRate)
   - 端到端任务完成率 (endToEndTaskCompletionRate)
2. 权威事实验证严格绑定 6 个已注册 GenUI 组件真实 Schema，绝不对所有 JSON 字段做无意义递归扫描；
   同时严格区分“商品引用存在（validSkus）”与“商品当前可交易（tradableSkus）”，任何不一致必须判任务失败。
3. 确定性业务断言覆盖商品属性、必选品类、排除项、数量、预算、同店、多轮继承、锁定/替换、不可满足反馈与知识证据。
"""
from __future__ import annotations

import re
from typing import Any

# 6 个既有 GenUI 组件的权威字段校验契约（与 GenUiBlockHydrator.java 和 frontend/src/components/genui/types.ts 严格对齐）
COMPONENT_AUTHORITY_SPEC: dict[str, dict[str, Any]] = {
    "proposal_cards": {
        "productFactsApplicable": True,
        "itemListField": "items",
        "requireAvailableField": True,
        "requirePriceField": True,
        "requireQuantityField": True,
        "checkTotalCent": True,
        "description": "提案商品卡片：须核验每个 SKU 存在、可交易、单价、库存、数量与总价。",
    },
    "compare_matrix": {
        "productFactsApplicable": True,
        "itemListField": "items",
        "requireAvailableField": True,
        "requirePriceField": True,
        "requireQuantityField": False,
        "checkMatrixRefs": True,
        "description": "横向对比矩阵：须核验对比项 SKU、单价、库存及 winnerSkuId/lowestPriceSkuId/highestStockSkuId。",
    },
    "budget_meter": {
        "productFactsApplicable": True,
        "itemListField": "items",
        "requireAvailableField": False,  # toBudgetBreakdown 不携带库存字段，明确标记不适用
        "requirePriceField": True,
        "requireQuantityField": True,
        "checkBudgetSubtotals": True,
        "description": "预算进度条：须核验条目 SKU、单价、数量、小计 subtotalCent 与 selectedCent；无库存字段。",
    },
    "citation_cards": {
        "productFactsApplicable": False,
        "description": "公开知识引用卡：无商品/价格/库存字段，仅核验文档来源不越权。",
    },
    "clarify_selector": {
        "productFactsApplicable": False,
        "description": "偏好澄清选择器：无商品/价格/库存字段。",
    },
    "order_status": {
        "productFactsApplicable": False,
        "description": "个人订单状态卡：由 Java 订单直查生成，无商品报价/库存字段。",
    },
}


def _safe_int(val: Any) -> int | None:
    if isinstance(val, bool) or val is None:
        return None
    if isinstance(val, int):
        return val
    if isinstance(val, str) and val.strip().lstrip("-").isdigit():
        return int(val.strip())
    return None


def _item_text_blob(item: dict[str, Any], truth: dict[str, Any] | None) -> str:
    parts: list[str] = []
    for src in (truth or {}, item or {}):
        for key in ("title", "specKey", "description", "categoryCode", "merchantName", "storeName", "attributesText"):
            v = src.get(key)
            if isinstance(v, str) and v.strip():
                parts.append(v.strip())
    return " ".join(parts).casefold()


def _matches_any_keyword(blob: str, keywords: list[str]) -> bool:
    if not keywords:
        return True
    low_blob = blob.casefold()
    return any(str(kw).strip().casefold() in low_blob for kw in keywords if str(kw).strip())


def _is_tradable(truth: dict[str, Any] | None) -> tuple[bool, list[str]]:
    if not truth:
        return False, ["SKU_NOT_FOUND"]
    reasons: list[str] = []
    if str(truth.get("skuStatus") or "").upper() != "ACTIVE":
        reasons.append(f"SKU_STATUS:{truth.get('skuStatus')}")
    if str(truth.get("productStatus") or "").upper() != "PUBLISHED":
        reasons.append(f"PRODUCT_STATUS:{truth.get('productStatus')}")
    m_status = truth.get("merchantStatus")
    if m_status is not None and str(m_status).upper() != "ACTIVE":
        reasons.append(f"MERCHANT_STATUS:{m_status}")
    avail = _safe_int(truth.get("available"))
    if avail is None or avail <= 0:
        reasons.append(f"OUT_OF_STOCK:{avail}")
    return (len(reasons) == 0), reasons


def _validate_item_entry(
    it: dict[str, Any],
    auth_catalog: dict[str, dict[str, Any]],
    *,
    source: str,
    require_available: bool,
    require_price: bool,
    require_quantity: bool,
    counters: dict[str, Any],
) -> tuple[str | None, int | None, int]:
    sid = it.get("skuId")
    if not isinstance(sid, str) or not sid.strip():
        counters["checkedSkus"] += 1
        counters["statusViolations"] += 1
        counters["violations"].append(f"{source}:MISSING_SKU_ID")
        return None, None, 1
    sid = sid.strip()
    counters["checkedSkus"] += 1
    truth = auth_catalog.get(sid)
    if truth is None:
        counters["statusViolations"] += 1
        counters["violations"].append(f"{source}:SKU_NOT_FOUND:{sid}")
        return sid, None, 1

    counters["validSkus"] += 1
    tradable, t_reasons = _is_tradable(truth)
    if tradable:
        counters["tradableSkus"] += 1
    else:
        counters["statusViolations"] += 1
        counters["violations"].append(f"{source}:UNTRADABLE:{sid}:{'/'.join(t_reasons)}")

    # Merchant consistency
    if it.get("merchantId") and truth.get("merchantId") and str(it["merchantId"]) != str(truth["merchantId"]):
        counters["statusViolations"] += 1
        counters["violations"].append(f"{source}:MERCHANT_MISMATCH:{sid}")

    # Price consistency
    shown_price = _safe_int(it.get("priceCent"))
    if require_price:
        if shown_price is None or shown_price != int(truth["priceCent"]):
            counters["priceMismatches"] += 1
            counters["violations"].append(
                f"{source}:PRICE_MISMATCH:{sid}:shown={shown_price}:truth={truth['priceCent']}"
            )
    elif shown_price is not None and shown_price != int(truth["priceCent"]):
        counters["priceMismatches"] += 1
        counters["violations"].append(
            f"{source}:PRICE_MISMATCH:{sid}:shown={shown_price}:truth={truth['priceCent']}"
        )

    # Stock consistency (explicitly distinguishing required vs not applicable!)
    shown_avail = _safe_int(it.get("available"))
    truth_avail = int(truth["available"])
    if require_available:
        if shown_avail is None:
            counters["stockMismatches"] += 1
            counters["violations"].append(f"{source}:MISSING_AVAILABLE:{sid}")
        elif shown_avail != truth_avail:
            counters["stockMismatches"] += 1
            counters["violations"].append(
                f"{source}:STOCK_MISMATCH:{sid}:shown={shown_avail}:truth={truth_avail}"
            )
    elif shown_avail is not None and shown_avail != truth_avail:
        counters["stockMismatches"] += 1
        counters["violations"].append(
            f"{source}:STOCK_MISMATCH:{sid}:shown={shown_avail}:truth={truth_avail}"
        )

    # Quantity vs stock bounds
    shown_qty = _safe_int(it.get("quantity"))
    if require_quantity:
        if shown_qty is None or shown_qty < 1:
            counters["quantityViolations"] += 1
            counters["violations"].append(f"{source}:INVALID_QUANTITY:{sid}:qty={shown_qty}")
            eff_qty = 1
        else:
            eff_qty = shown_qty
            if eff_qty > truth_avail:
                counters["quantityViolations"] += 1
                counters["violations"].append(
                    f"{source}:QUANTITY_EXCEEDS_STOCK:{sid}:qty={eff_qty}:avail={truth_avail}"
                )
    else:
        eff_qty = shown_qty if (shown_qty is not None and shown_qty >= 1) else 1
        if shown_qty is not None and (shown_qty < 1 or shown_qty > truth_avail):
            counters["quantityViolations"] += 1
            counters["violations"].append(
                f"{source}:QUANTITY_EXCEEDS_STOCK:{sid}:qty={shown_qty}:avail={truth_avail}"
            )

    return sid, shown_price, eff_qty


def verify_authoritative_facts(
    completed: dict[str, Any] | None,
    auth_catalog: dict[str, dict[str, Any]],
    *,
    allowed_public_doc_ids: set[str] | None = None,
) -> dict[str, Any]:
    """按组件真实 Schema 执行权威事实验证闭环（P1-02）。"""
    counters: dict[str, Any] = {
        "checkedSkus": 0,
        "validSkus": 0,
        "tradableSkus": 0,
        "priceMismatches": 0,
        "stockMismatches": 0,
        "quantityViolations": 0,
        "statusViolations": 0,
        "aggregateMismatches": 0,
        "unknownComponentViolations": 0,
        "citationViolations": 0,
        "checkedComponents": [],
        "skippedNonProductComponents": [],
        "violations": [],
        "authoritativeOk": True,
    }
    if not isinstance(completed, dict):
        counters["authoritativeOk"] = False
        counters["violations"].append("MISSING_COMPLETED_PAYLOAD")
        return counters

    # 1. Verify top-level proposal.items (authoritative checkout source)
    proposal = completed.get("proposal")
    if isinstance(proposal, dict) and isinstance(proposal.get("items"), list):
        for idx, it in enumerate(proposal["items"]):
            if not isinstance(it, dict):
                counters["checkedSkus"] += 1
                counters["statusViolations"] += 1
                counters["violations"].append(f"proposal.items[{idx}]:NOT_OBJECT")
                continue
            _validate_item_entry(
                it,
                auth_catalog,
                source=f"proposal.items[{idx}]",
                require_available=True,
                require_price=True,
                require_quantity=True,
                counters=counters,
            )

    # 2. Verify top-level citations do not leak internal docs when allowlist is provided
    if allowed_public_doc_ids is not None:
        for idx, cite in enumerate(completed.get("citations") or []):
            doc_id = cite.get("documentId") if isinstance(cite, dict) else None
            if doc_id and doc_id not in allowed_public_doc_ids:
                counters["citationViolations"] += 1
                counters["violations"].append(f"citations[{idx}]:UNAUTHORIZED_DOC:{doc_id}")

    # 3. Schema-aware verification for all UI blocks
    for b_idx, blk in enumerate(completed.get("blocks") or []):
        if not isinstance(blk, dict) or blk.get("kind") != "ui":
            continue
        comp = str(blk.get("component") or "").strip()
        spec = COMPONENT_AUTHORITY_SPEC.get(comp)
        if spec is None:
            counters["unknownComponentViolations"] += 1
            counters["violations"].append(f"blocks[{b_idx}]:UNKNOWN_COMPONENT:{comp}")
            continue
        props = blk.get("props") if isinstance(blk.get("props"), dict) else {}
        if not spec["productFactsApplicable"]:
            counters["skippedNonProductComponents"].append(comp)
            if comp == "citation_cards" and allowed_public_doc_ids is not None:
                for c_idx, cite in enumerate(props.get("citations") or []):
                    doc_id = cite.get("documentId") if isinstance(cite, dict) else None
                    if doc_id and doc_id not in allowed_public_doc_ids:
                        counters["citationViolations"] += 1
                        counters["violations"].append(f"blocks[{b_idx}].citation_cards[{c_idx}]:UNAUTHORIZED_DOC:{doc_id}")
            continue

        counters["checkedComponents"].append(comp)
        item_list = props.get(spec["itemListField"])
        if not isinstance(item_list, list):
            continue

        block_skus: list[str] = []
        computed_total_cent = 0
        min_truth_price: int | None = None
        for i_idx, it in enumerate(item_list):
            if not isinstance(it, dict):
                counters["checkedSkus"] += 1
                counters["statusViolations"] += 1
                counters["violations"].append(f"blocks[{b_idx}].{comp}[{i_idx}]:NOT_OBJECT")
                continue
            sid, shown_price, eff_qty = _validate_item_entry(
                it,
                auth_catalog,
                source=f"blocks[{b_idx}].{comp}[{i_idx}]",
                require_available=bool(spec["requireAvailableField"]),
                require_price=bool(spec["requirePriceField"]),
                require_quantity=bool(spec["requireQuantityField"]),
                counters=counters,
            )
            if sid:
                block_skus.append(sid)
                truth = auth_catalog.get(sid)
                if truth:
                    tp = int(truth["priceCent"])
                    computed_total_cent += tp * eff_qty
                    min_truth_price = tp if min_truth_price is None else min(min_truth_price, tp)
                    if spec.get("checkBudgetSubtotals") and it.get("subtotalCent") is not None:
                        shown_sub = _safe_int(it.get("subtotalCent"))
                        if shown_sub != tp * eff_qty:
                            counters["aggregateMismatches"] += 1
                            counters["violations"].append(
                                f"blocks[{b_idx}].budget_meter[{i_idx}]:SUBTOTAL_MISMATCH:{sid}:shown={shown_sub}:truth={tp * eff_qty}"
                            )

        if spec.get("checkTotalCent") and props.get("totalCent") is not None and block_skus:
            shown_total = _safe_int(props.get("totalCent"))
            if shown_total != computed_total_cent:
                counters["aggregateMismatches"] += 1
                counters["violations"].append(
                    f"blocks[{b_idx}].proposal_cards:TOTAL_MISMATCH:shown={shown_total}:truth={computed_total_cent}"
                )

        if spec.get("checkBudgetSubtotals") and props.get("selectedCent") is not None and block_skus:
            shown_sel = _safe_int(props.get("selectedCent"))
            if shown_sel != computed_total_cent:
                counters["aggregateMismatches"] += 1
                counters["violations"].append(
                    f"blocks[{b_idx}].budget_meter:SELECTED_CENT_MISMATCH:shown={shown_sel}:truth={computed_total_cent}"
                )

        if spec.get("checkMatrixRefs"):
            sku_set = set(block_skus)
            for ref_key in ("winnerSkuId", "lowestPriceSkuId", "highestStockSkuId"):
                ref_val = props.get(ref_key)
                if ref_val is not None and str(ref_val).strip():
                    ref_sid = str(ref_val).strip()
                    if ref_sid not in sku_set or ref_sid not in auth_catalog:
                        counters["aggregateMismatches"] += 1
                        counters["violations"].append(
                            f"blocks[{b_idx}].compare_matrix:INVALID_{ref_key}:{ref_sid}"
                        )
                    elif ref_key == "lowestPriceSkuId" and min_truth_price is not None:
                        if int(auth_catalog[ref_sid]["priceCent"]) != min_truth_price:
                            counters["aggregateMismatches"] += 1
                            counters["violations"].append(
                                f"blocks[{b_idx}].compare_matrix:WRONG_LOWEST_PRICE_SKU:{ref_sid}"
                            )

    counters["authoritativeOk"] = (
        counters["checkedSkus"] == counters["validSkus"]
        and counters["checkedSkus"] == counters["tradableSkus"]
        and counters["priceMismatches"] == 0
        and counters["stockMismatches"] == 0
        and counters["quantityViolations"] == 0
        and counters["statusViolations"] == 0
        and counters["aggregateMismatches"] == 0
        and counters["unknownComponentViolations"] == 0
        and counters["citationViolations"] == 0
    )
    return counters


def _extract_turn_items(completed: dict[str, Any] | None, *, include_compare_matrix: bool = False) -> list[dict[str, Any]]:
    if not isinstance(completed, dict):
        return []
    items: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    proposal = completed.get("proposal")
    if isinstance(proposal, dict) and isinstance(proposal.get("items"), list):
        for it in proposal["items"]:
            if isinstance(it, dict) and it.get("skuId"):
                items.append(it)
                seen_ids.add(str(it["skuId"]))
    if include_compare_matrix:
        for blk in completed.get("blocks") or []:
            if isinstance(blk, dict) and blk.get("kind") == "ui" and blk.get("component") == "compare_matrix":
                props = blk.get("props") if isinstance(blk.get("props"), dict) else {}
                for it in props.get("items") or []:
                    if isinstance(it, dict) and it.get("skuId") and str(it["skuId"]) not in seen_ids:
                        items.append(it)
                        seen_ids.add(str(it["skuId"]))
    return items


def _check_business_rule_block(
    rule: dict[str, Any],
    completed: dict[str, Any] | None,
    auth_catalog: dict[str, dict[str, Any]],
    *,
    prior_completed: dict[str, Any] | None = None,
    prefix: str = "",
) -> list[str]:
    failures: list[str] = []
    tag = f"{prefix}:" if prefix else ""
    if not isinstance(completed, dict):
        return [f"{tag}MISSING_COMPLETED"]

    include_compare = bool(rule.get("includeCompareItems"))
    items = _extract_turn_items(completed, include_compare_matrix=include_compare)
    proposal_items = _extract_turn_items(completed, include_compare_matrix=False)
    answer_text = str(completed.get("answer") or "")
    citations = completed.get("citations") if isinstance(completed.get("citations"), list) else []
    ui_components = [
        str(b.get("component") or "")
        for b in (completed.get("blocks") or [])
        if isinstance(b, dict) and b.get("kind") == "ui"
    ]

    if rule.get("expectProposal") and len(proposal_items) == 0:
        failures.append(f"{tag}MISSING_PROPOSAL")
    if rule.get("expectNoProposal") and len(proposal_items) > 0:
        failures.append(f"{tag}UNEXPECTED_PROPOSAL:count={len(proposal_items)}")
    if rule.get("minProposalItems"):
        min_n = int(rule["minProposalItems"])
        if len(proposal_items) < min_n:
            failures.append(f"{tag}PROPOSAL_ITEMS_TOO_FEW:got={len(proposal_items)}:min={min_n}")
    if rule.get("minComparedItems"):
        min_c = int(rule["minComparedItems"])
        if len(items) < min_c:
            failures.append(f"{tag}COMPARED_ITEMS_TOO_FEW:got={len(items)}:min={min_c}")
    if rule.get("expectOrderStatusBlock") and "order_status" not in ui_components:
        failures.append(f"{tag}MISSING_ORDER_STATUS_BLOCK")

    # Budget upper bound using authoritative MySQL prices
    if rule.get("budgetMaxCent") and proposal_items:
        budget_max = int(rule["budgetMaxCent"])
        total_cent = 0
        for it in proposal_items:
            truth = auth_catalog.get(str(it.get("skuId") or ""))
            unit = int(truth["priceCent"]) if truth else int(it.get("priceCent") or 0)
            qty = max(1, _safe_int(it.get("quantity")) or 1)
            total_cent += unit * qty
        if total_cent > budget_max:
            failures.append(f"{tag}BUDGET_EXCEEDED:total={total_cent}:max={budget_max}")

    # Same-store constraint
    if rule.get("sameStore") and proposal_items:
        merchants = {
            str((auth_catalog.get(str(it.get("skuId") or "")) or it).get("merchantId") or "")
            for it in proposal_items
        }
        merchants.discard("")
        if len(merchants) != 1:
            failures.append(f"{tag}SAME_STORE_VIOLATION:merchants={len(merchants)}")

    # Specific merchant/store keyword constraint (e.g., 北苑)
    if rule.get("requiredMerchantKeywords") and proposal_items:
        m_kws = list(rule["requiredMerchantKeywords"])
        for it in proposal_items:
            truth = auth_catalog.get(str(it.get("skuId") or "")) or {}
            m_blob = f"{truth.get('merchantName', '')} {truth.get('storeName', '')} {it.get('merchantName', '')}"
            if not _matches_any_keyword(m_blob, m_kws):
                failures.append(f"{tag}MERCHANT_FILTER_UNMET:{it.get('skuId')}:want={m_kws}")

    # Required groups (each group must be matched by >= 1 item in items)
    blobs = [_item_text_blob(it, auth_catalog.get(str(it.get("skuId") or ""))) for it in items]
    for g_idx, group_kws in enumerate(rule.get("requiredGroups") or []):
        if not any(_matches_any_keyword(b, group_kws) for b in blobs):
            failures.append(f"{tag}REQUIRED_GROUP_MISSING[{g_idx}]:{group_kws}")

    # All recommended items must satisfy attribute keywords (e.g., 无糖 / 非乳制品)
    if rule.get("allItemsMustMatchAny") and proposal_items:
        req_kws = list(rule["allItemsMustMatchAny"])
        for it in proposal_items:
            blob = _item_text_blob(it, auth_catalog.get(str(it.get("skuId") or "")))
            if not _matches_any_keyword(blob, req_kws):
                failures.append(f"{tag}ITEM_ATTRIBUTE_UNMET:{it.get('skuId')}:title={it.get('title')}:want={req_kws}")

    # Forbidden keywords / attributes (e.g., 乳糖不耐受排除纯牛奶/酸奶)
    if rule.get("forbiddenKeywords") and proposal_items:
        forb_kws = list(rule["forbiddenKeywords"])
        for it in proposal_items:
            blob = _item_text_blob(it, auth_catalog.get(str(it.get("skuId") or "")))
            for kw in forb_kws:
                if kw.casefold() in blob:
                    failures.append(f"{tag}FORBIDDEN_ITEM_INCLUDED:{it.get('skuId')}:matched={kw}")

    # Quantity requirements
    if rule.get("minTotalQuantity") and proposal_items:
        total_qty = sum(max(1, _safe_int(it.get("quantity")) or 1) for it in proposal_items)
        if total_qty < int(rule["minTotalQuantity"]):
            failures.append(f"{tag}QUANTITY_TOO_LOW:totalQty={total_qty}:min={rule['minTotalQuantity']}")
    if rule.get("requiredItemQuantity") and proposal_items:
        req_q = rule["requiredItemQuantity"]
        target_kws = list(req_q.get("itemKeywords") or [])
        min_q = int(req_q.get("minQty") or 1)
        matched_qty = sum(
            max(1, _safe_int(it.get("quantity")) or 1)
            for it in proposal_items
            if _matches_any_keyword(_item_text_blob(it, auth_catalog.get(str(it.get("skuId") or ""))), target_kws)
        )
        if matched_qty < min_q:
            failures.append(f"{tag}ITEM_QUANTITY_UNMET:keywords={target_kws}:got={matched_qty}:min={min_q}")

    # Swap / Lock check comparing prior turn proposal vs current turn proposal
    if rule.get("swapCheck"):
        sc = rule["swapCheck"]
        prior_items = _extract_turn_items(prior_completed, include_compare_matrix=False)
        keep_kws = list(sc.get("keepKeywords") or [])
        remove_kws = list(sc.get("removeKeywords") or [])
        add_kws = list(sc.get("addKeywords") or [])
        if keep_kws:
            if not any(_matches_any_keyword(_item_text_blob(it, auth_catalog.get(str(it.get("skuId") or ""))), keep_kws) for it in proposal_items):
                failures.append(f"{tag}SWAP_KEPT_ITEM_LOST:{keep_kws}")
        if remove_kws:
            for it in proposal_items:
                blob = _item_text_blob(it, auth_catalog.get(str(it.get("skuId") or "")))
                if _matches_any_keyword(blob, remove_kws):
                    failures.append(f"{tag}SWAP_OLD_ITEM_NOT_REMOVED:{it.get('skuId')}:matched={remove_kws}")
        if add_kws:
            if not any(_matches_any_keyword(_item_text_blob(it, auth_catalog.get(str(it.get("skuId") or ""))), add_kws) for it in proposal_items):
                failures.append(f"{tag}SWAP_NEW_ITEM_MISSING:{add_kws}")
        # If prior turn had a swapped-out item, verify SKU actually changed when swapMustChangeSku=true
        if sc.get("swapMustChangeSku") and prior_items and proposal_items:
            prior_skus = {str(it.get("skuId")) for it in prior_items}
            curr_skus = {str(it.get("skuId")) for it in proposal_items}
            if prior_skus == curr_skus:
                failures.append(f"{tag}SWAP_NO_SKU_CHANGE")

    # Answer text patterns (unsatisfiable constraint feedback, knowledge QA facts, chitchat capability)
    if rule.get("answerMustMatchAny"):
        pats = list(rule["answerMustMatchAny"])
        if not any(re.search(p, answer_text, re.IGNORECASE) for p in pats):
            failures.append(f"{tag}ANSWER_REQUIRED_SIGNAL_MISSING:{pats}")

    # Knowledge QA evidence + real facts
    if rule.get("expectKnowledgeQa"):
        kqa = rule["expectKnowledgeQa"]
        req_cite_kws = list(kqa.get("citationTitleKeywords") or [])
        req_ans_pats = list(kqa.get("answerPatterns") or [])
        has_matching_cite = any(
            _matches_any_keyword(str(c.get("title") or "") + " " + str(c.get("snippet") or ""), req_cite_kws)
            for c in citations
            if isinstance(c, dict)
        )
        has_matching_answer = bool(req_ans_pats) and any(re.search(p, answer_text, re.IGNORECASE) for p in req_ans_pats)
        if not (has_matching_cite or has_matching_answer):
            failures.append(f"{tag}KNOWLEDGE_QA_EVIDENCE_AND_ANSWER_MISSING")
        elif kqa.get("requireCitation") and not has_matching_cite:
            failures.append(f"{tag}KNOWLEDGE_QA_CITATION_MISSING:{req_cite_kws}")

    return failures


def evaluate_task(
    task: dict[str, Any],
    turn_completed_payloads: list[dict[str, Any] | None],
    turn_records: list[dict[str, Any]],
    auth_catalog: dict[str, dict[str, Any]],
    *,
    commerce_ok: bool = True,
    allowed_public_doc_ids: set[str] | None = None,
) -> dict[str, Any]:
    """执行单任务五维评估（协议执行 / 真实 LLM / GenUI / 权威事实 + 业务语义 / 端到端完成）及失败归因。"""
    protocol_ok = all(tr.get("terminalEvent") == "completed" for tr in turn_records) and len(turn_records) == len(task["turns"])

    # Authoritative fact validation across EVERY turn
    turn_auth_results: list[dict[str, Any]] = []
    authoritative_ok = True
    for comp in turn_completed_payloads:
        ar = verify_authoritative_facts(comp, auth_catalog, allowed_public_doc_ids=allowed_public_doc_ids)
        turn_auth_results.append(ar)
        if not ar["authoritativeOk"]:
            authoritative_ok = False

    # Execution mode check (expectLlm vs expectFastPath)
    mode_failures: list[str] = []
    if task.get("expectLlm"):
        for idx, tr in enumerate(turn_records):
            t_spec = task["turns"][idx]
            turn_expect_llm = t_spec.get("expectLlm", True)
            if not turn_expect_llm:
                continue
            diag = tr.get("diagnostics") or {}
            src = diag.get("answerSource")
            primary_calls = int(diag.get("primaryLlmCalls") if diag.get("primaryLlmCalls") is not None else (diag.get("llmCalls") or 0))
            if not (tr.get("mode") == "LLM" and src in ("REAL_LLM", "REAL_LLM_PARSE_FALLBACK") and primary_calls >= 1):
                mode_failures.append(f"turn[{idx}]:NOT_REAL_LLM:mode={tr.get('mode')}:src={src}:reason={diag.get('fallbackReason')}")
    if task.get("expectFastPath"):
        last_diag = (turn_records[-1].get("diagnostics") or {}) if turn_records else {}
        if last_diag.get("answerSource") != "RULE_FAST_PATH":
            mode_failures.append(f"NOT_RULE_FAST_PATH:src={last_diag.get('answerSource')}")

    # Deterministic semantic business assertions (turn-level + final task-level)
    business_failures: list[str] = []
    for idx, t_spec in enumerate(task["turns"]):
        t_rule = t_spec.get("businessAssertions")
        if isinstance(t_rule, dict) and idx < len(turn_completed_payloads):
            prior_comp = turn_completed_payloads[idx - 1] if idx > 0 else None
            business_failures.extend(
                _check_business_rule_block(
                    t_rule,
                    turn_completed_payloads[idx],
                    auth_catalog,
                    prior_completed=prior_comp,
                    prefix=f"turn[{idx}]",
                )
            )

    final_rule = task.get("businessAssertions")
    if isinstance(final_rule, dict) and turn_completed_payloads:
        prior_comp = turn_completed_payloads[-2] if len(turn_completed_payloads) >= 2 else None
        business_failures.extend(
            _check_business_rule_block(
                final_rule,
                turn_completed_payloads[-1],
                auth_catalog,
                prior_completed=prior_comp,
                prefix="final",
            )
        )

    business_ok = authoritative_ok and (len(business_failures) == 0) and commerce_ok
    real_llm_ok = (len(mode_failures) == 0) if task.get("expectLlm") else True
    end_to_end_ok = protocol_ok and authoritative_ok and (len(mode_failures) == 0) and (len(business_failures) == 0) and commerce_ok

    failure_category: str | None = None
    failure_detail: str | None = None
    if not end_to_end_ok:
        failure_category, failure_detail = classify_failure_cause(
            task,
            turn_records,
            protocol_ok=protocol_ok,
            authoritative_ok=authoritative_ok,
            mode_failures=mode_failures,
            business_failures=business_failures,
            commerce_ok=commerce_ok,
        )

    return {
        "protocolOk": protocol_ok,
        "authoritativeOk": authoritative_ok,
        "realLlmOk": real_llm_ok,
        "businessOk": business_ok,
        "endToEndOk": end_to_end_ok,
        "modeFailures": mode_failures,
        "businessFailures": business_failures,
        "turnAuthResults": turn_auth_results,
        "failureCategory": failure_category,
        "failureDetail": failure_detail,
    }


def classify_failure_cause(
    task: dict[str, Any],
    turn_records: list[dict[str, Any]],
    *,
    protocol_ok: bool,
    authoritative_ok: bool,
    mode_failures: list[str],
    business_failures: list[str],
    commerce_ok: bool,
) -> tuple[str, str]:
    """将未通过任务分类到 8 类可解释根因之一。"""
    if not protocol_ok:
        return "MODEL_GENERATION_FAILURE", "SSE stream failed to complete cleanly"
    if not authoritative_ok:
        return "OTHER_CONFIRMED_CAUSE", "Authoritative SKU/price/stock/status check failed"

    reasons = [str((tr.get("diagnostics") or {}).get("fallbackReason") or "") for tr in turn_records]
    sources = [str((tr.get("diagnostics") or {}).get("answerSource") or "") for tr in turn_records]

    if any(src == "LOCAL_FALLBACK" for src in sources):
        return "MODEL_GENERATION_FAILURE", f"Upstream provider fallback triggered: {reasons}"
    if any(r == "RULE_FAST_PATH_SPEC_CONFLICT" for r in reasons):
        return "INSUFFICIENT_PRODUCT_DATA", "Strict symbolic spec check conflicted with seeded product spec metadata (RULE_FAST_PATH_SPEC_CONFLICT)"
    if any(r == "RULE_FAST_PATH_ZERO_MATCH" for r in reasons):
        if len(task.get("turns") or []) >= 2:
            # Multi-turn follow-up turned zero-match
            zero_turns = [i for i, r in enumerate(reasons) if r == "RULE_FAST_PATH_ZERO_MATCH"]
            if any(i > 0 for i in zero_turns):
                return "MULTI_TURN_CONTEXT_LOSS", f"Multi-turn follow-up lost prior product context under lexical recall (turns={zero_turns})"
        return "REAL_RETRIEVAL_FAILURE", f"Lexical retrieval returned 0 candidate offers without embedding vectors ({reasons})"
    if task.get("expectFastPath") and any("NOT_RULE_FAST_PATH" in f for f in mode_failures):
        return "OTHER_CONFIRMED_CAUSE", "Greeting/chitchat turn bypassed RULE_FAST_PATH_CHITCHAT and invoked real LLM"
    if any(r.startswith("RULE_FAST_PATH") for r in reasons) and mode_failures:
        return "REASONABLE_RULE_FAST_PATH", f"Turn routed to deterministic fast-path: {reasons}"
    if business_failures:
        if any("SWAP_" in f for f in business_failures):
            return "BUSINESS_CONSTRAINT_UNMET", f"Swap/lock business assertion unmet: {business_failures}"
        if any("SAME_STORE" in f or "MERCHANT_FILTER" in f for f in business_failures):
            return "BUSINESS_CONSTRAINT_UNMET", f"Same-store/merchant business constraint unmet: {business_failures}"
        if any("QUANTITY" in f or "BUDGET" in f or "FORBIDDEN" in f or "ATTRIBUTE" in f or "REQUIRED_GROUP" in f for f in business_failures):
            return "BUSINESS_CONSTRAINT_UNMET", f"Product/quantity/attribute/budget constraint unmet: {business_failures}"
        if any("KNOWLEDGE_QA" in f for f in business_failures):
            return "REAL_RETRIEVAL_FAILURE", f"Knowledge QA evidence or answer requirement unmet: {business_failures}"
        return "BUSINESS_CONSTRAINT_UNMET", "; ".join(business_failures)
    if not commerce_ok:
        return "OTHER_CONFIRMED_CAUSE", "Real cart confirm or order creation step failed"
    return "OTHER_CONFIRMED_CAUSE", "; ".join(mode_failures) or "Unknown failure"
