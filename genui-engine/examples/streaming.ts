/**
 * Phase 02 streaming showcase cases (Cases 1–6) + pure ResponseSource examples.
 *
 * Strictly zero custom Vue business components and zero scenario-ID branching.
 * Designed with explicit `barrierAfterMatch` markers so automated tests and users
 * can deterministically interact mid-stream BEFORE later blocks arrive.
 */

export interface StreamingExample {
  readonly id: string;
  readonly title: string;
  readonly prompt: string;
  readonly barrierAfterMarker?: string;
  readonly source: string;
}

export const PHASE02_STREAMING_EXAMPLES: readonly StreamingExample[] = [
  {
    id: 'bake-sale',
    title: 'Case 1 · Bake sale（点击后继续流式生成图表）',
    prompt: 'Stream a Bake sale counter first; click cookies while streaming continues with a chart and summary.',
    barrierAfterMarker: '<!--BARRIER_BAKE-->',
    source: `## Bake sale

:::js
const [n, setN] = useState(10);
const revenue = n * 2;
:::

<Stack variant="card" padding={16} gap={12}>
  <Grid columns={2} gap={12}>
    <Metric label="Cookies sold" value={String(n)} hint="Starts at 10" />
    <Metric label="Total raised" value={"$" + revenue} hint="Derived: n * 2" />
  </Grid>
  <Text weight="semibold" size="lg">{"$" + revenue + " raised"}</Text>
  <Row gap={8}>
    <button onClick={() => setN(n + 1)}>Sell a cookie</button>
    <Button variant="ghost" size="sm" onClick={() => setN(10)}>Reset (10)</Button>
  </Row>
</Stack>

<!--BARRIER_BAKE-->

<Stack variant="card" padding={16} gap={10}>
  <Heading level={3}>Live Revenue Projection</Heading>
  <BarChart
    title="Goal Progress ($)"
    items={[
      { label: "Current Raised", value: revenue },
      { label: "Daily Goal", value: 40 }
    ]}
    unit="USD"
    max={60}
  />
  <Text size="sm" tone="muted">{"Stream continued! Your live count (" + n + " cookies, $" + revenue + ") was preserved without reset."}</Text>
</Stack>`,
  },
  {
    id: 'budget-calculator',
    title: 'Case 2 · 动态预算计算器（滑块 100→200 后读取新值）',
    prompt: 'Adjust the slider from 100 to 200 mid-stream; later budget statistics and chart must read 200.',
    barrierAfterMarker: '<!--BARRIER_BUDGET-->',
    source: `## Streaming Budget Calculator

:::js
const [budget, setBudget] = useState(100);
const spent = 85;
const remaining = budget - spent;
:::

<Stack variant="card" padding={16} gap={12}>
  <Slider label="Target Budget" min={50} max={300} step={10} value={budget} unit="CNY" onChange={(v) => setBudget(v)} />
  <Text size="sm" tone="muted">{"Current slider value: ¥" + budget}</Text>
</Stack>

<!--BARRIER_BUDGET-->

<Stack variant="card" padding={16} gap={12}>
  <Grid columns={3} gap={10}>
    <Metric label="Live Budget" value={"¥" + budget} />
    <Metric label="Planned Spend" value={"¥" + spent} />
    <Metric label="Remaining" value={"¥" + remaining} />
  </Grid>
  <BarChart
    title="Budget vs Spend"
    items={[
      { label: "Budget Cap", value: budget },
      { label: "Planned Spend", value: spent },
      { label: "Remaining", value: Math.max(0, remaining) }
    ]}
    unit="CNY"
  />
  <Alert tone={remaining >= 0 ? "success" : "error"} title="Streamed Summary" text={"Calculated using live budget ¥" + budget + " (remaining ¥" + remaining + ")."} />
</Stack>`,
  },
  {
    id: 'weighted-comparison',
    title: 'Case 3 · 商品加权比较（调整权重后生成第 3 件）',
    prompt: 'First two items stream in; tune weights, then the third item streams and scores with the updated weight.',
    barrierAfterMarker: '<!--BARRIER_COMPARE-->',
    source: `## Streaming Product Comparison

:::js
const [wPrice, setWPrice] = useState(50);
const [wBattery, setWBattery] = useState(50);
function calcScore(pScore, bScore) {
  return Math.round((pScore * wPrice + bScore * wBattery) / Math.max(1, wPrice + wBattery));
}
:::

<Stack variant="card" padding={14} gap={10}>
  <Grid columns={2} gap={12}>
    <Slider label="Price Weight" min={0} max={100} step={5} value={wPrice} onChange={(v) => setWPrice(v)} />
    <Slider label="Battery Weight" min={0} max={100} step={5} value={wBattery} onChange={(v) => setWBattery(v)} />
  </Grid>
  <Text size="sm" tone="muted">{"Weights: Price=" + wPrice + " / Battery=" + wBattery}</Text>
</Stack>

<Stack variant="card" padding={12} gap={4}>
  <Row justify="between" align="center">
    <Text weight="semibold">CampusBook 14</Text>
    <Badge tone="info">{"Score: " + calcScore(96, 60)}</Badge>
  </Row>
  <Text size="sm" tone="muted">Price score 96 · Battery score 60</Text>
</Stack>

<Stack variant="card" padding={12} gap={4}>
  <Row justify="between" align="center">
    <Text weight="semibold">Ultrabook Air 13</Text>
    <Badge tone="info">{"Score: " + calcScore(64, 96)}</Badge>
  </Row>
  <Text size="sm" tone="muted">Price score 64 · Battery score 96</Text>
</Stack>

<!--BARRIER_COMPARE-->

<Stack variant="card" padding={12} gap={4}>
  <Row justify="between" align="center">
    <Text weight="semibold">DevStation 15</Text>
    <Badge tone="accent">{"DevStation Score: " + calcScore(40, 80)}</Badge>
  </Row>
  <Text size="sm" tone="muted">{"Arrived late — scored with live weights (Price=" + wPrice + ", Battery=" + wBattery + ")"}</Text>
</Stack>`,
  },
  {
    id: 'dynamic-form',
    title: 'Case 4 · 动态表单（流式填写保值与焦点）',
    prompt: 'Type into the name input mid-stream; later appended fields must preserve typed text and focus.',
    barrierAfterMarker: '<!--BARRIER_FORM-->',
    source: `## Streaming Registration Form

:::js
const [fullName, setFullName] = useState("");
const [email, setEmail] = useState("");
const [notes, setNotes] = useState("");
:::

<Stack variant="card" padding={16} gap={12}>
  <Input id="name-input" label="Full Name" value={fullName} placeholder="Type while streaming..." onChange={(v) => setFullName(String(v))} />
</Stack>

<!--BARRIER_FORM-->

<Stack variant="card" padding={16} gap={12}>
  <Input id="email-input" label="Campus Email" value={email} placeholder="you@campus.edu" onChange={(v) => setEmail(String(v))} />
  <Input id="notes-input" label="Optional Notes" value={notes} placeholder="Dietary or hardware needs" onChange={(v) => setNotes(String(v))} />
  <Text size="sm" tone="muted">{"Saved applicant: " + (fullName || "(empty)")}</Text>
</Stack>`,
  },
  {
    id: 'abnormal-response',
    title: 'Case 5 · 异常响应（损坏 JSX / 非法 JS 错误隔离）',
    prompt: 'Valid interactive content renders first, then illegal JS arrives; last valid UI stays preserved with diagnostic.',
    barrierAfterMarker: '<!--BARRIER_ERROR-->',
    source: `## Safe Content Before Error

:::js
const [clicks, setClicks] = useState(1);
:::

<Stack variant="card" padding={16} gap={10}>
  <Heading level={3}>Valid Section Retained</Heading>
  <Text>{"Safe clicks: " + clicks}</Text>
  <Button variant="primary" onClick={() => setClicks(clicks + 1)}>Safe Click</Button>
</Stack>

<!--BARRIER_ERROR-->

:::js
const hacked = eval("1 + 1");
:::

<Text>{hacked}</Text>`,
  },
  {
    id: 'unknown-scenario',
    title: 'Case 6 · 未知新场景（零专用组件通用编译）',
    prompt: 'Brand-new Pomodoro & study sprint estimator not prebuilt anywhere in the host app.',
    source: `## Study Sprint & Coffee Estimator

:::js
const [chapters, setChapters] = useState(4);
const [minsPerChapter, setMinsPerChapter] = useState(25);
const totalMins = chapters * minsPerChapter;
const breaks = Math.max(0, chapters - 1);
const breakMins = breaks * 5;
const grandTotal = totalMins + breakMins;
const coffees = Math.ceil(grandTotal / 90);
:::

<Stack variant="card" padding={16} gap={12}>
  <Grid columns={2} gap={12}>
    <Slider label="Chapters to Study" min={1} max={12} step={1} value={chapters} onChange={(v) => setChapters(v)} />
    <Slider label="Minutes / Chapter" min={10} max={60} step={5} value={minsPerChapter} unit="min" onChange={(v) => setMinsPerChapter(v)} />
  </Grid>
  <Grid columns={3} gap={10}>
    <Metric label="Focus Time" value={totalMins + " min"} />
    <Metric label="Total w/ Breaks" value={grandTotal + " min"} />
    <Metric label="Estimated Coffees" value={String(coffees)} />
  </Grid>
  <Progress label="Marathon Intensity" value={Math.min(grandTotal, 240)} max={240} tone={grandTotal > 180 ? "warning" : "success"} />
  <Alert tone="info" title="Universal Compiler Verified" text={"This custom planner uses zero prebuilt business cards: " + chapters + " sprints, " + breaks + " breaks, " + coffees + " coffee(s)."} />
</Stack>`,
  },
];
