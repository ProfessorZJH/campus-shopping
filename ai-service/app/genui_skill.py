"""GenUI-X 意图分类、动态组件子集裁剪、Tagged-DSL 范例库与提示词构建技能。"""
from __future__ import annotations

from collections.abc import Mapping, Sequence
import re
from typing import Any

from .genui_protocol import ALLOWED_COMPONENTS

UI_GENERATION_POLICY_VERSION = "1.0.0"

UI_INTENTS: tuple[str, ...] = (
    "recommend",
    "compare",
    "budget_plan",
    "clarify",
    "knowledge",
    "order_inquiry",
    "multi_turn_update",
)

# 全量 35 组件紧凑签名字典，用于动态按意图裁剪并量化相对全量目录的 Token 节省。
COMPONENT_CATALOG: dict[str, str] = {
    "Text": "Text(text,tone?)",
    "Markdown": "Markdown(text)",
    "Heading": "Heading(text,level?)",
    "Row": "Row(gap?,children=[...])",
    "Column": "Column(gap?,children=[...])",
    "Stack": "Stack(gap?,children=[...])",
    "Grid": "Grid(columns?,gap?,children=[...])",
    "Card": "Card(title?,subtitle?,children=[...])",
    "Divider": "Divider()",
    "Caption": "Caption(text,tone?)",
    "Spacer": "Spacer(size?)",
    "ResponsiveBox": "ResponsiveBox(minWidth?,children=[...])",
    "Image": "Image(src,alt?)",
    "MediaText": "MediaText(title,text,src?)",
    "Carousel": "Carousel(children=[...])",
    "DataTable": "DataTable(columns=[...],rows=[...])",
    "Chart": "Chart(kind,title?,series=[...])",
    "Metric": "Metric(label,value,unit?)",
    "Timeline": "Timeline(items=[...])",
    "Slider": "Slider(name,label,min,max,value?)",
    "RadioGroup": "RadioGroup(name,label,options=[...])",
    "CheckboxGroup": "CheckboxGroup(name,label,options=[...])",
    "DynamicForm": "DynamicForm(action,fields=[...])",
    "Calculator": "Calculator(title,items=[...])",
    "EvidenceCitation": "EvidenceCitation(docRef,documentId,chunkId?)",
    "ProductCard": "ProductCard(skuRef,skuId,quantity,reason)",
    "ProductList": "ProductList(title,layout?,children=[...])",
    "ProductComparison": "ProductComparison(skuRefs=[...],title?)",
    "BudgetChart": "BudgetChart(budgetCent,spentCent,remainingCent,proposalRef)",
    "ShoppingPlan": "ShoppingPlan(title,steps=[...])",
    "ShoppingChecklist": "ShoppingChecklist(title,items=[...])",
    "ClarificationForm": "ClarificationForm(prompt,action,fields=[...])",
    "SceneAnalysis": "SceneAnalysis(intent,query,budgetCent?,matchedCount?,citationCount?)",
    "ProposalConfirmation": "ProposalConfirmation(proposalRef,status,notice)",
    "ActionBar": "ActionBar(actions=[...])",
}

_INTENT_CATALOG_MAP: dict[str, tuple[str, ...]] = {
    "recommend": (
        "Column", "Row", "Heading", "Markdown", "SceneAnalysis",
        "ProductList", "ProductCard", "ProposalConfirmation", "ActionBar",
    ),
    "compare": (
        "Column", "Row", "Heading", "Markdown", "SceneAnalysis",
        "ProductComparison", "DataTable", "ProductCard", "ActionBar",
    ),
    "budget_plan": (
        "Column", "Row", "Heading", "Markdown", "SceneAnalysis",
        "BudgetChart", "ShoppingPlan", "ShoppingChecklist", "ProductList", "ProductCard", "ProposalConfirmation", "ActionBar",
    ),
    "clarify": ("Column", "Heading", "Text", "SceneAnalysis", "ClarificationForm", "ActionBar"),
    "knowledge": ("Column", "Heading", "Markdown", "SceneAnalysis", "EvidenceCitation", "Divider", "ActionBar"),
    "order_inquiry": ("Column", "Heading", "Markdown", "Timeline", "Metric", "EvidenceCitation", "ActionBar"),
    "multi_turn_update": (
        "Column", "Markdown", "ProductCard", "BudgetChart", "ShoppingChecklist", "ProposalConfirmation", "ActionBar",
    ),
}

_MULTI_TURN_RE = re.compile(r"(换成|换一个|换款|改成|去掉|删除|移出|再加|加上|调整|只要|不要这|贵了|便宜点|减少|增加)")
_ORDER_INQUIRY_RE = re.compile(r"(订单|物流|快递|发货|退货|退款|售后|配送|取件|自提码|核销|购物车|支付状态|发票|保修)")
_COMPARE_RE = re.compile(r"(对比|比较|区别|差异|哪个好|哪款好|还是|横评|参数对比)")
_BUDGET_PLAN_RE = re.compile(r"(预算|\d+\s*[元块](?:以内|左右|以下)|搭配|套餐|清单|全套|组合|配齐|方案|宿舍|军训|开学|备考)")
_KNOWLEDGE_RE = re.compile(r"(怎么|如何|规则|流程|说明|须知|政策|规定|营业时间|指南|教程|常见问题|条款|地址|几点)")
_VAGUE_CLARIFY_RE = re.compile(r"^(?:买点东西|推荐一下|有什么好东西|随便看看|帮我挑|买什么|想买东西)[。！!？?\s]*$")

ANTI_PATTERNS: tuple[str, ...] = (
    "禁止在 props 中内联 priceCent/price/available/stock/merchantName/imageUrl/commitReady 等权威字段；必须通过 sku=$sku-xxx 引用。",
    "禁止输出 Script/Iframe/Style/HTML 标签、__proto__/constructor/prototype 键、javascript: URL 或未授权动作。",
    "禁止将 confirm_proposal 置为可用或声称已下单/已付款；只能保留预览确认门控。",
)

EXEMPLAR_LIBRARY: tuple[dict[str, Any], ...] = (
    {
        "tag": "recommend",
        "intent": "recommend",
        "dsl": (
            'scene = SceneAnalysis intent="recommend" query="宿舍护眼台灯"\n'
            'card_0 = ProductCard skuRef="sku:sku-01" skuId="sku-01" quantity=1 reason="三档护眼无频闪"\n'
            'list = ProductList title="已校验商品" children=[card_0]\n'
            'root = Column gap="md" children=[scene,list]\n'
            "@root root"
        ),
        "anti_pattern": "勿写成 ProductCard priceCent=4900 stock=10；价格与库存由服务端报价注入。",
    },
    {
        "tag": "compare",
        "intent": "compare",
        "dsl": (
            'scene = SceneAnalysis intent="compare" query="对比两款台灯"\n'
            'cmp = ProductComparison skuRefs=["sku:sku-01","sku:sku-02"] title="规格与性价比对比"\n'
            'act = ActionBar actions=[{"type":"open_product","label":"查看详情"}]\n'
            'root = Column gap="md" children=[scene,cmp,act]\n'
            "@root root"
        ),
        "anti_pattern": "勿使用未注册的 ComparisonTable 或内联双倍价格对比字段。",
    },
    {
        "tag": "budget_plan",
        "intent": "budget_plan",
        "dsl": (
            'scene = SceneAnalysis intent="budget_plan" query="100元宿舍收纳与台灯搭配"\n'
            'budget = BudgetChart budgetCent=10000 spentCent=8900 remainingCent=1100 proposalRef="proposal:surface-main"\n'
            'check = ShoppingChecklist title="搭配采购清单" items=[{"skuRef":"sku:sku-01","quantity":1,"checked":true}]\n'
            'root = Column gap="md" children=[scene,budget,check]'
        ),
        "anti_pattern": "勿跳过 BudgetChart 直接手写总价文本覆盖预算校验。",
    },
    {
        "tag": "clarify",
        "intent": "clarify",
        "dsl": (
            'scene = SceneAnalysis intent="clarify" query="推荐一下"\n'
            'form = ClarificationForm prompt="请补充商品品类或预算区间" action="clarify_submit" '
            'fields=[{"name":"category","label":"品类","type":"text"}]\n'
            'root = Column gap="md" children=[scene,form]'
        ),
        "anti_pattern": "无明确商品或需求时勿编造不存在的 skuId。",
    },
    {
        "tag": "knowledge",
        "intent": "knowledge",
        "dsl": (
            'scene = SceneAnalysis intent="knowledge" query="校园自提点营业时间"\n'
            'ans = Markdown text="根据门店公开说明，工作日 08:00-22:00 支持自提。"\n'
            'cit_0 = EvidenceCitation docRef="citation:doc-01" documentId="doc-01"\n'
            'root = Column gap="md" children=[scene,ans,cit_0]'
        ),
        "anti_pattern": "未获得外发授权的内部文档标题禁止写入 Markdown 文本。",
    },
    {
        "tag": "order_inquiry",
        "intent": "order_inquiry",
        "dsl": (
            'tl = Timeline items=[{"title":"查看订单与物流","status":"active"}]\n'
            'act = ActionBar actions=[{"type":"open_orders","label":"前往我的订单"},{"type":"open_cart","label":"查看购物车"}]\n'
            'root = Column gap="md" children=[tl,act]'
        ),
        "anti_pattern": "禁止输出 execute_payment/cancel_order 等未授权动作或伪造取件码。",
    },
    {
        "tag": "multi_turn_update",
        "intent": "multi_turn_update",
        "dsl": (
            "@remove product_card_1\n"
            'card_2 = ProductCard skuRef="sku:sku-03" skuId="sku-03" quantity=1 reason="更符合新预算"\n'
            "@patch product_list children=[card_0,card_2]"
        ),
        "anti_pattern": "局部调整优先用 @patch/@remove 增量更新，避免整树冗余重写。",
    },
    {
        "tag": "anti_patterns",
        "intent": "anti_pattern",
        "dsl": 'safe = Text text="仅展示服务端核验后的商品与规则说明"',
        "anti_pattern": " ".join(ANTI_PATTERNS),
    },
)


def classify_ui_intent(
    question: str,
    offers: Sequence[Mapping[str, Any]] | None,
    citations: Sequence[Mapping[str, Any]] | None,
) -> str:
    """根据用户问题、候选报价与检索引用判别 GenUI-X 界面意图。"""
    q = (question or "").strip()
    has_offers = bool(offers)
    has_citations = bool(citations)

    if _MULTI_TURN_RE.search(q):
        return "multi_turn_update"
    if _ORDER_INQUIRY_RE.search(q):
        return "order_inquiry"
    if _COMPARE_RE.search(q) and (len(offers or ()) >= 2 or "对比" in q or "比较" in q):
        return "compare"
    if _BUDGET_PLAN_RE.search(q):
        return "budget_plan"
    if (has_citations and not has_offers) or (_KNOWLEDGE_RE.search(q) and not has_offers):
        return "knowledge"
    if (not has_offers and not has_citations) or _VAGUE_CLARIFY_RE.match(q):
        return "clarify"
    return "recommend"


def select_catalog_for_intent(intent: str) -> list[str]:
    """按意图返回最小必要组件白名单子集，显著压缩系统提示词 Token。"""
    selected = _INTENT_CATALOG_MAP.get(intent) or _INTENT_CATALOG_MAP["recommend"]
    return [comp for comp in selected if comp in ALLOWED_COMPONENTS]


def render_catalog(components: Sequence[str]) -> str:
    """将给定组件列表渲染为紧凑提示词目录。"""
    return "; ".join(COMPONENT_CATALOG[c] for c in components if c in COMPONENT_CATALOG)


def render_full_catalog() -> str:
    """渲染全量组件目录，用于基准对比 Token 压缩率。"""
    return "; ".join(COMPONENT_CATALOG[c] for c in sorted(ALLOWED_COMPONENTS) if c in COMPONENT_CATALOG)


def build_genui_prompt(
    intent: str,
    offers: Sequence[Mapping[str, Any]] | None,
    citations: Sequence[Mapping[str, Any]] | None,
    existing_surface: Mapping[str, Any] | None = None,
) -> str:
    """构建带版本声明、裁剪组件集、安全反模式与紧凑范例的 GenUI 提示词。"""
    resolved_intent = intent if intent in _INTENT_CATALOG_MAP else "recommend"
    subset = select_catalog_for_intent(resolved_intent)
    catalog_line = render_catalog(subset)

    sku_refs = ", ".join(
        f"$sku:{o.get('skuId')}({o.get('title', '')}/{o.get('specKey', '')})"
        for o in list(offers or ())[:8]
        if isinstance(o, Mapping) and o.get("skuId")
    )
    doc_refs = ", ".join(
        f"citation:{c.get('documentId')}({c.get('title', '')})"
        for c in list(citations or ())[:4]
        if isinstance(c, Mapping) and c.get("documentId")
    )

    matched_exemplar = next((e for e in EXEMPLAR_LIBRARY if e["intent"] == resolved_intent), EXEMPLAR_LIBRARY[0])
    sections = [
        f"[GenUI-Policy v{UI_GENERATION_POLICY_VERSION}] intent={resolved_intent}",
        f"AllowedComponents({len(subset)}/{len(ALLOWED_COMPONENTS)}): {catalog_line}",
        f"SKU Refs: {sku_refs or 'none'}",
        f"Doc Refs: {doc_refs or 'none'}",
    ]
    if existing_surface:
        node_ids = [str(nid) for nid in list((existing_surface.get("nodes") or {}).keys())[:16]]
        sections.append(
            f"ExistingSurface(root={existing_surface.get('rootId') or 'root'}): nodes=[{','.join(node_ids)}]"
        )
    sections.append(f"Example({matched_exemplar['tag']}):\n{matched_exemplar['dsl']}")
    sections.append("AntiPatterns: " + " | ".join(ANTI_PATTERNS))
    return "\n".join(sections)
