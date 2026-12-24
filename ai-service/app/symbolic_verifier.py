"""Agent v5 轻量确定性凑单与预算算子（供 simulate_cart_plan 工具按需调用，不覆写模型自主决策）。"""
from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True)
class BundleSuggestion:
    items: list[dict[str, Any]]
    total_price_cent: int
    same_store: bool
    merchant_id: str | None


def offer_category_code(offer: Mapping[str, Any]) -> str:
    raw = offer.get("categoryCode") or (
        (offer.get("attributes") or {}).get("categoryCode") if isinstance(offer.get("attributes"), Mapping) else ""
    )
    return str(raw or "").strip().lower()


def offer_category_key(offer: Mapping[str, Any]) -> str:
    pid = offer.get("productId")
    if isinstance(pid, str) and pid.strip():
        return pid.strip()
    title = str(offer.get("title") or "").strip()
    return title[:4] if title else str(offer.get("skuId") or "")


def solve_budget_bundle(
    candidates: Sequence[Mapping[str, Any]],
    *,
    budget_cent: int | None = None,
    same_store_only: bool = False,
    max_items: int = 4,
) -> BundleSuggestion | None:
    """确定性贪心/同店组合建议算子：在给定实时有货候选中挑选总价不超预算的最优组合。"""
    sellable = [
        dict(c)
        for c in candidates
        if isinstance(c, Mapping)
        and c.get("skuId")
        and int(c.get("priceCent") or 0) > 0
        and int(c.get("available") or 0) > 0
    ]
    if not sellable:
        return None

    pools: list[tuple[str | None, list[dict[str, Any]]]] = []
    if same_store_only:
        by_merchant: dict[str, list[dict[str, Any]]] = {}
        for item in sellable:
            mid = str(item.get("merchantId") or "").strip()
            if mid:
                by_merchant.setdefault(mid, []).append(item)
        pools = sorted(by_merchant.items(), key=lambda kv: (-len(kv[1]), kv[0]))
    else:
        pools = [(None, sellable)]

    best: BundleSuggestion | None = None
    for merchant_id, pool in pools:
        picked: list[dict[str, Any]] = []
        seen_products: set[str] = set()
        total = 0
        for item in sorted(pool, key=lambda x: (int(x["priceCent"]), str(x["skuId"]))):
            if len(picked) >= max(1, min(10, max_items)):
                break
            pk = offer_category_key(item)
            if pk in seen_products:
                continue
            price = int(item["priceCent"])
            if budget_cent is not None and total + price > budget_cent:
                continue
            seen_products.add(pk)
            picked.append({"skuId": str(item["skuId"]), "quantity": 1, "priceCent": price, "merchantId": item.get("merchantId")})
            total += price
        if not picked:
            continue
        merchants = {str(x.get("merchantId") or "") for x in picked if x.get("merchantId")}
        cand = BundleSuggestion(items=picked, total_price_cent=total, same_store=len(merchants) <= 1, merchant_id=merchant_id)
        if best is None or (len(cand.items), cand.total_price_cent) > (len(best.items), best.total_price_cent):
            best = cand
    return best
