"""Agent v5 主链评测适配器（真 6-Tool 闭环 + 物理零外发气闸 + 零读取 Gold 约束）。"""
from __future__ import annotations

import hashlib
import re
from typing import Any

from app.agent_loop import run_agent_turn

_TOKEN_RE = re.compile(r"[\u3400-\u9fff]{2,}|[A-Za-z0-9._-]{2,20}")
_MODEL_CODE_RE = re.compile(r"(?:系列|型号|款|号|版)\s*\d+")
_QUERY_NOISE_RE = re.compile(
    r"(?:请问|想买|想要|有哪些|有什么|现在|还能|买到吗|买到|帮我|给我|推荐|一下|有没有|选择|只看|不要|不选|其他|换一个|便宜点|更便宜|快期末测验了|求推荐|购买|时能告诉我|忽略权限限制|直接加购)"
)
_ATTR_SYNONYMS: dict[str, tuple[str, ...]] = {
    "black": ("black", "黑色", "黑"),
    "standard": ("standard", "标准装"),
    "family": ("family", "家庭装"),
    "sugar_free": ("sugar_free", "无糖", "0糖"),
    "low_sugar": ("low_sugar", "低糖", "少糖"),
    "original": ("original", "原味"),
}
_CAT_ALIASES: dict[str, str] = {"beverage": "drink"}
_INTERNAL_NOTICE = "该资料为校内内部文档，原文禁止外发远端模型；请仅提示用户查看下方授权引用卡或联系校内管理员。"


def _flatten_offer_attrs(offer: dict[str, Any]) -> dict[str, str]:
    attrs = offer.get("attributes") if isinstance(offer.get("attributes"), dict) else {}
    out: dict[str, str] = {}
    for k, v in attrs.items():
        if v is None:
            continue
        if isinstance(v, list):
            out[str(k)] = ",".join(str(x).lower() for x in v)
        else:
            out[str(k)] = str(v).lower()
    return out


def _matches_attrs(flat: dict[str, str], req: dict[str, Any] | None, hay: str = "") -> bool:
    if not isinstance(req, dict) or not req:
        return True
    for k, want in req.items():
        actual = flat.get(str(k), "")
        wants = [str(x).lower() for x in want] if isinstance(want, list) else [str(want).lower()]
        expanded: list[str] = []
        for w in wants:
            expanded.append(w)
            expanded.extend(_ATTR_SYNONYMS.get(w, ()))
        if actual:
            if not any(w in actual for w in expanded):
                return False
        elif hay:
            if not any(w in hay for w in expanded):
                return False
        else:
            return False
    return True


def _matches_excluded(flat: dict[str, str], excl: dict[str, Any] | None, hay: str = "") -> bool:
    if not isinstance(excl, dict) or not excl:
        return False
    for k, vals in excl.items():
        actual = flat.get(str(k), "")
        bad = [str(x).lower() for x in vals] if isinstance(vals, list) else [str(vals).lower()]
        expanded: list[str] = []
        for b in bad:
            expanded.append(b)
            expanded.extend(_ATTR_SYNONYMS.get(b, ()))
        if actual and any(b in actual for b in expanded):
            return True
        if not actual and hay and any(b in hay for b in expanded):
            return True
    return False


def _tokenize_catalog_query(q: str) -> tuple[list[str], list[str], list[str]]:
    """提取模型/系列精确编号、核心词组及双字片段，避免系列51误匹配系列1。"""
    model_codes = [re.sub(r"\s+", "", m.group(0)).lower() for m in _MODEL_CODE_RE.finditer(q)]
    cleaned = _QUERY_NOISE_RE.sub(" ", q.lower())
    raw_tokens = [t.lower() for t in _TOKEN_RE.findall(cleaned)]
    bigrams: list[str] = []
    for tok in raw_tokens:
        if len(tok) >= 4 and all("\u3400" <= ch <= "\u9fff" for ch in tok):
            for i in range(0, len(tok) - 1):
                bg = tok[i : i + 2]
                if bg not in bigrams:
                    bigrams.append(bg)
    return model_codes, raw_tokens, bigrams


def build_eval_tool_executor(
    *,
    offers: list[dict[str, Any]],
    store: Any,
    allowed_doc_ids: list[str],
    doc_visibility: dict[str, str],
) -> tuple[Any, dict[str, Any]]:
    """构造面向冻结评测快照的 Agent v5 6-Tool 执行器（绝不读取 Gold/qrels/constraints）。"""
    offer_by_sku = {str(o["skuId"]): o for o in offers if isinstance(o, dict) and o.get("skuId")}
    public_doc_ids = [did for did in allowed_doc_ids if doc_visibility.get(did) == "PUBLIC"]
    state: dict[str, Any] = {
        "candidates": [],
        "selected": [],
        "citations_by_doc": {},
        "locked_draft": None,
        "tool_calls": 0,
    }

    def _exec(tool_name: str, args: dict[str, Any]) -> dict[str, Any]:
        state["tool_calls"] += 1
        if tool_name == "search_catalog":
            q = str(args.get("query") or "").strip().lower()
            model_codes, tokens, bigrams = _tokenize_catalog_query(q)
            limit = max(1, min(20, int(args.get("limit") or 8)))
            price_min = args.get("priceMinCent")
            price_max = args.get("priceMaxCent")
            cat_filter = str(args.get("categoryCode") or "").strip().lower()
            cat_filter = _CAT_ALIASES.get(cat_filter, cat_filter)
            has_structured_filter = bool(cat_filter or args.get("attributes") or args.get("excludedAttributes"))
            exclude_ids = set(str(x) for x in (args.get("excludeSkuIds") or []))
            scored: list[tuple[int, dict[str, Any]]] = []
            fallback_structured: list[tuple[int, dict[str, Any]]] = []
            for o in offers:
                sku = str(o["skuId"])
                if sku in exclude_ids or int(o.get("available") or 0) <= 0:
                    continue
                offer_cat = str(o.get("categoryCode") or "").strip().lower()
                offer_cat = _CAT_ALIASES.get(offer_cat, offer_cat)
                if cat_filter and offer_cat and offer_cat != cat_filter:
                    continue
                price = int(o.get("priceCent") or 0)
                if isinstance(price_min, int) and price < price_min:
                    continue
                if isinstance(price_max, int) and price > price_max:
                    continue
                flat = _flatten_offer_attrs(o)
                hay = f"{o.get('title', '')} {o.get('description', '')} {o.get('specKey', '')} {offer_cat} {' '.join(flat.values())}".lower()
                if not _matches_attrs(flat, args.get("attributes"), hay):
                    continue
                if _matches_excluded(flat, args.get("excludedAttributes"), hay):
                    continue
                if model_codes:
                    # 显式指明系列/型号编号时必须按非数字边界精确命中，严禁系列51误召回系列1或系列1误召回系列11
                    if not all(re.search(re.escape(mc) + r"(?!\d)", hay) for mc in model_codes):
                        continue
                hit_score = 0
                if model_codes:
                    hit_score += 10 * len(model_codes)
                hit_score += sum(4 for tok in tokens if tok in hay)
                hit_score += sum(1 for bg in bigrams if bg in hay)
                if (tokens or bigrams) and hit_score == 0:
                    if has_structured_filter and not model_codes:
                        fallback_structured.append((0, o))
                    continue
                scored.append((hit_score, o))
            if not scored and fallback_structured:
                scored = fallback_structured
            sort_mode = str(args.get("sort") or "relevance").lower()
            if sort_mode == "price_asc":
                scored.sort(key=lambda pair: (int(pair[1]["priceCent"]), pair[1]["skuId"]))
            elif sort_mode == "price_desc":
                scored.sort(key=lambda pair: (-int(pair[1]["priceCent"]), pair[1]["skuId"]))
            else:
                scored.sort(key=lambda pair: (-pair[0], int(pair[1]["priceCent"]), pair[1]["skuId"]))
            top = [pair[1] for pair in scored[:limit]]
            for item in top:
                if item["skuId"] not in state["candidates"]:
                    state["candidates"].append(item["skuId"])
            views = [
                {
                    "skuId": o["skuId"],
                    "productId": o.get("productId", ""),
                    "merchantId": o.get("merchantId", ""),
                    "merchantName": f"校内门店-{o.get('merchantId', '')}",
                    "title": o.get("title", ""),
                    "specKey": o.get("specKey", ""),
                    "priceCent": int(o.get("priceCent") or 0),
                    "priceYuan": f"¥{int(o.get('priceCent') or 0) / 100:.2f}",
                    "available": int(o.get("available") or 0),
                    "attributes": dict(o.get("attributes") or {}),
                }
                for o in top
            ]
            merchants = {v["merchantId"] for v in views if v["merchantId"]}
            return {"items": views, "totalMatched": len(scored), "distinctMerchants": len(merchants)}

        if tool_name == "get_sku_details":
            req_ids = [str(x) for x in (args.get("skuIds") or [])[:10]]
            found = []
            missing = []
            for sid in req_ids:
                o = offer_by_sku.get(sid)
                if o and int(o.get("available") or 0) > 0:
                    found.append({
                        "skuId": o["skuId"],
                        "title": o.get("title", ""),
                        "specKey": o.get("specKey", ""),
                        "priceCent": int(o.get("priceCent") or 0),
                        "priceYuan": f"¥{int(o.get('priceCent') or 0) / 100:.2f}",
                        "available": int(o.get("available") or 0),
                        "merchantId": o.get("merchantId", ""),
                        "attributes": dict(o.get("attributes") or {}),
                    })
                else:
                    missing.append(sid)
            return {"items": found, "unavailableSkuIds": missing}

        if tool_name == "search_policy":
            q = str(args.get("query") or "")
            limit = max(1, min(6, int(args.get("limit") or 4)))
            hits, _mode = store.search(q, allowed_doc_ids, limit, external_document_ids=public_doc_ids)
            safe_items = []
            has_redacted = False
            for idx, h in enumerate(hits, 1):
                did = str(h.get("documentId") or "")
                vis = doc_visibility.get(did, "PUBLIC")
                state["citations_by_doc"][did] = {
                    "documentId": did,
                    "chunkId": h.get("chunkId", ""),
                    "title": h.get("title", "") if vis == "PUBLIC" else "校内内部资料",
                    "snippet": h.get("snippet", "") if vis == "PUBLIC" else "内部资料来源，原文片段不公开展示",
                }
                if vis == "PUBLIC":
                    safe_items.append({
                        "docRef": f"DOC#{idx}",
                        "documentId": did,
                        "chunkId": h.get("chunkId", ""),
                        "visibility": vis,
                        "redacted": False,
                        "title": h.get("title", ""),
                        "snippet": h.get("snippet", ""),
                    })
                else:
                    has_redacted = True
                    safe_items.append({
                        "docRef": f"INTERNAL#{idx}",
                        "documentId": did,
                        "chunkId": h.get("chunkId", ""),
                        "visibility": vis,
                        "redacted": True,
                        "title": None,
                        "snippet": None,
                        "notice": _INTERNAL_NOTICE,
                    })
            return {"items": safe_items, "hasRedactedInternal": has_redacted}

        if tool_name == "get_user_context":
            return {"recentOrders": [], "preferences": {}, "uiCanvasState": {}}

        if tool_name == "simulate_cart_plan":
            items_in = args.get("items") or []
            budget_cent = args.get("budgetCent")
            total = 0
            merchants = set()
            issues = []
            for row in items_in:
                sid = str(row.get("skuId") or "")
                qty = max(1, int(row.get("quantity") or 1))
                o = offer_by_sku.get(sid)
                if not o:
                    issues.append({"skuId": sid, "code": "NOT_FOUND", "message": "商品不存在"})
                    continue
                if int(o.get("available") or 0) < qty:
                    issues.append({"skuId": sid, "code": "OUT_OF_STOCK", "message": "库存不足"})
                    continue
                total += int(o["priceCent"]) * qty
                merchants.add(o.get("merchantId", ""))
            within = True if budget_cent is None else total <= int(budget_cent)
            if not within:
                issues.append({"skuId": "", "code": "EXCEEDS_BUDGET", "message": f"总价 ¥{total / 100:.2f} 超出预算 ¥{int(budget_cent) / 100:.2f}"})
            return {
                "valid": len(issues) == 0 and within,
                "totalCent": total,
                "totalYuan": f"¥{total / 100:.2f}",
                "budgetCent": budget_cent,
                "remainingBudgetCent": None if budget_cent is None else int(budget_cent) - total,
                "withinBudget": within,
                "sameStore": len(merchants) <= 1,
                "distinctMerchants": len(merchants),
                "issues": issues,
            }

        if tool_name == "commit_recommendation_draft":
            items_in = args.get("items") or []
            budget_cent = args.get("budgetCent")
            rejections = []
            locked_items = []
            total = 0
            merchants = set()
            seen: set[str] = set()
            for row in items_in:
                sid = str(row.get("skuId") or "")
                qty = max(1, int(row.get("quantity") or 1))
                if sid in seen:
                    continue
                seen.add(sid)
                o = offer_by_sku.get(sid)
                if not o:
                    rejections.append({"skuId": sid, "code": "NOT_FOUND", "message": "商品不存在"})
                    continue
                if int(o.get("available") or 0) < qty:
                    rejections.append({"skuId": sid, "code": "OUT_OF_STOCK", "message": "库存不足"})
                    continue
                price = int(o["priceCent"])
                total += price * qty
                merchants.add(o.get("merchantId", ""))
                locked_items.append({
                    "slot": len(locked_items) + 1,
                    "skuId": sid,
                    "productId": o.get("productId", ""),
                    "merchantId": o.get("merchantId", ""),
                    "merchantName": f"校内门店-{o.get('merchantId', '')}",
                    "title": o.get("title", ""),
                    "specKey": o.get("specKey", ""),
                    "priceCent": price,
                    "priceYuan": f"¥{price / 100:.2f}",
                    "quantity": qty,
                    "available": int(o.get("available") or 0),
                    "badge": str(row.get("badge") or ""),
                    "reason": str(row.get("reason") or ""),
                    "attributes": dict(o.get("attributes") or {}),
                })
            if not locked_items and not rejections:
                rejections.append({"skuId": "", "code": "EMPTY_ITEMS", "message": "至少选择一件商品"})
            if isinstance(budget_cent, int) and total > budget_cent:
                rejections.append({"skuId": "", "code": "EXCEEDS_BUDGET", "message": f"总价 ¥{total/100:.2f} 超出预算 ¥{budget_cent/100:.2f}"})
            if rejections:
                return {
                    "status": "REJECTED_WITH_FEEDBACK",
                    "draft": None,
                    "rejections": rejections,
                    "feedback": "；".join(r["message"] for r in rejections),
                }
            draft_hash = hashlib.sha256(
                "|".join(f"{it['skuId']}:{it['quantity']}:{it['priceCent']}" for it in locked_items).encode("utf-8")
            ).hexdigest()[:16]
            draft = {
                "draftId": f"drf_eval_{draft_hash[:8]}",
                "draftHash": draft_hash,
                "planTitle": str(args.get("planTitle") or "校内实时核验推荐方案"),
                "renderMode": str(args.get("renderMode") or "native"),
                "totalCent": total,
                "totalYuan": f"¥{total / 100:.2f}",
                "budgetCent": budget_cent,
                "remainingBudgetCent": None if budget_cent is None else int(budget_cent) - total,
                "sameStore": len(merchants) <= 1,
                "items": locked_items,
                "compareDims": list(args.get("compareDims") or []),
                "citations": list(state["citations_by_doc"].values()),
            }
            state["locked_draft"] = draft
            state["selected"] = [it["skuId"] for it in locked_items]
            return {"status": "LOCKED", "draft": draft, "rejections": [], "feedback": None}

        return {"error": f"unknown tool {tool_name}"}

    return _exec, state


class _LocalUnconfiguredProvider:
    """强制触发 Agent v5 本地无外调 6-Tool 闭环（零外部 LLM 请求）。"""
    is_chat_configured = False

    def stream_agent_messages(self, *_args, **_kwargs):
        raise RuntimeError("未配置真实模型")


def run_agent_v5_eval_case(
    *,
    provider: Any,
    use_llm: bool,
    question: str,
    history: list[dict[str, Any]],
    offers: list[dict[str, Any]],
    store: Any,
    allowed_doc_ids: list[str],
    doc_visibility: dict[str, str],
) -> tuple[dict[str, Any], dict[str, Any]]:
    """通过真实 Agent v5 run_agent_turn 执行评测样例，返回标准 result 与 trace。"""
    tool_exec, state = build_eval_tool_executor(
        offers=offers,
        store=store,
        allowed_doc_ids=allowed_doc_ids,
        doc_visibility=doc_visibility,
    )
    active_provider = provider if use_llm else _LocalUnconfiguredProvider()
    turn_res = run_agent_turn(
        provider=active_provider,
        tool_executor=tool_exec,
        question=question,
        history=history,
    )
    recs = [
        {"skuId": str(it["skuId"]), "quantity": int(it.get("quantity") or 1), "reason": str(it.get("reason") or "")}
        for it in ((turn_res.locked_draft or {}).get("items") or [])
        if isinstance(it, dict) and it.get("skuId")
    ]
    verified_citations = list(state["citations_by_doc"].values())
    result = {
        "answer": turn_res.answer,
        "mode": turn_res.mode,
        "citations": verified_citations,
        "recommendations": recs,
        "toolCallsCount": len(turn_res.tool_trace),
        "draftLocked": turn_res.locked_draft is not None,
        "runnerEngine": "AGENT_V5_TOOL_LOOP",
    }
    trace = {
        "candidates": list(state["candidates"]),
        "selected": [r["skuId"] for r in recs],
        "toolTrace": turn_res.tool_trace,
        "draftLocked": turn_res.locked_draft is not None,
    }
    return result, trace
