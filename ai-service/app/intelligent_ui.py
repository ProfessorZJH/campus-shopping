"""Single-engine OpenUI Lang (`openui-lang-v1`) prompt contract, streaming splitter,
and authoritative LockedDraftSnapshot projection for Campus Shopping Intelligent UI.

Core invariants:
- Single active engine: `@openuidev/intelligent-ui-library@0.0.7` + Campus authoritative commerce primitives
  (`CampusBudgetSummary`, `CampusProductRow`, `CampusBudgetSlider`), zero `:4192` HTTP compiler or QuickJS runtime.
- Top-down hoisting (`root = Col([...])` first) with reactive `$budget` / `$q1..$qN` bindings and `@functions`.
- All prices, unit prices (`unitPriceLabel`), structured `sugarLevel`/`caffeine` attributes, stock, and image URLs
  come strictly from Java/MySQL precomputed `LockedDraftSnapshot` (zero regex guessing from product titles).
"""
from __future__ import annotations

import json
import os
import re
from typing import Any

_UNIT_PRICE_NUM_RE = re.compile(r"(\d+(?:\.\d+)?)")
_OPENUI_ROOT_RE = re.compile(r"(?m)^\s*root\s*=\s*(?:Col|Card|Stack)\s*\(")

_SUGAR_LEVEL_MAP: dict[str, tuple[str, int]] = {
    "sugar_free": ("无糖", 0),
    "low_sugar": ("低糖", 25),
    "regular": ("常规", 50),
}

_CAFFEINE_LEVEL_MAP: dict[str, tuple[str, int]] = {
    "none": ("无咖啡因", 0),
    "low": ("低咖啡因", 25),
    "high": ("高咖啡因", 85),
}


def is_intelligent_ui_enabled() -> bool:
    raw = os.getenv("INTELLIGENT_UI_ENABLED", "true").strip().lower()
    return raw not in ("0", "false", "no", "off")


def is_openui_lang_enabled() -> bool:
    """OpenUI Lang is the sole active Intelligent UI engine whenever Intelligent UI is enabled."""
    return is_intelligent_ui_enabled()


def has_valid_openui_root(code: str) -> bool:
    return bool(code and _OPENUI_ROOT_RE.search(code))


def compiler_service_key(explicit: str | None = None, *, fallback: str | None = None) -> str:
    """Deprecated compatibility stub kept only for external callers; OpenUI Lang needs no compiler service."""
    if explicit and explicit.strip():
        return explicit.strip()
    return (fallback or "").strip()


def select_layout_archetype_guidance(question: str, *, item_count: int = 0) -> dict[str, str]:
    """根据用户意图动态路由至 4 种简洁排版模式，保持克制与高信息密度（gap/padding 单位为 4px 步进）。"""
    q = (question or "").strip()
    if any(k in q for k in ("柱状图", "环形图", "折线图", "象限", "趋势", "占比", "分布", "BarChart", "LineChart", "DonutChart")):
        return {
            "archetype": "chart_focus_canvas",
            "title": "图表主角画布模式",
            "guidance": (
                "顶层使用 `root = Col([...])`（免填 gap 走默认三级排版节奏，或填 `3` 表示 12px），以 `Chart(...)` 为视觉主角，"
                "上方仅放 1 行轻量筛选控件（`SegmentedControl` / `Slider`），严禁堆砌多余 KPI 卡。"
            ),
        }
    if (
        any(k in q for k in ("对比", "比价", "横评", "哪个好", "哪款更划算", "怎么选"))
        and not any(k in q for k in ("预算", "预算滑块", "滑块", "凑单", "搭配"))
    ):
        return {
            "archetype": "side_by_side_editorial",
            "title": "单栏对比卡+横向柱图模式",
            "guidance": (
                "顶层使用 `root = Col([...])` 全宽单栏纵向堆叠："
                "先用 `Grid([...], 2, 220, 3)`（2 列、最小列宽 220px、间距 3×4=12px）展示核心对比短卡，下方独立全宽放 `Chart` 与极细横线 `Table`；"
                "严禁把 `Table` 或 `Chart` 塞进半栏，也严禁杜撰黑盒综合分。"
            ),
        }
    if (
        item_count <= 2
        and not any(k in q for k in ("工作台", "滑块", "滑杆", "凑单", "预算", "人", "清单"))
    ):
        return {
            "archetype": "inline_prose_calc",
            "title": "紧凑单卡轻量交互模式",
            "guidance": (
                "无需多余外层容器，顶层使用 `root = Col([mainCard])` + 紧凑单 `Card([hdr, row1, ...])`，"
                "仅放核心标题与 `CampusProductRow` 件数联动，保持克制与高阅读密度。"
            ),
        }
    return {
        "archetype": "budget_workbench_card",
        "title": "极简预算工作台模式",
        "guidance": (
            "顶层使用 `root = Col([mainCard])` 包裹一张简洁 `Card([...])`，"
            "包含标题、无框 `CampusBudgetSummary`、`CampusBudgetSlider` 与 `CampusProductRow` 联动采购清单。"
        ),
    }


OPENUI_LANG_COMPONENT_SPEC = """## OpenUI Lang 语法铁律（`@openuidev/intelligent-ui-library@0.0.7` + 校园权威组件，严禁 JSX/JSON/命名参数冒号）
1. 每行一条语句：`identifier = Expression` 或响应式状态声明 `$var = initialValue`；
2. **第一行必须是 `root = Col([...])`**（自顶向下声明提升，浏览器从第一行起逐行边出边渲染）；
3. **所有参数严格按位置顺序传参（Positional）**：写 `Card([header, body])` 或 `Card([header, body], "soft")`，严禁写命名参数 `Card(variant: "soft")`；跳过中间可选参数必须填 `null`；
4. **`gap` 与 `padding` 单位是 `4px` 步进（不是 px！）**：`1`=4px，`2`=8px，`3`=12px，`4`=16px；顶层 `Col([...])` 与 `Card([...])` 建议省略 `gap`/`padding` 直接复用内置三级编辑排版节奏（24px / 12px / 8px），严禁传 `12`、`16`（那会变成 48px、64px 巨型空洞）；
5. 所有字符串用双引号 `""`；除 `root` 和 `$var` 外，每个定义的变量必须被父节点引用；
6. **双向响应式绑定**：`$budget = 30`、`$q1 = 1`、`$q2 = 1` 绑定给 `CampusBudgetSlider` 与 `CampusProductRow`，用户拖动滑块或点击步进器时 0ms 重算 `total = @Sum([...])` 并实时同步底部权威加购栏；
7. **严禁使用 `HtmlView` 与 `YouTube`**，严禁堆砌 Emoji，严禁为简单凑单硬塞多余图表卡。

## 可用原子组件签名（严格按位置顺序传参，末尾 `?` 可省略）
### 布局与排版（`gap`/`padding` 为 4px 步数：`1`=4px, `2`=8px, `3`=12px, `4`=16px）
- `Col(children, gap?, align?: "start"|"center"|"end"|"stretch")` — 顶层 `root` 必须为 `Col([...])`（省略 `gap` 自动按文章节奏排版）
- `Row(children, gap?, align?: "start"|"center"|"end"|"stretch", justify?: "start"|"center"|"end"|"between", wrap?: boolean)`
- `Card(children, variant?: "outline"|"soft", gap?, padding?)` — 默认 `Card([...])` 即带精致细边框与标准内边距
- `Box(children?, direction?: "row"|"col", gap?, padding?, background?, radius?: "sm"|"md"|"lg"|"xl"|"full", border?: boolean)`
- `Grid(children, columns?: number, minChildWidth?: number, gap?: number)` — 如双栏自适应 `Grid([c1, c2], 2, 220, 3)`
- `Divider()` / `Spacer()`

### 文本与状态
- `Title(text, size?: "sm"|"md"|"lg"|"xl", color?)`
- `Text(text, size?: "xs"|"sm"|"md"|"lg", color?, weight?: "normal"|"medium"|"semibold")`
- `Caption(text, color?)`
- `Label(text)`
- `Badge(text, color?: "neutral"|"info"|"success"|"warning"|"danger"|"purple"|"pink", icon?)`
- `Markdown(text)`

### 控件与数据展示
- `Button(label, action?, variant?: "solid"|"outline"|"soft"|"ghost", color?: "primary"|"danger"|"success", size?: "sm"|"md"|"lg", icon?, disabled?, block?)` — 轻量胶囊预设按钮统一写 `Button("仅选乌龙茶", Action([@Set($q1, 0), @Set($q2, 1)]), "outline", "primary", "sm")`
- `SegmentedControl($var, options, block?, onChange?, label?)`
- `Slider($var, min, max, step?, label?, unit?, marks?)` — 注意第 2、3 位必填数字 `min`、`max`！
- `Checkbox($var, label, lineThrough?)`
- `Table(columns, rows)`
- `Chart(type: "bar"|"line"|"area"|"pie"|"donut"|"scatter", data, x?, series?, format?: "number"|"percent", stacked?: boolean, height?: number)` — 指定高度 180px 时第 5、6 位填 `null`：`Chart("bar", rows, "name", ["unitYuan"], null, null, 180)`

### 校园导购权威交易原语（锁定 SKU 行与 0ms 加购同步必须使用）
- `CampusBudgetSummary(budgetYuan, totalYuan, people?)` — OpenAI Intelligent UI 极简无框 3 列 KPI + 细进度条 + 超预算红字警示
- `CampusProductRow(skuId, title, subtitle, priceYuan, maxStock, $qN, imageUrl?)` — 绑定 `$qN` 实时同步底部权威加购栏
- `CampusBudgetSlider(label, min, max, step, unit, $budget)`

## OpenAI Intelligent UI 极简编辑审美原则
- **克制留白、单卡优先**：简单凑单或 ≤2 款商品保持紧凑单 `Card`（标题 + `CampusBudgetSummary` + `CampusBudgetSlider` + `CampusProductRow` + 轻量预设 `Button`），**不要强行追加第二张 `Tabs` 或多余图表卡**；
- 仅在用户明确提出横评/比价/图表需求时，按需补充 `Table` 或 `Chart`；
- 零 Emoji 刷屏、零内部英文字段名、零占位空行 `—`。

## 内置纯计算 `@functions`（严禁写 JS 函数）
- 官方内置：`@Sum`, `@Avg`, `@Round`, `@Min`, `@Max`, `@Count`, `@Filter`, `@Each`, `@Sort`, `@Allocate`, `@Format`, `@Percent`, `@Clamp`, `@Default`, `@Join`
- 校园计算助手：`@Mul(a, b)`, `@Sub(a, b)`, `@Div(a, b)`, `@Yuan(n)`, `@Pct(part, total)`, `@Gt(a, b)`, `@Eq(a, b)`, `@If(cond, thenVal, elseVal)`"""


OPENUI_LANG_EXEMPLAR_BUDGET = """已按校内实时报价锁定这套搭配方案，可直接拖动预算滑块或调节件数试算。

:::iui
root = Col([mainCard])
$budget = 30
$q1 = 1
$q2 = 1
sub1 = @Mul(13.9, $q1)
sub2 = @Mul(12.0, $q2)
total = @Sum([sub1, sub2])
over = @Gt(total, $budget)
mainCard = Card([hdr, summary, slider, sep, store1, item1, store2, item2, presets])
hdr = Col([Title("30元夜宵搭配", "md"), Caption(@If(over, "当前超出预算上限，可调减件数或放宽预算", "校内 2 店实时锁价 · 自提免运费"))], 1)
summary = CampusBudgetSummary($budget, total)
slider = CampusBudgetSlider("预算上限", 10, 80, 5, "元", $budget)
sep = Divider()
store1 = Row([Label("北苑4号楼生活自提站"), Caption("小计 " + @Yuan(sub1))], 2, "center", "between")
item1 = CampusProductRow("sku-1", "日式浓汤豚骨叉烧泡面杯面", "双杯组合 · 库存 60", 13.9, 20, $q1, "/media/demo-noodle.png")
store2 = Row([Label("学一食堂东侧自提店"), Caption("小计 " + @Yuan(sub2))], 2, "center", "between")
item2 = CampusProductRow("sku-2", "无糖原叶乌龙茶", "1.5L · ¥0.80/100ml · 无糖 · 库存 49", 12.0, 20, $q2, "/media/demo-tea.png")
presets = Row([Button("预算内均衡", Action([@Set($q1, 1), @Set($q2, 1)]), "outline", "primary", "sm"), Button("仅选乌龙茶", Action([@Set($q1, 0), @Set($q2, 1)]), "outline", "primary", "sm"), Button("主食加倍", Action([@Set($q1, 2), @Set($q2, 1)]), "outline", "primary", "sm")], 2, "center", "start", true)
:::end

这套组合实算合计 **¥25.90**，主食与零糖饮品均衡覆盖，如需囤货或精简可直接在上方微调件数。"""


OPENUI_LANG_EXEMPLAR_COMPARE = """已按校内实时报价与已登记规格属性整理出核心参数对比，方便直接按单价与风味做取舍。

:::iui
root = Col([compareCard, pickCard])
$q1 = 1
$q2 = 1
total = @Sum([@Mul(12.9, $q1), @Mul(12.0, $q2)])
compareCard = Card([cmpHdr, unitChart, cmpTable])
cmpHdr = Col([Title("无糖饮品关键参数对比", "md"), Caption("基于校内现货实时售价与单位成本")], 1)
unitChart = Chart("bar", [{name: "无糖原叶乌龙茶", unitYuan: 0.8}, {name: "12h冰萃美式", unitYuan: 3.91}], "name", ["unitYuan"], null, null, 180)
cmpTable = Table(["商品", "规格", "单价", "折合单价", "糖度", "咖啡因"], [["无糖原叶乌龙茶", "1.5L", "¥12.00", "¥0.80/100ml", "无糖", "低咖啡因"], ["12h冰萃美式", "330ml", "¥12.90", "¥3.91/100ml", "无糖", "高咖啡因"]])
pickCard = Card([pickHdr, presets, row1, row2])
pickHdr = Row([Title("选品与件数调节", "sm"), Badge("合计 " + @Yuan(total), "info")], 2, "center", "between")
presets = Row([Button("性价比选乌龙", Action([@Set($q1, 0), @Set($q2, 1)]), "solid", "primary", "sm"), Button("强提神选美式", Action([@Set($q1, 1), @Set($q2, 0)]), "outline", "primary", "sm"), Button("两款都带", Action([@Set($q1, 1), @Set($q2, 1)]), "outline", "primary", "sm")], 2, "center", "start", true)
row1 = CampusProductRow("sku-1", "12h冰萃美式黑咖啡", "图书馆南门 · 330ml · 库存 42", 12.9, 20, $q1, "/media/coffee-a.png")
row2 = CampusProductRow("sku-2", "无糖原叶乌龙茶", "学一食堂 · 1.5L · ¥0.80/100ml · 库存 49", 12.0, 20, $q2, "/media/tea-b.png")
:::end

两款均为无糖饮品：看重每 100ml 性价比优先选 **无糖原叶乌龙茶（¥0.80/100ml）**，需要集中提神选 **12h冰萃美式**。"""


OPENUI_LANG_EXEMPLAR_GROUP = """已按同行人数与总预算搭好宿舍分摊方案，拖动滑块即可实时重算人均花费。

:::iui
root = Col([groupCard])
$people = 4
$budget = 50
$q1 = 2
$q2 = 1
total = @Sum([@Mul(13.9, $q1), @Mul(12.0, $q2)])
perPerson = @Round(@Div(total, $people), 2)
over = @Gt(total, $budget)
groupCard = Card([gHdr, gSummary, gSliders, sep, gItem1, gItem2])
gHdr = Row([Col([Title("宿舍多人采购分配", "md"), Caption(@If(over, "当前超出预算，可调减件数或放宽上限", "拖动人数与总预算滑块实时算人均"))], 1), Badge("人均 " + @Yuan(perPerson), "info")], 2, "center", "between")
gSummary = CampusBudgetSummary($budget, total, $people)
gSliders = Col([CampusBudgetSlider("同行人数", 1, 8, 1, "人", $people), CampusBudgetSlider("总预算上限", 20, 150, 5, "元", $budget)], 2)
sep = Divider()
gItem1 = CampusProductRow("sku-1", "日式浓汤豚骨叉烧泡面杯面", "北苑4号楼生活自提站 · 双杯组合 · 库存 60", 13.9, 20, $q1, "/media/demo-noodle.png")
gItem2 = CampusProductRow("sku-2", "无糖原叶乌龙茶", "学一食堂东侧自提店 · 1.5L 分享瓶 · 库存 49", 12.0, 20, $q2, "/media/demo-tea.png")
:::end

按 **4 人** 分摊每人约 **¥9.95**，总价落在 50 元预算内，可直接拖动人数或增减件数试算。"""


def _select_openui_exemplar(question: str, *, budget_yuan: float) -> str:
    q = (question or "").strip()
    if any(k in q for k in ("人", "宿舍", "聚会", "看球", "人均", "AA", "社团")):
        return OPENUI_LANG_EXEMPLAR_GROUP
    if any(k in q for k in ("对比", "比价", "横评", "哪个好", "哪款更划算", "咖啡因", "甜度", "象限", "柱状图", "图表")) and budget_yuan <= 0:
        return OPENUI_LANG_EXEMPLAR_COMPARE
    return OPENUI_LANG_EXEMPLAR_BUDGET


def build_openui_lang_single_stream_prompt(
    question: str,
    locked_draft: dict[str, Any],
    authority: dict[str, Any],
) -> str:
    """构建单引擎 OpenUI Lang 流式单流提示词：1 次 LLM 流式完成 `lead_md` + `:::iui ... :::end` + `tail_md`。"""
    items_payload = []
    for idx, it in enumerate(authority.get("items") or [], start=1):
        if not isinstance(it, dict) or not it.get("tradable", True):
            continue
        sku_id = str(it.get("skuId") or "")
        qty_map = authority.get("proposalQuantities") or {}
        default_ids = set(authority.get("defaultSkuIds") or [])
        init_qty = int(qty_map.get(sku_id, 1 if sku_id in default_ids else 0))
        items_payload.append({
            "var": f"$q{idx}",
            "skuId": sku_id,
            "merchantId": it.get("merchantId") or "",
            "title": it.get("title") or "",
            "storeName": it.get("storeName") or "校内门店",
            "specKey": it.get("specKey") or "",
            "priceYuan": round(int(it.get("priceCent") or 0) / 100.0, 2),
            "priceLabel": it.get("priceLabel") or f"¥{int(it.get('priceCent') or 0) / 100.0:.2f}",
            "unitPriceLabel": it.get("unitPriceLabel") or "",
            "unitPriceYuan": round(int(it.get("unitPriceCent") or 0) / 100.0, 2) if it.get("unitPriceCent") else None,
            "sugarLabel": it.get("sugarLabel") or "",
            "sugarScore": it.get("sugarScore") if it.get("sugarScore") is not None else 0,
            "caffeineLabel": it.get("caffeineLabel") or "",
            "caffeineScore": it.get("caffeineScore") if it.get("caffeineScore") is not None else 0,
            "nonSpicy": bool(it.get("nonSpicy")),
            "badge": it.get("badge") or "",
            "reason": it.get("reason") or "",
            "available": int(it.get("available") or 10),
            "initQty": init_qty,
            "imageUrl": it.get("imageUrl") or "",
        })
    budget_cent = int(authority.get("budgetMaxCent") or 0)
    budget_yuan = round(budget_cent / 100.0, 2) if budget_cent > 0 else 0
    total_cent = int(authority.get("totalCent") or 0)
    remain_yuan = round((budget_cent - total_cent) / 100.0, 2) if budget_cent > 0 else 0
    total_yuan = str(locked_draft.get("totalYuan") or f"¥{total_cent / 100:.2f}")
    catalog_json = json.dumps(
        {
            "planTitle": authority.get("planTitle") or "校内现货搭配方案",
            "budgetYuan": budget_yuan,
            "totalYuan": total_yuan,
            "remainingBudgetYuan": remain_yuan,
            "items": items_payload,
        },
        ensure_ascii=False,
        separators=(",", ":"),
    )
    layout_route = select_layout_archetype_guidance(question, item_count=len(items_payload))
    chosen_exemplar = _select_openui_exemplar(question, budget_yuan=budget_yuan)
    return "\n".join(
        [
            "本轮推荐方案已完成校内实时锁价与库存校验。你现在必须在 **单次流式回复** 中输出「1句开场导语 + `:::iui ... :::end`（OpenUI Lang 交互界面）+ 1–2句买手收尾」（不再调用任何工具）：",
            "",
            f"## 本轮推荐布局：{layout_route['title']}（`{layout_route['archetype']}`）",
            f"- {layout_route['guidance']}",
            "",
            "## 强制三段式输出格式（严禁最外层包裹 ```markdown 围栏）",
            "1. **开场导语**：1 句简洁自然的中文，严禁出现英文内部字段名（`skuId`、`priceCent`、`MySQL` 等）与 Emoji 刷屏。",
            "2. **OpenUI Lang 交互块**：单独另起一行顶格输出 `:::iui`，紧接着输出合法 OpenUI Lang 代码（**第一行必须是 `root = Col([...])`**），结束后另起一行顶格输出 `:::end`。",
            "   - 必须使用下方权威快照里真实的 `skuId`、`title`、`storeName`、`priceYuan`、`available`、`initQty`、`imageUrl`（若 `sugarLabel`/`caffeineLabel` 为空则不展示该项，严禁凭空猜测或输出 `—` 占位行）；",
            "   - 每个商品的初始 `$qN` 必须严格等于快照中的 `initQty`，并统一用 `CampusProductRow(...)` 渲染；用 `total = @Sum([...])` 实时汇总金额；",
            "   - 若 `budgetYuan > 0`，定义 `$budget = budgetYuan` 并使用简洁单 `Card` 组合 `CampusBudgetSummary($budget, total)` + `CampusBudgetSlider` + `CampusProductRow`（简单凑单保持克制单卡，不要强行附加第二张 `Tabs` 或图表卡）；",
            "   - 仅在用户明确要求横评对比、柱状图/折线图等可视化时，再补充 `Table` 或 `Chart`；严禁使用 `HtmlView` 或 `YouTube`。",
            "3. **精炼买手收尾**：在 `:::end` 后另起一行，用 1–2 句自然克制的中文点出核心取舍亮点（严禁复读商品清单，也不要输出套话式免责声明，底部操作栏已自带提示）。",
            "",
            OPENUI_LANG_COMPONENT_SPEC,
            "",
            "## 当前已锁定的权威校内商品快照（只读数据源）",
            catalog_json,
            "",
            "## OpenUI Lang 极简编辑风范例（严格对齐位置参数与声明提升）",
            chosen_exemplar,
        ]
    )


def build_single_stream_interleaved_prompt(
    question: str,
    locked_draft: dict[str, Any],
    authority: dict[str, Any],
) -> str:
    """兼容别名：统一路由至 OpenUI Lang 单引擎提示词并保留布局路由说明。"""
    layout_route = select_layout_archetype_guidance(
        question,
        item_count=len(authority.get("items") or []),
    )
    header = (
        f"## 布局说明（`{layout_route['archetype']}`，无需千篇一律套厚白底卡片）\n"
        f"- {layout_route['guidance']}\n\n"
    )
    return header + build_openui_lang_single_stream_prompt(question, locked_draft, authority)


class SingleStreamInterleavedSplitter:
    """Single-stream post-lock splitter using strong line-start `:::iui` / `:::end` delimiters.

    Guarantees:
    - ZERO line-buffering and ZERO false UI triggering on `<`, `>`, or `:` in prose
      (e.g. `价钱<15`, `甜度 < 30`, `A > B`, `比例 1:2` stream immediately token-by-token).
    - Holds back at most a few chars right at line start ONLY while matching a partial prefix of
      `:::iui` or fallback `:::js`.
    - Strips outer `:::iui` and `:::end` delimiter lines so inner OpenUI Lang source streams cleanly
      line-by-line to the browser renderer.
    - Tolerates fallback line-start `:::js` (closing on `:::end` or balanced root uppercase tag depth 0).
    """

    _IUI_OPEN_LINE_RE = re.compile(r"^[ \t]{0,3}:::iui(?=[ \t\r\n]|$)[^\n]*\n")
    _IUI_OPEN_EOF_RE = re.compile(r"^[ \t]{0,3}:::iui(?=[ \t\r]|$)[^\n]*$")
    _IUI_END_LINE_RE = re.compile(r"^[ \t]{0,3}:::end(?=[ \t\r\n]|$)")
    _JS_OPEN_LINE_RE = re.compile(r"^[ \t]{0,3}:::js(?=[ \t\r\n]|$)[^\n]*\n")
    _JS_OPEN_EOF_RE = re.compile(r"^[ \t]{0,3}:::js(?=[ \t\r]|$)[^\n]*$")
    _JS_OPEN_RE = re.compile(r"^\s*:::js\b")
    _JS_CLOSE_RE = re.compile(r"^\s*:::\s*$")
    _OPEN_HEADER_WAIT_NL_RE = re.compile(r"^:::(?:iui|js)(?:[ \t\r][^\n]{0,24})?$")
    _TAG_TOKEN_RE = re.compile(r"<(/?)([A-Z][A-Za-z0-9]*)(?=[\s/>]|$)")

    def __init__(self) -> None:
        self.phase: str = "lead"  # 'lead' | 'ui' | 'tail'
        self._ui_mode: str = "fenced_iui"  # 'fenced_iui' | 'fallback_js'
        self._buf: str = ""
        self._at_line_start: bool = True
        self._in_js: bool = False
        self._jsx_seen: bool = False
        self._jsx_depth: int = 0
        self._in_quote: str | None = None
        self._escaped: bool = False
        self._in_open_tag: bool = False
        self._attr_brace_depth: int = 0
        self._tag_is_closing: bool = False
        self._tag_name: str = ""
        self._tag_just_slash: bool = False
        self._lead_buf: list[str] = []
        self._ui_buf: list[str] = []
        self._tail_buf: list[str] = []

    @classmethod
    def _is_potential_ui_opener_prefix(cls, buf: str) -> bool:
        if not buf or "\n" in buf:
            return False
        stripped = buf.lstrip(" \t")
        indent = len(buf) - len(stripped)
        if indent > 3:
            return False
        if not stripped:
            return True
        if len(stripped) <= 6 and (":::iui".startswith(stripped) or ":::js".startswith(stripped)):
            return True
        if cls._OPEN_HEADER_WAIT_NL_RE.match(stripped):
            return True
        return False

    def _scan_jsx_chunk(self, text: str) -> None:
        i = 0
        n = len(text)
        while i < n:
            ch = text[i]
            if self._in_quote is not None:
                if self._escaped:
                    self._escaped = False
                elif ch == "\\":
                    self._escaped = True
                elif ch == self._in_quote:
                    self._in_quote = None
                i += 1
                continue
            if ch in ('"', "'", "`"):
                self._in_quote = ch
                i += 1
                continue
            if self._in_open_tag:
                if ch == "{":
                    self._attr_brace_depth += 1
                    self._tag_just_slash = False
                    i += 1
                    continue
                if ch == "}" and self._attr_brace_depth > 0:
                    self._attr_brace_depth -= 1
                    self._tag_just_slash = False
                    i += 1
                    continue
                if self._attr_brace_depth > 0:
                    i += 1
                    continue
                if ch == ">" and not self._tag_is_closing:
                    if not self._tag_just_slash:
                        self._jsx_depth += 1
                        self._jsx_seen = True
                    else:
                        self._jsx_seen = True
                    self._in_open_tag = False
                    self._tag_just_slash = False
                    i += 1
                    continue
                if ch == ">" and self._tag_is_closing:
                    if self._jsx_depth > 0:
                        self._jsx_depth -= 1
                    self._in_open_tag = False
                    self._tag_is_closing = False
                    self._tag_just_slash = False
                    i += 1
                    continue
                if not ch.isspace():
                    self._tag_just_slash = ch == "/"
                i += 1
                continue
            if ch == "<":
                m = self._TAG_TOKEN_RE.match(text, i)
                if m:
                    self._in_open_tag = True
                    self._attr_brace_depth = 0
                    self._tag_is_closing = bool(m.group(1))
                    self._tag_name = m.group(2)
                    self._tag_just_slash = False
                    i = m.end()
                    continue
            i += 1

    def _emit_lead(self, events: list[tuple[str, str]], piece: str) -> None:
        if piece:
            self._lead_buf.append(piece)
            events.append(("lead_md", piece))

    def _emit_tail(self, events: list[tuple[str, str]], piece: str) -> None:
        if piece:
            self._tail_buf.append(piece)
            events.append(("tail_md", piece))

    def feed(self, chunk: str) -> list[tuple[str, str]]:
        events: list[tuple[str, str]] = []
        if not chunk:
            return events
        if self.phase == "tail":
            self._emit_tail(events, chunk)
            return events

        self._buf += chunk
        while self._buf:
            if self.phase == "lead":
                if not self._at_line_start:
                    nl = self._buf.find("\n")
                    if nl == -1:
                        self._emit_lead(events, self._buf)
                        self._buf = ""
                        break
                    piece = self._buf[: nl + 1]
                    self._buf = self._buf[nl + 1 :]
                    self._emit_lead(events, piece)
                    self._at_line_start = True
                    continue

                # Currently at line start
                nl = self._buf.find("\n")
                if nl != -1:
                    line = self._buf[: nl + 1]
                    self._buf = self._buf[nl + 1 :]
                    if self._IUI_OPEN_LINE_RE.match(line):
                        self.phase = "ui"
                        self._ui_mode = "fenced_iui"
                        self._in_js = False
                        continue
                    if self._JS_OPEN_LINE_RE.match(line):
                        self.phase = "ui"
                        self._ui_mode = "fallback_js"
                        self._in_js = True
                        self._ui_buf.append(line)
                        events.append(("ui_chunk", line))
                        continue
                    self._emit_lead(events, line)
                    self._at_line_start = True
                    continue

                # At line start without newline yet: only hold if still a valid prefix of :::iui / :::js
                if self._is_potential_ui_opener_prefix(self._buf):
                    break
                self._emit_lead(events, self._buf)
                self._buf = ""
                self._at_line_start = False
                break

            if self.phase == "ui":
                nl = self._buf.find("\n")
                if nl == -1:
                    break
                line = self._buf[: nl + 1]
                self._buf = self._buf[nl + 1 :]
                if self._IUI_END_LINE_RE.match(line):
                    events.append(("ui_end", ""))
                    self.phase = "tail"
                    continue
                if self._ui_mode == "fenced_iui":
                    if not self._ui_buf and self._IUI_OPEN_LINE_RE.match(line):
                        continue
                    if self._in_js:
                        self._ui_buf.append(line)
                        events.append(("ui_chunk", line))
                        if self._JS_CLOSE_RE.match(line):
                            self._in_js = False
                        continue
                    if self._JS_OPEN_RE.match(line):
                        self._in_js = True
                        self._ui_buf.append(line)
                        events.append(("ui_chunk", line))
                        continue
                    stripped_line = line.strip()
                    if (
                        self._jsx_seen
                        and self._jsx_depth == 0
                        and stripped_line
                        and not stripped_line.startswith(("<", "{", "}", ")", ";", "/"))
                    ):
                        events.append(("ui_end", ""))
                        self.phase = "tail"
                        self._emit_tail(events, line)
                        continue
                    self._scan_jsx_chunk(line)
                    self._ui_buf.append(line)
                    events.append(("ui_chunk", line))
                    continue

                # fallback_js mode
                if self._in_js:
                    self._ui_buf.append(line)
                    events.append(("ui_chunk", line))
                    if self._JS_CLOSE_RE.match(line):
                        self._in_js = False
                else:
                    self._scan_jsx_chunk(line)
                    self._ui_buf.append(line)
                    events.append(("ui_chunk", line))
                    if self._jsx_seen and self._jsx_depth == 0:
                        events.append(("ui_end", ""))
                        self.phase = "tail"
                continue

            if self.phase == "tail":
                self._emit_tail(events, self._buf)
                self._buf = ""
        return events

    def finalize(self) -> list[tuple[str, str]]:
        events: list[tuple[str, str]] = []
        if self._buf:
            if self.phase == "lead":
                if self._at_line_start and self._IUI_OPEN_EOF_RE.match(self._buf):
                    self.phase = "ui"
                    events.append(("ui_end", ""))
                    self.phase = "tail"
                elif self._at_line_start and self._JS_OPEN_EOF_RE.match(self._buf):
                    self.phase = "ui"
                    self._ui_buf.append(self._buf)
                    events.append(("ui_chunk", self._buf))
                    events.append(("ui_end", ""))
                    self.phase = "tail"
                else:
                    self._emit_lead(events, self._buf)
            elif self.phase == "ui":
                if not self._IUI_END_LINE_RE.match(self._buf):
                    self._ui_buf.append(self._buf)
                    events.append(("ui_chunk", self._buf))
                events.append(("ui_end", ""))
                self.phase = "tail"
            else:
                self._emit_tail(events, self._buf)
            self._buf = ""
        elif self.phase == "ui":
            events.append(("ui_end", ""))
            self.phase = "tail"
        return events

    @property
    def ui_source(self) -> str:
        return "".join(self._ui_buf)

    @property
    def lead_source(self) -> str:
        return "".join(self._lead_buf)

    @property
    def tail_source(self) -> str:
        return "".join(self._tail_buf)


def _parse_unit_price_cent(unit_price_label: str, fallback_cent: int) -> int:
    if unit_price_label:
        m = _UNIT_PRICE_NUM_RE.search(unit_price_label)
        if m:
            try:
                return max(1, round(float(m.group(1)) * 100))
            except ValueError:
                pass
    return fallback_cent


def build_authority_from_locked_draft(locked_draft: dict[str, Any]) -> dict[str, Any]:
    """将 Java 签发的不可变 LockedDraftSnapshot 1:1 映射为 Intelligent UI 权威只读快照。

    `sugarLabel` / `sugarScore` / `caffeineLabel` / `caffeineScore` 严格来源于结构化 `attributes`
    （`sugarLevel` / `caffeine`），缺失时保持空标签与 0 分，绝不做标题正则猜测。
    """
    raw_items = locked_draft.get("items") if isinstance(locked_draft, dict) else []
    items: list[dict[str, Any]] = []
    for raw in raw_items or []:
        if not isinstance(raw, dict) or not raw.get("skuId"):
            continue
        attrs = raw.get("attributes") if isinstance(raw.get("attributes"), dict) else {}
        price_cent = int(raw.get("priceCent") or 0)
        available = int(raw.get("available") or 0)
        unit_label = str(raw.get("unitPriceLabel") or "")
        sugar_raw = str(attrs.get("sugarLevel") or "").strip().lower()
        caffeine_raw = str(attrs.get("caffeine") or "").strip().lower()
        sugar_label, sugar_score = _SUGAR_LEVEL_MAP.get(sugar_raw, ("", 0))
        caffeine_label, caffeine_score = _CAFFEINE_LEVEL_MAP.get(caffeine_raw, ("", 0))
        flavor_raw = str(attrs.get("flavor") or "").lower()
        store_name = str(raw.get("merchantName") or raw.get("storeName") or "校内门店")
        items.append({
            "slot": int(raw.get("slot") or (len(items) + 1)),
            "skuId": str(raw["skuId"]),
            "productId": str(raw.get("productId") or ""),
            "merchantId": str(raw.get("merchantId") or ""),
            "categoryCode": str(raw.get("categoryCode") or ""),
            "title": str(raw.get("title") or ""),
            "specKey": str(raw.get("specKey") or ""),
            "priceCent": price_cent,
            "priceLabel": str(raw.get("priceYuan") or f"¥{price_cent / 100:.2f}"),
            "unitPriceCent": _parse_unit_price_cent(unit_label, price_cent),
            "unitPriceLabel": unit_label,
            "available": available,
            "quoteVersion": int(raw.get("quoteVersion") or 1),
            "storeName": store_name,
            "merchantName": store_name,
            "tradable": bool(price_cent > 0 and available > 0),
            "imageUrl": str(raw.get("imageUrl") or ""),
            "badge": str(raw.get("badge") or ""),
            "reason": str(raw.get("reason") or ""),
            "sugarLabel": sugar_label,
            "sugarScore": sugar_score,
            "caffeineLabel": caffeine_label,
            "caffeineScore": caffeine_score,
            "nonSpicy": "spicy" not in flavor_raw,
            "attributes": dict(attrs),
        })
    sku_ids = [it["skuId"] for it in items]
    qty_map = {
        str(raw["skuId"]): int(raw.get("quantity") or 1)
        for raw in (raw_items or [])
        if isinstance(raw, dict) and raw.get("skuId")
    }
    return {
        "draftId": str(locked_draft.get("draftId") or ""),
        "draftHash": str(locked_draft.get("draftHash") or ""),
        "planTitle": str(locked_draft.get("planTitle") or ""),
        "itemsBySku": {it["skuId"]: it for it in items},
        "items": items,
        "defaultSkuIds": sku_ids,
        "selectableSkuIds": sku_ids,
        "proposalQuantities": qty_map,
        "budgetMaxCent": locked_draft.get("budgetCent"),
        "totalCent": locked_draft.get("totalCent"),
    }
