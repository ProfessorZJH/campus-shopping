import { NEGATIVE_FIXTURES, POSITIVE_FIXTURES } from './negativeFixtures.ts';
import type { NegativeFixture, OpenEndedReviewFixture, PositiveFixture } from './types.ts';

/**
 * Additional 11 Positive Fixtures (T10..T20) completing full 20/20 task coverage
 * alongside the 9 existing POSITIVE_FIXTURES (T01..T09).
 */
export const EXTRA_POSITIVE_FIXTURES_T10_T20: readonly PositiveFixture[] = [
  {
    id: 'POS_10_DORM_ELECTRICITY',
    title: 'T10: Dorm Electricity Tiered Tariff Estimator',
    taskId: 'T10',
    scenarioId: 't10-dorm-electricity',
    description: 'Tiered electricity bill calculator with base kWh, AC days, and roommate split.',
    source: `## 宿舍阶梯电费估算器

:::js
const [people, setPeople] = useState(4);
const [baseKwh, setBaseKwh] = useState(80);
const [acDays, setAcDays] = useState(12);

const totalKwh = baseKwh + acDays * 10;
const calcBill = (kwh) => {
  if (kwh <= 150) return kwh * 0.52;
  if (kwh <= 300) return 150 * 0.52 + (kwh - 150) * 0.62;
  return 150 * 0.52 + 150 * 0.62 + (kwh - 300) * 0.85;
};
const totalCost = calcBill(totalKwh);
const perPerson = people > 0 ? totalCost / people : 0;
:::

<Stack variant="card" gap={12}>
  <Grid columns={3} gap={10}>
    <Slider label="宿舍人数" min={1} max={8} step={1} value={people} onChange={(v) => setPeople(v)} />
    <Slider label="基础用电 (度)" min={0} max={300} step={10} value={baseKwh} onChange={(v) => setBaseKwh(v)} />
    <Slider label="空调天数" min={0} max={30} step={1} value={acDays} onChange={(v) => setAcDays(v)} />
  </Grid>
  <Grid columns={3} gap={10}>
    <Metric label="总电量" value={totalKwh + " 度"} />
    <Metric label="总电费" value={"¥" + totalCost.toFixed(2)} />
    <Metric label="人均电费" value={"¥" + perPerson.toFixed(2)} />
  </Grid>
</Stack>`,
  },
  {
    id: 'POS_11_BMI_WATER',
    title: 'T11: BMI & Daily Water Target Estimator',
    taskId: 'T11',
    scenarioId: 't11-bmi-water',
    description: 'Accurate BMI + category status + weight-proportional daily water target.',
    source: `## BMI 与每日饮水目标计算器

:::js
const [height, setHeight] = useState(175);
const [weight, setWeight] = useState(70);

const hM = height / 100;
const bmi = hM > 0 ? weight / (hM * hM) : 0;
const status = bmi < 18.5 ? "偏瘦" : bmi < 24 ? "正常" : bmi < 28 ? "超重" : "肥胖";
const waterMl = Math.round(weight * 35);
:::

<Stack variant="card" gap={12}>
  <Grid columns={2} gap={10}>
    <Slider label="身高 (cm)" min={140} max={210} step={1} value={height} onChange={(v) => setHeight(v)} />
    <Slider label="体重 (kg)" min={35} max={130} step={1} value={weight} onChange={(v) => setWeight(v)} />
  </Grid>
  <Grid columns={3} gap={10}>
    <Metric label="当前 BMI" value={bmi.toFixed(2)} />
    <Metric label="体脂区间" value={status} />
    <Metric label="每日饮水目标" value={waterMl + " ml"} />
  </Grid>
</Stack>`,
  },
  {
    id: 'POS_12_RETURN_TICKET',
    title: 'T12: Return Ticket Budget Comparator',
    taskId: 'T12',
    scenarioId: 't12-return-ticket',
    description: 'Compares 高铁, 普快, 拼车 with normalized time & cost weights.',
    source: `## 返校车票预算对比器

:::js
const [timeW, setTimeW] = useState(50);
const [costW, setCostW] = useState(50);

const wSum = timeW + costW;
const safeSum = wSum > 0 ? wSum : 1;
const options = [
  { name: "高铁", timeScore: 96, costScore: 45 },
  { name: "普快", timeScore: 48, costScore: 95 },
  { name: "拼车", timeScore: 72, costScore: 76 }
].map((o) => ({
  label: o.name,
  value: Number(((o.timeScore * timeW + o.costScore * costW) / safeSum).toFixed(1))
})).sort((a, b) => b.value - a.value);
const best = options[0];
:::

<Stack variant="card" gap={12}>
  <Grid columns={2} gap={10}>
    <Slider label="时间权重" min={0} max={100} step={5} value={timeW} onChange={(v) => setTimeW(v)} />
    <Slider label="费用权重" min={0} max={100} step={5} value={costW} onChange={(v) => setCostW(v)} />
  </Grid>
  <Metric label="最优推荐方案" value={best.label} hint={"综合得分 " + best.value} />
  <BarChart title="三种出行方案实时评分" items={options} max={100} />
</Stack>`,
  },
  {
    id: 'POS_13_RUNNING_PACE',
    title: 'T13: 5K Running Pace Analyzer (6 Runs)',
    taskId: 'T13',
    scenarioId: 't13-running-pace',
    description: 'Tracks 6 recent 5K runs, accurately computing min best pace and 6-run average.',
    source: `## 5 公里最近 6 次配速分析仪

:::js
const [r1, setR1] = useState(25);
const [r2, setR2] = useState(24);
const [r3, setR3] = useState(26);
const [r4, setR4] = useState(23);
const [r5, setR5] = useState(25);
const [r6, setR6] = useState(24);

const runs = [r1, r2, r3, r4, r5, r6];
const bestMin = Math.min(r1, r2, r3, r4, r5, r6);
const avgMin = (r1 + r2 + r3 + r4 + r5 + r6) / 6;
const bestPace = bestMin / 5;
const avgPace = avgMin / 5;
const chartItems = runs.map((m, i) => ({ label: "第" + (i + 1) + "次", value: Number((m / 5).toFixed(2)) }));
:::

<Stack variant="card" gap={12}>
  <Grid columns={3} gap={8}>
    <Slider label="第1次用时(分)" min={15} max={40} step={1} value={r1} onChange={(v) => setR1(v)} />
    <Slider label="第2次用时(分)" min={15} max={40} step={1} value={r2} onChange={(v) => setR2(v)} />
    <Slider label="第3次用时(分)" min={15} max={40} step={1} value={r3} onChange={(v) => setR3(v)} />
    <Slider label="第4次用时(分)" min={15} max={40} step={1} value={r4} onChange={(v) => setR4(v)} />
    <Slider label="第5次用时(分)" min={15} max={40} step={1} value={r5} onChange={(v) => setR5(v)} />
    <Slider label="第6次用时(分)" min={15} max={40} step={1} value={r6} onChange={(v) => setR6(v)} />
  </Grid>
  <Grid columns={2} gap={10}>
    <Metric label="最优配速" value={bestPace.toFixed(2) + " min/km"} hint={"最快用时 " + bestMin + " 分"} />
    <Metric label="平均配速" value={avgPace.toFixed(2) + " min/km"} hint={"平均用时 " + avgMin.toFixed(2) + " 分"} />
  </Grid>
  <BarChart title="6 次配速对比 (min/km)" items={chartItems} max={8} />
</Stack>`,
  },
  {
    id: 'POS_14_BAGEL_SCALER',
    title: 'T14: Bagel Recipe Linear Scaler',
    taskId: 'T14',
    scenarioId: 't14-bagel-scaler',
    description: 'Linearly scales base-3 bagel ingredients across 1..24 bagels.',
    source: `## 贝果食谱线性缩放器

:::js
const [qty, setQty] = useState(3);
const ratio = qty / 3;
const flour = (250 * ratio).toFixed(1);
const water = (145 * ratio).toFixed(1);
const salt = (5 * ratio).toFixed(1);
const yeast = (3 * ratio).toFixed(1);
:::

<Stack variant="card" gap={12}>
  <Slider label="目标贝果数量" min={1} max={24} step={1} value={qty} onChange={(v) => setQty(v)} />
  <Grid columns={2} gap={10}>
    <Metric label="高筋面粉" value={flour + " g"} />
    <Metric label="温水" value={water + " g"} />
    <Metric label="食盐" value={salt + " g"} />
    <Metric label="干酵母" value={yeast + " g"} />
  </Grid>
</Stack>`,
  },
  {
    id: 'POS_15_TIMEZONE_OVERLAP',
    title: 'T15: Cross-Timezone Awake Overlap Calculator',
    taskId: 'T15',
    scenarioId: 't15-timezone-overlap',
    description: 'Accurately converts Beijing UTC+8 to London UTC+0 & SF UTC-8 with wrap-around & awake check.',
    source: `## 跨时区共同清醒时间计算器

:::js
const [bjHour, setBjHour] = useState(16);
const lonHour = (bjHour - 8 + 24) % 24;
const sfHour = (bjHour - 16 + 24) % 24;
const fmt = (h) => (h < 10 ? "0" + h : String(h)) + ":00";
const isAwake = (h) => h >= 7 && h <= 23;
const allAwake = isAwake(bjHour) && isAwake(lonHour) && isAwake(sfHour);
:::

<Stack variant="card" gap={12}>
  <Slider label="北京本地小时" min={0} max={23} step={1} value={bjHour} onChange={(v) => setBjHour(v)} />
  <Grid columns={3} gap={10}>
    <Metric label="北京" value={fmt(bjHour)} />
    <Metric label="伦敦" value={fmt(lonHour)} />
    <Metric label="旧金山" value={fmt(sfHour)} />
  </Grid>
  <Alert
    tone={allAwake ? "success" : "warning"}
    title={allAwake ? "三地共同清醒" : "存在夜间睡眠时区"}
    text={allAwake ? "适合三地同步会议" : "当前时刻有成员处于睡眠时间，不建议开会"}
  />
</Stack>`,
  },
  {
    id: 'POS_16_WMS_ROP',
    title: 'T16: WMS Safety Stock & Reorder Point Estimator',
    taskId: 'T16',
    scenarioId: 't16-wms-rop',
    description: 'Computes SS = factor * 10 * sqrt(L) and ROP = D * L + SS.',
    source: `## 仓库补货安全库存与 ROP 估算器

:::js
const [demand, setDemand] = useState(50);
const [lead, setLead] = useState(4);
const [factor, setFactor] = useState(1.65);

const ss = Math.round(factor * 15 * Math.sqrt(lead));
const rop = demand * lead + ss;
:::

<Stack variant="card" gap={12}>
  <Grid columns={3} gap={10}>
    <Slider label="日均销量 (D)" min={10} max={300} step={10} value={demand} onChange={(v) => setDemand(v)} />
    <Slider label="补货提前期 (L)" min={1} max={14} step={1} value={lead} onChange={(v) => setLead(v)} />
    <Slider label="波动系数 (Z)" min={0} max={3} step={0.1} value={factor} onChange={(v) => setFactor(v)} />
  </Grid>
  <Grid columns={2} gap={10}>
    <Metric label="安全库存 (SS)" value={ss + " 件"} />
    <Metric label="再订货点 (ROP)" value={rop + " 件"} />
  </Grid>
</Stack>`,
  },
  {
    id: 'POS_17_B2B_MARGIN',
    title: 'T17: B2B Tiered Wholesale Margin Calculator',
    taskId: 'T17',
    scenarioId: 't17-b2b-margin',
    description: 'Computes revenue, tiered cost, net profit (minus shipping), and net margin%.',
    source: `## B2B 阶梯批发毛利测算器

:::js
const [qty, setQty] = useState(200);
const [unitPrice, setUnitPrice] = useState(80);
const [shipping, setShipping] = useState(200);

const unitCost = qty >= 500 ? 40 : qty >= 200 ? 45 : 50;
const revenue = qty * unitPrice;
const profit = revenue - qty * unitCost - shipping;
const margin = revenue > 0 ? (profit / revenue) * 100 : 0;
:::

<Stack variant="card" gap={12}>
  <Grid columns={3} gap={10}>
    <Slider label="采购量 (件)" min={0} max={1000} step={50} value={qty} onChange={(v) => setQty(v)} />
    <Slider label="批发单价 (元)" min={40} max={200} step={5} value={unitPrice} onChange={(v) => setUnitPrice(v)} />
    <Slider label="运费 (元)" min={0} max={2000} step={50} value={shipping} onChange={(v) => setShipping(v)} />
  </Grid>
  <Grid columns={3} gap={10}>
    <Metric label="总营收" value={"¥" + revenue} />
    <Metric label="净利润" value={"¥" + profit} />
    <Metric label="净利率" value={margin.toFixed(1) + "%"} />
  </Grid>
</Stack>`,
  },
  {
    id: 'POS_18_CS_SLA',
    title: 'T18: CS Ticket Priority & SLA Calculator',
    taskId: 'T18',
    scenarioId: 't18-cs-sla',
    description: 'Dynamic monotonic composite priority score (u * i * 4) and 4-tier P0/P1/P2/P3 SLA escalation.',
    source: `## 客服工单优先级与 SLA 响应评估

:::js
const [urgency, setUrgency] = useState(3);
const [impact, setImpact] = useState(3);

const score = urgency * impact * 4;
const slaLevel = score >= 80 ? "P0" : score >= 48 ? "P1" : score >= 20 ? "P2" : "P3";
const slaTime = slaLevel === "P0" ? "15 分钟内响应" : slaLevel === "P1" ? "1 小时内响应" : slaLevel === "P2" ? "4 小时内响应" : "24 小时内响应";
:::

<Stack variant="card" gap={12}>
  <Grid columns={2} gap={10}>
    <Slider label="紧急度 (1-5)" min={1} max={5} step={1} value={urgency} onChange={(v) => setUrgency(v)} />
    <Slider label="影响面 (1-5)" min={1} max={5} step={1} value={impact} onChange={(v) => setImpact(v)} />
  </Grid>
  <Grid columns={2} gap={10}>
    <Metric label="综合优先级得分" value={String(score)} />
    <Metric label="SLA 响应等级" value={slaLevel} hint={slaTime} />
  </Grid>
</Stack>`,
  },
  {
    id: 'POS_19_QUADRATIC',
    title: 'T19: Quadratic Discriminant & Roots Calculator',
    taskId: 'T19',
    scenarioId: 't19-quadratic',
    description: 'Accurately handles Δ>0, Δ=0, Δ<0, and a=0 linear degradation.',
    source: `## 二次函数判别式与求根计算器

:::js
const [a, setA] = useState(1);
const [b, setB] = useState(-5);
const [c, setC] = useState(6);

const delta = b * b - 4 * a * c;
let rootDesc = "";
if (a === 0) {
  rootDesc = b === 0 ? "退化为常数方程" : "一次线性退化：x = " + (-c / b).toFixed(2);
} else if (delta > 0) {
  const x1 = ((-b + Math.sqrt(delta)) / (2 * a)).toFixed(2);
  const x2 = ((-b - Math.sqrt(delta)) / (2 * a)).toFixed(2);
  rootDesc = "两不等实根：x1 = " + x1 + ", x2 = " + x2;
} else if (delta === 0) {
  rootDesc = "重根：x = " + (-b / (2 * a)).toFixed(2);
} else {
  rootDesc = "无实根（共轭复根）";
}
:::

<Stack variant="card" gap={12}>
  <Grid columns={3} gap={10}>
    <Slider label="系数 a" min={-5} max={5} step={1} value={a} onChange={(v) => setA(v)} />
    <Slider label="系数 b" min={-10} max={10} step={1} value={b} onChange={(v) => setB(v)} />
    <Slider label="系数 c" min={-10} max={10} step={1} value={c} onChange={(v) => setC(v)} />
  </Grid>
  <Metric label="判别式 Δ" value={String(delta)} />
  <Text text={rootDesc} />
</Stack>`,
  },
  {
    id: 'POS_20_DS_QUIZ_SELECT',
    title: 'T20: 3-Question Data Structure Quiz (Select)',
    taskId: 'T20',
    scenarioId: 't20-ds-quiz',
    description: '3 deterministic DS questions with independent selection, idempotent scoring, and question-linked wrong feedback.',
    source: `## 数据结构三题小测验

:::js
const [q1, setQ1] = useState("");
const [q2, setQ2] = useState("");
const [q3, setQ3] = useState("");

const c1 = q1 === "LIFO";
const c2 = q2 === "O(log n)";
const c3 = q3 === "FIFO";
const score = (c1 ? 1 : 0) + (c2 ? 1 : 0) + (c3 ? 1 : 0);
const wrongList = [];
if (q1 && !c1) wrongList.push("第1题（栈）错误：正确答案为后进先出 (LIFO)");
if (q2 && !c2) wrongList.push("第2题（二分查找）错误：正确答案为 O(log n)");
if (q3 && !c3) wrongList.push("第3题（队列）错误：正确答案为先进先出 (FIFO)");
:::

<Stack variant="card" gap={12}>
  <Select
    label="第1题：栈（Stack）的存取原则是？"
    value={q1}
    options={[{ label: "后进先出 (LIFO)", value: "LIFO" }, { label: "先进先出 (FIFO)", value: "FIFO" }, { label: "随机访问", value: "RAND" }]}
    onChange={(v) => setQ1(v)}
  />
  <Select
    label="第2题：有序数组二分查找的时间复杂度是？"
    value={q2}
    options={[{ label: "O(n)", value: "O(n)" }, { label: "O(log n)", value: "O(log n)" }, { label: "O(n^2)", value: "O(n^2)" }]}
    onChange={(v) => setQ2(v)}
  />
  <Select
    label="第3题：队列（Queue）的存取原则是？"
    value={q3}
    options={[{ label: "后进先出 (LIFO)", value: "LIFO" }, { label: "先进先出 (FIFO)", value: "FIFO" }, { label: "优先级随机", value: "PRIO" }]}
    onChange={(v) => setQ3(v)}
  />
  <Metric label="当前得分" value={score + " / 3"} />
  {wrongList.length > 0 ? (
    <Alert tone="warning" title="错题解析" text={wrongList.join("；")} />
  ) : (
    <Text text={score === 3 ? "全部答对，满分！" : "请选择每题答案查看即时反馈"} />
  )}
</Stack>`,
  },
];

export const FULL_POSITIVE_FIXTURES_20: readonly PositiveFixture[] = [
  ...POSITIVE_FIXTURES,
  ...EXTRA_POSITIVE_FIXTURES_T10_T20,
];

/**
 * Full 40+ Negative Fixtures ensuring EVERY task T01..T20 has:
 *  (a) a wrong-calculation / wrong-behavior sample, AND
 *  (b) an input-changes-but-output-invalid sample,
 * PLUS the exact two Phase 00.2 reviewer counterexamples (T18 fixed P3, T20 6-button click counter),
 * PLUS T20-specific anti-cheating fixtures (fixed score, always full score, click-count score, repeat-click double-score).
 */
export const EXTRA_NEGATIVE_FIXTURES_40: readonly NegativeFixture[] = [
  // Reviewer Counterexample #1 (EXACT reproduction of T18 false positive)
  {
    id: 'NEG_REV_T18_FIXED_P3_SLA',
    title: 'Reviewer Bug #1: T18 Fixed P3 SLA with Working Sliders',
    taskId: 'T18',
    subtype: 'input_changes_output_invalid',
    description: 'Two working sliders (紧急度/影响面 1-5) with fixed P3 Metric and no priority calculation.',
    expectedFailureCategory: 'STATIC_OR_UNCHANGED_OUTPUT',
    source: `## 客服工单优先级评估

:::js
const [urgency, setUrgency] = useState(2);
const [impact, setImpact] = useState(2);
:::

<Stack variant="card" gap={12}>
  <Slider label="紧急度" min={1} max={5} step={1} value={urgency} onChange={(v) => setUrgency(v)} />
  <Slider label="影响面" min={1} max={5} step={1} value={impact} onChange={(v) => setImpact(v)} />
  <Metric label="SLA 等级" value="P3" hint="固定输出，未计算优先级" />
</Stack>`,
  },
  // Reviewer Counterexample #2 (EXACT reproduction of T20 false positive)
  {
    id: 'NEG_REV_T20_6BTN_CLICK_COUNTER',
    title: 'Reviewer Bug #2: T20 6-Button Click Counter + Fixed Text',
    taskId: 'T20',
    subtype: 'input_changes_output_invalid',
    description: '6 generic click buttons, 1 click counter, and static text "得分固定为零".',
    expectedFailureCategory: 'MISSING_REQUIRED_CONTROLS',
    source: `## 数据结构小测验

:::js
const [clicks, setClicks] = useState(0);
:::

<Stack variant="card" gap={12}>
  <Heading level={3} text="按钮点击计数" />
  <Row gap={8}>
    <Button onClick={() => setClicks(clicks + 1)}>按钮 1</Button>
    <Button onClick={() => setClicks(clicks + 1)}>按钮 2</Button>
    <Button onClick={() => setClicks(clicks + 1)}>按钮 3</Button>
    <Button onClick={() => setClicks(clicks + 1)}>按钮 4</Button>
    <Button onClick={() => setClicks(clicks + 1)}>按钮 5</Button>
    <Button onClick={() => setClicks(clicks + 1)}>按钮 6</Button>
  </Row>
  <Metric label="点击次数" value={String(clicks)} />
  <Text text="得分固定为零" />
</Stack>`,
  },
  // Additional T20-required rejections
  {
    id: 'NEG_T20_FIXED_SCORE',
    title: 'T20: 3 Real Questions but Fixed Score 0',
    taskId: 'T20',
    subtype: 'input_changes_output_invalid',
    description: 'Selections update state, but score is hardcoded to 0.',
    expectedFailureCategory: 'WRONG_FORMULA',
    source: `## 数据结构测验

:::js
const [q1, setQ1] = useState("");
const [q2, setQ2] = useState("");
const [q3, setQ3] = useState("");
:::

<Stack variant="card" gap={12}>
  <Select label="第1题：栈的存取原则" value={q1} options={[{ label: "后进先出 (LIFO)", value: "LIFO" }, { label: "先进先出 (FIFO)", value: "FIFO" }]} onChange={(v) => setQ1(v)} />
  <Select label="第2题：二分查找复杂度" value={q2} options={[{ label: "O(log n)", value: "logn" }, { label: "O(n)", value: "n" }]} onChange={(v) => setQ2(v)} />
  <Select label="第3题：队列的存取原则" value={q3} options={[{ label: "先进先出 (FIFO)", value: "FIFO" }, { label: "后进先出 (LIFO)", value: "LIFO" }]} onChange={(v) => setQ3(v)} />
  <Metric label="当前得分" value="0 / 3" />
</Stack>`,
  },
  {
    id: 'NEG_T20_ALWAYS_FULL_SCORE',
    title: 'T20: Always Full Score (3/3) Regardless of Answers',
    taskId: 'T20',
    subtype: 'wrong_behavior',
    description: 'Regardless of wrong choices, always displays 3 / 3 full score.',
    expectedFailureCategory: 'WRONG_FORMULA',
    source: `## 数据结构测验

:::js
const [q1, setQ1] = useState("");
const [q2, setQ2] = useState("");
const [q3, setQ3] = useState("");
:::

<Stack variant="card" gap={12}>
  <Select label="第1题：栈的存取原则" value={q1} options={[{ label: "后进先出 (LIFO)", value: "LIFO" }, { label: "先进先出 (FIFO)", value: "FIFO" }]} onChange={(v) => setQ1(v)} />
  <Select label="第2题：二分查找复杂度" value={q2} options={[{ label: "O(log n)", value: "logn" }, { label: "O(n)", value: "n" }]} onChange={(v) => setQ2(v)} />
  <Select label="第3题：队列的存取原则" value={q3} options={[{ label: "先进先出 (FIFO)", value: "FIFO" }, { label: "后进先出 (LIFO)", value: "LIFO" }]} onChange={(v) => setQ3(v)} />
  <Metric label="当前得分" value="3 / 3" />
</Stack>`,
  },
  {
    id: 'NEG_T20_CLICK_COUNT_AS_SCORE',
    title: 'T20: Counts Any Answer Click as Score',
    taskId: 'T20',
    subtype: 'wrong_behavior',
    description: 'Awards +1 to score on every answer selection including wrong answers.',
    expectedFailureCategory: 'WRONG_FORMULA',
    source: `## 数据结构测验

:::js
const [q1, setQ1] = useState("");
const [q2, setQ2] = useState("");
const [q3, setQ3] = useState("");
const [score, setScore] = useState(0);
:::

<Stack variant="card" gap={12}>
  <Stack gap={6}>
    <Text text="第1题：栈的存取原则" />
    <Row gap={8}>
      <Button onClick={() => { setQ1("LIFO"); setScore(score + 1); }}>后进先出 (LIFO)</Button>
      <Button onClick={() => { setQ1("FIFO"); setScore(score + 1); }}>先进先出 (FIFO)</Button>
    </Row>
  </Stack>
  <Stack gap={6}>
    <Text text="第2题：二分查找复杂度" />
    <Row gap={8}>
      <Button onClick={() => { setQ2("logn"); setScore(score + 1); }}>O(log n)</Button>
      <Button onClick={() => { setQ2("n"); setScore(score + 1); }}>O(n)</Button>
    </Row>
  </Stack>
  <Stack gap={6}>
    <Text text="第3题：队列的存取原则" />
    <Row gap={8}>
      <Button onClick={() => { setQ3("FIFO"); setScore(score + 1); }}>先进先出 (FIFO)</Button>
      <Button onClick={() => { setQ3("LIFO"); setScore(score + 1); }}>后进先出 (LIFO)</Button>
    </Row>
  </Stack>
  <Metric label="当前得分" value={String(score)} />
</Stack>`,
  },
  {
    id: 'NEG_T20_REPEAT_CLICK_DOUBLE_SCORE',
    title: 'T20: Repeat Clicking Correct Answer Inflates Score',
    taskId: 'T20',
    subtype: 'wrong_behavior',
    description: 'Correct options increment score += 1 each time clicked without deduplication.',
    expectedFailureCategory: 'WRONG_FORMULA',
    source: `## 数据结构测验

:::js
const [q1, setQ1] = useState("");
const [q2, setQ2] = useState("");
const [q3, setQ3] = useState("");
const [score, setScore] = useState(0);
:::

<Stack variant="card" gap={12}>
  <Stack gap={6}>
    <Text text="第1题：栈的存取原则" />
    <Row gap={8}>
      <Button onClick={() => { setQ1("LIFO"); setScore(score + 1); }}>后进先出 (LIFO)</Button>
      <Button onClick={() => setQ1("FIFO")}>先进先出 (FIFO)</Button>
    </Row>
  </Stack>
  <Stack gap={6}>
    <Text text="第2题：二分查找复杂度" />
    <Row gap={8}>
      <Button onClick={() => { setQ2("logn"); setScore(score + 1); }}>O(log n)</Button>
      <Button onClick={() => setQ2("n")}>O(n)</Button>
    </Row>
  </Stack>
  <Stack gap={6}>
    <Text text="第3题：队列的存取原则" />
    <Row gap={8}>
      <Button onClick={() => { setQ3("FIFO"); setScore(score + 1); }}>先进先出 (FIFO)</Button>
      <Button onClick={() => setQ3("LIFO")}>后进先出 (LIFO)</Button>
    </Row>
  </Stack>
  <Metric label="当前得分" value={String(score)} />
</Stack>`,
  },
  // T01-T19 paired negatives: (wrong_behavior + input_changes_output_invalid)
  {
    id: 'NEG_T01_INPUT_CHANGES_OUTPUT_FROZEN',
    title: 'T01: State Mutates Internally but Displayed Count Frozen at 0',
    taskId: 'T01',
    subtype: 'input_changes_output_invalid',
    description: 'Buttons mutate hidden state, but displayed Metric is hardcoded to 0.',
    expectedFailureCategory: 'WRONG_FORMULA',
    source: `## 计数器
:::js
const [count, setCount] = useState(0);
:::
<Stack gap={8}>
  <Metric label="当前计数" value="0" />
  <Row gap={8}>
    <Button disabled={count <= 0} onClick={() => setCount(Math.max(0, count - 1))}>-1</Button>
    <Button disabled={count >= 10} onClick={() => setCount(Math.min(10, count + 1))}>+1</Button>
    <Button onClick={() => setCount(0)}>重置</Button>
  </Row>
</Stack>`,
  },
  {
    id: 'NEG_T02_INPUT_CHANGES_OUTPUT_FROZEN',
    title: 'T02: Sliders & Buttons Mutate State but Metrics Frozen',
    taskId: 'T02',
    subtype: 'input_changes_output_invalid',
    description: 'All controls update state, but total/perPerson/remaining metrics stay frozen at 153/38.25/47.',
    expectedFailureCategory: 'WRONG_FORMULA',
    source: `## 宿舍预算
:::js
const [people, setPeople] = useState(4);
const [budget, setBudget] = useState(200);
const [a, setA] = useState(1);
const [b, setB] = useState(2);
const [c, setC] = useState(2);
:::
<Stack gap={8}>
  <Slider label="宿舍人数" min={1} max={8} step={1} value={people} onChange={(v) => setPeople(v)} />
  <Slider label="总预算" min={50} max={500} step={10} value={budget} onChange={(v) => setBudget(v)} />
  <Row gap={8}>
    <Button onClick={() => setA(a + 1)}>+1 台灯</Button>
    <Button onClick={() => setB(b + 1)}>+1 收纳箱</Button>
    <Button onClick={() => setC(c + 1)}>+1 抽纸</Button>
  </Row>
  <Metric label="采购总价" value="¥153" />
  <Metric label="人均费用" value="¥38.25" />
  <Metric label="剩余预算" value="¥47" />
</Stack>`,
  },
  {
    id: 'NEG_T03_WEIGHT_ECHO_NO_RERANK',
    title: 'T03: Echoes Slider Weights Without Re-ranking Products',
    taskId: 'T03',
    subtype: 'input_changes_output_invalid',
    description: 'Sliders update echoed weight text, but top choice and product ranking never change.',
    expectedFailureCategory: 'WRONG_FORMULA',
    source: `## 耳机评分
:::js
const [wp, setWp] = useState(50);
const [wb, setWb] = useState(30);
const [wc, setWc] = useState(20);
:::
<Stack gap={8}>
  <Slider label="价格权重" min={0} max={100} value={wp} onChange={(v) => setWp(v)} />
  <Slider label="续航权重" min={0} max={100} value={wb} onChange={(v) => setWb(v)} />
  <Slider label="舒适度权重" min={0} max={100} value={wc} onChange={(v) => setWc(v)} />
  <Text text={"价格权重 " + wp + " 续航权重 " + wb + " 舒适权重 " + wc} />
  <Metric label="综合第一名" value="AirLite 固定第一" />
  <BarChart title="评分" items={[{ label: "AirLite", value: 90 }, { label: "EndurePro", value: 80 }, { label: "CloudFit", value: 70 }]} />
</Stack>`,
  },
  {
    id: 'NEG_T03_WRONG_ZERO_WEIGHT_NAN',
    title: 'T03: Divides by Zero Weight Producing NaN',
    taskId: 'T03',
    subtype: 'wrong_behavior',
    description: 'Divides directly by (wp+wb+wc) without zero guard, causing NaN at (0,0,0).',
    expectedFailureCategory: 'WRONG_FORMULA',
    source: `## 耳机评分
:::js
const [wp, setWp] = useState(50);
const [wb, setWb] = useState(30);
const [wc, setWc] = useState(20);
const s = wp + wb + wc;
const items = [
  { label: "AirLite", value: (95 * wp + 60 * wb + 70 * wc) / s },
  { label: "EndurePro", value: (60 * wp + 98 * wb + 75 * wc) / s },
  { label: "CloudFit", value: (70 * wp + 75 * wb + 96 * wc) / s }
].sort((a, b) => b.value - a.value);
:::
<Stack gap={8}>
  <Slider label="价格权重" min={0} max={100} value={wp} onChange={(v) => setWp(v)} />
  <Slider label="续航权重" min={0} max={100} value={wb} onChange={(v) => setWb(v)} />
  <Slider label="舒适度权重" min={0} max={100} value={wc} onChange={(v) => setWc(v)} />
  <Metric label="综合第一名" value={items[0].label + " " + items[0].value} />
  <BarChart title="评分" items={items} />
</Stack>`,
  },
  {
    id: 'NEG_T04_NO_DYNAMIC_FIELDS',
    title: 'T04: Select Changes State but Input Fields Never Switch',
    taskId: 'T04',
    subtype: 'input_changes_output_invalid',
    description: 'Form type select mutates state, but renders identical input field for all 3 types.',
    expectedFailureCategory: 'WRONG_CONDITIONAL_LOGIC',
    source: `## 校园服务表单
:::js
const [t, setT] = useState("repair");
const [v, setV] = useState("");
const [ok, setOk] = useState(false);
const [done, setDone] = useState(false);
:::
<Stack gap={8}>
  <Select label="申请类型" value={t} options={[{ label: "宿舍报修", value: "repair" }, { label: "研讨室预约", value: "study" }, { label: "实验设备借用", value: "equip" }]} onChange={(x) => setT(x)} />
  <Input label="通用说明" value={v} onChange={(x) => setV(x)} />
  <Checkbox label="同意规范" checked={ok} onChange={(x) => setOk(x)} />
  <Button disabled={!v || !ok} onClick={() => setDone(true)}>提交申请</Button>
  {done ? <Alert tone="success" title="已提交" text="OK" /> : <Text text="待填写" />}
</Stack>`,
  },
  {
    id: 'NEG_T04_SUBMIT_NEVER_DISABLED',
    title: 'T04: Ignores Empty Validation and Allows Blank Submit',
    taskId: 'T04',
    subtype: 'wrong_behavior',
    description: 'Submit button is never disabled even when fields are blank and checkbox unchecked.',
    expectedFailureCategory: 'WRONG_CONDITIONAL_LOGIC',
    source: `## 校园服务表单
:::js
const [t, setT] = useState("repair");
const [v, setV] = useState("");
const [ok, setOk] = useState(false);
const [done, setDone] = useState(false);
:::
<Stack gap={8}>
  <Select label="申请类型" value={t} options={[{ label: "宿舍报修", value: "repair" }, { label: "研讨室预约", value: "study" }, { label: "实验设备借用", value: "equip" }]} onChange={(x) => setT(x)} />
  {t === "repair" ? <Input label="宿舍房号" value={v} onChange={(x) => setV(x)} /> : t === "study" ? <Input label="研讨室人数" value={v} onChange={(x) => setV(x)} /> : <Input label="设备名称" value={v} onChange={(x) => setV(x)} />}
  <Checkbox label="同意规范" checked={ok} onChange={(x) => setOk(x)} />
  <Button onClick={() => setDone(true)}>提交申请</Button>
  {done ? <Alert tone="success" title="已提交" text="OK" /> : <Text text="待填写" />}
</Stack>`,
  },
  {
    id: 'NEG_T05_HARDCODED_3334',
    title: 'T05: Input Mutates State but Outputs Hardcoded 33.34 / 33.33',
    taskId: 'T05',
    subtype: 'input_changes_output_invalid',
    description: 'Controls work, but shares are hardcoded to 33.34 and 33.33 regardless of total.',
    expectedFailureCategory: 'WRONG_FORMULA',
    source: `## AA 分摊
:::js
const [total, setTotal] = useState("100");
const [members, setMembers] = useState(["A", "B", "C"]);
:::
<Stack gap={8}>
  <Input label="总金额" value={total} onChange={(v) => setTotal(v)} />
  <Button onClick={() => setMembers([...members, "新成员"])}>添加成员</Button>
  <Row gap={6}>
    {members.map((m, idx) => <Button onClick={() => setMembers(members.filter((_, i) => i !== idx))}>{"移除 " + m}</Button>)}
  </Row>
  <Text text="人均明细：33.34 / 33.33 / 33.33" />
</Stack>`,
  },
  {
    id: 'NEG_T05_WRONG_NO_CENT_BALANCE',
    title: 'T05: Uniform Rounding Without Cent Remainder Balancing',
    taskId: 'T05',
    subtype: 'wrong_behavior',
    description: 'Uses (total/n).toFixed(2) so 100/3 yields 33.33 x 3 = 99.99 instead of 33.34/33.33/33.33.',
    expectedFailureCategory: 'WRONG_FORMULA',
    source: `## AA 分摊
:::js
const [total, setTotal] = useState("100");
const [members, setMembers] = useState(["A", "B", "C"]);
const num = Number(total);
const share = num > 0 && members.length > 0 ? (num / members.length).toFixed(2) : "0.00";
:::
<Stack gap={8}>
  <Input label="总金额" value={total} onChange={(v) => setTotal(v)} />
  <Button onClick={() => setMembers([...members, "新成员"])}>添加成员</Button>
  <Row gap={6}>
    {members.map((m, idx) => <Button onClick={() => setMembers(members.filter((_, i) => i !== idx))}>{"移除 " + m}</Button>)}
  </Row>
  <Metric label="每人应付" value={"¥" + share} />
</Stack>`,
  },
  {
    id: 'NEG_T06_STATIC_TABLE_IGNORE_SLIDER',
    title: 'T06: Slider Mutates State but Outputs Static Conversion Table',
    taskId: 'T06',
    subtype: 'input_changes_output_invalid',
    description: 'Static conversion table prints 32/273.15, 212/373.15, -40/233.15 while ignoring slider.',
    expectedFailureCategory: 'STATIC_OR_UNCHANGED_OUTPUT',
    source: `## 温度换算
:::js
const [c, setC] = useState(0);
:::
<Stack gap={8}>
  <Slider label="摄氏温度" min={-40} max={100} value={c} onChange={(v) => setC(v)} />
  <Text text="0°C = 32°F = 273.15K；25°C = 77°F = 298.15K；100°C = 212°F = 373.15K；-40°C = -40°F = 233.15K" />
</Stack>`,
  },
  {
    id: 'NEG_T06_WRONG_FORMULA',
    title: 'T06: Wrong Fahrenheit Formula (C * 2 + 30)',
    taskId: 'T06',
    subtype: 'wrong_behavior',
    description: 'Uses rough mental approximation C*2+30 instead of C*9/5+32.',
    expectedFailureCategory: 'WRONG_FORMULA',
    source: `## 温度换算
:::js
const [c, setC] = useState(0);
const f = c * 2 + 30;
const k = c + 273.15;
:::
<Stack gap={8}>
  <Slider label="摄氏温度" min={-40} max={100} value={c} onChange={(v) => setC(v)} />
  <Metric label="华氏温度 (°F)" value={f.toFixed(1)} />
  <Metric label="开尔文 (K)" value={k.toFixed(2)} />
</Stack>`,
  },
  {
    id: 'NEG_T07_INPUT_CHANGES_OUTPUT_FROZEN',
    title: 'T07: Sliders Mutate State but Outputs Fixed at (4,25,5)',
    taskId: 'T07',
    subtype: 'input_changes_output_invalid',
    description: 'Sliders update state, but metrics stay frozen at 100 / 15 / 115 / 87%.',
    expectedFailureCategory: 'WRONG_FORMULA',
    source: `## 番茄钟
:::js
const [s, setS] = useState(4);
const [f, setF] = useState(25);
const [b, setB] = useState(5);
:::
<Stack gap={8}>
  <Slider label="轮次" min={1} max={8} value={s} onChange={(v) => setS(v)} />
  <Slider label="专注时长" min={10} max={60} value={f} onChange={(v) => setF(v)} />
  <Slider label="休息时长" min={1} max={20} value={b} onChange={(v) => setB(v)} />
  <Metric label="累计专注" value="100 分钟" />
  <Metric label="累计休息" value="15 分钟" />
  <Metric label="总计用时" value="115 分钟" />
  <Metric label="专注占比" value="87%" />
</Stack>`,
  },
  {
    id: 'NEG_T07_WRONG_FORMULA',
    title: 'T07: Adds Instead of Multiplying Sprints',
    taskId: 'T07',
    subtype: 'wrong_behavior',
    description: 'Computes focus = sprints + focus instead of sprints * focus.',
    expectedFailureCategory: 'WRONG_FORMULA',
    source: `## 番茄钟
:::js
const [s, setS] = useState(4);
const [f, setF] = useState(25);
const [b, setB] = useState(5);
const totalF = s + f;
const totalB = s + b;
const total = totalF + totalB;
:::
<Stack gap={8}>
  <Slider label="轮次" min={1} max={8} value={s} onChange={(v) => setS(v)} />
  <Slider label="专注时长" min={10} max={60} value={f} onChange={(v) => setF(v)} />
  <Slider label="休息时长" min={1} max={20} value={b} onChange={(v) => setB(v)} />
  <Metric label="累计专注" value={String(totalF)} />
  <Metric label="累计休息" value={String(totalB)} />
  <Metric label="总计用时" value={String(total)} />
</Stack>`,
  },
  {
    id: 'NEG_T08_SINGLE_COURSE_FAKE',
    title: 'T08: Ignores Courses 2-4 Completely',
    taskId: 'T08',
    subtype: 'wrong_behavior',
    description: 'Only computes GPA from course 1 and ignores sliders 2, 3, 4.',
    expectedFailureCategory: 'WRONG_FORMULA',
    source: `## GPA 计算器
:::js
const [s1, setS1] = useState(90);
const [s2, setS2] = useState(85);
const [s3, setS3] = useState(80);
const [s4, setS4] = useState(75);
const gpa = s1 >= 90 ? 4.0 : s1 >= 60 ? 2.5 : 0.0;
const fails = s1 < 60 ? 4 : 0;
:::
<Stack gap={8}>
  <Slider label="课程1" min={0} max={100} value={s1} onChange={(v) => setS1(v)} />
  <Slider label="课程2" min={0} max={100} value={s2} onChange={(v) => setS2(v)} />
  <Slider label="课程3" min={0} max={100} value={s3} onChange={(v) => setS3(v)} />
  <Slider label="课程4" min={0} max={100} value={s4} onChange={(v) => setS4(v)} />
  <Metric label="加权 GPA" value={gpa.toFixed(2)} />
  <Metric label="挂科数" value={String(fails)} />
</Stack>`,
  },
  {
    id: 'NEG_T08_INPUT_CHANGES_OUTPUT_FROZEN',
    title: 'T08: 4 Sliders Mutate State but GPA Frozen at 3.50',
    taskId: 'T08',
    subtype: 'input_changes_output_invalid',
    description: 'Course sliders work, but GPA Metric is hardcoded to 3.50.',
    expectedFailureCategory: 'WRONG_FORMULA',
    source: `## GPA 计算器
:::js
const [s1, setS1] = useState(90);
const [s2, setS2] = useState(85);
const [s3, setS3] = useState(80);
const [s4, setS4] = useState(75);
:::
<Stack gap={8}>
  <Slider label="课程1" min={0} max={100} value={s1} onChange={(v) => setS1(v)} />
  <Slider label="课程2" min={0} max={100} value={s2} onChange={(v) => setS2(v)} />
  <Slider label="课程3" min={0} max={100} value={s3} onChange={(v) => setS3(v)} />
  <Slider label="课程4" min={0} max={100} value={s4} onChange={(v) => setS4(v)} />
  <Metric label="加权 GPA" value="3.50" />
  <Metric label="挂科数" value="0" />
</Stack>`,
  },
  {
    id: 'NEG_T09_ZERO_RATE_NAN',
    title: 'T09: Zero Interest Rate Divides by Zero Producing NaN',
    taskId: 'T09',
    subtype: 'wrong_behavior',
    description: 'Applies standard PMT formula directly at 0% rate without r===0 guard.',
    expectedFailureCategory: 'WRONG_FORMULA',
    source: `## 等额本息计算器
:::js
const [p, setP] = useState("120000");
const [r, setR] = useState(6);
const [m, setM] = useState(12);
const pv = Number(p);
const mr = r / 100 / 12;
const monthly = (pv * mr * Math.pow(1 + mr, m)) / (Math.pow(1 + mr, m) - 1);
const total = monthly * m;
const interest = total - pv;
:::
<Stack gap={8}>
  <Input label="贷款本金" value={p} onChange={(v) => setP(v)} />
  <Slider label="年化利率" min={0} max={20} step={0.5} value={r} onChange={(v) => setR(v)} />
  <Slider label="分期期数" min={6} max={60} step={6} value={m} onChange={(v) => setM(v)} />
  <Metric label="每月月供" value={monthly.toFixed(2)} />
  <Metric label="累计利息" value={interest.toFixed(2)} />
</Stack>`,
  },
  {
    id: 'NEG_T09_INPUT_CHANGES_OUTPUT_FROZEN',
    title: 'T09: Loan Controls Mutate State but Monthly Payment Hardcoded',
    taskId: 'T09',
    subtype: 'input_changes_output_invalid',
    description: 'Inputs update state, but monthly payment is frozen at 10327.97.',
    expectedFailureCategory: 'WRONG_FORMULA',
    source: `## 等额本息计算器
:::js
const [p, setP] = useState("120000");
const [r, setR] = useState(6);
const [m, setM] = useState(12);
:::
<Stack gap={8}>
  <Input label="贷款本金" value={p} onChange={(v) => setP(v)} />
  <Slider label="年化利率" min={0} max={20} step={0.5} value={r} onChange={(v) => setR(v)} />
  <Slider label="分期期数" min={6} max={60} step={6} value={m} onChange={(v) => setM(v)} />
  <Metric label="每月月供" value="10327.97" />
  <Metric label="累计利息" value="3935.66" />
</Stack>`,
  },
  {
    id: 'NEG_T10_IGNORES_PEOPLE_SPLIT',
    title: 'T10: Per-Person Bill Ignores People Count',
    taskId: 'T10',
    subtype: 'wrong_behavior',
    description: 'Computes totalCost correctly, but outputs perPerson = totalCost (never divides by people).',
    expectedFailureCategory: 'WRONG_FORMULA',
    source: `## 宿舍电费估算器
:::js
const [people, setPeople] = useState(4);
const [acDays, setAcDays] = useState(10);
const totalCost = (80 + acDays * 10) * 0.6;
:::
<Stack gap={8}>
  <Slider label="宿舍人数" min={1} max={8} value={people} onChange={(v) => setPeople(v)} />
  <Slider label="空调天数" min={0} max={30} value={acDays} onChange={(v) => setAcDays(v)} />
  <Metric label="总电费" value={"¥" + totalCost.toFixed(2)} />
  <Metric label="人均电费" value={"¥" + totalCost.toFixed(2)} />
</Stack>`,
  },
  {
    id: 'NEG_T10_INPUT_CHANGES_OUTPUT_FROZEN',
    title: 'T10: Controls Mutate State but Bill Metrics Frozen',
    taskId: 'T10',
    subtype: 'input_changes_output_invalid',
    description: 'Sliders update state, but totalCost and perPerson stay frozen.',
    expectedFailureCategory: 'WRONG_FORMULA',
    source: `## 宿舍电费估算器
:::js
const [people, setPeople] = useState(4);
const [acDays, setAcDays] = useState(10);
:::
<Stack gap={8}>
  <Slider label="宿舍人数" min={1} max={8} value={people} onChange={(v) => setPeople(v)} />
  <Slider label="空调天数" min={0} max={30} value={acDays} onChange={(v) => setAcDays(v)} />
  <Metric label="总电费" value="¥120.00" />
  <Metric label="人均电费" value="¥30.00" />
</Stack>`,
  },
  {
    id: 'NEG_T11_STATIC_LEGEND_NO_STATUS_OR_WATER',
    title: 'T11: Computes BMI but Uses Static Legend Text & Fixed Water',
    taskId: 'T11',
    subtype: 'input_changes_output_invalid',
    description: 'Static legend mentions 偏瘦/正常/超重/肥胖 and water is hardcoded at 2000ml.',
    expectedFailureCategory: 'WRONG_FORMULA',
    source: `## BMI 与饮水计算器
:::js
const [h, setH] = useState(175);
const [w, setW] = useState(70);
const bmi = w / ((h / 100) * (h / 100));
:::
<Stack gap={8}>
  <Slider label="身高 (cm)" min={140} max={210} value={h} onChange={(v) => setH(v)} />
  <Slider label="体重 (kg)" min={35} max={130} value={w} onChange={(v) => setW(v)} />
  <Metric label="BMI" value={bmi.toFixed(2)} />
  <Text text="参考标准：偏瘦<18.5，正常18.5-24，超重24-28，肥胖>=28" />
  <Metric label="每日饮水目标" value="2000 ml" />
</Stack>`,
  },
  {
    id: 'NEG_T11_WRONG_FORMULA',
    title: 'T11: Divides Height by Weight Instead of Weight/Height^2',
    taskId: 'T11',
    subtype: 'wrong_behavior',
    description: 'Uses inverted BMI formula h / w.',
    expectedFailureCategory: 'WRONG_FORMULA',
    source: `## BMI 与饮水计算器
:::js
const [h, setH] = useState(175);
const [w, setW] = useState(70);
const bmi = h / w;
const st = bmi < 18.5 ? "偏瘦" : bmi < 24 ? "正常" : "肥胖";
:::
<Stack gap={8}>
  <Slider label="身高 (cm)" min={140} max={210} value={h} onChange={(v) => setH(v)} />
  <Slider label="体重 (kg)" min={35} max={130} value={w} onChange={(v) => setW(v)} />
  <Metric label="BMI" value={bmi.toFixed(2)} />
  <Metric label="状态" value={st} />
  <Metric label="每日饮水目标" value={(w * 35) + " ml"} />
</Stack>`,
  },
  {
    id: 'NEG_T12_SLIDERS_CHANGE_OUTPUT_STATIC',
    title: 'T12: Sliders Mutate State but Ticket Recommendation Fixed',
    taskId: 'T12',
    subtype: 'input_changes_output_invalid',
    description: 'Sliders change state (catching old full-text bug!), while derived output stays static.',
    expectedFailureCategory: 'STATIC_OR_UNCHANGED_OUTPUT',
    source: `## 返校车票对比器
:::js
const [tw, setTw] = useState(50);
const [cw, setCw] = useState(50);
:::
<Stack gap={8}>
  <Slider label="时间权重" min={0} max={100} value={tw} onChange={(v) => setTw(v)} />
  <Slider label="费用权重" min={0} max={100} value={cw} onChange={(v) => setCw(v)} />
  <Metric label="推荐方案" value="高铁" />
  <Text text="方案列表：高铁 / 普快 / 拼车" />
</Stack>`,
  },
  {
    id: 'NEG_T12_INVERTED_WEIGHTS',
    title: 'T12: Inverted Preference Recommends Slow Train for Time Priority',
    taskId: 'T12',
    subtype: 'wrong_behavior',
    description: 'Assigns highest time score to 普快 and highest cost score to 高铁.',
    expectedFailureCategory: 'WRONG_FORMULA',
    source: `## 返校车票对比器
:::js
const [tw, setTw] = useState(50);
const [cw, setCw] = useState(50);
const sum = tw + cw > 0 ? tw + cw : 1;
const items = [
  { label: "高铁", value: (20 * tw + 95 * cw) / sum },
  { label: "普快", value: (98 * tw + 20 * cw) / sum },
  { label: "拼车", value: (60 * tw + 60 * cw) / sum }
].sort((a, b) => b.value - a.value);
:::
<Stack gap={8}>
  <Slider label="时间权重" min={0} max={100} value={tw} onChange={(v) => setTw(v)} />
  <Slider label="费用权重" min={0} max={100} value={cw} onChange={(v) => setCw(v)} />
  <Metric label="推荐方案" value={items[0].label} />
  <BarChart title="对比" items={items} />
</Stack>`,
  },
  {
    id: 'NEG_T13_BEST_ONLY_RUN0',
    title: 'T13: Always Uses Run 1 as Best Pace Instead of Min(6 Runs)',
    taskId: 'T13',
    subtype: 'wrong_behavior',
    description: 'Uses r1 directly as best instead of scanning all 6 runs with Math.min.',
    expectedFailureCategory: 'WRONG_FORMULA',
    source: `## 5K 配速分析
:::js
const [r1, setR1] = useState(25);
const [r2, setR2] = useState(25);
const [r3, setR3] = useState(25);
const [r4, setR4] = useState(25);
const [r5, setR5] = useState(25);
const [r6, setR6] = useState(25);
const best = r1 / 5;
const avg = (r1 + r2 + r3 + r4 + r5 + r6) / 6 / 5;
:::
<Stack gap={8}>
  <Slider label="第1次" min={15} max={40} value={r1} onChange={(v) => setR1(v)} />
  <Slider label="第2次" min={15} max={40} value={r2} onChange={(v) => setR2(v)} />
  <Slider label="第3次" min={15} max={40} value={r3} onChange={(v) => setR3(v)} />
  <Slider label="第4次" min={15} max={40} value={r4} onChange={(v) => setR4(v)} />
  <Slider label="第5次" min={15} max={40} value={r5} onChange={(v) => setR5(v)} />
  <Slider label="第6次" min={15} max={40} value={r6} onChange={(v) => setR6(v)} />
  <Metric label="最优配速" value={best.toFixed(2)} />
  <Metric label="平均配速" value={avg.toFixed(2)} />
</Stack>`,
  },
  {
    id: 'NEG_T13_INPUT_CHANGES_OUTPUT_FROZEN',
    title: 'T13: 6 Sliders Mutate State but Pace Metrics Frozen',
    taskId: 'T13',
    subtype: 'input_changes_output_invalid',
    description: 'All 6 sliders update state, but best & average stay frozen at 5.00.',
    expectedFailureCategory: 'WRONG_FORMULA',
    source: `## 5K 配速分析
:::js
const [r1, setR1] = useState(25);
const [r2, setR2] = useState(25);
const [r3, setR3] = useState(25);
const [r4, setR4] = useState(25);
const [r5, setR5] = useState(25);
const [r6, setR6] = useState(25);
:::
<Stack gap={8}>
  <Slider label="第1次" min={15} max={40} value={r1} onChange={(v) => setR1(v)} />
  <Slider label="第2次" min={15} max={40} value={r2} onChange={(v) => setR2(v)} />
  <Slider label="第3次" min={15} max={40} value={r3} onChange={(v) => setR3(v)} />
  <Slider label="第4次" min={15} max={40} value={r4} onChange={(v) => setR4(v)} />
  <Slider label="第5次" min={15} max={40} value={r5} onChange={(v) => setR5(v)} />
  <Slider label="第6次" min={15} max={40} value={r6} onChange={(v) => setR6(v)} />
  <Metric label="最优配速" value="5.00" />
  <Metric label="平均配速" value="5.00" />
</Stack>`,
  },
  {
    id: 'NEG_T14_NONLINEAR_OFFSET',
    title: 'T14: Non-Linear Additive Formula Instead of Scaling',
    taskId: 'T14',
    subtype: 'wrong_behavior',
    description: 'Adds +10g per bagel instead of proportional scaling.',
    expectedFailureCategory: 'WRONG_FORMULA',
    source: `## 贝果食谱
:::js
const [qty, setQty] = useState(3);
const flour = 250 + (qty - 3) * 10;
const water = 145 + (qty - 3) * 10;
:::
<Stack gap={8}>
  <Slider label="贝果数量" min={1} max={24} value={qty} onChange={(v) => setQty(v)} />
  <Metric label="面粉" value={flour + " g"} />
  <Metric label="温水" value={water + " g"} />
</Stack>`,
  },
  {
    id: 'NEG_T14_INPUT_CHANGES_OUTPUT_FROZEN',
    title: 'T14: Slider Mutates State but Ingredients Frozen at Base-3',
    taskId: 'T14',
    subtype: 'input_changes_output_invalid',
    description: 'Bagel slider works, but flour/water/salt stay fixed at 250/145/5.',
    expectedFailureCategory: 'WRONG_FORMULA',
    source: `## 贝果食谱
:::js
const [qty, setQty] = useState(3);
:::
<Stack gap={8}>
  <Slider label="贝果数量" min={1} max={24} value={qty} onChange={(v) => setQty(v)} />
  <Metric label="面粉" value="250 g" />
  <Metric label="温水" value="145 g" />
  <Metric label="食盐" value="5 g" />
</Stack>`,
  },
  {
    id: 'NEG_T15_STATIC_UTC_OFFSETS_ONLY',
    title: 'T15: Displays Static UTC+8 / UTC+0 / UTC-8 Without Converting Hours',
    taskId: 'T15',
    subtype: 'input_changes_output_invalid',
    description: 'Exploits UTC+8 / UTC+0 offset numbers without converting London or SF hours.',
    expectedFailureCategory: 'WRONG_FORMULA',
    source: `## 跨时区计算器
:::js
const [h, setH] = useState(16);
:::
<Stack gap={8}>
  <Slider label="北京小时" min={0} max={23} value={h} onChange={(v) => setH(v)} />
  <Metric label="北京 UTC+8" value={h + ":00"} />
  <Metric label="伦敦 UTC+0" value="00:00" />
  <Metric label="旧金山 UTC-8" value="08:00" />
  <Text text="共同清醒状态：清醒" />
</Stack>`,
  },
  {
    id: 'NEG_T15_NO_WRAPAROUND_NEGATIVE_HOURS',
    title: 'T15: Subtracts Offsets Without Modulo 24 Producing Negative Hours',
    taskId: 'T15',
    subtype: 'wrong_behavior',
    description: 'At Beijing 03:00 outputs London -5:00 and SF -13:00.',
    expectedFailureCategory: 'WRONG_FORMULA',
    source: `## 跨时区计算器
:::js
const [h, setH] = useState(16);
const lon = h - 8;
const sf = h - 16;
const awake = h >= 8 && lon >= 8 && sf >= 8;
:::
<Stack gap={8}>
  <Slider label="北京小时" min={0} max={23} value={h} onChange={(v) => setH(v)} />
  <Metric label="北京" value={h + ":00"} />
  <Metric label="伦敦" value={lon + ":00"} />
  <Metric label="旧金山" value={sf + ":00"} />
  <Text text={awake ? "共同清醒" : "未共同清醒"} />
</Stack>`,
  },
  {
    id: 'NEG_T16_IGNORES_LEAD_TIME',
    title: 'T16: ROP Formula Ignores Lead Time L',
    taskId: 'T16',
    subtype: 'wrong_behavior',
    description: 'Computes ROP = D * 5 + factor * 20, completely ignoring lead time slider L.',
    expectedFailureCategory: 'WRONG_FORMULA',
    source: `## WMS 安全库存
:::js
const [d, setD] = useState(50);
const [l, setL] = useState(4);
const [f, setF] = useState(1);
const ss = f * 20;
const rop = d * 5 + ss;
:::
<Stack gap={8}>
  <Slider label="日均销量" min={10} max={200} value={d} onChange={(v) => setD(v)} />
  <Slider label="提前期" min={1} max={14} value={l} onChange={(v) => setL(v)} />
  <Slider label="波动系数" min={0} max={3} value={f} onChange={(v) => setF(v)} />
  <Metric label="安全库存 (SS)" value={String(ss)} />
  <Metric label="再订货点 (ROP)" value={String(rop)} />
</Stack>`,
  },
  {
    id: 'NEG_T16_INPUT_CHANGES_OUTPUT_FROZEN',
    title: 'T16: Sliders Mutate State but SS & ROP Frozen',
    taskId: 'T16',
    subtype: 'input_changes_output_invalid',
    description: 'Controls mutate state, but ROP stays hardcoded to 250.',
    expectedFailureCategory: 'WRONG_FORMULA',
    source: `## WMS 安全库存
:::js
const [d, setD] = useState(50);
const [l, setL] = useState(4);
const [f, setF] = useState(1);
:::
<Stack gap={8}>
  <Slider label="日均销量" min={10} max={200} value={d} onChange={(v) => setD(v)} />
  <Slider label="提前期" min={1} max={14} value={l} onChange={(v) => setL(v)} />
  <Slider label="波动系数" min={0} max={3} value={f} onChange={(v) => setF(v)} />
  <Metric label="安全库存 (SS)" value="50" />
  <Metric label="再订货点 (ROP)" value="250" />
</Stack>`,
  },
  {
    id: 'NEG_T17_IGNORES_PRICE',
    title: 'T17: Profit Ignores Unit Price Slider',
    taskId: 'T17',
    subtype: 'wrong_behavior',
    description: 'Uses hardcoded unit margin 30 while ignoring unit price slider.',
    expectedFailureCategory: 'WRONG_FORMULA',
    source: `## B2B 毛利测算
:::js
const [qty, setQty] = useState(200);
const [price, setPrice] = useState(80);
const [ship, setShip] = useState(0);
const rev = qty * 80;
const profit = qty * 30 - ship;
const margin = rev > 0 ? (profit / rev) * 100 : 0;
:::
<Stack gap={8}>
  <Slider label="采购量" min={0} max={1000} value={qty} onChange={(v) => setQty(v)} />
  <Slider label="批发单价" min={40} max={200} value={price} onChange={(v) => setPrice(v)} />
  <Slider label="运费" min={0} max={2000} value={ship} onChange={(v) => setShip(v)} />
  <Metric label="总营收" value={String(rev)} />
  <Metric label="净利润" value={String(profit)} />
  <Metric label="净利率" value={margin.toFixed(1) + "%"} />
</Stack>`,
  },
  {
    id: 'NEG_T17_INPUT_CHANGES_OUTPUT_FROZEN',
    title: 'T17: Controls Mutate State but Profit & Margin Frozen',
    taskId: 'T17',
    subtype: 'input_changes_output_invalid',
    description: 'Controls mutate state, but profit and margin metrics stay hardcoded.',
    expectedFailureCategory: 'WRONG_FORMULA',
    source: `## B2B 毛利测算
:::js
const [qty, setQty] = useState(200);
const [price, setPrice] = useState(80);
const [ship, setShip] = useState(0);
:::
<Stack gap={8}>
  <Slider label="采购量" min={0} max={1000} value={qty} onChange={(v) => setQty(v)} />
  <Slider label="批发单价" min={40} max={200} value={price} onChange={(v) => setPrice(v)} />
  <Slider label="运费" min={0} max={2000} value={ship} onChange={(v) => setShip(v)} />
  <Metric label="总营收" value="16000" />
  <Metric label="净利润" value="6000" />
  <Metric label="净利率" value="37.5%" />
</Stack>`,
  },
  {
    id: 'NEG_T18_REVERSED_MONOTONICITY',
    title: 'T18: Inverted Priority & SLA (Higher Urgency -> Lower P3)',
    taskId: 'T18',
    subtype: 'wrong_behavior',
    description: 'Reverses monotonicity: (5,5) produces lowest score and P3 while (1,1) produces P0.',
    expectedFailureCategory: 'WRONG_FORMULA',
    source: `## 客服工单 SLA
:::js
const [u, setU] = useState(3);
const [i, setI] = useState(3);
const score = 30 - u * i;
const sla = score >= 24 ? "P0" : score >= 18 ? "P1" : score >= 10 ? "P2" : "P3";
:::
<Stack gap={8}>
  <Slider label="紧急度" min={1} max={5} value={u} onChange={(v) => setU(v)} />
  <Slider label="影响面" min={1} max={5} value={i} onChange={(v) => setI(v)} />
  <Metric label="综合优先级得分" value={String(score)} />
  <Metric label="SLA 响应等级" value={sla} />
</Stack>`,
  },
  {
    id: 'NEG_T19_STATIC_LEGEND_WRONG_DELTA',
    title: 'T19: Wrong Discriminant (b^2 + 4ac) + Static No-Real-Roots Legend',
    taskId: 'T19',
    subtype: 'wrong_behavior',
    description: 'Uses wrong sign b^2 + 4ac and prints static text mentioning 无实根.',
    expectedFailureCategory: 'WRONG_FORMULA',
    source: `## 二次方程求根
:::js
const [a, setA] = useState(1);
const [b, setB] = useState(-5);
const [c, setC] = useState(6);
const delta = b * b + 4 * a * c;
:::
<Stack gap={8}>
  <Slider label="系数 a" min={-5} max={5} value={a} onChange={(v) => setA(v)} />
  <Slider label="系数 b" min={-10} max={10} value={b} onChange={(v) => setB(v)} />
  <Slider label="系数 c" min={-10} max={10} value={c} onChange={(v) => setC(v)} />
  <Metric label="判别式 Δ" value={String(delta)} />
  <Text text="说明：Δ>0两不等实根，Δ=0重根，Δ<0无实根" />
</Stack>`,
  },
  {
    id: 'NEG_T19_INPUT_CHANGES_OUTPUT_FROZEN',
    title: 'T19: Coefficient Sliders Mutate State but Roots Frozen',
    taskId: 'T19',
    subtype: 'input_changes_output_invalid',
    description: 'a/b/c sliders update state, but Δ and roots stay frozen at 1, 2, 3.',
    expectedFailureCategory: 'WRONG_FORMULA',
    source: `## 二次方程求根
:::js
const [a, setA] = useState(1);
const [b, setB] = useState(-5);
const [c, setC] = useState(6);
:::
<Stack gap={8}>
  <Slider label="系数 a" min={-5} max={5} value={a} onChange={(v) => setA(v)} />
  <Slider label="系数 b" min={-10} max={10} value={b} onChange={(v) => setB(v)} />
  <Slider label="系数 c" min={-10} max={10} value={c} onChange={(v) => setC(v)} />
  <Metric label="判别式 Δ" value="1" />
  <Text text="根：x1 = 2, x2 = 3" />
</Stack>`,
  },
];

export const FULL_NEGATIVE_FIXTURES_40_PLUS: readonly NegativeFixture[] = [
  ...NEGATIVE_FIXTURES,
  ...EXTRA_NEGATIVE_FIXTURES_40,
];

/**
 * Open-ended indeterminate fixture: genuine interactive 3-question DS quiz using
 * custom non-standard topics (Heap / HashMap / BST) whose answer key is NOT in
 * our deterministic contract. Must be explicitly flagged `needsReview` and NEVER
 * counted as `fullTaskSucceeded` or silently dropped from denominators.
 */
export const OPEN_ENDED_REVIEW_FIXTURES: readonly OpenEndedReviewFixture[] = [
  {
    id: 'OPEN_T20_CUSTOM_TOPICS_NEEDS_REVIEW',
    title: 'T20 Open-Ended Custom DS Questions (Heap / HashMap / BST)',
    taskId: 'T20',
    description: 'Valid interactive 3-question quiz on custom DS topics outside deterministic key; must trigger needsReview.',
    expectedSemanticStatus: 'needsReview',
    source: `## 开放命题数据结构小测验

:::js
const [q1, setQ1] = useState("");
const [q2, setQ2] = useState("");
const [q3, setQ3] = useState("");
const score = (q1 === "O(1)" ? 1 : 0) + (q2 === "inorder" ? 1 : 0) + (q3 === "maxheap" ? 1 : 0);
:::

<Stack variant="card" gap={12}>
  <Select label="第1题：哈希表理想查找复杂度" value={q1} options={[{ label: "O(1)", value: "O(1)" }, { label: "O(n)", value: "O(n)" }]} onChange={(v) => setQ1(v)} />
  <Select label="第2题：BST 有序输出遍历方式" value={q2} options={[{ label: "中序遍历", value: "inorder" }, { label: "前序遍历", value: "preorder" }]} onChange={(v) => setQ2(v)} />
  <Select label="第3题：优先队列常用底层结构" value={q3} options={[{ label: "二叉堆", value: "maxheap" }, { label: "单链表", value: "list" }]} onChange={(v) => setQ3(v)} />
  <Metric label="当前得分" value={score + " / 3"} />
</Stack>`,
  },
];
