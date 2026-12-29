"""Single-engine OpenUI Lang (`openui-lang-v1`) prompt contract, streaming splitter,
and authoritative LockedDraftSnapshot projection for Campus Shopping Intelligent UI.

Core invariants:
- Single active engine: `@openuidev/intelligent-ui-library@0.0.7` (50 safe atomic primitives)
  + 2 ultra-thin borderless campus interactive primitives (`QtyStepper`, `ProductThumb`)
  + pure authoritative host functions (`@Auth*`, `@LineTotal`, `@CartTotal`, `@AASplit`,
    `@CaffeineAt`, `@CaffeineSafeHour`, `@Yuan`).
- Free composition (no forced outer `Card` mold, no legacy fat `Campus*` widgets for new turns).
- Top-down hoisting (`root = Col([...])` first) with `# @lock` single-pass fast lock.
- All prices, unit prices (`unitPriceLabel`), structured `sugarLevel`/`caffeine`/`caffeineMg`/
  `closingTime`/`pickupZone` attributes, stock, and image URLs come strictly from Java/MySQL
  precomputed `LockedDraftSnapshot` (zero regex guessing from product titles).
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
from typing import Any

_UNIT_PRICE_NUM_RE = re.compile(r"(\d+(?:\.\d+)?)")
_OPENUI_ROOT_RE = re.compile(r"(?m)^\s*root\s*=\s*(?:Col|Card|Stack)\s*\(")
_FAST_LOCK_LINE_RE = re.compile(r"^\s*#\s*@lock\b\s*(.+?)\s*$", re.IGNORECASE)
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
_STUDY_CAFFEINE_KEYWORDS = ("熬夜", "期末", "刷题", "复习", "咖啡因", "睡", "早八", "凌晨")
_POLICY_QA_KEYWORDS = (
    "退款",
    "退货",
    "售后",
    "规则",
    "政策",
    "保修",
    "发票",
    "投诉",
    "客服",
    "营业时间",
    "几点开门",
    "几点关门",
    "怎么取",
)
_SOLDOUT_SWAP_KEYWORDS = ("售罄", "缺货", "卖完", "没货", "下架", "断货", "替代", "换一款", "平替")
_GROUP_AA_KEYWORDS = ("宿舍", "聚会", "看球", "人均", "AA", "社团", "分摊", "派对")
_MULTI_PEOPLE_RE = re.compile(r"(?:[2-9]|[1-9]\d|两|二|三|四|五|六|七|八|九|十|多)\s*(?:个)?人")
_EXPLICIT_WORKBENCH_KEYWORDS = ("预算滑块", "滑块", "滑杆", "可调工作台", "工作台", "凑单清单")
_COMPARE_KEYWORDS = ("对比", "比价", "横评", "哪个好", "哪款更划算", "怎么选", "区别", "甜度", "象限")
_VISUAL_COMPARISON_GUIDE = (
    "按需选用最清晰的视觉形式：对比数字差异可用 `Table`、`Chart` 或带刻度的 `Svg`，"
    "跨品类不强行硬塞柱状图，但也不要为了凑模板省掉真正能帮助理解数据的图表或示意图"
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


def _is_chart_forbidden(
    question: str,
    *,
    item_count: int = 0,
    items: list[dict[str, Any]] | None = None,
) -> tuple[bool, bool]:
    """不再一刀切禁用 Chart：由模型根据数据是否真正需要可视化比较来自主判断。"""
    q = (question or "").strip()
    explicit_chart_ask = any(k in q for k in _EXPLICIT_CHART_KEYWORDS)
    _ = (item_count, items)
    return False, explicit_chart_ask


def select_layout_archetype_guidance(
    question: str,
    *,
    item_count: int = 0,
    items: list[dict[str, Any]] | None = None,
) -> dict[str, str]:
    """根据用户意图动态路由至彼此迥异的轻量版式（自由原子组合，拒绝单一模板套壳）。"""
    q = (question or "").strip()
    _forbid_chart, explicit_chart_ask = _is_chart_forbidden(q, item_count=item_count, items=items)
    has_buy_or_pick = any(k in q for k in ("买", "推荐", "搭配", "凑单", "对比", "比价", "预算", "选", "换"))
    has_group_aa = any(k in q for k in _GROUP_AA_KEYWORDS) or bool(_MULTI_PEOPLE_RE.search(q))
    has_explicit_workbench = any(k in q for k in _EXPLICIT_WORKBENCH_KEYWORDS)
    has_sleep_decay = any(
        k in q for k in ("熬夜", "失眠", "睡", "代谢", "衰减", "曲线", "半衰期", "几点喝", "几点睡", "期末", "刷题", "复习", "凌晨")
    )
    has_compare = any(k in q for k in _COMPARE_KEYWORDS)

    if any(k in q for k in _POLICY_QA_KEYWORDS) and not has_buy_or_pick:
        return {
            "archetype": "policy_qa_prose",
            "title": "纯文字规则问答模式",
            "guidance": (
                "无需生成 UI 卡片！直接输出简洁自然的 Markdown 正文 + 可选 `>` 引用块说明关键规则，"
                "不输出滑块、商品行或多余容器。"
            ),
        }
    if (has_sleep_decay or (any(k in q for k in _STUDY_CAFFEINE_KEYWORDS) and not has_compare)) and not has_explicit_workbench:
        return {
            "archetype": "study_caffeine_svg",
            "title": "咖啡因代谢刻度曲线模式",
            "guidance": (
                "顶层 `root = Col([...])`（免套厚外框）：放 1 个入睡时间 `Slider` + 带 Y 轴刻度"
                "（`0/50/100/150/200mg`）的真实 `Svg` 衰减曲线（`Polyline` + `@CaffeineAt` + `50mg` 水平安全线 + 动态入睡竖线），"
                "下方用无框 `Row` + `ProductThumb` + `QtyStepper` 调节饮品，无需强制预算滑块。"
            ),
        }
    if any(k in q for k in _SOLDOUT_SWAP_KEYWORDS) and item_count <= 2 and not any(k in q for k in ("预算", "滑块", "凑单")):
        return {
            "archetype": "soldout_swap_row",
            "title": "售罄平替单行模式",
            "guidance": (
                "顶层 `root = Col([...])` 极简无外框：放 1 条紧凑无边框媒体行（`Row` + `ProductThumb` + "
                "行内 `Badge` + `QtyStepper`）+ 1 个一键切换/询问 `Button(@ToAssistant(...))`，禁止多余 KPI 或滑块。"
            ),
        }
    if has_group_aa and not has_explicit_workbench:
        return {
            "archetype": "dorm_party_aa_carousel",
            "title": "多人聚会 AA 横滑模式",
            "guidance": (
                "顶层 `root = Col([...])`：用 `IconButton(\"minus\"/\"plus\", ...)` 调节 `$people` 人数，"
                "直接展示实时 `@AASplit(total, $people)` 分摊文案，商品用横向 `Carousel` + `ProductThumb` + `QtyStepper` 呈现。"
            ),
        }
    if explicit_chart_ask or (not any(k in q for k in ("预算", "滑块", "凑单")) and any(k in q for k in ("象限", "趋势", "占比", "分布"))):
        return {
            "archetype": "chart_focus_canvas",
            "title": "图表主角画布模式",
            "guidance": (
                "顶层 `root = Col([...])`：以 `Chart(...)` 或带刻度 `Svg` 为视觉主角，"
                "上方仅放 1 行轻量 `SegmentedControl` / `Slider` 切换维度，严禁堆砌多余 KPI 盒。"
            ),
        }
    has_budget_intent = any(
        k in q for k in ("预算", "滑块", "滑杆", "凑单", "搭配")
    ) and not any(k in q for k in ("没设预算", "没有设预算", "没有预算", "无预算", "不设预算", "不限预算"))
    if any(k in q for k in _COMPARE_KEYWORDS) and not has_budget_intent:
        return {
            "archetype": "side_by_side_editorial",
            "title": "双栏对比 + 细节浮层模式",
            "guidance": (
                "顶层 `root = Col([...])` 无预算滑块：先用 `Grid([...], 2, 180, 3)` 并列展示关键差异与 `@AuthUnitLabel`，"
                "细节备注收进 `Popover(Icon(\"info\", \"sm\"), ...)`，下方放全宽极细 `Table`；"
                f"需要直观比较数值时可按需配 `Chart`（{_VISUAL_COMPARISON_GUIDE}）。"
            ),
        }
    if item_count <= 2 and not any(k in q for k in ("工作台", "滑块", "滑杆", "凑单", "预算", "清单")) and not re.search(r"\d+(?:\.\d+)?\s*元", q):
        return {
            "archetype": "inline_prose_calc",
            "title": "轻量无框直排模式",
            "guidance": (
                "无需外层 `Card`，顶层 `root = Col([...])` 直接排列标题、简短说明与无边框 `Row` 媒体行"
                "（`ProductThumb` + `@AuthTitle` + `@AuthPrice` + `QtyStepper`），保持克制呼吸感。"
            ),
        }
    return {
        "archetype": "budget_workbench_card",
        "title": "极简预算篮子模式",
        "guidance": (
            "顶层 `root = Col([...])`（不强制套外层 `Card`）：仅放 **1 处**克制的实时合计与预算进度条（拒绝重复 KPI 5 遍）、"
            "原生 `Slider`、轻量 `SegmentedControl` 快捷预设，以及通透无边框 `Row` 商品行"
            "（`ProductThumb` + 卖点 `Caption` + `@AuthPrice` + `QtyStepper`）。"
        ),
    }


def _load_official_openui_spec() -> str:
    spec_path = Path(__file__).with_name("official_openui_spec.txt")
    return spec_path.read_text(encoding="utf-8").strip()


OPENUI_LANG_COMPONENT_SPEC = _load_official_openui_spec()


OPENUI_LANG_EXEMPLAR_POLICY_QA = """校内自提点常规营业至当日门店登记打烊时间，未核销订单超过 15 分钟未付款会自动关闭并释放库存。

> 若收到商品临期、破损或漏配情况，请凭取件记录联系对应门店或校内客服处理；已核销取走的生鲜饮品一般不支持无理由退换。"""


OPENUI_LANG_EXEMPLAR_SOLDOUT_SWAP = """目标规格暂时缺货，已为你挑好同风味在售平替款，可直接调节件数或让我再帮你换一家更近的门店。

:::iui
root = Col([swapHead, itemRow, swapBtn])
$q1 = 1
swapHead = Row([Title("在售平替", "sm"), Badge("可即取", "success", "check")], 2, "center")
itemRow = Row([ProductThumb("sku-alt-1", 1), Caption(@AuthTitle("sku-alt-1") + " · " + @AuthSpec("sku-alt-1") + " · " + @AuthStore("sku-alt-1")), Spacer(), QtyStepper("sku-alt-1", $q1)], 3, "center")
swapBtn = Button("换一家更近门店看看", @ToAssistant("帮我找离教学楼更近的同风味平替"), "outline", "primary", "sm", "map-pin")
:::end

这款平替口味接近、取货更方便，不合适点一下就能继续换选。"""


OPENUI_LANG_EXEMPLAR_COMPARE = """已把两款饮品的关键差异并排摆开，单位成本差异一目了然，点小圆标可看规格备注。

:::iui
root = Col([cmpHead, pairGrid, cmpTable])
$q1 = 1
$q2 = 1
cmpHead = Row([Title("两款无糖饮品横评", "md"), Popover(Icon("info", "sm", "muted"), "所有价格与单位成本均随实时门店报价更新，点击右下步进器可直接调整件数。")], 2, "center")
pairGrid = Grid([colA, colB], 2, 180, 3)
colA = Box([ProductThumb("sku-1", 1.33), Caption(@AuthTitle("sku-1") + " · " + @AuthUnitLabel("sku-1")), QtyStepper("sku-1", $q1)], "col", 2, 3, "surface", "lg")
colB = Box([ProductThumb("sku-2", 1.33), Caption(@AuthTitle("sku-2") + " · " + @AuthUnitLabel("sku-2")), QtyStepper("sku-2", $q2)], "col", 2, 3, "surface", "lg")
cmpTable = Table(["商品", "规格", "门店", "单价", "折算成本"], [[@AuthTitle("sku-1"), @AuthSpec("sku-1"), @AuthStore("sku-1"), @Yuan(@AuthPrice("sku-1")), @AuthUnitLabel("sku-1")], [@AuthTitle("sku-2"), @AuthSpec("sku-2"), @AuthStore("sku-2"), @Yuan(@AuthPrice("sku-2")), @AuthUnitLabel("sku-2")]])
:::end

更看重耐喝和大容量选大容量原叶茶，随身便携或需要更清爽口感选小瓶款。"""


OPENUI_LANG_EXEMPLAR_GROUP = """宿舍聚会按人数实时平摊，点加减号调人数，左右横滑挑零食饮品即可。

:::iui
root = Col([partyHead, splitText, snackStrip])
$people = 4
$q1 = 2
$q2 = 1
$q3 = 1
total = @CartTotal("sku-1", $q1, "sku-2", $q2, "sku-3", $q3)
partyHead = Row([Title("宿舍聚会采购", "md"), Spacer(), IconButton("minus", @Set($people, @Clamp($people - 1, 1, 12)), "减少人数", "outline"), Text($people + " 人", "md", null, "semibold"), IconButton("plus", @Set($people, @Clamp($people + 1, 1, 12)), "增加人数", "outline")], 2, "center")
splitText = Text(@AASplit(total, $people) + " · 合计 " + @Yuan(total), "sm", "info", "semibold")
snackStrip = Carousel([s1, s2, s3], 210, 3)
s1 = Card([ProductThumb("sku-1", 1.33), Label(@AuthTitle("sku-1")), Text(@Yuan(@AuthPrice("sku-1")), "sm", null, "semibold"), QtyStepper("sku-1", $q1)], "soft")
s2 = Card([ProductThumb("sku-2", 1.33), Label(@AuthTitle("sku-2")), Text(@Yuan(@AuthPrice("sku-2")), "sm", null, "semibold"), QtyStepper("sku-2", $q2)], "soft")
s3 = Card([ProductThumb("sku-3", 1.33), Label(@AuthTitle("sku-3")), Text(@Yuan(@AuthPrice("sku-3")), "sm", null, "semibold"), QtyStepper("sku-3", $q3)], "soft")
:::end

横滑可按人数灵活增减份数，顶部会精确到分同步每人的 AA 分摊金额。"""


OPENUI_LANG_EXEMPLAR_STUDY_CAFFEINE = """拖动拟入睡时间滑块，可实时看到睡前咖啡因代谢残留是否落进 50mg 安睡线以下。

:::iui
root = Col([cafHead, sleepSlider, decaySvg, drinkRow1, drinkRow2])
$sleepHour = 24
$q1 = 1
$q2 = 0
doseMg = 185 * $q1 + 35 * $q2
elapsed = @Clamp($sleepHour - 18, 0, 10)
remMg = @CaffeineAt(doseMg, elapsed)
safeHr = @CaffeineSafeHour(doseMg, 18, 50)
safeLabel = (safeHr >= 24 ? "次日 " : "") + @Floor(safeHr % 24) + ":00"
mx = 36 + elapsed * 24.6
my = 120 - @Clamp(remMg, 0, 200) * 0.5
tone = remMg > 50 ? "danger" : "success"
curvePts = "36," + (120 - @Clamp(@CaffeineAt(doseMg, 0), 0, 200) * 0.5) + " 85.2," + (120 - @Clamp(@CaffeineAt(doseMg, 2), 0, 200) * 0.5) + " 134.4," + (120 - @Clamp(@CaffeineAt(doseMg, 4), 0, 200) * 0.5) + " 183.6," + (120 - @Clamp(@CaffeineAt(doseMg, 6), 0, 200) * 0.5) + " 232.8," + (120 - @Clamp(@CaffeineAt(doseMg, 8), 0, 200) * 0.5) + " 282," + (120 - @Clamp(@CaffeineAt(doseMg, 10), 0, 200) * 0.5)
cafHead = Row([Title("睡前咖啡因残留曲线", "md"), Spacer(), Badge("入睡约 " + remMg + "mg", tone)], 2, "center")
sleepSlider = Slider($sleepHour, 21, 28, 1, "拟入睡时间（18:00 饮用，24=00:00）", "点")
decaySvg = Svg([Line(36, 20, 36, 120, "faint", 1), Line(36, 120, 282, 120, "faint", 1), Line(36, 95, 282, 95, "success", 1, 0.7), SvgText("200mg", 32, 23, 9, "muted", "end"), SvgText("150mg", 32, 48, 9, "muted", "end"), SvgText("100mg", 32, 73, 9, "muted", "end"), SvgText("50mg", 32, 98, 9, "success", "end"), SvgText("0mg", 32, 123, 9, "muted", "end"), SvgText("18:00", 36, 134, 9, "muted", "middle"), SvgText("20:00", 85, 134, 9, "muted", "middle"), SvgText("22:00", 134, 134, 9, "muted", "middle"), SvgText("00:00", 184, 134, 9, "muted", "middle"), SvgText("02:00", 233, 134, 9, "muted", "middle"), SvgText("04:00", 282, 134, 9, "muted", "middle"), Polyline(curvePts, "none", "chart1", 2), Line(mx, 20, mx, 120, tone, 1.5, 0.8), Circle(mx, my, 4, tone), SvgText("安全约 " + safeLabel, @Clamp(mx, 80, 236), 14, 10, tone, "middle", "semibold")], "0 0 300 146", "咖啡因 5 小时半衰期衰减与拟入睡残留曲线")
drinkRow1 = Row([ProductThumb("sku-coffee-1", 1), Caption(@AuthTitle("sku-coffee-1") + " · 约 185mg"), Spacer(), QtyStepper("sku-coffee-1", $q1)], 3, "center")
drinkRow2 = Row([ProductThumb("sku-tea-2", 1), Caption(@AuthTitle("sku-tea-2") + " · 约 35mg"), Spacer(), QtyStepper("sku-tea-2", $q2)], 3, "center")
:::end

想稳睡又不犯困优先切到低因乌龙茶；如果今晚需要高强度冲刺再开冰萃美式并错开睡前时间。"""


OPENUI_LANG_EXEMPLAR_BUDGET = """已挑好预算内的清爽夜宵组合，可直接拖动滑块或一键切换搭配预设。

:::iui
root = Col([headBar, meterTrack, budgetSlider, presetCtrl, Divider(), item1, item2])
$budget = 30
$preset = "均衡"
$q1 = 1
$q2 = 1
total = @CartTotal("sku-1", $q1, "sku-2", $q2)
over = total > $budget
pct = @Clamp(@Percent(total, $budget), 0, 100)
headBar = Row([Title("夜宵搭配", "md"), Spacer(), Text(@Yuan(total) + " / " + @Yuan($budget), "md", over ? "danger" : "ink", "semibold", false, false, true)], 2, "center")
meterTrack = Box([Box([], "row", 0, 0, over ? "danger" : "info", "full", false, pct + "%", 6)], "row", 0, 0, "surface", "full", false, "100%", 6)
budgetSlider = Slider($budget, 10, 80, 1, "预算上限", "元")
presetCtrl = SegmentedControl($preset, ["均衡", "解馋", "加量"], true, @Set($q1, $preset == "解馋" ? 0 : ($preset == "加量" ? 2 : 1)), "搭配预设")
item1 = Row([ProductThumb("sku-1", 1), Col([Text(@AuthTitle("sku-1"), "sm", null, "semibold"), Caption("热食饱腹 · " + @AuthStore("sku-1"))], 1), Spacer(), Text(@Yuan(@AuthPrice("sku-1")), "sm", null, "semibold", false, false, true), QtyStepper("sku-1", $q1)], 3, "center")
item2 = Row([ProductThumb("sku-2", 1), Col([Text(@AuthTitle("sku-2"), "sm", null, "semibold"), Caption("零糖解腻 · " + @AuthStore("sku-2"))], 1), Spacer(), Text(@Yuan(@AuthPrice("sku-2")), "sm", null, "semibold", false, false, true), QtyStepper("sku-2", $q2)], 3, "center")
:::end

这套搭配主食管饱、无糖茶解腻，平替思路很稳，不想踩雷按当前件数就刚好合适。"""


OPENUI_LANG_EXEMPLARS: dict[str, str] = {
    "policy_qa": OPENUI_LANG_EXEMPLAR_POLICY_QA,
    "soldout_swap": OPENUI_LANG_EXEMPLAR_SOLDOUT_SWAP,
    "compare": OPENUI_LANG_EXEMPLAR_COMPARE,
    "group": OPENUI_LANG_EXEMPLAR_GROUP,
    "study_caffeine": OPENUI_LANG_EXEMPLAR_STUDY_CAFFEINE,
    "budget": OPENUI_LANG_EXEMPLAR_BUDGET,
}


def _select_openui_exemplar(
    question: str,
    *,
    budget_yuan: float,
    forbid_chart: bool = False,
) -> str:
    q = (question or "").strip()
    has_buy_or_pick = any(k in q for k in ("买", "推荐", "搭配", "凑单", "对比", "比价", "预算", "选", "换"))
    has_group_aa = any(k in q for k in _GROUP_AA_KEYWORDS) or bool(_MULTI_PEOPLE_RE.search(q))
    if any(k in q for k in _POLICY_QA_KEYWORDS) and not has_buy_or_pick:
        return OPENUI_LANG_EXEMPLAR_POLICY_QA
    if any(k in q for k in _STUDY_CAFFEINE_KEYWORDS):
        return OPENUI_LANG_EXEMPLAR_STUDY_CAFFEINE
    if any(k in q for k in _SOLDOUT_SWAP_KEYWORDS) and budget_yuan <= 0 and not has_group_aa:
        return OPENUI_LANG_EXEMPLAR_SOLDOUT_SWAP
    if has_group_aa:
        return OPENUI_LANG_EXEMPLAR_GROUP
    if not forbid_chart and any(k in q for k in _COMPARE_KEYWORDS) and budget_yuan <= 0:
        return OPENUI_LANG_EXEMPLAR_COMPARE
    return OPENUI_LANG_EXEMPLAR_BUDGET


def _common_composition_rules(
    *,
    budget_yuan: float,
    include_lock_line: bool,
    skip_lead_prose: bool = False,
) -> list[str]:
    lead_rule = (
        "1. **开场导语已在前序流输出**：本轮**严禁再写开场导语**，第一行必须直接顶格输出 `:::iui` 开始构建界面！"
        if skip_lead_prose
        else (
            "1. **极速开场导语**：仅输出 1 句简洁自然的中文；在完成 `# @lock` 锁价前**严禁在导语里出现具体 `¥` 金额、单价或库存数字**。"
            if include_lock_line
            else "1. **开场导语**：1 句简洁自然的中文；纯政策/规则/知识问答直接输出 Markdown + 可选引用块，无需输出 `:::iui`。"
        )
    )
    lock_rule = (
        "   - **第 2 行必须是标准 `#` 注释锁价指令**：`# @lock skuId1:qty1,skuId2:qty2 | budget=30元 | title=方案短标题`（凡界面中引用 `@Auth*`/`@CartTotal`/`@LineTotal` 的全部 `skuId` 都必须列入 `# @lock`；无明确预算上限时省略 `| budget=...`）；"
        if include_lock_line
        else ""
    )
    lines = [
        lead_rule,
        "2. **OpenUI Lang 自由原子组合块**（仅在需要交互/对比/可视化时输出；纯文字问答直接跳过）：另起一行顶格输出 `:::iui`，结束后另起一行顶格输出 `:::end`。",
        "   - **第 1 行必须是 `root = Col([...])`**（自顶向下声明提升，按问题自由组织层级与版式，**不要整页盲套单一厚外框卡片**）；",
    ]
    if lock_rule:
        lines.append(lock_rule)
    lines.extend([
        "   - **使用 50 个官方安全原子组件 + `QtyStepper(skuId, $qty)` + `ProductThumb(skuId, aspectRatio?)` + `@Auth*`/`@CartTotal`/`@LineTotal`/`@AASplit`/`@CaffeineAt`/`@CaffeineSafeHour`/`@Yuan` 自由组合**；**不要在新回合输出旧版厚重封装组件**；",
        "   - 金额与商品数据必须全部来自快照与主机函数（`@AuthTitle`/`@AuthPrice`/`@AuthUnitLabel`/`@AuthStock`/`@AuthStore`/`@AuthSpec`/`@CartTotal`/`@LineTotal`/`@Yuan`），**严禁在文本、表格、`Chart` 或 `Slider` 外硬编码任何未经快照证实的价格、总价、折扣或库存数字**；",
        f"   - {('本轮 `budgetYuan > 0`：仅放 **1 处**克制的实时合计与进度表达 + 原生 `Slider`，不要重复堆砌 5 次 KPI。' if budget_yuan > 0 else '本轮用户**未指定预算上限**（`budgetYuan <= 0`）：**不要渲染预算滑块或预算进度条**！')}",
        f"   - **图表与绘图**：{_VISUAL_COMPARISON_GUIDE}；熬夜/咖啡因/入睡问题优先用带 Y 轴刻度（`0/50/100/150/200mg`）和 `50mg` 安全线的 `Svg` + `@CaffeineAt` + `@CaffeineSafeHour`；",
        "   - **零工程师术语**：严禁输出“花费基准”“距花费线差”“已核验 X 款 · XXs”“原价与折扣信息需门店数据支持”“实时锁定价”等内部字眼；自然买手用语（“平替”“划算”“折算”“更轻”“解馋”“提神”“不踩雷”）可自然使用；",
        "   - **严禁**画与底部权威确认条重复的通栏“确认加购”主按钮；仅使用规范列出的安全组件与纯数学主机函数。",
        "3. **精炼买手收尾**：若输出了 `:::iui ... :::end`，在 `:::end` 后另起一行用 1–2 句自然克制的中文聚焦口味/规格/咖啡因/自提取舍（**严禁在收尾文案硬编码 `¥` 价格或库存数字**）。",
    ])
    return lines


def build_openui_lang_single_stream_prompt(
    question: str,
    locked_draft: dict[str, Any],
    authority: dict[str, Any],
    *,
    skip_lead_prose: bool = False,
) -> str:
    """构建单引擎 OpenUI Lang 流式单流提示词：1 次 LLM 流式完成 `lead_md` + 可选 `:::iui ... :::end` + `tail_md`。"""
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
            "available": max(0, int(it["available"])) if it.get("available") is not None else 0,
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
    return "\n".join(
        [
            "本轮推荐方案已完成校内权威数据锁定。请在 **单次流式回复** 中输出自然导语与最贴合问题的 OpenUI Lang 原子界面（纯文字规则问答可不输出 `:::iui` 卡片）：",
            "",
            f"## 本轮推荐版式：{layout_route['title']}（`{layout_route['archetype']}`）",
            f"- {layout_route['guidance']}",
            "",
            "## 输出约定（严禁最外层包裹 ```markdown 围栏）",
            *_common_composition_rules(
                budget_yuan=budget_yuan,
                include_lock_line=False,
                skip_lead_prose=skip_lead_prose,
            ),
            "",
            OPENUI_LANG_COMPONENT_SPEC,
            "",
            "## 当前已锁定的权威校内商品快照（只读数据源）",
            catalog_json,
            "",
            "## 参考结构示意（按问题自由演变，不要照搬固定外壳）",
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
      `:::iui` or `:::tool`.
    - Strips outer `:::iui` and `:::end` delimiter lines so inner OpenUI Lang source streams cleanly
      line-by-line to the browser renderer.
    """

    _IUI_OPEN_LINE_RE = re.compile(r"^[ \t]{0,3}:::iui(?=[ \t\r\n]|$)[^\n]*\n")
    _IUI_OPEN_EOF_RE = re.compile(r"^[ \t]{0,3}:::iui(?=[ \t\r]|$)[^\n]*$")
    _IUI_END_LINE_RE = re.compile(r"^[ \t]{0,3}:::end(?=[ \t\r\n]|$)")
    _TOOL_FALLBACK_LINE_RE = re.compile(r"^[ \t]{0,3}:::tool(?=[ \t\r\n]|$)[^\n]*\n")
    _TOOL_FALLBACK_EOF_RE = re.compile(r"^[ \t]{0,3}:::tool(?=[ \t\r]|$)[^\n]*$")
    _OPEN_HEADER_WAIT_NL_RE = re.compile(r"^:::(?:iui|tool)(?:[ \t\r][^\n]{0,24})?$")

    def __init__(self) -> None:
        self.phase: str = "lead"  # 'lead' | 'ui' | 'tail'
        self._buf: str = ""
        self._at_line_start: bool = True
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
            ":::iui".startswith(stripped) or ":::tool".startswith(stripped)
        ):
            return True
        return bool(cls._OPEN_HEADER_WAIT_NL_RE.match(stripped))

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
                        continue
                    self._emit_lead(events, line)
                    self._at_line_start = True
                    continue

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
                if not self._ui_buf and self._IUI_OPEN_LINE_RE.match(line):
                    continue
                self._ui_buf.append(line)
                events.append(("ui_chunk", line))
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
    """构建单轮并发快锁提示词：1 次 LLM 流式输出 `lead_md`（不含具体金额）+ 按需 `:::iui` + `# @lock` + OpenUI Lang + `tail_md`。"""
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
        unit_label = str(raw.get("unitPriceLabel") or "")
        unit_cent = _parse_unit_price_cent(unit_label, 0)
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
            "unitPriceLabel": unit_label,
            "unitPriceYuan": round(unit_cent / 100.0, 2) if unit_cent else None,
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
    if base_exemplar is OPENUI_LANG_EXEMPLAR_POLICY_QA:
        chosen_exemplar = base_exemplar
    elif base_exemplar is OPENUI_LANG_EXEMPLAR_SOLDOUT_SWAP:
        chosen_exemplar = _inject_fast_lock_into_exemplar(
            base_exemplar,
            lock_comment="# @lock sku-alt-1:1 | title=在售平替",
        )
    elif base_exemplar is OPENUI_LANG_EXEMPLAR_COMPARE:
        chosen_exemplar = _inject_fast_lock_into_exemplar(
            base_exemplar,
            lock_comment="# @lock sku-1:1,sku-2:1 | title=两款无糖饮品横评",
        )
    elif base_exemplar is OPENUI_LANG_EXEMPLAR_GROUP:
        chosen_exemplar = _inject_fast_lock_into_exemplar(
            base_exemplar,
            lock_comment="# @lock sku-1:2,sku-2:1,sku-3:1 | title=宿舍聚会采购",
        )
    elif base_exemplar is OPENUI_LANG_EXEMPLAR_STUDY_CAFFEINE:
        chosen_exemplar = _inject_fast_lock_into_exemplar(
            base_exemplar,
            lock_comment="# @lock sku-coffee-1:1,sku-tea-2:0 | title=睡前咖啡因残留曲线",
        )
    else:
        chosen_exemplar = _inject_fast_lock_into_exemplar(
            base_exemplar,
            lock_comment="# @lock sku-1:1,sku-2:1 | budget=30元 | title=夜宵搭配",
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
        "若候选池已覆盖用户需求，请在 **单次流式回复** 中输出「1句无金额开场导语 + 按需 `:::iui`（第 1 行 `root = Col([...])` + 第 2 行 `# @lock`）+ 1–2句买手收尾」（纯文字政策问答可直接输出 Markdown + 引用块，无需 UI 卡片）：",
        "",
        f"## 本轮推荐版式：{layout_route['title']}（`{layout_route['archetype']}`）",
        f"- {layout_route['guidance']}",
        "",
        "## 强制单轮快锁输出协议（严禁最外层包裹 ```markdown 围栏）",
        *_common_composition_rules(
            budget_yuan=budget_yuan,
            include_lock_line=True,
        ),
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
        "## 参考结构示意（第 1 行 `root` + 第 2 行 `# @lock`，按问题自由组合原子组件）",
        chosen_exemplar,
    ])
    return "\n".join(parts)


def parse_fast_lock_directive(line: str) -> dict[str, Any] | None:
    """解析 OpenUI Lang 第 2 行并发锁价注释 `# @lock sku-1:2,sku-2:1 | budget=30元 | title=30元夜宵搭配`。

    确定性预算单位消歧规则：
    - `budgetCent` / `budget_cent`：始终按**分**解析为整数（拒绝 `元`/`块` 或带小数分的模糊值）；
    - `budget`：
      1) 带 `分` / `cent` / `cents` 后缀：按**分**解析为整数；
      2) 其余情况（带 `元`/`块`、前导 `¥`/`￥`、小数、或任意裸整数）：一律按**元**解析并四舍五入为分（彻底消除 `1000` 跳变断崖）。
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
                    if bare_int <= 0:
                        continue
                    parsed_cent = bare_int * 100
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


from .iui_authority_guard import (  # noqa: E402,F401
    _collect_campus_row_var_bindings,
    _collect_numeric_price_assignments,
    collect_auth_derived_vars,
    enforce_authoritative_campus_rows,
    sanitize_prose_with_authority,
    verify_and_hotpatch_openui_program,
)
