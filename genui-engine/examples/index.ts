/**
 * Phase 01 Interactive Acceptance Examples (`genui-mdx/1.0`).
 *
 * STRICT INVARIANT:
 * - Every example is authored purely as a `ResponseSource` string (Markdown + JS + JSX).
 * - ZERO dedicated Vue business components exist for any example.
 * - ZERO `if (exampleId === ...)` branching exists anywhere in compiler, runtime, or renderer.
 */

export interface GenUiExample {
  readonly id: string;
  readonly title: string;
  readonly category: 'official' | 'interactive' | 'fallback';
  readonly prompt: string;
  readonly highlights: string[];
  readonly source: string;
}

export const GENUI_EXAMPLES: readonly GenUiExample[] = [
  {
    id: 'bake-sale',
    title: '1. OpenAI 官方 Bake sale 示例',
    category: 'official',
    prompt: 'Make a tiny interactive bake sale counter where each cookie sells for $2.',
    highlights: ['Markdown + JS + JSX 混排', '小写原语 <button>', '${n * 2} raised', 'useState', '派生计算'],
    source: `## Bake sale

:::js
const [n, setN] = useState(10);
const revenue = n * 2;
:::

Each cookie is **$2**. Below is the live counter adapted directly from OpenAI's published example:

<Stack variant="card" padding={16} gap={12}>
  <Grid columns={2} gap={12}>
    <Metric label="Cookies sold" value={String(n)} hint="Starts at 10" />
    <Metric label="Total raised" value={"$" + revenue} hint="Derived: n * 2" />
  </Grid>
  <Text weight="semibold" size="lg">{"$" + revenue + " raised"}</Text>
  <Row gap={8} wrap>
    <button onClick={() => setN(n + 1)}>Sell a cookie</button>
    <Button variant="ghost" size="sm" onClick={() => setN(10)}>Reset (10)</Button>
  </Row>
  {n >= 15 && (
    <Alert tone="success" title="Goal milestone reached" text={"Great pace! " + n + " cookies sold for $" + revenue + "."} />
  )}
</Stack>

---

Live prose interpolation check: \${n * 2} raised from {n} cookies.`,
  },
  {
    id: 'budget-calculator',
    title: '2. 动态预算计算器',
    category: 'interactive',
    prompt: 'Build a monthly student budget calculator with category sliders, savings progress, and an over-budget alert.',
    highlights: ['多状态共享', '派生总额与结余', '条件告警渲染', 'Progress + BarChart 联动'],
    source: `## Monthly Campus Budget Calculator

Adjust your income cap and category allocations. All totals, remaining balance, and charts update locally in the sandbox with zero LLM calls.

:::js
const [budget, setBudget] = useState(2500);
const [food, setFood] = useState(950);
const [books, setBooks] = useState(300);
const [transport, setTransport] = useState(180);
const [leisure, setLeisure] = useState(420);

const totalSpent = food + books + transport + leisure;
const remaining = budget - totalSpent;
const ratioPct = budget > 0 ? Math.round((totalSpent / budget) * 100) : 0;
const isOver = remaining < 0;

const breakdown = [
  { label: "Dining & Food", value: food },
  { label: "Books & Supplies", value: books },
  { label: "Campus Transport", value: transport },
  { label: "Leisure & Social", value: leisure }
];
:::

<Stack variant="card" padding={16} gap={14}>
  <Slider label="Monthly Budget" min={1000} max={6000} step={100} value={budget} unit="CNY" onChange={(v) => setBudget(v)} />
  <Grid columns={2} gap={12}>
    <Slider label="Dining & Food" min={0} max={3000} step={50} value={food} unit="CNY" onChange={(v) => setFood(v)} />
    <Slider label="Books & Supplies" min={0} max={1500} step={50} value={books} unit="CNY" onChange={(v) => setBooks(v)} />
    <Slider label="Campus Transport" min={0} max={1000} step={20} value={transport} unit="CNY" onChange={(v) => setTransport(v)} />
    <Slider label="Leisure & Social" min={0} max={2000} step={50} value={leisure} unit="CNY" onChange={(v) => setLeisure(v)} />
  </Grid>
  <Grid columns={3} gap={10}>
    <Metric label="Total Spent" value={"¥" + totalSpent} hint={ratioPct + "% of budget"} />
    <Metric label="Remaining" value={(isOver ? "-¥" : "¥") + Math.abs(remaining)} hint={isOver ? "Over budget" : "Available"} />
    <Metric label="Daily Allowance" value={isOver ? "¥0" : "¥" + Math.floor(remaining / 30)} hint="30-day estimate" />
  </Grid>
  <Progress
    label="Budget Utilization"
    value={Math.min(totalSpent, budget)}
    max={Math.max(budget, 1)}
    tone={isOver ? "error" : ratioPct >= 85 ? "warning" : "success"}
  />
  {isOver ? (
    <Alert tone="error" title="Over Budget Warning" text={"Exceeds cap by ¥" + Math.abs(remaining) + ". Trim dining or leisure spending."} />
  ) : (
    <Alert tone="success" title="Budget Healthy" text={"You can save ¥" + remaining + " this month (" + (100 - ratioPct) + "% headroom)."} />
  )}
  <BarChart title="Spending Breakdown (CNY)" items={breakdown} unit="CNY" />
  <Row gap={8}>
    <Button variant="secondary" size="sm" onClick={() => { setFood(800); setBooks(250); setTransport(150); setLeisure(300); }}>Apply Frugal Plan</Button>
    <Button variant="ghost" size="sm" onClick={() => { setBudget(2500); setFood(950); setBooks(300); setTransport(180); setLeisure(420); }}>Reset</Button>
  </Row>
</Stack>`,
  },
  {
    id: 'weighted-comparison',
    title: '3. 多商品加权比较（含局部嵌套组件）',
    category: 'interactive',
    prompt: 'Compare 3 campus study laptops where I can tune criterion weights and see the winner re-rank live.',
    highlights: ['局部函数组件 LaptopRow', '跨组件共享状态', '列表 .map() 动态排序', 'BarChart 分数联动'],
    source: `## Weighted Study Laptop Comparison

Tune the priority weights below. Each row is rendered by a **model-authored local function component** (\`LaptopRow\`) sharing live state with the chart.

:::js
const [wPrice, setWPrice] = useState(40);
const [wBattery, setWBattery] = useState(35);
const [wWeight, setWWeight] = useState(25);
const [selectedId, setSelectedId] = useState("air-lite");

const catalog = [
  { id: "air-lite", name: "Ultrabook Air 13", price: 5499, battery: 18, weight: 1.24, priceScore: 76, batteryScore: 95, weightScore: 96 },
  { id: "mate-edu", name: "CampusBook 14", price: 3999, battery: 13, weight: 1.48, priceScore: 96, batteryScore: 74, weightScore: 78 },
  { id: "pro-coder", name: "DevStation 15", price: 6999, battery: 11, weight: 1.75, priceScore: 58, batteryScore: 68, weightScore: 60 }
];

const totalW = Math.max(1, wPrice + wBattery + wWeight);

const ranked = catalog.map((item) => {
  const score = (item.priceScore * wPrice + item.batteryScore * wBattery + item.weightScore * wWeight) / totalW;
  return {
    id: item.id,
    name: item.name,
    price: item.price,
    battery: item.battery,
    weight: item.weight,
    score: Math.round(score * 10) / 10
  };
}).sort((a, b) => b.score - a.score);

const winner = ranked[0];
const chartItems = ranked.map((r) => ({ label: r.name, value: r.score }));

function LaptopRow({ item, rank, isWinner, isSelected, onPick }) {
  return (
    <Stack variant={isSelected ? "subtle" : "card"} padding={12} gap={6}>
      <Row justify="between" align="center" gap={8}>
        <Row gap={8} align="center">
          <Badge tone={isWinner ? "success" : "info"}>{"#" + rank}</Badge>
          <Text weight="semibold">{item.name}</Text>
          {isWinner && <Badge tone="success">Winner</Badge>}
        </Row>
        <Text weight="semibold" tone="accent">{item.score + " pts"}</Text>
      </Row>
      <Row justify="between" align="center" gap={8}>
        <Text size="sm" tone="muted">{"¥" + item.price + " · " + item.battery + "h battery · " + item.weight + "kg"}</Text>
        <Button size="sm" variant={isSelected ? "primary" : "secondary"} onClick={onPick}>
          {isSelected ? "Shortlisted" : "Inspect"}
        </Button>
      </Row>
    </Stack>
  );
}
:::

<Stack variant="card" padding={16} gap={14}>
  <Grid columns={3} gap={10}>
    <Slider label="Price Weight" min={0} max={100} step={5} value={wPrice} onChange={(v) => setWPrice(v)} />
    <Slider label="Battery Weight" min={0} max={100} step={5} value={wBattery} onChange={(v) => setWBattery(v)} />
    <Slider label="Portability Weight" min={0} max={100} step={5} value={wWeight} onChange={(v) => setWWeight(v)} />
  </Grid>
  <Row gap={8} align="center" justify="between">
    <Text size="sm" tone="muted">{"Normalized weights: Price " + Math.round((wPrice / totalW) * 100) + "% · Battery " + Math.round((wBattery / totalW) * 100) + "% · Portability " + Math.round((wWeight / totalW) * 100) + "%"}</Text>
    <Badge tone="accent">{"Top: " + winner.name}</Badge>
  </Row>
  <Stack gap={8}>
    {ranked.map((item, idx) => (
      <LaptopRow
        key={item.id}
        item={item}
        rank={idx + 1}
        isWinner={idx === 0}
        isSelected={selectedId === item.id}
        onPick={() => setSelectedId(item.id)}
      />
    ))}
  </Stack>
  <BarChart title="Weighted Score Comparison (0-100)" items={chartItems} max={100} unit="pts" />
</Stack>`,
  },
  {
    id: 'knowledge-quiz',
    title: '4. 交互式知识测验',
    category: 'interactive',
    prompt: 'Create a 3-question interactive quiz on generative UI safety with instant feedback and final score.',
    highlights: ['步骤状态机', '多选项事件处理', '即时解释告警', '进度条与重考'],
    source: `## Interactive Generative UI Safety Quiz

Test your understanding of sandboxed generative UI execution. Every question, answer check, explanation, and score calculation lives in the response source.

:::js
const questions = [
  {
    id: "q1",
    prompt: "Where should model-generated JavaScript execute?",
    options: [
      { key: "host", label: "Directly on the host page via eval()" },
      { key: "sandbox", label: "Inside an isolated sandbox with zero host DOM access" },
      { key: "sql", label: "Inside a MySQL stored procedure" }
    ],
    answer: "sandbox",
    explanation: "Running untrusted model code inside an isolated sandbox prevents direct DOM tampering and credential theft."
  },
  {
    id: "q2",
    prompt: "What happens when the user moves a slider while a response is still streaming?",
    options: [
      { key: "preserve", label: "Runtime preserves component identity and keeps the slider value" },
      { key: "reset", label: "Always reset the slider back to its initial value" },
      { key: "reload", label: "Force a full browser page reload" }
    ],
    answer: "preserve",
    explanation: "Preserving semantic state identity across ProgramUpdate versions prevents frustrating UI snap-backs."
  },
  {
    id: "q3",
    prompt: "Who validates final prices, inventory, and permissions before an order commits?",
    options: [
      { key: "llm", label: "The LLM prompt itself" },
      { key: "client", label: "Client-side slider state" },
      { key: "backend", label: "Authoritative backend/MySQL transaction verification" }
    ],
    answer: "backend",
    explanation: "AI and sandbox UI have zero write authority over transactions; authoritative Java/MySQL checks always win."
  }
];

const [step, setStep] = useState(0);
const [answers, setAnswers] = useState({});
const [submitted, setSubmitted] = useState(false);

const current = questions[step];
const picked = answers[current.id];
const answeredCount = Object.keys(answers).length;
const correctCount = questions.filter((q) => answers[q.id] === q.answer).length;

function selectOption(optKey) {
  setAnswers((prev) => ({ ...prev, [current.id]: optKey }));
}
:::

<Stack variant="card" padding={16} gap={14}>
  <Row justify="between" align="center">
    <Badge tone="info">{"Question " + (step + 1) + " / " + questions.length}</Badge>
    <Text size="sm" tone="muted">{"Answered: " + answeredCount + " / " + questions.length}</Text>
  </Row>
  <Progress label="Quiz Progress" value={answeredCount} max={questions.length} tone={submitted ? "success" : "accent"} />

  {!submitted ? (
    <Stack gap={10}>
      <Heading level={3}>{current.prompt}</Heading>
      <Stack gap={8}>
        {current.options.map((opt) => (
          <Button
            key={opt.key}
            variant={picked === opt.key ? "primary" : "secondary"}
            onClick={() => selectOption(opt.key)}
          >
            {opt.label}
          </Button>
        ))}
      </Stack>
      {picked && (
        <Alert
          tone={picked === current.answer ? "success" : "warning"}
          title={picked === current.answer ? "Correct!" : "Not quite"}
          text={current.explanation}
        />
      )}
      <Row justify="between" gap={8}>
        <Button variant="ghost" disabled={step === 0} onClick={() => setStep(step - 1)}>Previous</Button>
        <Row gap={8}>
          {step < questions.length - 1 ? (
            <Button variant="primary" onClick={() => setStep(step + 1)}>Next Question</Button>
          ) : (
            <Button variant="primary" disabled={answeredCount < questions.length} onClick={() => setSubmitted(true)}>Finish Quiz</Button>
          )}
        </Row>
      </Row>
    </Stack>
  ) : (
    <Stack gap={12}>
      <Alert
        tone={correctCount === questions.length ? "success" : "info"}
        title={"Final Score: " + correctCount + " / " + questions.length}
        text={correctCount === questions.length ? "Perfect score! You mastered GenUI isolation and consistency." : "Review the explanations and retry to achieve 3/3."}
      />
      <Grid columns={2} gap={10}>
        <Metric label="Score" value={Math.round((correctCount / questions.length) * 100) + "%"} />
        <Metric label="Correct" value={correctCount + " / " + questions.length} />
      </Grid>
      <Button variant="primary" onClick={() => { setStep(0); setAnswers({}); setSubmitted(false); }}>Restart Quiz</Button>
    </Stack>
  )}
</Stack>`,
  },
  {
    id: 'dynamic-form',
    title: '5. 动态表单（条件字段 + 实时校验）',
    category: 'interactive',
    prompt: 'Create a campus event registration form that shows different fields depending on attendee type and validates inputs live.',
    highlights: ['Select/Checkbox 驱动条件字段', '实时校验错误提示', '提交状态切换', '摘要回显'],
    source: `## Campus Event Registration

Conditional fields adapt immediately to attendee role, and validation rules run directly inside the sandbox.

:::js
const [name, setName] = useState("");
const [email, setEmail] = useState("");
const [role, setRole] = useState("student");
const [studentId, setStudentId] = useState("");
const [teamSize, setTeamSize] = useState(2);
const [needHardware, setNeedHardware] = useState(false);
const [submitted, setSubmitted] = useState(false);

const nameErr = name.trim().length < 2 ? "Enter at least 2 characters" : "";
const emailErr = email.includes("@") && email.includes(".") ? "" : "Enter a valid email address";
const roleErr = role === "student" && studentId.trim().length < 5 ? "Student ID must be at least 5 chars" : "";
const isValid = !nameErr && !emailErr && !roleErr;
const roleFee = role === "student" ? 0 : role === "team" ? teamSize * 49 : 99;
const hardwareFee = needHardware ? 25 : 0;
const totalFee = roleFee + hardwareFee;
:::

<Stack variant="card" padding={16} gap={12}>
  {submitted ? (
    <Stack gap={12}>
      <Alert
        tone="success"
        title="Registration Confirmed"
        text={"Thank you, " + name + "! Registered as " + role + " (" + email + "). Estimated fee: ¥" + totalFee + "."}
      />
      <Button variant="secondary" onClick={() => setSubmitted(false)}>Edit Registration</Button>
    </Stack>
  ) : (
    <Stack gap={12}>
      <Grid columns={2} gap={12}>
        <Input label="Full Name" value={name} placeholder="e.g. Lin Wei" error={name.length > 0 ? nameErr : ""} onChange={(v) => setName(String(v))} />
        <Input label="Email" value={email} placeholder="name@campus.edu" error={email.length > 0 ? emailErr : ""} onChange={(v) => setEmail(String(v))} />
      </Grid>
      <Select
        label="Attendee Type"
        value={role}
        options={[
          { label: "Student (Free)", value: "student" },
          { label: "Team Pass (¥49 / seat)", value: "team" },
          { label: "Guest Pass (¥99)", value: "guest" }
        ]}
        onChange={(v) => setRole(String(v))}
      />
      {role === "student" && (
        <Input label="Student ID" value={studentId} placeholder="e.g. 202600123" error={studentId.length > 0 ? roleErr : ""} onChange={(v) => setStudentId(String(v))} />
      )}
      {role === "team" && (
        <Slider label="Team Size" min={2} max={10} step={1} value={teamSize} unit="seats" onChange={(v) => setTeamSize(Number(v))} />
      )}
      <Checkbox
        label="Reserve Demo Hardware Kit (+¥25)"
        description="Includes USB-C adapter and breadboard pack"
        checked={needHardware}
        onChange={(v) => setNeedHardware(Boolean(v))}
      />
      <Divider label="Live Summary" />
      <Row justify="between" align="center">
        <Text tone="muted">{"Estimated Fee: ¥" + totalFee + " (" + (isValid ? "Ready" : "Incomplete") + ")"}</Text>
        <Button variant="primary" disabled={!isValid} onClick={() => setSubmitted(true)}>Submit Registration</Button>
      </Row>
    </Stack>
  )}
</Stack>`,
  },
  {
    id: 'parametric-chart',
    title: '6. 可调整参数的数据图表（支持点击柱条）',
    category: 'interactive',
    prompt: 'Plot a 6-month revenue projection chart with base revenue, monthly growth rate, and clickable bars.',
    highlights: ['参数滑块实时重绘', 'Select 情景倍率切换', 'BarChart onSelect 点击钻取', '派生指标联动'],
    source: `## Interactive 6-Month Revenue Projection

Adjust base revenue, monthly growth, and demand scenario. **Click any bar** to inspect that month's exact metrics.

:::js
const [base, setBase] = useState(12000);
const [growthPct, setGrowthPct] = useState(12);
const [scenario, setScenario] = useState("base");
const [selectedMonth, setSelectedMonth] = useState("M6");

const mult = scenario === "optimistic" ? 1.25 : scenario === "conservative" ? 0.8 : 1.0;
const labels = ["M1", "M2", "M3", "M4", "M5", "M6"];

const series = labels.map((label, idx) => {
  const val = Math.round(base * mult * Math.pow(1 + growthPct / 100, idx));
  return { label: label, value: val };
});

const totalRev = series.reduce((sum, s) => sum + s.value, 0);
const selectedItem = series.find((s) => s.label === selectedMonth) || series[series.length - 1];
const firstVal = series[0].value;
const gainPct = firstVal > 0 ? Math.round(((selectedItem.value - firstVal) / firstVal) * 100) : 0;
:::

<Stack variant="card" padding={16} gap={14}>
  <Grid columns={2} gap={12}>
    <Slider label="Base Monthly Revenue" min={5000} max={40000} step={1000} value={base} unit="CNY" onChange={(v) => setBase(v)} />
    <Slider label="Monthly Growth Rate" min={0} max={35} step={1} value={growthPct} unit="%" onChange={(v) => setGrowthPct(v)} />
  </Grid>
  <Select
    label="Demand Scenario"
    value={scenario}
    options={[
      { label: "Conservative (0.8x)", value: "conservative" },
      { label: "Baseline (1.0x)", value: "base" },
      { label: "Optimistic (1.25x)", value: "optimistic" }
    ]}
    onChange={(v) => setScenario(String(v))}
  />
  <Grid columns={3} gap={10}>
    <Metric label="6-Month Total" value={"¥" + totalRev.toLocaleString()} />
    <Metric label={"Selected: " + selectedItem.label} value={"¥" + selectedItem.value.toLocaleString()} />
    <Metric label="vs. Month 1" value={(gainPct >= 0 ? "+" : "") + gainPct + "%"} />
  </Grid>
  <BarChart
    title="Projected Monthly Revenue (click a bar to inspect)"
    items={series}
    unit="CNY"
    selectedLabel={selectedItem.label}
    onSelect={(item) => setSelectedMonth(item.label)}
  />
</Stack>`,
  },
  {
    id: 'plain-markdown',
    title: '7. 普通 Markdown 降级示例',
    category: 'fallback',
    prompt: 'Explain why Markdown remains a great baseline format when interactivity is unnecessary.',
    highlights: ['零 :::js 块', '零 JSX 标签', '零业务模板选择', '原生排版降级'],
    source: `## Why Plain Markdown Still Matters

When a user only needs a clear written explanation, **no JS logic or interactive widget is required**.

- **Token efficient**: Prose streams fast with minimal overhead.
- **Zero template lock-in**: The model never has to pick a prebuilt business card.
- **Seamless degradation**: Plain Markdown compiles directly into safe primitive nodes without raw HTML or \`v-html\`.

| Layer | Responsibility |
| --- | --- |
| ResponseSource | Raw Markdown / JS / JSX text |
| ProgramUpdate | AST-compiled safe program |
| RenderInstruction | Validated platform-agnostic tree |

> Note: Raw HTML tags like \`<script>\` are neutralized as inert text and never executed.`,
  },
];
