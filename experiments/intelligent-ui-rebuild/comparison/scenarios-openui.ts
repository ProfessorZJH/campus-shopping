/**
 * Equivalent OpenUI-lang sources for Route A (#144 one-shot parse) and Route B
 * (native @openuidev/lang-core streaming parser + $var + Pratt expression evaluator)
 * comparison against Route C (Intelligent UI MDX-like + QuickJS-NG WASM).
 */

export const OPENUI_COUNTER_SOURCE = `$count = 0
root = Stack([title, metric, progress, controls])
title = Heading("交互式计数器", 2)
metric = Metric("当前计数", $count)
progress = Progress("计数进度", $count, 10)
controls = Row([btnDec, btnInc, btnReset])
btnDec = Button("-1 减少", "secondary")
btnInc = Button("+1 增加", "primary")
btnReset = Button("重置", "ghost")`;

export const OPENUI_DORM_BUDGET_SOURCE = `$people = 4
$budget = 200
$lampQty = 1
$boxQty = 2
$tissueQty = 2
$total = $lampQty * 69 + $boxQty * 24 + $tissueQty * 18
$perPerson = @Round($total / $people, 2)
$remaining = $budget - $total
root = Stack([title, sliders, metrics, bar])
title = Heading("宿舍采购预算计算器", 2)
sliders = Grid(2, [sPeople, sBudget])
sPeople = Slider("宿舍人数", 1, 8, $people)
sBudget = Slider("总预算", 50, 500, $budget)
metrics = Grid(3, [mTotal, mPer, mRem])
mTotal = Metric("采购总价", $total)
mPer = Metric("人均费用", $perPerson)
mRem = Metric("剩余预算", $remaining)
bar = Progress("预算占用率", $total, $budget)`;

export const OPENUI_STREAMING_BUDGET_BATCHES = [
  `$budget = 100
root = Stack([title, sliderCard])
title = Heading("宿舍预算流式交互演示", 2)
sliderCard = Stack([budgetSlider])
budgetSlider = Slider("宿舍总预算", 50, 400, $budget)`,
  `\n$members = 4
$perPerson = @Round($budget / $members, 2)
$remaining = $budget - 120
statsCard = Grid(3, [mBudget, mPer, mRem])
mBudget = Metric("继承的总预算", $budget)
mPer = Metric("人均预算", $perPerson)
mRem = Metric("结余", $remaining)`,
];
