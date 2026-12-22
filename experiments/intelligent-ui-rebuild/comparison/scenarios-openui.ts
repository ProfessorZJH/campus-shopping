import type { CapabilitySupportStatus } from './openuiRuntimeAdapter.ts';

/**
 * Full-effort OpenUI Lang sources for ALL 6 shared benchmark tasks using official
 * `@openuidev/lang-core@1.3.1/runtime` reactive `$var`, Pratt expressions, 14 `@` built-ins,
 * and declarative `Action([Set(...), Reset(...)])`.
 *
 * Every capability classification below is empirically tested in `tests/openui-route-b.test.ts`
 * and grounded in `@openuidev/lang-core@1.3.1/dist/runtime.mjs` & `validation-DA3o_HZM.mjs`.
 */

export interface OpenUiComparisonTask {
  id: string;
  title: string;
  source: string;
  batches?: string[];
  routeBStatus: CapabilitySupportStatus;
  routeCEquivalentId: string;
  evidenceNote: string;
}

// 1. Counter (Full ActionPlan @Set/@Reset + conditional disabled + derived double)
export const OPENUI_COUNTER_SOURCE = `$count = 0
root = Stack("counter-root", [title, metrics, bar, controls])
title = Heading("h-counter", "交互式计数器 (OpenUI Route B)", 2)
metrics = Grid("m-grid", 2, [mVal, mDouble])
mVal = Metric("counter-value", "当前计数", $count, $count == 0 ? "初始值" : ($count >= 10 ? "已达上限" : "可继续调整"))
mDouble = Metric("counter-double", "二倍派生值", $count * 2, "OpenUI Pratt 表达式")
bar = Progress("counter-progress", "计数进度 (0-10)", $count, 10)
controls = Row("btn-row", [btnDec, btnInc, btnReset])
btnDec = Button("btn-dec", "-1 减少", "secondary", $count <= 0, @Set($count, $count - 1))
btnInc = Button("btn-inc", "+1 增加", "primary", $count >= 10, @Set($count, $count + 1))
btnReset = Button("btn-reset", "重置", "ghost", $count <= 0, @Reset($count))`;

// 2. Dorm Budget Calculator (Same inputs: people=4, budget=200, lamp=1*69, box=2*24, tissue=2*18)
export const OPENUI_DORM_BUDGET_SOURCE = `$people = 4
$budget = 200
$lampQty = 1
$boxQty = 2
$tissueQty = 2
totalPrice = $lampQty * 69 + $boxQty * 24 + $tissueQty * 18
perPerson = @Round(totalPrice / ($people > 0 ? $people : 1), 2)
remaining = $budget - totalPrice
isOver = remaining < 0
root = Stack("budget-root", [title, sliders, steppers, metrics, bar, overAlert])
title = Heading("h-budget", "宿舍采购预算计算器 (OpenUI Route B)", 2)
sliders = Grid("s-grid", 2, [sPeople, sBudget])
sPeople = Slider("slider-people", "宿舍人数", 1, 8, 1, $people)
sBudget = Slider("slider-budget", "总预算", 50, 500, 10, $budget)
steppers = Row("steppers-row", [btnLampDec, txtLamp, btnLampInc])
btnLampDec = Button("lamp-dec", "-", "secondary", $lampQty <= 0, @Set($lampQty, $lampQty - 1))
txtLamp = Text("lamp-qty", $lampQty)
btnLampInc = Button("lamp-inc", "+", "primary", false, @Set($lampQty, $lampQty + 1))
metrics = Grid("m-grid", 3, [mTotal, mPer, mRem])
mTotal = Metric("metric-total", "采购总价", totalPrice, "元")
mPer = Metric("metric-per-person", "人均费用", perPerson, "元/人")
mRem = Metric("metric-remaining", "剩余预算", remaining, isOver ? "已超支" : "预算充足")
bar = Progress("budget-progress", "预算占用率", totalPrice, $budget > 0 ? $budget : 1)
overAlert = isOver ? Alert("over-budget-alert", "warning", "预算超出提醒", "当前超出预算") : Text("ok-hint", "预算范围内")`;

// 3. Weighted Product Scoring (Same 3 experimental fixtures + @Sort desc + @First + @Each)
export const OPENUI_WEIGHTED_SCORING_SOURCE = `$wPrice = 50
$wBattery = 30
$wComfort = 20
wSum = $wPrice + $wBattery + $wComfort
safeSum = wSum > 0 ? wSum : 1
scored = [
  { id: "fx-a", name: "AirLite 降噪款 [Fixture A]", price: 199, score: @Round((92 * $wPrice + 76 * $wBattery + 80 * $wComfort) / safeSum, 1) },
  { id: "fx-b", name: "EndurePro 长续航款 [Fixture B]", price: 299, score: @Round((68 * $wPrice + 98 * $wBattery + 84 * $wComfort) / safeSum, 1) },
  { id: "fx-c", name: "CloudFit 舒适款 [Fixture C]", price: 259, score: @Round((78 * $wPrice + 82 * $wBattery + 96 * $wComfort) / safeSum, 1) }
]
ranked = @Sort(scored, "score", "desc")
topItem = @First(ranked)
root = Stack("scoring-root", [title, sliders, topMetric, rows])
title = Heading("h-score", "商品权重评分 (OpenUI Route B)", 2)
sliders = Grid("w-grid", 3, [sP, sB, sC])
sP = Slider("w-price", "价格权重", 0, 100, 5, $wPrice)
sB = Slider("w-battery", "续航权重", 0, 100, 5, $wBattery)
sC = Slider("w-comfort", "舒适度权重", 0, 100, 5, $wComfort)
topMetric = Metric("top-choice", "当前综合第一名", topItem.name, "综合得分")
rows = Stack("rank-list", @Each(ranked, "r", Row("rank-row", [Text("r-name", r.name), Badge("r-score", r.score, "neutral")])))`;

// 4. Conditional Form (Dynamic fields via ternary + boolean validation; note: no String.trim/length builtins in lang-core)
export const OPENUI_CONDITIONAL_FORM_SOURCE = `$formType = "repair"
$dormRoom = ""
$issueDesc = ""
$studySeats = "4"
$studyDate = ""
$deviceName = ""
$agreePolicy = false
$submitted = false
repairInvalid = $dormRoom == "" || $issueDesc == ""
studyInvalid = $studySeats == "" || $studyDate == ""
equipInvalid = $deviceName == ""
fieldInvalid = $formType == "repair" ? repairInvalid : ($formType == "study-room" ? studyInvalid : equipInvalid)
isValid = !fieldInvalid && $agreePolicy
root = Stack("form-root", [title, typeSelect, dynamicFields, policyChk, statusBox, actions])
title = Heading("h-form", "校园服务动态表单 (OpenUI Route B)", 2)
typeSelect = Select("form-type", "申请类型", $formType, [{ label: "宿舍报修", value: "repair" }, { label: "研讨室预约", value: "study-room" }, { label: "实验设备借用", value: "equipment" }])
dynamicFields = $formType == "repair" ? Stack("f-repair", [Input("input-dorm", "宿舍房号", $dormRoom, "楼栋房号"), Input("input-issue", "故障描述", $issueDesc, "故障描述")]) : ($formType == "study-room" ? Stack("f-study", [Input("input-seats", "预约人数", $studySeats, "2-12"), Input("input-date", "预约日期", $studyDate, "日期")]) : Stack("f-equip", [Input("input-device", "借用设备", $deviceName, "设备名")]))
policyChk = Checkbox("chk-policy", "我已阅读并遵守规范", $agreePolicy)
statusBox = $submitted && isValid ? Alert("form-success", "success", "本地校验通过", "已生成申请草稿") : (fieldInvalid ? Alert("form-error", "warning", "校验未通过", "请补全必填字段") : Text("form-ready", "请勾选规范后提交"))
actions = Row("form-actions", [Button("btn-submit", "提交草稿", "primary", !isValid, @Set($submitted, true))])`;

// 5. Expense Split (Partial: @Count + @Filter delete + uniform @Round works; NO native array append or index-based 1-cent remainder distribution in lang-core 14 builtins)
export const OPENUI_EXPENSE_SPLIT_SOURCE = `$total = 100
$members = [{ id: "m1", name: "同学 A" }, { id: "m2", name: "同学 B" }, { id: "m3", name: "同学 C" }]
memberCount = @Count($members)
invalidTotal = $total < 0
evenShare = !invalidTotal && memberCount > 0 ? @Round($total / memberCount, 2) : 0
root = Stack("split-root", [title, metrics, zeroAlert, memberRows])
title = Heading("h-split", "费用分摊 (OpenUI Route B)", 2)
metrics = Grid("split-metrics", 3, [Metric("split-count", "参与人数", memberCount), Metric("split-total", "有效总额", invalidTotal ? 0 : $total), Metric("split-even", "均摊近似值", evenShare, "无法按索引分厘配平")])
zeroAlert = memberCount == 0 ? Alert("zero-member-alert", "warning", "当前无参与成员", "已规避除零") : Text("split-ok", "可移除现有成员")
memberRows = Stack("member-list", @Each($members, "m", Row("m-row", [Text("m-name", m.name), Button("btn-remove", "移除", "danger", false, @Set($members, @Filter($members, "id", "!=", m.id)))])))`;

// 6. Streaming State Preservation (2 batches; official runtime.mjs:8,537 blocks triggerAction during isStreaming=true, while direct store.set is empirically tested!)
export const OPENUI_STREAMING_BUDGET_BATCHES = [
  `$budget = 100
root = Stack("stream-root", [title, sliderCard])
title = Heading("h-stream", "宿舍预算流式交互演示 (OpenUI Route B)", 2)
sliderCard = Stack("stream-top", [Slider("budget-slider", "宿舍总预算", 50, 400, 10, $budget), Text("live-budget-text", $budget)])
`,
  `$members = 4
perPerson = @Round($budget / $members, 2)
remaining = $budget - 120
root = Stack("stream-root", [title, sliderCard, statsCard])
statsCard = Grid("stream-stats", 3, [Metric("stream-metric-budget", "继承的总预算", $budget), Metric("stream-metric-per-person", "人均预算 (4人)", perPerson), Metric("stream-metric-remaining", "扣除基础项结余", remaining)])
`,
];

export const OPENUI_COMPARISON_TASKS: OpenUiComparisonTask[] = [
  {
    id: 'counter',
    title: '任务 1：计数器',
    source: OPENUI_COUNTER_SOURCE,
    routeBStatus: 'SUPPORTED',
    routeCEquivalentId: 'counter',
    evidenceNote: 'Action([Set($count, $count +/- 1)]) + Reset([$count]) + 条件禁用在 @openuidev/lang-core@1.3.1 原生运行时完整通过。',
  },
  {
    id: 'dorm-budget',
    title: '任务 2：宿舍预算计算器',
    source: OPENUI_DORM_BUDGET_SOURCE,
    routeBStatus: 'SUPPORTED',
    routeCEquivalentId: 'dorm-budget',
    evidenceNote: '滑块 reactive($var) + 按钮 Set($lampQty) + @Round 派生与超支条件警告全部通过。',
  },
  {
    id: 'product-scoring',
    title: '任务 3：加权评分与动态排序',
    source: OPENUI_WEIGHTED_SCORING_SOURCE,
    routeBStatus: 'SUPPORTED',
    routeCEquivalentId: 'product-scoring',
    evidenceNote: '使用内联对象数组表达式 + @Round + @Sort(scored, "score", "desc") + @First + @Each 完整实现动态重排。',
  },
  {
    id: 'dynamic-form',
    title: '任务 4：条件表单与校验',
    source: OPENUI_CONDITIONAL_FORM_SOURCE,
    routeBStatus: 'PARTIALLY_SUPPORTED',
    routeCEquivalentId: 'dynamic-form',
    evidenceNote: '三目条件字段切换、布尔必填与提交按钮禁用可工作；但内置 14 函数缺少字符串 trim()/length/Number 范围解析，无法表达“去除空格后不少于 4 字符”或字符串输入转数值范围校验（除非宿主额外 defineFunction）。',
  },
  {
    id: 'expense-split',
    title: '任务 5：费用分摊（动态增删与分厘配平）',
    source: OPENUI_EXPENSE_SPLIT_SOURCE,
    routeBStatus: 'PARTIALLY_SUPPORTED',
    routeCEquivalentId: 'expense-split',
    evidenceNote: '支持 @Count 零人保护、@Filter 移除已有成员与均摊近似值；但 lang-core 内置 14 函数（validation-DA3o_HZM.mjs:231-391）无数组追加（concat/push）且 @Each 不暴露索引变量，无法原生实现“动态新增成员”与“100/3 -> 33.34+33.33+33.33 精确分厘配平”。',
  },
  {
    id: 'streaming-state-preservation',
    title: '任务 6：流式状态保持',
    source: OPENUI_STREAMING_BUDGET_BATCHES.join(''),
    batches: OPENUI_STREAMING_BUDGET_BATCHES,
    routeBStatus: 'PARTIALLY_SUPPORTED',
    routeCEquivalentId: 'streaming-state-preservation',
    evidenceNote: '源码与实测共同验证（runtime.d.mts:66, runtime.mjs:537-538）：(a) 官方 RendererView.isStreaming 在流式期为 true（官方组件据此禁用交互），且分帧协议（]]>openui:content）下 bundleBlocked=true 阻断 triggerAction；(b) 但在非分帧 OpenUI Lang 下，若自定义 Vue 控件忽略 view.isStreaming 直接写入 view.store.set($budget, 200)（非 pristine），实测 Store 在 Batch 2 到达后确实保持 200 且新指标读取 200/50/80。',
  },
];
