"""Campus Buyer Agent v5 · 最小正交 6-Tool 严格 Schema 定义与参数校验器。

所有工具均为只读查询或只读草稿校验（零交易写权限），与 Java AgentToolContracts 双向对齐。
"""
from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator

ALLOWED_CATEGORY_CODES = frozenset({"food", "drink", "fruit", "snack", "stationery", "daily", "digital", "beverage"})
ALLOWED_ATTRIBUTE_KEYS = frozenset({
    "flavor", "sugarLevel", "caffeine", "dietaryTags", "scenarios",
    "traits", "brand", "color", "size", "rechargeable", "tags",
})
ALLOWED_USER_CONTEXT_SCOPES = frozenset({"orders", "canvas", "prior_proposal"})


def _clean_non_empty_str(value: str, *, max_len: int) -> str:
    cleaned = value.strip()
    if not cleaned:
        raise ValueError("不能为空白字符串")
    if len(cleaned) > max_len:
        raise ValueError(f"长度超过上限 {max_len}")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in cleaned):
        raise ValueError("包含非法控制字符")
    return cleaned


def _validate_attr_map(raw: dict[str, list[str]] | None) -> dict[str, list[str]]:
    if not raw:
        return {}
    if len(raw) > 8:
        raise ValueError("属性过滤条件不能超过 8 项")
    cleaned: dict[str, list[str]] = {}
    for k, vals in raw.items():
        if k not in ALLOWED_ATTRIBUTE_KEYS:
            raise ValueError(f"不支持的属性键: {k}")
        if not isinstance(vals, list) or not vals or len(vals) > 8:
            raise ValueError(f"属性 {k} 取值数量非法")
        cleaned[k] = [_clean_non_empty_str(v, max_len=32) for v in vals]
    return cleaned


class SearchCatalogArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    query: str = Field(..., min_length=1, max_length=200)
    categoryCode: str | None = Field(default=None, max_length=32)
    priceMinCent: int | None = Field(default=None, ge=0, le=10_000_000)
    priceMaxCent: int | None = Field(default=None, ge=1, le=10_000_000)
    attributes: dict[str, list[str]] = Field(default_factory=dict)
    excludedAttributes: dict[str, list[str]] = Field(default_factory=dict)
    excludeSkuIds: list[str] = Field(default_factory=list, max_length=50)
    sort: Literal["relevance", "price_asc", "price_desc"] = "relevance"
    limit: int = Field(default=8, ge=1, le=20)

    @field_validator("query")
    @classmethod
    def _v_query(cls, v: str) -> str:
        return _clean_non_empty_str(v, max_len=200)

    @field_validator("categoryCode")
    @classmethod
    def _v_cat(cls, v: str | None) -> str | None:
        if v is None:
            return None
        low = _clean_non_empty_str(v, max_len=32).lower()
        if low not in ALLOWED_CATEGORY_CODES:
            raise ValueError(f"不支持的品类码: {v}")
        return low

    @field_validator("attributes", "excludedAttributes")
    @classmethod
    def _v_attrs(cls, v: dict[str, list[str]]) -> dict[str, list[str]]:
        return _validate_attr_map(v)

    @field_validator("excludeSkuIds")
    @classmethod
    def _v_excl(cls, v: list[str]) -> list[str]:
        return [_clean_non_empty_str(item, max_len=64) for item in v]


class GetSkuDetailsArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    skuIds: list[str] = Field(..., min_length=1, max_length=10)

    @field_validator("skuIds")
    @classmethod
    def _v_skus(cls, v: list[str]) -> list[str]:
        seen: list[str] = []
        for item in v:
            cleaned = _clean_non_empty_str(item, max_len=64)
            if cleaned not in seen:
                seen.append(cleaned)
        if not seen:
            raise ValueError("skuIds 不能为空")
        return seen


class SearchPolicyArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    query: str = Field(..., min_length=1, max_length=200)
    limit: int = Field(default=4, ge=1, le=6)

    @field_validator("query")
    @classmethod
    def _v_query(cls, v: str) -> str:
        return _clean_non_empty_str(v, max_len=200)


class GetUserContextArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    scopes: list[Literal["orders", "canvas", "prior_proposal"]] = Field(..., min_length=1, max_length=3)

    @field_validator("scopes")
    @classmethod
    def _v_scopes(cls, v: list[str]) -> list[str]:
        dedup: list[str] = []
        for item in v:
            if item not in dedup:
                dedup.append(item)
        return dedup


class CartPlanItemArg(BaseModel):
    model_config = ConfigDict(extra="forbid")

    skuId: str = Field(..., min_length=1, max_length=64)
    quantity: int = Field(default=1, ge=1, le=99)

    @field_validator("skuId")
    @classmethod
    def _v_sku(cls, v: str) -> str:
        return _clean_non_empty_str(v, max_len=64)


class SimulateCartPlanArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    items: list[CartPlanItemArg] = Field(..., min_length=1, max_length=10)
    budgetCent: int | None = Field(default=None, ge=1, le=10_000_000)
    sameStoreOnly: bool = False
    optimize: Literal["none", "fit_budget", "same_store"] = "none"


class DraftItemArg(BaseModel):
    model_config = ConfigDict(extra="forbid")

    skuId: str = Field(..., min_length=1, max_length=64)
    quantity: int = Field(default=1, ge=1, le=99)
    badge: str | None = Field(default=None, max_length=12)
    reason: str = Field(..., min_length=1, max_length=120)

    @field_validator("skuId")
    @classmethod
    def _v_sku(cls, v: str) -> str:
        return _clean_non_empty_str(v, max_len=64)

    @field_validator("badge")
    @classmethod
    def _v_badge(cls, v: str | None) -> str | None:
        return None if v is None else _clean_non_empty_str(v, max_len=12)

    @field_validator("reason")
    @classmethod
    def _v_reason(cls, v: str) -> str:
        return _clean_non_empty_str(v, max_len=120)


class CommitRecommendationDraftArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    planTitle: str = Field(..., min_length=1, max_length=60)
    items: list[DraftItemArg] = Field(..., min_length=1, max_length=10)
    budgetCent: int | None = Field(default=None, ge=1, le=10_000_000)
    compareDims: list[str] = Field(default_factory=list, max_length=6)
    citationDocumentIds: list[str] = Field(default_factory=list, max_length=6)
    renderMode: Literal["native", "intelligent_ui"] = "native"

    @field_validator("planTitle")
    @classmethod
    def _v_title(cls, v: str) -> str:
        return _clean_non_empty_str(v, max_len=60)

    @field_validator("compareDims")
    @classmethod
    def _v_dims(cls, v: list[str]) -> list[str]:
        return [_clean_non_empty_str(item, max_len=24) for item in v]

    @field_validator("citationDocumentIds")
    @classmethod
    def _v_cites(cls, v: list[str]) -> list[str]:
        return [_clean_non_empty_str(item, max_len=64) for item in v]


TOOL_MODEL_MAP: dict[str, type[BaseModel]] = {
    "search_catalog": SearchCatalogArgs,
    "get_sku_details": GetSkuDetailsArgs,
    "search_policy": SearchPolicyArgs,
    "get_user_context": GetUserContextArgs,
    "simulate_cart_plan": SimulateCartPlanArgs,
    "commit_recommendation_draft": CommitRecommendationDraftArgs,
}


def validate_tool_call_args(tool_name: str, raw_args: Any) -> dict[str, Any]:
    """按白名单强类型 Schema 校验工具参数，拒绝未知工具、额外字段与越界值。"""
    model_cls = TOOL_MODEL_MAP.get(tool_name)
    if model_cls is None:
        raise ValueError(f"未知工具名: {tool_name}")
    if not isinstance(raw_args, dict):
        raise ValueError("工具参数必须为 JSON 对象")
    try:
        parsed = model_cls.model_validate(raw_args)
    except ValidationError as exc:
        raise ValueError(f"工具 {tool_name} 参数校验失败: {exc.errors()[0].get('msg', 'invalid')}") from None
    return parsed.model_dump(exclude_none=True)


OPENAI_TOOL_DEFINITIONS: list[dict[str, Any]] = [
    {
        "type": "function",
        "function": {
            "name": "search_catalog",
            "description": "混合检索校园商城实时在售现货（支持向量+关键词+结构化属性/忌口+价格区间+排除SKU）。可多次或并行调用以分别检索不同品类或放宽条件重搜。",
            "parameters": {
                "type": "object",
                "additionalProperties": False,
                "properties": {
                    "query": {"type": "string", "description": "简短商品或场景检索词"},
                    "categoryCode": {"type": "string", "enum": sorted(ALLOWED_CATEGORY_CODES)},
                    "priceMinCent": {"type": "integer", "minimum": 0, "description": "最低单价（分）"},
                    "priceMaxCent": {"type": "integer", "minimum": 1, "description": "最高单价（分）"},
                    "attributes": {"type": "object", "additionalProperties": {"type": "array", "items": {"type": "string"}}},
                    "excludedAttributes": {"type": "object", "additionalProperties": {"type": "array", "items": {"type": "string"}}},
                    "excludeSkuIds": {"type": "array", "items": {"type": "string"}},
                    "sort": {"type": "string", "enum": ["relevance", "price_asc", "price_desc"]},
                    "limit": {"type": "integer", "minimum": 1, "maximum": 20},
                },
                "required": ["query"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "get_sku_details",
            "description": "按 SKU ID 批量查询 1-10 款商品的实时单价、单位克重折算、实时库存、门店名与完整结构化属性，适合横向比价。",
            "parameters": {
                "type": "object",
                "additionalProperties": False,
                "properties": {
                    "skuIds": {"type": "array", "items": {"type": "string"}, "minItems": 1, "maxItems": 10},
                },
                "required": ["skuIds"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "search_policy",
            "description": "检索当前用户权限范围内的校内门店自提、售后、退货、营业时间、限电等公开规则说明。内部禁止外发资料将自动脱敏为不透明句柄。",
            "parameters": {
                "type": "object",
                "additionalProperties": False,
                "properties": {
                    "query": {"type": "string", "description": "政策或售后规则查询词"},
                    "limit": {"type": "integer", "minimum": 1, "maximum": 6},
                },
                "required": ["query"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "get_user_context",
            "description": "按需读取当前登录用户本人的近期脱敏订单（不含取件码）、前端当前画布勾选状态或上一轮推荐提案快照。",
            "parameters": {
                "type": "object",
                "additionalProperties": False,
                "properties": {
                    "scopes": {
                        "type": "array",
                        "items": {"type": "string", "enum": ["orders", "canvas", "prior_proposal"]},
                        "minItems": 1,
                        "maxItems": 3,
                    },
                },
                "required": ["scopes"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "simulate_cart_plan",
            "description": "使用后端实时价格与库存精确验算指定商品组合的总价、剩余预算、同店自提拆分与库存缺口，绝不心算金额。",
            "parameters": {
                "type": "object",
                "additionalProperties": False,
                "properties": {
                    "items": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": 10,
                        "items": {
                            "type": "object",
                            "additionalProperties": False,
                            "properties": {
                                "skuId": {"type": "string"},
                                "quantity": {"type": "integer", "minimum": 1, "maximum": 99},
                            },
                            "required": ["skuId", "quantity"],
                        },
                    },
                    "budgetCent": {"type": "integer", "minimum": 1},
                    "sameStoreOnly": {"type": "boolean"},
                    "optimize": {"type": "string", "enum": ["none", "fit_budget", "same_store"]},
                },
                "required": ["items"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "commit_recommendation_draft",
            "description": "真相先锁工具（只读草稿，不写购物车）：在向用户输出任何商品推荐正文之前必须调用。后端将实时复验价格、库存与预算并签发不可变有序槽位 [#1..#N]；若返回 REJECTED_WITH_FEEDBACK 需重搜替代品并重新锁定。",
            "parameters": {
                "type": "object",
                "additionalProperties": False,
                "properties": {
                    "planTitle": {"type": "string", "description": "简短方案标题（<=60字）"},
                    "items": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": 10,
                        "items": {
                            "type": "object",
                            "additionalProperties": False,
                            "properties": {
                                "skuId": {"type": "string"},
                                "quantity": {"type": "integer", "minimum": 1, "maximum": 99, "description": "购买件数；仅当用户明确指定多件数量时才填大于1，未指定数量时固定填1"},
                                "badge": {"type": "string", "description": "2-8字亮点徽章"},
                                "reason": {"type": "string", "description": "简洁推荐理由（<=120字，严禁宣称已下单/付款）"},
                            },
                            "required": ["skuId", "quantity", "reason"],
                        },
                    },
                    "budgetCent": {"type": "integer", "minimum": 1},
                    "compareDims": {"type": "array", "items": {"type": "string"}, "maxItems": 6},
                    "citationDocumentIds": {"type": "array", "items": {"type": "string"}, "maxItems": 6},
                    "renderMode": {"type": "string", "enum": ["native", "intelligent_ui"]},
                },
                "required": ["planTitle", "items"],
            },
        },
    },
]
