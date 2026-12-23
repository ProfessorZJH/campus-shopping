/**
 * Explicitly labeled `recorded_replay` response traces for Phase 06:
 * - Controlled A vs B vs C streaming/compiler/reconciler replay benchmarks
 * - Repeatable end-to-end oracle verification harness self-tests
 *
 * HONESTY NOTICE: These traces are hand-authored `recorded_replay` fixtures —
 * they are NOT live LLM outputs and MUST NEVER be reported as live model accuracy.
 */

export interface RecordedTrace {
  readonly id: string;
  readonly taskId: string;
  readonly origin: 'recorded_replay';
  readonly label: string;
  readonly chunkSize: number;
  readonly chunkDelayMs: number;
  readonly source: string;
}

export const RECORDED_REPLAY_TRACES: readonly RecordedTrace[] = [
  {
    id: 'rec-budget-1000',
    taskId: 'cat01-dev-01',
    origin: 'recorded_replay',
    label: 'Budget Calculator (1000 RMB, qty 2->3)',
    chunkSize: 32,
    chunkDelayMs: 6,
    source: `## 宿舍开学采购预算（示例数据）

总预算 **1000 元**，台灯单价 **200 元**（示例价格），点击按钮增减数量并实时查看总价与剩余预算。

:::js
const budget = 1000;
const unitPrice = 200;
const [qty, setQty] = useState(2);
const total = qty * unitPrice;
const remaining = budget - total;
:::

<Stack gap={10}>
  <Row gap={12}>
    <Metric label="总预算" value={"¥" + budget} />
    <Metric label="当前总价" value={"¥" + total} />
    <Metric label="剩余预算" value={"¥" + remaining} />
  </Row>
  <Row gap={8}>
    <Text>{"数量: " + qty}</Text>
    <Button onClick={() => setQty(Math.max(0, qty - 1))}>-</Button>
    <Button onClick={() => setQty(qty + 1)}>+</Button>
  </Row>
  <Progress value={Math.min(100, Math.round((total / budget) * 100))} label="预算使用率" />
</Stack>
`,
  },
  {
    id: 'rec-laptop-weights',
    taskId: 'cat02-dev-01',
    origin: 'recorded_replay',
    label: 'Weighted Laptop Comparison (3 items + BarChart)',
    chunkSize: 36,
    chunkDelayMs: 6,
    source: `## 三台笔记本电脑动态权重对比（示例数据）

以下参数与价格均为 **示例数据**，调节三项权重实时查看综合得分变化。

:::js
const [wPrice, setWPrice] = useState(40);
const [wPerf, setWPerf] = useState(35);
const [wBattery, setWBattery] = useState(25);
const items = [
  { id: "a", name: "轻薄本 A", price: 82, perf: 74, battery: 92 },
  { id: "b", name: "全能本 B", price: 70, perf: 91, battery: 75 },
  { id: "c", name: "入门本 C", price: 94, perf: 60, battery: 80 },
];
const sumW = Math.max(1, wPrice + wPerf + wBattery);
const scored = items.map((it) => ({
  label: it.name,
  value: Math.round((it.price * wPrice + it.perf * wPerf + it.battery * wBattery) / sumW),
}));
const best = scored.reduce((a, b) => (b.value > a.value ? b : a), scored[0]);
:::

<Stack gap={10}>
  <Slider label={"价格权重 " + wPrice} min={0} max={100} value={wPrice} onChange={(v) => setWPrice(v)} />
  <Slider label={"性能权重 " + wPerf} min={0} max={100} value={wPerf} onChange={(v) => setWPerf(v)} />
  <Slider label={"续航权重 " + wBattery} min={0} max={100} value={wBattery} onChange={(v) => setWBattery(v)} />
  <Alert tone="info" title="当前推荐（示例）" text={best.label + " · 综合分 " + best.value} />
  <BarChart items={scored} />
</Stack>
`,
  },
  {
    id: 'rec-dynamic-form',
    taskId: 'cat04-dev-01',
    origin: 'recorded_replay',
    label: 'Dynamic Registration Form (Select linkage)',
    chunkSize: 34,
    chunkDelayMs: 6,
    source: `## 校园活动动态报名表（模拟提交）

切换报名类型可动态展示不同字段。

:::js
const [mode, setMode] = useState("solo");
const [studentId, setStudentId] = useState("");
const [teamName, setTeamName] = useState("");
const [members, setMembers] = useState(3);
:::

<Stack gap={10}>
  <Select
    label="报名类型"
    value={mode}
    options={[
      { label: "个人参赛", value: "solo" },
      { label: "团队参赛", value: "team" },
    ]}
    onChange={(v) => setMode(v)}
  />
  {mode === "solo"
    ? <Input label="学号" value={studentId} placeholder="例如 20240001" onInput={(v) => setStudentId(v)} />
    : <Stack gap={8}>
        <Input label="队伍名称" value={teamName} placeholder="输入团队名称" onInput={(v) => setTeamName(v)} />
        <Slider label={"团队人数: " + members} min={2} max={6} value={members} onChange={(v) => setMembers(v)} />
      </Stack>
  }
  <Text>{mode === "solo" ? "当前模式：个人参赛 " + studentId : "当前模式：团队参赛 " + teamName + "（" + members + "人）"}</Text>
</Stack>
`,
  },
  {
    id: 'rec-dual-calc-chart',
    taskId: 'cat09-dev-01',
    origin: 'recorded_replay',
    label: 'Dual Independent Calculators + Linked Chart',
    chunkSize: 32,
    chunkDelayMs: 5,
    source: `## 双独立计算器与联动图表（示例数据）

以下咖啡与笔记本单价均为示例数据，两个区域各自独立计费并实时汇总至柱状图。

:::js
const [coffee, setCoffee] = useState(1);
const [notebook, setNotebook] = useState(1);
const coffeeTotal = coffee * 18;
const noteTotal = notebook * 12;
const grandTotal = coffeeTotal + noteTotal;
:::

<Stack gap={10}>
  <Row gap={10}>
    <Button onClick={() => setCoffee(Math.max(0, coffee - 1))}>Coffee -1</Button>
    <Button onClick={() => setCoffee(coffee + 1)}>{"Coffee +1 (" + coffee + ")"}</Button>
    <Button onClick={() => setNotebook(Math.max(0, notebook - 1))}>Notebook -1</Button>
    <Button onClick={() => setNotebook(notebook + 1)}>{"Notebook +1 (" + notebook + ")"}</Button>
    <Metric label="总计" value={"¥" + grandTotal} />
  </Row>
  <BarChart items={[
    { label: "Coffee", value: coffeeTotal },
    { label: "Notebook", value: noteTotal },
  ]} />
</Stack>
`,
  },
  {
    id: 'rec-long-mixed',
    taskId: 'cat10-dev-02',
    origin: 'recorded_replay',
    label: 'Long Unsegmented Prose (~5000 chars) + Counter',
    chunkSize: 40,
    chunkDelayMs: 3,
    source: `## 长文本与交互组件混合演示

:::js
const [count, setCount] = useState(42);
:::

<Row gap={10}>
  <Text>{"COUNT=" + count}</Text>
  <Button onClick={() => setCount(count + 1)}>Increment</Button>
</Row>

${'这是一段连续无空行的长文本说明用于验证增量编译与协议安全拆分机制。'.repeat(180)}
`,
  },
  {
    id: 'rec-plain-qa',
    taskId: 'cat11-dev-01',
    origin: 'recorded_replay',
    label: 'Plain Q&A (Zero Interactive UI)',
    chunkSize: 30,
    chunkDelayMs: 5,
    source: `## 为什么增量编译能降低流式渲染开销？

增量编译将模型输出按语义块（Markdown、逻辑块、JSX 块）切分并缓存已闭合块的编译结果：

1. **避免重复解析**：流式追加新段落时，无需反复重解析整篇文档。
2. **稳定传输增量**：仅向浏览器发送变化块对应的补丁（delta），显著降低传输字节数。
3. **局部更新友好**：配合前端协调器与稳定 key，无关区域无需卸载重建，用户交互状态得以连续保留。
`,
  },
];

export const RECORDED_A_B_C_CORPUS: readonly RecordedTrace[] = [
  RECORDED_REPLAY_TRACES[0],
  RECORDED_REPLAY_TRACES[1],
  RECORDED_REPLAY_TRACES[3],
  RECORDED_REPLAY_TRACES[4],
];
