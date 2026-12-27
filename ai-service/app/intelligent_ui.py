"""Single-engine OpenUI Lang (`openui-lang-v1`) prompt contract, streaming splitter,
and authoritative LockedDraftSnapshot projection for Campus Shopping Intelligent UI.

Core invariants:
- Single active engine: `@openuidev/intelligent-ui-library@0.0.7` + 5 Campus Killer Micro-Tools
  (`CampusBudgetSummary`, `CampusProductRow`, `CampusBudgetSlider`, `CampusCaffeineSandbox`, `CampusPickupRouteBar`),
  zero `:4192` HTTP compiler or QuickJS runtime.
- Top-down hoisting (`root = Col([...])` first) with reactive `$budget` / `$sleepHour` / `$q1..$qN` bindings and `@functions`.
- All prices, unit prices (`unitPriceLabel`), structured `sugarLevel`/`caffeine`/`caffeineMg`/`closingTime`/`pickupZone`
  attributes, stock, and image URLs come strictly from Java/MySQL precomputed `LockedDraftSnapshot`
  (zero regex guessing from product titles).
"""
from __future__ import annotations

import json
import os
import re
from typing import Any, Callable

_UNIT_PRICE_NUM_RE = re.compile(r"(\d+(?:\.\d+)?)")
_OPENUI_ROOT_RE = re.compile(r"(?m)^\s*root\s*=\s*(?:Col|Card|Stack)\s*\(")
_FAST_LOCK_LINE_RE = re.compile(r"^\s*#\s*@lock\b\s*(.+?)\s*$", re.IGNORECASE)
_NUM_LITERAL_RE = re.compile(r"^-?\d+(?:\.\d+)?$")
_IDENT_CHAR_RE = re.compile(r"[A-Za-z0-9_.$@]")
_BUTTON_SIZE_LITERALS = frozenset({'"sm"', '"md"', '"lg"'})
_BUTTON_VARIANT_LITERALS = frozenset({'"solid"', '"outline"', '"soft"', '"ghost"'})
_CURRENCY_LITERAL_RE = re.compile(r"([¥￥])\s*(\d+(?:\.\d+)?)")
_CURRENCY_UNIT_LITERAL_RE = re.compile(r"([¥￥])\s*(\d+(?:\.\d+)?)(\s*/\s*[^\s,，;；·)）\"']+)")
_STOCK_LITERAL_RE = re.compile(r"库存\s*(\d+)")
_PRICE_ASSIGN_RE = re.compile(r"^(\s*)(\$?[A-Za-z_][A-Za-z0-9_]*)(\s*=\s*)(-?\d+(?:\.\d+)?)(\s*)$")
_NON_PRICE_VAR_NAMES = frozenset({"$budget", "$people", "$sleepHour", "budget", "people", "sleepHour"})
_INFIX_MUL_NUM_LEFT_RE = re.compile(r"(?<![A-Za-z0-9_.])(\d+(?:\.\d+)?)(\s*\*\s*)(\$[A-Za-z_][A-Za-z0-9_]*)")
_INFIX_MUL_NUM_RIGHT_RE = re.compile(r"(\$[A-Za-z_][A-Za-z0-9_]*)(\s*\*\s*)(\d+(?:\.\d+)?)(?![A-Za-z0-9_.])")
_INFIX_MUL_VAR_LEFT_RE = re.compile(r"(?<![A-Za-z0-9_.$@])(\$?[A-Za-z_][A-Za-z0-9_]*)(\s*\*\s*)(\$[A-Za-z_][A-Za-z0-9_]*)")
_INFIX_MUL_VAR_RIGHT_RE = re.compile(r"(\$[A-Za-z_][A-Za-z0-9_]*)(\s*\*\s*)(\$?[A-Za-z_][A-Za-z0-9_]*)(?![A-Za-z0-9_.$])")
_TEXT_SCRUB_COMPONENTS = frozenset({"TextContent", "Callout", "Text", "Caption", "Title", "Badge", "Markdown"})
_BUDGET_YUAN_MAX_BARE_INT = 500
_CAFFEINE_MG_TAG_RE = re.compile(r"(\d+)\s*mg", re.IGNORECASE)
_CLOSING_TIME_TAG_RE = re.compile(r"(\d{1,2}:\d{2})\s*打烊")
_PICKUP_ZONE_SUFFIXES = ("区", "连廊", "中心", "食堂")
_EXPLICIT_CHART_KEYWORDS = (
    "柱状图",
    "环形图",
    "折线图",
    "饼图",
    "散点图",
    "图表",
    "BarChart",
    "LineChart",
    "DonutChart",
)
_STUDY_CAFFEINE_KEYWORDS = ("熬夜", "期末", "刷题", "复习", "咖啡因", "睡", "提神")
_IRON_CHART_BAN_RULE = (
    "跨品类凑单或商品数 ≤2 款时严禁生成 `Chart` 柱状图/饼图，"
    "绝不允许把泡面和乌龙茶放在同一张图表里比柱子高低！"
    "仅当 ≥3 款同品类商品且存在真实单位价差、或用户显式点名图表时才允许使用 `Chart`"
)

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


def _is_chart_forbidden(
    question: str,
    *,
    item_count: int = 0,
    items: list[dict[str, Any]] | None = None,
) -> tuple[bool, bool]:
    q = (question or "").strip()
    explicit_chart_ask = any(k in q for k in _EXPLICIT_CHART_KEYWORDS)
    distinct_categories = {
        str(it.get("categoryCode") or "").strip()
        for it in (items or [])
        if isinstance(it, dict) and str(it.get("categoryCode") or "").strip()
    }
    effective_count = item_count if item_count > 0 else len(items or [])
    forbid_chart = (not explicit_chart_ask) and (effective_count <= 2 or len(distinct_categories) > 1)
    return forbid_chart, explicit_chart_ask


def select_layout_archetype_guidance(
    question: str,
    *,
    item_count: int = 0,
    items: list[dict[str, Any]] | None = None,
) -> dict[str, str]:
    """根据用户意图与商品品类构成动态路由至 4 种简洁排版模式，并强制执行图表铁律（gap/padding 单位为 4px 步进）。"""
    q = (question or "").strip()
    effective_count = item_count if item_count > 0 else len(items or [])
    forbid_chart, explicit_chart_ask = _is_chart_forbidden(q, item_count=effective_count, items=items)
    if explicit_chart_ask or (not forbid_chart and any(k in q for k in ("象限", "趋势", "占比", "分布"))):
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
        if forbid_chart:
            return {
                "archetype": "side_by_side_editorial",
                "title": "单栏对比卡+极细对比表模式",
                "guidance": (
                    "顶层使用 `root = Col([...])` 全宽单栏纵向堆叠："
                    "先用 `Grid([...], 2, 220, 3)`（2 列、最小列宽 220px、间距 3×4=12px）展示核心对比短卡，下方独立全宽放极细横线 `Table` 与 `CampusProductRow`；"
                    f"**本轮严禁生成 `Chart`**（{_IRON_CHART_BAN_RULE}）；严禁把 `Table` 塞进半栏，也严禁杜撰黑盒综合分。"
                ),
            }
        return {
            "archetype": "side_by_side_editorial",
            "title": "单栏对比卡+横向柱图模式",
            "guidance": (
                "顶层使用 `root = Col([...])` 全宽单栏纵向堆叠："
                "先用 `Grid([...], 2, 220, 3)`（2 列、最小列宽 220px、间距 3×4=12px）展示核心对比短卡，下方独立全宽放极细横线 `Table`；"
                "仅当 ≥3 款同品类商品且存在真实单位价差时可补一张全宽 `Chart`；"
                "严禁把 `Table` 或 `Chart` 塞进半栏，也严禁杜撰黑盒综合分。"
            ),
        }
    if (
        effective_count <= 2
        and not any(k in q for k in ("工作台", "滑块", "滑杆", "凑单", "预算", "人", "清单"))
    ):
        return {
            "archetype": "inline_prose_calc",
            "title": "紧凑单卡轻量交互模式",
            "guidance": (
                "无需多余外层容器，顶层使用 `root = Col([mainCard])` + 紧凑单 `Card([hdr, row1, ...])`，"
                "仅放核心标题与 `CampusProductRow` 件数联动，保持克制与高阅读密度；"
                f"**本轮严禁生成 `Chart`**（{_IRON_CHART_BAN_RULE}）。"
            ),
        }
    chart_clause = (
        f"**本轮严禁生成 `Chart`**（{_IRON_CHART_BAN_RULE}）。"
        if forbid_chart
        else f"简单凑单保持克制单卡，非必要不附带图表卡（{_IRON_CHART_BAN_RULE}）。"
    )
    return {
        "archetype": "budget_workbench_card",
        "title": "极简预算工作台模式",
        "guidance": (
            "顶层使用 `root = Col([mainCard])` 包裹一张简洁 `Card([...])`，"
            "包含标题、无框 `CampusBudgetSummary`、`CampusBudgetSlider`、按需组合的校园微工具"
            "（`CampusCaffeineSandbox` / `CampusPickupRouteBar`）与 `CampusProductRow` 联动采购清单；"
            + chart_clause
        ),
    }


OPENUI_LANG_COMPONENT_SPEC = """## OpenUI Lang 语法铁律（`@openuidev/intelligent-ui-library@0.0.7` + 校园权威 5 大微工具，严禁 JSX/JSON/命名参数冒号）
1. 每行一条语句：`identifier = Expression` 或响应式状态声明 `$var = initialValue`；
2. **第一行必须是 `root = Col([...])`**（自顶向下声明提升，浏览器从第一行起逐行边出边渲染）；
3. **所有参数严格按位置顺序传参（Positional）**：写 `Card([header, body])` 或 `Card([header, body], "soft")`，严禁写命名参数 `Card(variant: "soft")`；跳过中间可选参数必须填 `null`；
4. **三级间距节奏（`gap` 与 `padding` 单位是 `4px` 步进，不是 px！）**：`1`=4px（标题/副标紧贴），`2`=8px（行内控件/胶囊按钮组），`3`=12px（区块/网格间距），`4`=16px（宽松留白）；顶层 `Col([...])` 与 `Card([...])` 建议省略 `gap`/`padding` 直接复用内置三级编辑排版节奏（24px / 12px / 8px），严禁传 `12`、`16`（会变成 48px、64px 巨型空洞）；
5. **单主色克制纪律**：整张画布仅保留 1 个 `primary` 主强调色，辅助预设按钮统一用 `"outline"` / `"ghost"`；`danger` 仅用于超预算或临近打烊告警，严禁红黄绿紫多色 `Badge` 彩虹堆砌；
6. 所有字符串用双引号 `""`；除 `root` 和 `$var` 外，每个定义的变量必须被父节点引用；
7. **双向响应式绑定**：`$budget = 30`、`$sleepHour = 24`、`$q1 = 1`、`$q2 = 1` 绑定给校园微工具与 `CampusProductRow`，用户拖动滑块或点击步进器时 0ms 重算 `total = @Sum([...])` 并实时同步底部权威加购栏；
8. **图表铁律（不可违反）**：跨品类凑单或商品数 ≤2 款时严禁生成 `Chart` 柱状图/饼图，绝不允许把泡面和乌龙茶放在同一张图表里比柱子高低！仅当 ≥3 款同品类商品且存在真实单位价差、或用户显式点名图表时才允许使用 `Chart`；
9. **严禁使用 `HtmlView` 与 `YouTube`**，严禁堆砌 Emoji。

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

### 控件、下一轮演进动作与数据展示
- `Button(label, action?, variant?: "solid"|"outline"|"soft"|"ghost", color?: "primary"|"danger"|"success", size?: "sm"|"md"|"lg", icon?, disabled?, block?)`
  - 本地参数预设胶囊：`Button("仅选乌龙茶", Action([@Set($q1, 0), @Set($q2, 1)]), "outline", "primary", "sm")`
  - 下一轮演进胶囊（`@ToAssistant("简短第一人称意图")`）：`Button("换同店一次取齐", @ToAssistant("帮我合并成同一家校内门店自提，少跑一趟"), "outline", "primary", "sm")`
- `SegmentedControl($var, options, block?, onChange?, label?)`
- `Slider($var, min, max, step?, label?, unit?, marks?)` — 注意第 2、3 位必填数字 `min`、`max`！
- `Checkbox($var, label, lineThrough?)`
- `Table(columns, rows)`
- `Chart(type: "bar"|"line"|"area"|"pie"|"donut"|"scatter", data, x?, series?, format?: "number"|"percent", stacked?: boolean, height?: number)` — 仅在 ≥3 款同品类商品且存在真实单位价差或用户显式点名图表时允许使用；指定高度 180px 时第 5、6 位填 `null`：`Chart("bar", rows, "name", ["unitYuan"], null, null, 180)`

### 校园导购权威交易与 5 大校园杀手级微工具（锁定 SKU 行与 0ms 加购同步必须使用）
- `CampusBudgetSummary(budgetYuan, totalYuan, people?)` — OpenAI Intelligent UI 极简无框 3 列 KPI + 细进度条 + 超预算红字警示；当传入第 3 参 `$people`（多人采购/宿舍聚会/AA）时，组件内自动按精确到分的分摊算法提供「复制群 AA 账单」一键复制按钮！
- `CampusProductRow(skuId, title, subtitle, priceYuan, maxStock, $qN, imageUrl?, swapHint?)` — 绑定 `$qN` 实时同步底部权威加购栏；第 8 参可选 `swapHint`（字符串，如 `"平替省钱"`），当超预算或库存紧俏（`available <= 5`）时，行内自动展示一键平替胶囊直连下一轮演进！
- `CampusBudgetSlider(label, min, max, step, unit, $budget)` — 双向绑定 `$budget` / `$people` 等交互数值滑块
- `CampusCaffeineSandbox(items, $sleepHour, intakeHour?)` — 受控动态 SVG 熬夜咖啡因代谢半衰期曲线沙盘：`items` 为 `[{title: "12h冰萃美式", caffeineMg: 185, qty: $q1}, ...]`，`$sleepHour` 为拟入睡整点（如 `$sleepHour = 24` 表示 00:00，`25` 表示次日 01:00）；当用户提问涉及熬夜/复习/早八/提神/咖啡/茶/睡得着且商品含 `caffeineMg > 0` 时主动组合渲染！
- `CampusPickupRouteBar(stores)` — 校内自提顺路与距打烊倒计时微工具：`stores` 为 `[{storeName: "学一食堂东侧自提店", zone: "学一教学区", closingTime: "22:30", itemCount: $q1}, ...]`；自动计算距打烊倒计时，跨 ≥2 店时自动提供「少跑一趟 · 并为同店」一键 `@ToAssistant` 按钮！跨店凑单或询问自提/打烊时间时主动渲染！

## OpenAI Intelligent UI 极简编辑审美原则
- **克制留白、单卡优先**：简单凑单或 ≤2 款商品保持紧凑单 `Card`（标题 + `CampusBudgetSummary` + `CampusBudgetSlider` + 按需微工具 + `CampusProductRow` + 轻量预设 `Button`），**不要强行追加第二张 `Tabs` 或多余图表卡**；
- **图表铁律**：跨品类凑单或商品数 ≤2 款时严禁生成 `Chart`，仅当 ≥3 款同品类商品且存在真实单位价差、或用户显式点名图表时再使用 `Chart`；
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
mainCard = Card([hdr, summary, slider, routeBar, sep, store1, item1, store2, item2, presets])
hdr = Col([Title("30元夜宵搭配", "md"), Caption(@If(over, "当前超出预算上限，可调减件数或放宽预算", "校内 2 店实时锁价 · 自提免运费"))], 1)
summary = CampusBudgetSummary($budget, total)
slider = CampusBudgetSlider("预算上限", 10, 80, 5, "元", $budget)
routeBar = CampusPickupRouteBar([{storeName: "北苑4号楼生活自提站", zone: "北苑宿舍区", closingTime: "22:00", itemCount: $q1}, {storeName: "学一食堂东侧自提店", zone: "学一教学区", closingTime: "22:30", itemCount: $q2}])
sep = Divider()
store1 = Row([Label("北苑4号楼生活自提站"), Caption("小计 " + @Yuan(sub1))], 2, "center", "between")
item1 = CampusProductRow("sku-1", "日式浓汤豚骨叉烧泡面杯面", "双杯组合 · 浓汤速食", 13.9, 20, $q1, "/media/demo-noodle.png")
store2 = Row([Label("学一食堂东侧自提店"), Caption("小计 " + @Yuan(sub2))], 2, "center", "between")
item2 = CampusProductRow("sku-2", "无糖原叶乌龙茶", "1.5L · 0糖 · 原叶茶饮", 12.0, 20, $q2, "/media/demo-tea.png")
presets = Row([Button("预算内均衡", Action([@Set($q1, 1), @Set($q2, 1)]), "outline", "primary", "sm"), Button("仅选乌龙茶", Action([@Set($q1, 0), @Set($q2, 1)]), "outline", "primary", "sm"), Button("主食加倍", Action([@Set($q1, 2), @Set($q2, 1)]), "outline", "primary", "sm")], 2, "center", "start", true)
:::end

这套组合实算合计 **¥25.90**，主食与零糖饮品均衡覆盖，如需囤货或合并同店自提可直接在上方调节。"""


OPENUI_LANG_EXEMPLAR_COMPARE = """已按校内实时报价与已登记规格属性整理出 3 款无糖饮品的核心参数对比，方便按单位成本与风味取舍。

:::iui
root = Col([compareCard, pickCard])
$q1 = 1
$q2 = 1
$q3 = 0
total = @Sum([@Mul(12.9, $q1), @Mul(12.0, $q2), @Mul(5.5, $q3)])
compareCard = Card([cmpHdr, unitChart, cmpTable])
cmpHdr = Col([Title("3款无糖饮品关键参数对比", "md"), Caption("同品类现货实时售价与每 100ml 折合成本")], 1)
unitChart = Chart("bar", [{name: "无糖原叶乌龙茶", unitYuan: 0.8}, {name: "无糖青柑绿茶", unitYuan: 1.1}, {name: "12h冰萃美式", unitYuan: 3.91}], "name", ["unitYuan"], null, null, 180)
cmpTable = Table(["商品", "规格", "单价", "折合单价", "糖度", "咖啡因"], [["无糖原叶乌龙茶", "1.5L", "以锁定报价为准", "¥0.80/100ml", "无糖", "低咖啡因"], ["无糖青柑绿茶", "500ml", "以锁定报价为准", "¥1.10/100ml", "无糖", "低咖啡因"], ["12h冰萃美式", "330ml", "以锁定报价为准", "¥3.91/100ml", "无糖", "高咖啡因"]])
pickCard = Card([pickHdr, presets, row1, row2, row3])
pickHdr = Row([Title("选品与件数调节", "sm"), Badge("合计 " + @Yuan(total), "info")], 2, "center", "between")
presets = Row([Button("性价比选乌龙", Action([@Set($q1, 0), @Set($q2, 1), @Set($q3, 0)]), "solid", "primary", "sm"), Button("轻巧选青柑绿茶", Action([@Set($q1, 0), @Set($q2, 0), @Set($q3, 1)]), "outline", "primary", "sm"), Button("强提神选美式", Action([@Set($q1, 1), @Set($q2, 0), @Set($q3, 0)]), "outline", "primary", "sm")], 2, "center", "start", true)
row1 = CampusProductRow("sku-1", "12h冰萃美式黑咖啡", "图书馆南门 · 330ml · 无糖 · 高咖啡因", 12.9, 20, $q1, "/media/coffee-a.png")
row2 = CampusProductRow("sku-2", "无糖原叶乌龙茶", "学一食堂 · 1.5L · 无糖 · 低咖啡因", 12.0, 20, $q2, "/media/tea-b.png")
row3 = CampusProductRow("sku-3", "无糖青柑绿茶", "学一食堂 · 500ml · 无糖 · 低咖啡因", 5.5, 20, $q3, "/media/tea-c.png")
:::end

3 款均为无糖饮品：看重每 100ml 性价比优先选 **无糖原叶乌龙茶（¥0.80/100ml）**，便携单瓶选 **无糖青柑绿茶（¥5.50）**，需要集中提神选 **12h冰萃美式**。"""


OPENUI_LANG_EXEMPLAR_GROUP = """已按同行人数与总预算搭好宿舍分摊方案，拖动滑块即可实时重算人均花费并一键复制群 AA 账单。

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
gItem1 = CampusProductRow("sku-1", "日式浓汤豚骨叉烧泡面杯面", "北苑4号楼生活自提站 · 双杯组合", 13.9, 20, $q1, "/media/demo-noodle.png")
gItem2 = CampusProductRow("sku-2", "无糖原叶乌龙茶", "学一食堂东侧自提店 · 1.5L 分享瓶", 12.0, 20, $q2, "/media/demo-tea.png")
:::end

按 **4 人** 分摊每人约 **¥9.95**，总价落在 50 元预算内，可直接拖动人数试算或点击复制群 AA 账单。"""


OPENUI_LANG_EXEMPLAR_STUDY_CAFFEINE = """已按熬夜复习提神与入睡代谢余量锁定这套咖啡因搭配，可拖动预算与入睡时间实时查看睡前残留量。

:::iui
root = Col([mainCard])
$budget = 30
$sleepHour = 24
$q1 = 1
$q2 = 1
sub1 = @Mul(12.9, $q1)
sub2 = @Mul(12.0, $q2)
total = @Sum([sub1, sub2])
over = @Gt(total, $budget)
mainCard = Card([hdr, summary, slider, caffeineBox, routeBar, sep, item1, item2, presets])
hdr = Col([Title("期末熬夜提神搭配", "md"), Caption(@If(over, "当前超出预算上限，可调减件数或放宽预算", "兼顾提神强度、睡前咖啡因代谢与校内顺路自提"))], 1)
summary = CampusBudgetSummary($budget, total)
slider = CampusBudgetSlider("预算上限", 10, 60, 5, "元", $budget)
caffeineBox = CampusCaffeineSandbox([{title: "12h冰萃美式黑咖啡", caffeineMg: 185, qty: $q1}, {title: "无糖原叶乌龙茶", caffeineMg: 35, qty: $q2}], $sleepHour)
routeBar = CampusPickupRouteBar([{storeName: "图书馆南门咖啡自提点", zone: "图书馆连廊", closingTime: "22:00", itemCount: $q1}, {storeName: "学一食堂东侧自提店", zone: "学一教学区", closingTime: "22:30", itemCount: $q2}])
sep = Divider()
item1 = CampusProductRow("sku-coffee-1", "12h冰萃美式黑咖啡", "图书馆南门咖啡自提点 · 330ml · 185mg 咖啡因", 12.9, 4, $q1, "/media/coffee-a.png", "低因平替")
item2 = CampusProductRow("sku-tea-2", "无糖原叶乌龙茶", "学一食堂东侧自提店 · 1.5L · 35mg 咖啡因", 12.0, 20, $q2, "/media/tea-b.png")
presets = Row([Button("强提神仅美式", Action([@Set($q1, 1), @Set($q2, 0)]), "outline", "primary", "sm"), Button("稳睡选低因茶", Action([@Set($q1, 0), @Set($q2, 1)]), "outline", "primary", "sm"), Button("两款错峰搭配", Action([@Set($q1, 1), @Set($q2, 1)]), "outline", "primary", "sm")], 2, "center", "start", true)
:::end

这套组合合计 **¥24.90**：若计划零点前入睡，建议切换为 **无糖原叶乌龙茶（35mg）**；如需冲刺刷题可选 **12h冰萃美式（185mg）** 并注意门店打烊时间。"""


def _select_openui_exemplar(
    question: str,
    *,
    budget_yuan: float,
    forbid_chart: bool = False,
) -> str:
    q = (question or "").strip()
    if any(k in q for k in _STUDY_CAFFEINE_KEYWORDS):
        return OPENUI_LANG_EXEMPLAR_STUDY_CAFFEINE
    if any(k in q for k in ("人", "宿舍", "聚会", "看球", "人均", "AA", "社团")):
        return OPENUI_LANG_EXEMPLAR_GROUP
    if (
        not forbid_chart
        and (
            any(k in q for k in _EXPLICIT_CHART_KEYWORDS)
            or (
                any(k in q for k in ("对比", "比价", "横评", "哪个好", "哪款更划算", "甜度", "象限"))
                and budget_yuan <= 0
            )
        )
    ):
        return OPENUI_LANG_EXEMPLAR_COMPARE
    return OPENUI_LANG_EXEMPLAR_BUDGET


def build_openui_lang_single_stream_prompt(
    question: str,
    locked_draft: dict[str, Any],
    authority: dict[str, Any],
) -> str:
    """构建单引擎 OpenUI Lang 流式单流提示词：1 次 LLM 流式完成 `lead_md` + `:::iui ... :::end` + `tail_md`。"""
    tradable_items: list[dict[str, Any]] = []
    items_payload = []
    for idx, it in enumerate(authority.get("items") or [], start=1):
        if not isinstance(it, dict) or not it.get("tradable", True):
            continue
        tradable_items.append(it)
        sku_id = str(it.get("skuId") or "")
        qty_map = authority.get("proposalQuantities") or {}
        default_ids = set(authority.get("defaultSkuIds") or [])
        init_qty = int(qty_map.get(sku_id, 1 if sku_id in default_ids else 0))
        items_payload.append({
            "var": f"$q{idx}",
            "skuId": sku_id,
            "merchantId": it.get("merchantId") or "",
            "categoryCode": it.get("categoryCode") or "",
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
            "caffeineMg": int(it.get("caffeineMg") or 0),
            "closingTime": it.get("closingTime") or "",
            "pickupZone": it.get("pickupZone") or "",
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
    forbid_chart, _ = _is_chart_forbidden(question, item_count=len(items_payload), items=tradable_items)
    layout_route = select_layout_archetype_guidance(
        question,
        item_count=len(items_payload),
        items=tradable_items,
    )
    chosen_exemplar = _select_openui_exemplar(
        question,
        budget_yuan=budget_yuan,
        forbid_chart=forbid_chart,
    )
    chart_rule_line = (
        f"   - **本轮图表禁令（严禁违反）**：{_IRON_CHART_BAN_RULE}；本轮禁止输出任何 `Chart(...)`，优先用极简卡片、`Table` 与校园微工具表达；严禁使用 `HtmlView` 或 `YouTube`。"
        if forbid_chart
        else f"   - **图表使用纪律**：{_IRON_CHART_BAN_RULE}；严禁使用 `HtmlView` 或 `YouTube`。"
    )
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
            "   - 必须使用下方权威快照里真实的 `skuId`、`title`、`storeName`、`priceYuan`、`available`、`initQty`、`imageUrl`、`caffeineMg`、`closingTime`、`pickupZone`（若 `sugarLabel`/`caffeineLabel`/`closingTime`/`pickupZone` 为空则不展示该项，严禁凭空猜测或输出 `—` 占位行）；",
            "   - 每个商品的初始 `$qN` 必须严格等于快照中的 `initQty`，并统一用 `CampusProductRow(...)` 渲染（当超预算或库存紧俏 `available <= 5` 时可传第 8 参 `swapHint` 如 `\"平替省钱\"`）；用 `total = @Sum([...])` 实时汇总金额；",
            "   - 若 `budgetYuan > 0`，定义 `$budget = budgetYuan` 并使用简洁单 `Card` 组合 `CampusBudgetSummary($budget, total)` + `CampusBudgetSlider` + `CampusProductRow`（多人 AA 时传入第 3 参 `$people`）；",
            "   - 若提问涉及熬夜/复习/早八/提神/咖啡/茶/睡得着且商品含 `caffeineMg > 0`，主动渲染 `CampusCaffeineSandbox(items, $sleepHour)`；若跨 ≥2 家门店或询问自提/打烊时间，主动渲染 `CampusPickupRouteBar(stores)`；",
            chart_rule_line,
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
    items = [it for it in (authority.get("items") or []) if isinstance(it, dict) and it.get("tradable", True)]
    layout_route = select_layout_archetype_guidance(
        question,
        item_count=len(items),
        items=items,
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
    _TOOL_FALLBACK_LINE_RE = re.compile(r"^[ \t]{0,3}:::tool(?=[ \t\r\n]|$)[^\n]*\n")
    _TOOL_FALLBACK_EOF_RE = re.compile(r"^[ \t]{0,3}:::tool(?=[ \t\r]|$)[^\n]*$")
    _JS_OPEN_LINE_RE = re.compile(r"^[ \t]{0,3}:::js(?=[ \t\r\n]|$)[^\n]*\n")
    _JS_OPEN_EOF_RE = re.compile(r"^[ \t]{0,3}:::js(?=[ \t\r]|$)[^\n]*$")
    _JS_OPEN_RE = re.compile(r"^\s*:::js\b")
    _JS_CLOSE_RE = re.compile(r"^\s*:::\s*$")
    _OPEN_HEADER_WAIT_NL_RE = re.compile(r"^:::(?:iui|js|tool)(?:[ \t\r][^\n]{0,24})?$")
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
        if len(stripped) <= 7 and (
            ":::iui".startswith(stripped)
            or ":::js".startswith(stripped)
            or ":::tool".startswith(stripped)
        ):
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
                    if self._TOOL_FALLBACK_LINE_RE.match(line):
                        events.append(("tool_fallback", line.strip()))
                        self._at_line_start = True
                        continue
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
                if self._at_line_start and self._TOOL_FALLBACK_EOF_RE.match(self._buf):
                    events.append(("tool_fallback", self._buf.strip()))
                elif self._at_line_start and self._IUI_OPEN_EOF_RE.match(self._buf):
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


def _extract_operational_metadata(attrs: dict[str, Any]) -> tuple[int, str, str]:
    """严格从结构化 `attributes.tags`（兼容 Java 扁平逗号分隔字符串与 Python 列表）及 `attributes.caffeine` 提取 `caffeineMg`/`closingTime`/`pickupZone`，绝不从标题猜测。"""
    raw_tags_val = attrs.get("tags")
    if isinstance(raw_tags_val, list):
        tags = [str(t).strip() for t in raw_tags_val if isinstance(t, str) and t.strip()]
    elif isinstance(raw_tags_val, str) and raw_tags_val.strip():
        tags = [seg.strip() for seg in re.split(r"[,，;；]", raw_tags_val) if seg.strip()]
    else:
        tags = []
    caffeine_raw = str(attrs.get("caffeine") or "").strip().lower()

    caffeine_mg = 0
    if caffeine_raw != "none":
        matched_mg: int | None = None
        for tag in tags:
            if "咖啡因" in tag or "caffeine" in tag.lower():
                m_mg = _CAFFEINE_MG_TAG_RE.search(tag)
                if m_mg:
                    matched_mg = int(m_mg.group(1))
                    break
        if matched_mg is None:
            for tag in tags:
                m_mg = _CAFFEINE_MG_TAG_RE.search(tag)
                if m_mg:
                    matched_mg = int(m_mg.group(1))
                    break
        if matched_mg is not None:
            caffeine_mg = matched_mg
        elif caffeine_raw == "high":
            caffeine_mg = 140
        elif caffeine_raw == "low":
            caffeine_mg = 35

    closing_time = ""
    for tag in tags:
        m_close = _CLOSING_TIME_TAG_RE.search(tag)
        if m_close:
            hh_str, mm_str = m_close.group(1).split(":")
            hh, mm = int(hh_str), int(mm_str)
            if 0 <= hh <= 24 and 0 <= mm <= 59:
                closing_time = f"{hh:02d}:{mm:02d}"
                break

    pickup_zone = ""
    for tag in tags:
        if "打烊" in tag or "mg" in tag.lower():
            continue
        if tag.endswith(_PICKUP_ZONE_SUFFIXES):
            pickup_zone = tag
            break

    return caffeine_mg, closing_time, pickup_zone


def build_authority_from_locked_draft(locked_draft: dict[str, Any]) -> dict[str, Any]:
    """将 Java 签发的不可变 LockedDraftSnapshot 1:1 映射为 Intelligent UI 权威只读快照。

    `sugarLabel` / `sugarScore` / `caffeineLabel` / `caffeineScore` / `caffeineMg` / `closingTime` / `pickupZone`
    严格来源于结构化 `attributes`（`sugarLevel` / `caffeine` / `tags`），缺失时保持空值与 0，绝不做标题正则猜测。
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
        caffeine_mg, closing_time, pickup_zone = _extract_operational_metadata(attrs)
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
            "caffeineMg": caffeine_mg,
            "closingTime": closing_time,
            "pickupZone": pickup_zone,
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


def _inject_fast_lock_into_exemplar(exemplar: str, *, lock_comment: str) -> str:
    """在单引擎范例 `root = Col(...)` 之后插入标准 `# @lock` 注释行，对齐单轮快锁格式。"""
    marker = ":::iui\n"
    idx = exemplar.find(marker)
    if idx == -1:
        return exemplar
    body_start = idx + len(marker)
    nl = exemplar.find("\n", body_start)
    if nl == -1:
        return exemplar
    return exemplar[: nl + 1] + lock_comment + "\n" + exemplar[nl + 1 :]


def build_single_pass_fast_lock_prompt(
    question: str,
    candidates: list[dict[str, Any]],
    *,
    history: list[dict[str, Any]] | None = None,
    rolling_summary: dict[str, Any] | None = None,
    user_preferences: dict[str, Any] | None = None,
    ui_canvas_state: dict[str, Any] | None = None,
    budget_cent: int | None = None,
) -> str:
    """构建 Wave 3 单轮并发快锁提示词：1 次 LLM 流式输出 `lead_md`（不含具体金额）+ `:::iui` + `# @lock` + OpenUI Lang + `tail_md`。"""
    items_payload: list[dict[str, Any]] = []
    for idx, raw in enumerate(candidates or [], start=1):
        if not isinstance(raw, dict) or not raw.get("skuId"):
            continue
        attrs = raw.get("attributes") if isinstance(raw.get("attributes"), dict) else {}
        price_cent = int(raw.get("priceCent") or 0)
        available = int(raw.get("available") or 0)
        if price_cent <= 0 or available <= 0:
            continue
        sugar_raw = str(attrs.get("sugarLevel") or "").strip().lower()
        caffeine_raw = str(attrs.get("caffeine") or "").strip().lower()
        sugar_label, sugar_score = _SUGAR_LEVEL_MAP.get(sugar_raw, ("", 0))
        caffeine_label, caffeine_score = _CAFFEINE_LEVEL_MAP.get(caffeine_raw, ("", 0))
        caffeine_mg, closing_time, pickup_zone = _extract_operational_metadata(attrs)
        flavor_raw = str(attrs.get("flavor") or "").lower()
        store_name = str(raw.get("merchantName") or raw.get("storeName") or "校内门店")
        items_payload.append({
            "var": f"$q{idx}",
            "skuId": str(raw["skuId"]),
            "merchantId": str(raw.get("merchantId") or ""),
            "categoryCode": str(raw.get("categoryCode") or ""),
            "title": str(raw.get("title") or ""),
            "storeName": store_name,
            "specKey": str(raw.get("specKey") or ""),
            "priceCent": price_cent,
            "priceYuan": round(price_cent / 100.0, 2),
            "priceLabel": str(raw.get("priceYuan") or f"¥{price_cent / 100.0:.2f}"),
            "unitPriceLabel": str(raw.get("unitPriceLabel") or ""),
            "sugarLabel": sugar_label,
            "sugarScore": sugar_score,
            "caffeineLabel": caffeine_label,
            "caffeineScore": caffeine_score,
            "caffeineMg": caffeine_mg,
            "closingTime": closing_time,
            "pickupZone": pickup_zone,
            "nonSpicy": "spicy" not in flavor_raw,
            "available": available,
            "imageUrl": str(raw.get("imageUrl") or ""),
        })

    budget_yuan = round(budget_cent / 100.0, 2) if isinstance(budget_cent, int) and budget_cent > 0 else 0
    forbid_chart, _ = _is_chart_forbidden(question, item_count=len(items_payload), items=items_payload)
    layout_route = select_layout_archetype_guidance(
        question,
        item_count=len(items_payload),
        items=items_payload,
    )
    base_exemplar = _select_openui_exemplar(
        question,
        budget_yuan=budget_yuan,
        forbid_chart=forbid_chart,
    )
    if base_exemplar is OPENUI_LANG_EXEMPLAR_COMPARE:
        ex_lock = "# @lock sku-1:1,sku-2:1 | title=3款无糖饮品关键参数对比"
    elif base_exemplar is OPENUI_LANG_EXEMPLAR_GROUP:
        ex_lock = "# @lock sku-1:2,sku-2:1 | budget=50元 | title=宿舍多人采购分配"
    elif base_exemplar is OPENUI_LANG_EXEMPLAR_STUDY_CAFFEINE:
        ex_lock = "# @lock sku-coffee-1:1,sku-tea-2:1 | budget=30元 | title=期末熬夜提神搭配"
    else:
        ex_lock = "# @lock sku-1:1,sku-2:1 | budget=30元 | title=30元夜宵搭配"
    chosen_exemplar = _inject_fast_lock_into_exemplar(base_exemplar, lock_comment=ex_lock)

    chart_rule_line = (
        f"   - **本轮图表禁令（严禁违反）**：{_IRON_CHART_BAN_RULE}；本轮禁止输出任何 `Chart(...)`，优先用极简卡片、`Table` 与校园微工具表达；严禁使用 `HtmlView` 或 `YouTube`。"
        if forbid_chart
        else f"   - **图表使用纪律**：{_IRON_CHART_BAN_RULE}；严禁使用 `HtmlView` 或 `YouTube`。"
    )
    catalog_json = json.dumps(
        {
            "budgetCent": budget_cent if isinstance(budget_cent, int) and budget_cent > 0 else None,
            "budgetYuan": budget_yuan,
            "candidates": items_payload,
        },
        ensure_ascii=False,
        separators=(",", ":"),
    )
    parts: list[str] = [
        "你是校园智能商城「校园买手 Agent」极速单轮直出通道。下方已附带服务端实时查库预核验的在售现货候选池。",
        "若候选池无法满足用户诉求（如点名特定型号无现货、缺核心品类或需额外查询门店政策/个人订单），**请在第一行单独顶格输出 `:::tool`**（不要输出其他任何正文），系统会立即无缝切换为多轮工具检索。",
        "若候选池已覆盖用户需求，你必须在 **单次流式回复** 中按以下严格顺序直出「1句无金额开场导语 + `:::iui` + `# @lock` 并发锁价指令 + OpenUI Lang 交互界面 + `:::end` + 1–2句买手收尾」：",
        "",
        f"## 本轮推荐布局：{layout_route['title']}（`{layout_route['archetype']}`）",
        f"- {layout_route['guidance']}",
        "",
        "## 强制单轮快锁输出协议（严禁最外层包裹 ```markdown 围栏）",
        "1. **极速开场导语（<0.8s 首字）**：仅输出 1 句简洁自然的中文；**在完成 `# @lock` 锁价前严禁在开场导语中出现具体 `¥` 金额、单价或库存数字**（例如写“已按预算与口味筛选出校内现货组合，可在下方实时调节件数与预算。”），严禁内部字段名与 Emoji 刷屏。",
        "2. **OpenUI Lang 交互块**：单独另起一行顶格输出 `:::iui`，紧接着严格按以下前两行起手：",
        "   - **第 1 行必须是 `root = Col([...])`**（自顶向下声明提升）；",
        "   - **第 2 行必须是标准 `#` 注释锁价指令**：`# @lock skuId1:qty1,skuId2:qty2 | budget=30元 | title=方案短标题`（也可使用 `budgetCent=3000` 显式传分值，例如 `# @lock sku-1:2,sku-2:1 | budget=30元 | title=30元夜宵搭配`；所选 `skuId` 必须全部来自下方候选池，且若用户有预算上限则必须保证 `sum(priceCent * qty) <= budget`；无明确预算上限时省略 `| budget=...`）；",
        "   - 后续行依次声明 `$budget` / `$sleepHour` / `$q1..$qN`、金额计算（`@Mul(priceYuan, $q1)` / `total = @Sum([...])`）、`Card([...])` 与 `CampusProductRow(...)` 等组件，结束后另起一行顶格输出 `:::end`；",
        "   - 必须使用下方候选池真实 `skuId`、`title`、`storeName`、`priceYuan`、`available`、`imageUrl`、`caffeineMg`、`closingTime`、`pickupZone`（缺失属性直接省略，严禁猜测或输出 `—` 占位行）；",
        "   - 若提问涉及熬夜/复习/早八/提神/咖啡/茶/睡得着且商品含 `caffeineMg > 0`，主动渲染 `CampusCaffeineSandbox(items, $sleepHour)`；若跨 ≥2 家门店或涉及自提/打烊时间，主动渲染 `CampusPickupRouteBar(stores)`；",
        chart_rule_line,
        "3. **精炼买手收尾**：在 `:::end` 后另起一行，用 1–2 句自然克制的中文点出核心取舍亮点（严禁复读商品清单，也不要输出套话式免责声明）。",
        "",
        OPENUI_LANG_COMPONENT_SPEC,
        "",
        "## 本轮服务端预核验校内现货候选池（只读数据源）",
        catalog_json,
    ]
    if isinstance(rolling_summary, dict) and rolling_summary:
        parts.extend([
            "",
            "## 早先会话结构化摘要（只读参考）",
            json.dumps(rolling_summary, ensure_ascii=False, separators=(",", ":")),
        ])
    if isinstance(user_preferences, dict) and user_preferences:
        parts.extend([
            "",
            "## 跨会话用户偏好提示（只读数据，当轮显式诉求优先）",
            json.dumps(user_preferences, ensure_ascii=False, separators=(",", ":")),
        ])
    if isinstance(ui_canvas_state, dict) and ui_canvas_state:
        parts.extend([
            "",
            "## 前端当前画布状态与实时 $variables（只读数据）",
            json.dumps(ui_canvas_state, ensure_ascii=False, separators=(",", ":")),
        ])
    if history:
        compact_hist = [
            {"role": str(h.get("role") or ""), "content": str(h.get("content") or "")[:300]}
            for h in history[-4:]
            if isinstance(h, dict) and h.get("role") in ("user", "assistant") and str(h.get("content") or "").strip()
        ]
        if compact_hist:
            parts.extend([
                "",
                "## 最近多轮对话脉络（只读参考）",
                json.dumps(compact_hist, ensure_ascii=False, separators=(",", ":")),
            ])
    parts.extend([
        "",
        "## 单轮并发快锁 OpenUI Lang 极简编辑风范例（严格对齐第 1 行 `root` + 第 2 行 `# @lock`）",
        chosen_exemplar,
    ])
    return "\n".join(parts)


def parse_fast_lock_directive(line: str) -> dict[str, Any] | None:
    """解析 OpenUI Lang 第 2 行并发锁价注释 `# @lock sku-1:2,sku-2:1 | budget=30元 | title=30元夜宵搭配`。

    确定性预算单位消歧规则：
    - `budgetCent` / `budget_cent`：始终按**分**解析为整数（拒绝 `元`/`块` 或带小数分的模糊值）；
    - `budget`：
      1) 带 `分` / `cent` / `cents` 后缀：按**分**解析为整数；
      2) 带 `元` / `块` 后缀、前导 `¥`/`￥`、或含小数点：按**元**解析并四舍五入为分；
      3) 裸整数且无单位：`<= 500` 按**元**解析（`round(num * 100)`），`> 500` 按**分**解析（兼容 `budget=3000`）。
    """
    if not line:
        return None
    m = _FAST_LOCK_LINE_RE.match(line.strip())
    if not m:
        return None
    body = m.group(1).strip()
    if not body:
        return None
    segments = [seg.strip() for seg in body.split("|") if seg.strip()]
    if not segments:
        return None

    items: list[dict[str, Any]] = []
    seen_skus: dict[str, int] = {}
    for raw_pair in re.split(r"[,，]+", segments[0]):
        pair = raw_pair.strip()
        if not pair:
            continue
        sep_idx = max(pair.rfind(":"), pair.rfind("："))
        if sep_idx != -1:
            sku_raw = pair[:sep_idx].strip().strip("\"'")
            qty_raw = pair[sep_idx + 1 :].strip().strip("\"'")
            try:
                qty = int(qty_raw)
            except ValueError:
                return None
        else:
            sku_raw = pair.strip().strip("\"'")
            qty = 1
        if not sku_raw or len(sku_raw) > 64 or any(c.isspace() or ord(c) < 32 for c in sku_raw):
            return None
        if qty <= 0:
            continue
        qty = min(20, qty)
        if sku_raw in seen_skus:
            idx = seen_skus[sku_raw]
            items[idx]["quantity"] = min(20, int(items[idx]["quantity"]) + qty)
        else:
            if len(items) >= 10:
                break
            seen_skus[sku_raw] = len(items)
            items.append({"skuId": sku_raw, "quantity": qty, "reason": "校内现货优选"})

    if not items:
        return None

    budget_cent: int | None = None
    plan_title = ""
    for seg in segments[1:]:
        if "=" not in seg:
            continue
        k, v = seg.split("=", 1)
        key = k.strip().lower()
        val = v.strip().strip("\"'")
        if not val:
            continue
        if key in ("budgetcent", "budget_cent"):
            try:
                low_val = val.lower()
                if any(u in val for u in ("元", "块", "¥", "￥")):
                    continue
                for suffix in ("cents", "cent", "分"):
                    if low_val.endswith(suffix):
                        low_val = low_val[: -len(suffix)].strip()
                        break
                if "." in low_val:
                    continue
                parsed_cent = int(low_val)
                if 1 <= parsed_cent <= 100_000_000:
                    budget_cent = parsed_cent
            except ValueError:
                pass
        elif key == "budget":
            try:
                raw_b = val.strip()
                low_b = raw_b.lower()
                has_yuan_prefix = raw_b.startswith(("¥", "￥"))
                if has_yuan_prefix:
                    raw_b = raw_b.lstrip("¥￥").strip()
                    low_b = raw_b.lower()
                if low_b.endswith("cents") or low_b.endswith("cent") or raw_b.endswith("分"):
                    if low_b.endswith("cents"):
                        num_str = raw_b[:-5].strip()
                    elif low_b.endswith("cent"):
                        num_str = raw_b[:-4].strip()
                    else:
                        num_str = raw_b[:-1].strip()
                    parsed_cent = int(num_str)
                elif has_yuan_prefix or raw_b.endswith(("元", "块")) or "." in raw_b:
                    num_str = raw_b.rstrip("元块").strip()
                    parsed_cent = int(round(float(num_str) * 100))
                else:
                    bare_int = int(raw_b)
                    parsed_cent = bare_int * 100 if 0 < bare_int <= _BUDGET_YUAN_MAX_BARE_INT else bare_int
                if 1 <= parsed_cent <= 100_000_000:
                    budget_cent = parsed_cent
            except ValueError:
                pass
        elif key in ("title", "plantitle", "plan_title"):
            plan_title = val[:60]

    out: dict[str, Any] = {
        "planTitle": plan_title or "校内现货搭配方案",
        "items": items,
        "renderMode": "intelligent_ui",
    }
    if budget_cent is not None:
        out["budgetCent"] = budget_cent
    return out


def _find_matching_paren(text: str, open_idx: int) -> int:
    depth = 0
    in_quote: str | None = None
    escaped = False
    n = len(text)
    i = open_idx
    while i < n:
        ch = text[i]
        if in_quote is not None:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == in_quote:
                in_quote = None
            i += 1
            continue
        if ch in ('"', "'"):
            in_quote = ch
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return -1


def _split_top_level_args(args_str: str) -> list[str]:
    if not args_str.strip():
        return []
    args: list[str] = []
    buf: list[str] = []
    depth_paren = 0
    depth_brack = 0
    depth_brace = 0
    in_quote: str | None = None
    escaped = False
    for ch in args_str:
        if in_quote is not None:
            buf.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == in_quote:
                in_quote = None
            continue
        if ch in ('"', "'"):
            in_quote = ch
            buf.append(ch)
        elif ch == "(":
            depth_paren += 1
            buf.append(ch)
        elif ch == ")":
            depth_paren = max(0, depth_paren - 1)
            buf.append(ch)
        elif ch == "[":
            depth_brack += 1
            buf.append(ch)
        elif ch == "]":
            depth_brack = max(0, depth_brack - 1)
            buf.append(ch)
        elif ch == "{":
            depth_brace += 1
            buf.append(ch)
        elif ch == "}":
            depth_brace = max(0, depth_brace - 1)
            buf.append(ch)
        elif ch == "," and depth_paren == 0 and depth_brack == 0 and depth_brace == 0:
            args.append("".join(buf).strip())
            buf = []
        else:
            buf.append(ch)
    if buf or args:
        args.append("".join(buf).strip())
    return args


def _unquote_string_literal(raw: str) -> str | None:
    s = (raw or "").strip()
    if len(s) >= 2 and s[0] == '"' and s[-1] == '"':
        try:
            decoded = json.loads(s)
            return decoded if isinstance(decoded, str) else None
        except Exception:
            return s[1:-1]
    if len(s) >= 2 and s[0] == "'" and s[-1] == "'":
        return s[1:-1]
    return None


def _rewrite_named_calls(
    text: str,
    targets: frozenset[str],
    replacer: Callable[[str, list[str]], str | None],
) -> str:
    """括号与字符串字面量感知的递归调用重写器，确保字符串内逗号与嵌套组件调用均零误伤。"""
    if not text or "(" not in text:
        return text
    out: list[str] = []
    n = len(text)
    i = 0
    in_quote: str | None = None
    escaped = False
    while i < n:
        ch = text[i]
        if in_quote is not None:
            out.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == in_quote:
                in_quote = None
            i += 1
            continue
        if ch in ('"', "'"):
            in_quote = ch
            out.append(ch)
            i += 1
            continue

        matched_name: str | None = None
        if ch == "@" or ch.isalpha() or ch == "_":
            prev_ok = (i == 0) or (not _IDENT_CHAR_RE.match(text[i - 1]))
            if prev_ok:
                j = i + 1
                while j < n and (text[j].isalnum() or text[j] == "_"):
                    j += 1
                cand = text[i:j]
                if cand in targets and j < n and text[j] == "(":
                    matched_name = cand
                    open_idx = j
        if matched_name is not None:
            close_idx = _find_matching_paren(text, open_idx)
            if close_idx != -1:
                inner_raw = text[open_idx + 1 : close_idx]
                inner_rewritten = _rewrite_named_calls(inner_raw, targets, replacer)
                args = _split_top_level_args(inner_rewritten)
                replaced = replacer(matched_name, args)
                if replaced is not None:
                    out.append(replaced)
                else:
                    out.append(f"{matched_name}({inner_rewritten})")
                i = close_idx + 1
                continue
        out.append(ch)
        i += 1
    return "".join(out)


def _extract_valid_price_cent(item: dict[str, Any] | None) -> int | None:
    if not isinstance(item, dict):
        return None
    raw = item.get("priceCent")
    if raw is None or isinstance(raw, bool):
        return None
    try:
        val = int(raw)
    except (TypeError, ValueError):
        return None
    return val if val > 0 else None


def _format_yuan_number(price_cent: int) -> str:
    return str(round(int(price_cent) / 100.0, 2))


def _format_yuan_label(price_cent: int) -> str:
    return f"¥{int(price_cent) / 100.0:.2f}"


def _parse_unit_label_cent(label: str) -> int | None:
    if not label:
        return None
    m = _UNIT_PRICE_NUM_RE.search(label)
    if not m:
        return None
    try:
        val = int(round(float(m.group(1)) * 100))
        return val if val > 0 else None
    except ValueError:
        return None


def _build_authority_index(authority: dict[str, Any]) -> tuple[dict[str, dict[str, Any]], list[dict[str, Any]]]:
    items_by_sku: dict[str, dict[str, Any]] = {}
    raw_by_sku = authority.get("itemsBySku")
    if isinstance(raw_by_sku, dict):
        for k, v in raw_by_sku.items():
            if isinstance(v, dict):
                items_by_sku[str(k)] = v
    raw_items = authority.get("items") if isinstance(authority.get("items"), list) else []
    if not items_by_sku:
        for it in raw_items:
            if isinstance(it, dict) and it.get("skuId"):
                items_by_sku[str(it["skuId"])] = it
    return items_by_sku, [it for it in raw_items if isinstance(it, dict)]


def _build_allowed_authority_values(
    authority: dict[str, Any],
    items_by_sku: dict[str, dict[str, Any]],
) -> tuple[set[int], set[int], set[int], set[int]]:
    allowed_price_cents: set[int] = set()
    summary_cents: set[int] = set()
    allowed_unit_cents: set[int] = set()
    allowed_stocks: set[int] = set()
    for key in ("totalCent", "budgetMaxCent"):
        raw = authority.get(key)
        if raw is not None and not isinstance(raw, bool):
            try:
                val = int(raw)
                if val > 0:
                    allowed_price_cents.add(val)
                    summary_cents.add(val)
            except (TypeError, ValueError):
                pass
    for it in items_by_sku.values():
        pc = _extract_valid_price_cent(it)
        if pc is not None:
            allowed_price_cents.add(pc)
            try:
                allowed_stocks.add(max(0, int(it.get("available") or 0)))
            except (TypeError, ValueError):
                pass
            unit_lbl = str(it.get("unitPriceLabel") or "").strip()
            uc = _parse_unit_label_cent(unit_lbl)
            if uc is not None:
                allowed_unit_cents.add(uc)
    return allowed_price_cents, summary_cents, allowed_unit_cents, allowed_stocks


def _collect_campus_row_var_bindings(text: str) -> dict[str, str]:
    """扫描文本中的 `CampusProductRow("skuId", ..., $qN)`，提取 `$qN -> skuId` 绑定映射。"""
    bindings: dict[str, str] = {}

    def _inspect(name: str, args: list[str]) -> str | None:
        if name == "CampusProductRow" and len(args) >= 6:
            sku_id = _unquote_string_literal(args[0])
            q_var = args[5].strip()
            if sku_id and q_var.startswith("$") and len(q_var) >= 2:
                bindings[q_var] = sku_id
        return None

    _rewrite_named_calls(text, frozenset({"CampusProductRow"}), _inspect)
    return bindings


def _collect_numeric_price_assignments(
    text: str,
    *,
    excluded_vars: set[str] | frozenset[str] = frozenset(),
) -> dict[str, str]:
    """扫描非注释行中的 `p1 = 13.9` 等数值单价变量赋值，供 `@Mul(p1, $qN)` 与 `p1 * $qN` 覆写校验。"""
    assigns: dict[str, str] = {}
    for line in (text or "").splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        m = _PRICE_ASSIGN_RE.match(line)
        if not m:
            continue
        var_name = m.group(2)
        if var_name in _NON_PRICE_VAR_NAMES or var_name in excluded_vars:
            continue
        assigns[var_name] = m.group(4)
    return assigns


def _rewrite_outside_strings_with_fn(text: str, fn: Callable[[str], str]) -> str:
    """仅对字符串字面量之外的表达式片段执行改写，避免误伤字符串文本。"""
    if not text:
        return text
    out: list[str] = []
    buf: list[str] = []
    in_quote: str | None = None
    escaped = False
    for ch in text:
        if in_quote is not None:
            out.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == in_quote:
                in_quote = None
            continue
        if ch in ('"', "'"):
            if buf:
                out.append(fn("".join(buf)))
                buf.clear()
            in_quote = ch
            out.append(ch)
            continue
        buf.append(ch)
    if buf:
        out.append(fn("".join(buf)))
    return "".join(out)


def _split_array_elements(arr_literal: str) -> list[str] | None:
    s = (arr_literal or "").strip()
    if len(s) < 2 or s[0] != "[" or s[-1] != "]":
        return None
    inner = s[1:-1]
    if not inner.strip():
        return []
    return _split_top_level_args(inner)


def _match_unique_item_by_title(text: str, items: list[dict[str, Any]]) -> dict[str, Any] | None:
    if not text:
        return None
    matched: dict[str, dict[str, Any]] = {}
    for it in items:
        sku_id = str(it.get("skuId") or "")
        title = str(it.get("title") or "").strip()
        if not sku_id or len(title) < 2:
            continue
        if title in text:
            matched[sku_id] = it
    if len(matched) == 1:
        return next(iter(matched.values()))
    return None


def _scrub_currency_and_stock_text(
    text: str,
    *,
    bound_item: dict[str, Any] | None,
    allowed_price_cents: set[int],
    summary_cents: set[int],
    allowed_unit_cents: set[int],
    allowed_stocks: set[int],
    force_bound_price: bool = False,
) -> str:
    if not text:
        return text

    def _repl_stock(m: re.Match[str]) -> str:
        if bound_item is not None:
            auth_stock = max(0, int(bound_item.get("available") or 0))
            return f"库存 {auth_stock}"
        try:
            stock_num = int(m.group(1))
        except ValueError:
            return "实时库存"
        return m.group(0) if stock_num in allowed_stocks else "实时库存"

    def _repl_unit_currency(m: re.Match[str]) -> str:
        num_str = m.group(2)
        try:
            cent = int(round(float(num_str) * 100))
        except ValueError:
            return "实时锁定价"
        if bound_item is not None:
            unit_lbl = str(bound_item.get("unitPriceLabel") or "").strip()
            unit_cent = _parse_unit_label_cent(unit_lbl)
            if unit_lbl and unit_cent is not None:
                if cent == unit_cent:
                    return m.group(0)
                return unit_lbl
            return "实时锁定价"
        return m.group(0) if cent in allowed_unit_cents else "实时锁定价"

    def _repl_currency(m: re.Match[str]) -> str:
        num_str = m.group(2)
        try:
            cent = int(round(float(num_str) * 100))
        except ValueError:
            return "实时锁定价"
        if bound_item is not None:
            bp = _extract_valid_price_cent(bound_item)
            if bp is None:
                return "实时锁定价"
            if force_bound_price:
                return _format_yuan_label(bp)
            if cent == bp or cent in summary_cents:
                return m.group(0)
            return _format_yuan_label(bp)
        return m.group(0) if cent in allowed_price_cents else "实时锁定价"

    cur = _STOCK_LITERAL_RE.sub(_repl_stock, text)
    # 先处理带 `/` 的折合单价（避免只替换前半段产生“实时锁定价/100ml”）
    if _CURRENCY_UNIT_LITERAL_RE.search(cur):
        rebuilt: list[str] = []
        pos = 0
        for um in _CURRENCY_UNIT_LITERAL_RE.finditer(cur):
            rebuilt.append(_CURRENCY_LITERAL_RE.sub(_repl_currency, cur[pos : um.start()]))
            rebuilt.append(_repl_unit_currency(um))
            pos = um.end()
        rebuilt.append(_CURRENCY_LITERAL_RE.sub(_repl_currency, cur[pos:]))
        cur = "".join(rebuilt)
    else:
        cur = _CURRENCY_LITERAL_RE.sub(_repl_currency, cur)
    return cur


def _extract_string_literals_in_expr(expr: str) -> list[str]:
    texts: list[str] = []
    n = len(expr)
    i = 0
    while i < n:
        ch = expr[i]
        if ch in ('"', "'"):
            j = i + 1
            escaped = False
            while j < n:
                cj = expr[j]
                if escaped:
                    escaped = False
                elif cj == "\\":
                    escaped = True
                elif cj == ch:
                    break
                j += 1
            if j < n:
                decoded = _unquote_string_literal(expr[i : j + 1])
                if decoded is not None:
                    texts.append(decoded)
                i = j + 1
                continue
        i += 1
    return texts


def _scrub_string_literals_in_expr(
    expr: str,
    scrub_fn: Callable[[str], str],
) -> tuple[str, bool]:
    if not expr or ('"' not in expr and "'" not in expr):
        return expr, False
    out: list[str] = []
    changed = False
    n = len(expr)
    i = 0
    while i < n:
        ch = expr[i]
        if ch in ('"', "'"):
            j = i + 1
            escaped = False
            while j < n:
                cj = expr[j]
                if escaped:
                    escaped = False
                elif cj == "\\":
                    escaped = True
                elif cj == ch:
                    break
                j += 1
            if j < n:
                raw_lit = expr[i : j + 1]
                decoded = _unquote_string_literal(raw_lit)
                if decoded is not None:
                    scrubbed = scrub_fn(decoded)
                    if scrubbed != decoded:
                        out.append(json.dumps(scrubbed, ensure_ascii=False))
                        changed = True
                    else:
                        out.append(raw_lit)
                else:
                    out.append(raw_lit)
                i = j + 1
                continue
        out.append(ch)
        i += 1
    return "".join(out), changed


def _collect_price_var_mul_targets(
    text: str,
    price_vars: dict[str, str],
    var_to_item: dict[str, dict[str, Any]],
    invalid_vars: set[str],
) -> dict[str, set[str]]:
    """收集 `price_var` 在 `@Mul` 或中缀 `*` 中配对乘以 `$qN` 时的权威单价集合。"""
    targets: dict[str, set[str]] = {}
    if not price_vars or not text:
        return targets

    def _record(pvar: str, qvar: str) -> None:
        if pvar not in price_vars:
            return
        if qvar in invalid_vars:
            targets.setdefault(pvar, set()).add("0")
        elif qvar in var_to_item:
            pc = _extract_valid_price_cent(var_to_item[qvar])
            targets.setdefault(pvar, set()).add(_format_yuan_number(pc) if pc is not None else "0")

    def _inspect_mul(name: str, args: list[str]) -> str | None:
        if name == "@Mul" and len(args) == 2:
            a0, a1 = args[0].strip(), args[1].strip()
            _record(a0, a1)
            _record(a1, a0)
        return None

    for line in text.splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        _rewrite_named_calls(line, frozenset({"@Mul"}), _inspect_mul)

        def _scan_code(seg: str) -> str:
            for m in _INFIX_MUL_VAR_LEFT_RE.finditer(seg):
                _record(m.group(1), m.group(3))
            for m in _INFIX_MUL_VAR_RIGHT_RE.finditer(seg):
                _record(m.group(3), m.group(1))
            return seg

        _rewrite_outside_strings_with_fn(line, _scan_code)

    return targets


def enforce_authoritative_campus_rows(
    openui_line: str,
    authority: dict[str, Any],
    *,
    var_sku_overrides: dict[str, str] | None = None,
    price_var_overrides: dict[str, str] | None = None,
) -> str:
    """权威价格/库存强制覆写门禁（两遍扫描全绑定防绕过）：
    - `CampusProductRow` 引用未锁定 SKU 或缺失/`<= 0` `priceCent` 时直接剥离为 `Caption("")`；
    - 覆写 `CampusProductRow` 单价、库存与 `subtitle` 中陈旧 `库存 N` / `¥X`；
    - 覆写 `@Mul`、中缀 `<num> * $qN` / `$qN * <num>`、以及变量承载单价 `p1 = 13.9` + `@Mul(p1, $qN)` / `p1 * $qN`；
    - 清理/对齐 `Table` 单元格与 `TextContent`/`Callout`/`Text`/`Caption`/`Title`/`Badge`/`Markdown` 中未核验 `¥X` / `库存 N`。
    """
    if not openui_line or not isinstance(authority, dict):
        return openui_line
    items_by_sku, raw_items = _build_authority_index(authority)
    if not items_by_sku:
        return openui_line

    allowed_price_cents, summary_cents, allowed_unit_cents, allowed_stocks = _build_allowed_authority_values(
        authority,
        items_by_sku,
    )
    valid_items = [it for it in items_by_sku.values() if _extract_valid_price_cent(it) is not None]

    # 两遍建立 `$qN -> authoritative item` 与无效 `$qN` 集合（显式绑定优先，禁止未锁定 SKU 回退至位置下标）
    inline_bindings = _collect_campus_row_var_bindings(openui_line)
    explicit_bindings: dict[str, str] = {}
    explicit_bindings.update(inline_bindings)
    if var_sku_overrides:
        explicit_bindings.update(var_sku_overrides)

    var_to_item: dict[str, dict[str, Any]] = {}
    invalid_vars: set[str] = set()
    for idx, it in enumerate(raw_items, start=1):
        pc = _extract_valid_price_cent(it)
        q_idx = f"$q{idx}"
        if q_idx not in explicit_bindings:
            if pc is not None:
                var_to_item[q_idx] = it
            else:
                invalid_vars.add(q_idx)
        slot = it.get("slot")
        if isinstance(slot, int) and slot >= 1:
            q_slot = f"$q{slot}"
            if q_slot not in explicit_bindings:
                if pc is not None:
                    var_to_item[q_slot] = it
                else:
                    invalid_vars.add(q_slot)

    for q_var, sku_id in explicit_bindings.items():
        auth_item = items_by_sku.get(sku_id)
        if auth_item is not None and _extract_valid_price_cent(auth_item) is not None:
            var_to_item[q_var] = auth_item
            invalid_vars.discard(q_var)
        else:
            var_to_item.pop(q_var, None)
            invalid_vars.add(q_var)

    excluded_for_price = set(var_to_item) | invalid_vars
    defined_price_vars = _collect_numeric_price_assignments(openui_line, excluded_vars=excluded_for_price)
    price_vars: dict[str, str] = {}
    if price_var_overrides:
        for k, v in price_var_overrides.items():
            if k not in _NON_PRICE_VAR_NAMES and k not in excluded_for_price:
                price_vars[k] = v
    price_vars.update(defined_price_vars)

    mul_targets = _collect_price_var_mul_targets(openui_line, price_vars, var_to_item, invalid_vars)
    unique_assign_rewrite: dict[str, str] = {}
    for pvar, price_set in mul_targets.items():
        if pvar in defined_price_vars and len(price_set) == 1:
            unique_assign_rewrite[pvar] = next(iter(price_set))

    def _auth_price_for_q(qvar: str) -> str | None:
        if qvar in invalid_vars:
            return "0"
        item = var_to_item.get(qvar)
        if item is None:
            return None
        pc = _extract_valid_price_cent(item)
        return _format_yuan_number(pc) if pc is not None else "0"

    call_targets = frozenset({"CampusProductRow", "@Mul", "Table"} | _TEXT_SCRUB_COMPONENTS)

    def _rewrite_auth_call(name: str, args: list[str]) -> str | None:
        if name == "CampusProductRow":
            if len(args) < 5:
                return 'Caption("")'
            sku_id = _unquote_string_literal(args[0])
            auth_item = items_by_sku.get(sku_id) if sku_id else None
            valid_pc = _extract_valid_price_cent(auth_item)
            if auth_item is None or valid_pc is None:
                return 'Caption("")'
            auth_price = _format_yuan_number(valid_pc)
            auth_stock = str(max(0, int(auth_item.get("available") or 0)))
            new_args = list(args)
            changed = False
            if new_args[3].strip() != auth_price:
                new_args[3] = auth_price
                changed = True
            if new_args[4].strip() != auth_stock:
                new_args[4] = auth_stock
                changed = True
            if len(new_args) >= 3:
                new_sub_arg, sub_changed = _scrub_string_literals_in_expr(
                    new_args[2],
                    lambda s: _scrub_currency_and_stock_text(
                        s,
                        bound_item=auth_item,
                        allowed_price_cents=allowed_price_cents,
                        summary_cents=summary_cents,
                        allowed_unit_cents=allowed_unit_cents,
                        allowed_stocks=allowed_stocks,
                        force_bound_price=True,
                    ),
                )
                if sub_changed:
                    new_args[2] = new_sub_arg
                    changed = True
            return f"CampusProductRow({', '.join(new_args)})" if changed else None

        if name == "@Mul" and len(args) == 2:
            a0, a1 = args[0].strip(), args[1].strip()
            if _NUM_LITERAL_RE.fullmatch(a0):
                ap = _auth_price_for_q(a1)
                if ap is not None and a0 != ap:
                    return f"@Mul({ap}, {a1})"
            elif _NUM_LITERAL_RE.fullmatch(a1):
                ap = _auth_price_for_q(a0)
                if ap is not None and a1 != ap:
                    return f"@Mul({a0}, {ap})"
            elif a0 in price_vars and a0 not in unique_assign_rewrite:
                ap = _auth_price_for_q(a1)
                if ap is not None and a0 != ap:
                    return f"@Mul({ap}, {a1})"
            elif a1 in price_vars and a1 not in unique_assign_rewrite:
                ap = _auth_price_for_q(a0)
                if ap is not None and a1 != ap:
                    return f"@Mul({a0}, {ap})"
            return None

        if name == "Table" and len(args) >= 2:
            rows = _split_array_elements(args[1])
            if rows is None:
                return None
            new_rows: list[str] = []
            tbl_changed = False
            for row_expr in rows:
                cells = _split_array_elements(row_expr)
                if cells is None:
                    new_rows.append(row_expr)
                    continue
                row_text = " ".join(s for cell in cells for s in _extract_string_literals_in_expr(cell))
                row_item = _match_unique_item_by_title(row_text, valid_items)
                new_cells: list[str] = []
                row_changed = False
                for cell in cells:
                    new_cell, cell_changed = _scrub_string_literals_in_expr(
                        cell,
                        lambda s, _ri=row_item: _scrub_currency_and_stock_text(
                            s,
                            bound_item=_ri,
                            allowed_price_cents=allowed_price_cents,
                            summary_cents=summary_cents,
                            allowed_unit_cents=allowed_unit_cents,
                            allowed_stocks=allowed_stocks,
                            force_bound_price=False,
                        ),
                    )
                    if cell_changed:
                        row_changed = True
                    new_cells.append(new_cell)
                if row_changed:
                    tbl_changed = True
                    new_rows.append(f"[{', '.join(new_cells)}]")
                else:
                    new_rows.append(row_expr)
            if tbl_changed:
                new_args = list(args)
                new_args[1] = f"[{', '.join(new_rows)}]"
                return f"Table({', '.join(new_args)})"
            return None

        if name in _TEXT_SCRUB_COMPONENTS and args:
            joined_text = " ".join(s for a in args for s in _extract_string_literals_in_expr(a))
            if ("¥" not in joined_text) and ("￥" not in joined_text) and ("库存" not in joined_text):
                return None
            call_item = _match_unique_item_by_title(joined_text, valid_items)
            new_args = list(args)
            comp_changed = False
            for idx, arg in enumerate(new_args):
                scrubbed_arg, arg_changed = _scrub_string_literals_in_expr(
                    arg,
                    lambda s, _ci=call_item: _scrub_currency_and_stock_text(
                        s,
                        bound_item=_ci,
                        allowed_price_cents=allowed_price_cents,
                        summary_cents=summary_cents,
                        allowed_unit_cents=allowed_unit_cents,
                        allowed_stocks=allowed_stocks,
                        force_bound_price=False,
                    ),
                )
                if arg_changed:
                    new_args[idx] = scrubbed_arg
                    comp_changed = True
            return f"{name}({', '.join(new_args)})" if comp_changed else None

        return None

    def _rewrite_infix_mul(code_seg: str) -> str:
        if "*" not in code_seg:
            return code_seg

        def _num_left(m: re.Match[str]) -> str:
            ap = _auth_price_for_q(m.group(3))
            if ap is not None and m.group(1) != ap:
                return f"{ap}{m.group(2)}{m.group(3)}"
            return m.group(0)

        def _num_right(m: re.Match[str]) -> str:
            ap = _auth_price_for_q(m.group(1))
            if ap is not None and m.group(3) != ap:
                return f"{m.group(1)}{m.group(2)}{ap}"
            return m.group(0)

        def _var_left(m: re.Match[str]) -> str:
            pvar, qvar = m.group(1), m.group(3)
            if pvar in price_vars and pvar not in unique_assign_rewrite:
                ap = _auth_price_for_q(qvar)
                if ap is not None:
                    return f"{ap}{m.group(2)}{qvar}"
            return m.group(0)

        def _var_right(m: re.Match[str]) -> str:
            qvar, pvar = m.group(1), m.group(3)
            if pvar in price_vars and pvar not in unique_assign_rewrite:
                ap = _auth_price_for_q(qvar)
                if ap is not None:
                    return f"{qvar}{m.group(2)}{ap}"
            return m.group(0)

        cur = _INFIX_MUL_NUM_LEFT_RE.sub(_num_left, code_seg)
        cur = _INFIX_MUL_NUM_RIGHT_RE.sub(_num_right, cur)
        cur = _INFIX_MUL_VAR_LEFT_RE.sub(_var_left, cur)
        cur = _INFIX_MUL_VAR_RIGHT_RE.sub(_var_right, cur)
        return cur

    # 逐行执行改写并保持原始换行符与注释行不变
    out_parts: list[str] = []
    for raw_line in openui_line.splitlines(keepends=True):
        if raw_line.endswith("\r\n"):
            body, nl = raw_line[:-2], "\r\n"
        elif raw_line.endswith("\n"):
            body, nl = raw_line[:-1], "\n"
        else:
            body, nl = raw_line, ""
        if not body.strip() or body.lstrip().startswith("#"):
            out_parts.append(raw_line)
            continue
        m_assign = _PRICE_ASSIGN_RE.match(body)
        if m_assign and m_assign.group(2) in unique_assign_rewrite:
            new_val = unique_assign_rewrite[m_assign.group(2)]
            body = f"{m_assign.group(1)}{m_assign.group(2)}{m_assign.group(3)}{new_val}{m_assign.group(5)}"
            out_parts.append(body + nl)
            continue
        cur = _rewrite_named_calls(body, call_targets, _rewrite_auth_call)
        cur = _rewrite_outside_strings_with_fn(cur, _rewrite_infix_mul)
        out_parts.append(cur + nl)
    return "".join(out_parts)


def _auto_close_unbalanced_delimiters(line: str) -> str:
    """自动闭合被截断语句末尾未闭合的引号与 `)` / `]` / `}`（绝不篡改合法语句）。"""
    stack: list[str] = []
    in_quote: str | None = None
    escaped = False
    pairs = {"(": ")", "[": "]", "{": "}"}
    closers = {")": "(", "]": "[", "}": "{"}
    for ch in line:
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
        elif ch in pairs:
            stack.append(ch)
        elif ch in closers:
            if stack and stack[-1] == closers[ch]:
                stack.pop()
    suffix = ""
    if in_quote is not None:
        suffix += in_quote
    while stack:
        suffix += pairs[stack.pop()]
    return line + suffix if suffix else line


def _replace_outside_strings(line: str, old: str, new: str) -> str:
    if old not in line:
        return line
    out: list[str] = []
    n = len(line)
    m = len(old)
    i = 0
    in_quote: str | None = None
    escaped = False
    while i < n:
        ch = line[i]
        if in_quote is not None:
            out.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == in_quote:
                in_quote = None
            i += 1
            continue
        if ch in ('"', "'"):
            in_quote = ch
            out.append(ch)
            i += 1
            continue
        if line.startswith(old, i):
            out.append(new)
            i += m
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def verify_and_hotpatch_openui_program(
    openui_code: str,
    authority: dict[str, Any],
    *,
    var_sku_overrides: dict[str, str] | None = None,
    price_var_overrides: dict[str, float] | None = None,
) -> tuple[str, list[str]]:
    """零阻塞流尾单句静态校验与热修复（<1ms 纯 Python，绝不阻断 token 流）：
    - 自动修复常见位置参数误写：`Card([...], 16, 12)` -> `Card([...])`、
      `Button(lbl, act, "secondary", "sm")` -> `Button(lbl, act, "outline", "primary", "sm")`、
      `Button(lbl, act, "primary", "sm")` -> `Button(lbl, act, "solid", "primary", "sm")`；
    - 修正 `@FormatNumber(` -> `@Format(`；
    - 剥离禁用组件 `HtmlView(...)` / `YouTube(...)` 为 `Caption("")`；
    - 自动闭合截断语句末尾缺失的 `)` / `]` / `}`；
    - 全程序复验 `CampusProductRow` 与 `@Mul` 权威锁价/库存。
    返回 `(patched_full_code, hotpatched_lines)`。
    """
    if not openui_code:
        return "", []
    ends_with_nl = openui_code.endswith("\n")
    raw_lines = openui_code.splitlines()

    # 预扫全程序建立精确 $qVar -> skuId 映射（融合流式期间已被剥离行的原始变量绑定）
    pre_closed_lines = [
        ln if (not ln.strip() or ln.lstrip().startswith("#")) else _auto_close_unbalanced_delimiters(ln)
        for ln in raw_lines
    ]
    joined_pre_closed = "\n".join(pre_closed_lines)
    merged_var_sku_overrides = {
        **(var_sku_overrides or {}),
        **_collect_campus_row_var_bindings(joined_pre_closed),
    }
    merged_price_var_overrides = {
        **(price_var_overrides or {}),
        **_collect_numeric_price_assignments(
            joined_pre_closed,
            excluded_vars=set(merged_var_sku_overrides),
        ),
    }

    def _hotpatch_call(name: str, args: list[str]) -> str | None:
        if name in ("HtmlView", "YouTube"):
            return 'Caption("")'
        if name == "Card":
            if len(args) >= 2 and _NUM_LITERAL_RE.fullmatch(args[1].strip()):
                return f"Card({args[0]})"
            if len(args) >= 3:
                has_pixel_gap = False
                for extra in args[2:]:
                    e = extra.strip()
                    if _NUM_LITERAL_RE.fullmatch(e):
                        try:
                            if float(e) > 6:
                                has_pixel_gap = True
                                break
                        except ValueError:
                            pass
                if has_pixel_gap:
                    if args[1].strip() == "null":
                        return f"Card({args[0]})"
                    return f"Card({args[0]}, {args[1]})"
            return None
        if name == "Button" and len(args) >= 3:
            a2 = args[2].strip()
            a3 = args[3].strip() if len(args) >= 4 else ""
            if len(args) == 4 and a3 in _BUTTON_SIZE_LITERALS:
                if a2 == '"secondary"':
                    return f'Button({args[0]}, {args[1]}, "outline", "primary", {a3})'
                if a2 == '"primary"':
                    return f'Button({args[0]}, {args[1]}, "solid", "primary", {a3})'
                if a2 == '"danger"':
                    return f'Button({args[0]}, {args[1]}, "solid", "danger", {a3})'
                if a2 == '"success"':
                    return f'Button({args[0]}, {args[1]}, "solid", "success", {a3})'
                if a2 in _BUTTON_VARIANT_LITERALS:
                    return f'Button({args[0]}, {args[1]}, {a2}, "primary", {a3})'
            elif len(args) == 3:
                if a2 == '"secondary"':
                    return f'Button({args[0]}, {args[1]}, "outline", "primary")'
                if a2 == '"primary"':
                    return f'Button({args[0]}, {args[1]}, "solid", "primary")'
                if a2 == '"danger"':
                    return f'Button({args[0]}, {args[1]}, "solid", "danger")'
            elif len(args) >= 5:
                if a2 == '"secondary"':
                    new_args = list(args)
                    new_args[2] = '"outline"'
                    return f"Button({', '.join(new_args)})"
                if a2 == '"primary"':
                    new_args = list(args)
                    new_args[2] = '"solid"'
                    return f"Button({', '.join(new_args)})"
        return None

    hotpatch_targets = frozenset({"HtmlView", "YouTube", "Card", "Button"})
    mid_lines: list[str] = []
    for orig_line, closed_line in zip(raw_lines, pre_closed_lines):
        if not orig_line.strip() or orig_line.lstrip().startswith("#"):
            mid_lines.append(orig_line)
            continue
        cur = _replace_outside_strings(closed_line, "@FormatNumber(", "@Format(")
        cur = _rewrite_named_calls(cur, hotpatch_targets, _hotpatch_call)
        mid_lines.append(cur)

    # 全程序统一执行两遍权威价格/库存/变量覆写与表格/文本净化
    joined_mid = "\n".join(mid_lines)
    auth_program = enforce_authoritative_campus_rows(
        joined_mid,
        authority,
        var_sku_overrides=merged_var_sku_overrides,
        price_var_overrides=merged_price_var_overrides,
    )
    patched_lines = auth_program.splitlines()
    hotpatched_lines: list[str] = [
        new_ln.strip()
        for orig_ln, new_ln in zip(raw_lines, patched_lines)
        if orig_ln.strip() and not orig_ln.lstrip().startswith("#") and new_ln != orig_ln
    ]

    patched_code = "\n".join(patched_lines) + ("\n" if ends_with_nl else "")
    return patched_code, hotpatched_lines
