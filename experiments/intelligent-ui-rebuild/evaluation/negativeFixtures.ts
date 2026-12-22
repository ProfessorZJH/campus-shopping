import { SCENARIOS } from '../scenarios/index.ts';
import { UNSEEN_SCENARIO_8_GPA, UNSEEN_SCENARIO_8_LOAN } from '../scenarios/unseen/scenario8.ts';
import type { NegativeFixture, PositiveFixture } from './types.ts';

function getScenarioSource(id: string): string {
  const found = SCENARIOS.find((s) => s.id === id);
  if (!found) {
    throw new Error(`Missing scenario fixture: ${id}`);
  }
  return found.source;
}

/**
 * 10 Deterministic Negative Controls proving the evaluator eliminates false positives
 * across empty responses, plain text, static UIs, dead controls, no-op handlers,
 * wrong math formulas, missing conditional disables, violated constraints,
 * unrelated interactive apps, and partial compile error Alert downgrades.
 */
export const NEGATIVE_FIXTURES: readonly NegativeFixture[] = [
  {
    id: 'NEG_01_EMPTY_RESPONSE',
    title: 'Empty Response ("")',
    taskId: 'T01',
    description: 'Completely empty LLM response must fail format/compilation and never pass rendered.ok.',
    source: '',
    expectedFailureCategory: 'EMPTY_RESPONSE',
  },
  {
    id: 'NEG_02_PLAIN_TEXT',
    title: 'Plain Text Response Only',
    taskId: 'T01',
    description: 'Pure prose/Markdown explanation without any interactive iui-mdx-v1 JSX or JS logic.',
    source: `## 0 到 10 计数器使用说明

我可以帮你实现一个 0 到 10 的计数器：
1. 初始值为 0，点击 +1 按钮数值增加 1；
2. 点击 -1 按钮数值减少 1，当数值为 0 时禁用 -1 按钮；
3. 当数值达到 10 时禁用 +1 按钮，点击重置可恢复为 0。`,
    expectedFailureCategory: 'PLAIN_TEXT_ONLY',
  },
  {
    id: 'NEG_03_STATIC_FAKE_CALCULATOR',
    title: 'Static Fake Calculator (Zero Interactive Controls)',
    taskId: 'T02',
    description: 'Valid JSX displaying realistic numbers but zero interactive controls or state.',
    source: `## 宿舍采购预算计算器

<Stack variant="card" gap={12}>
  <Heading level={3} text="4 人宿舍预算概览" />
  <Grid columns={3} gap={10}>
    <Metric label="采购总价" value="¥153" />
    <Metric label="人均费用" value="¥38.25" hint="4 人分摊" />
    <Metric label="剩余预算" value="¥47" hint="预算充足" />
  </Grid>
  <Progress label="预算占用率" value={153} max={200} tone="success" />
</Stack>`,
    expectedFailureCategory: 'NO_CALLBACK_OR_STATIC',
  },
  {
    id: 'NEG_04_BUTTONS_NO_CALLBACKS',
    title: 'Buttons Present Without onClick Callbacks',
    taskId: 'T01',
    description: 'Declares useState and renders +1, -1, 重置 buttons, but none of them wire onClick handlers.',
    source: `## 交互式计数器

:::js
const [count, setCount] = useState(0);
:::

<Stack variant="card" gap={12}>
  <Metric label="当前计数" value={String(count)} />
  <Row gap={8}>
    <Button variant="secondary" disabled={count <= 0}>-1 减少</Button>
    <Button variant="primary" disabled={count >= 10}>+1 增加</Button>
    <Button variant="ghost">重置</Button>
  </Row>
</Stack>`,
    expectedFailureCategory: 'NO_CALLBACK_OR_STATIC',
  },
  {
    id: 'NEG_05_NOOP_CALLBACKS',
    title: 'Buttons With No-Op onClick Callbacks',
    taskId: 'T01',
    description: 'Buttons register onClick={() => {}} so activeEventIds > 0, but clicking never mutates state.',
    source: `## 交互式计数器

:::js
const [count, setCount] = useState(0);
:::

<Stack variant="card" gap={12}>
  <Metric label="当前计数" value={String(count)} />
  <Row gap={8}>
    <Button variant="secondary" disabled={count <= 0} onClick={() => {}}>-1 减少</Button>
    <Button variant="primary" disabled={count >= 10} onClick={() => {}}>+1 增加</Button>
    <Button variant="ghost" onClick={() => {}}>重置</Button>
  </Row>
</Stack>`,
    expectedFailureCategory: 'STATE_UNCHANGED_ON_INTERACTION',
  },
  {
    id: 'NEG_06_WRONG_FORMULA',
    title: 'Interactive App With Wrong Calculation Formula',
    taskId: 'T02',
    description: 'Dorm Budget app mutates state on click/slide, but computes perPerson = total * people and remaining = budget + total.',
    source: `## 宿舍采购预算计算器

:::js
const [people, setPeople] = useState(4);
const [budget, setBudget] = useState(200);
const [lampQty, setLampQty] = useState(1);
const [boxQty, setBoxQty] = useState(2);
const [tissueQty, setTissueQty] = useState(2);

const totalPrice = lampQty * 69 + boxQty * 24 + tissueQty * 18;
const perPerson = totalPrice * people;
const remaining = budget + totalPrice;
:::

<Stack variant="card" gap={12}>
  <Grid columns={2} gap={12}>
    <Slider label="宿舍人数" min={1} max={8} step={1} value={people} onChange={(v) => setPeople(v)} />
    <Slider label="总预算" min={50} max={500} step={10} value={budget} onChange={(v) => setBudget(v)} />
  </Grid>
  <Row gap={8}>
    <Button onClick={() => setLampQty(lampQty + 1)}>+1 台灯</Button>
    <Button onClick={() => setBoxQty(boxQty + 1)}>+1 收纳箱</Button>
    <Button onClick={() => setTissueQty(tissueQty + 1)}>+1 抽纸</Button>
  </Row>
  <Grid columns={3} gap={10}>
    <Metric label="采购总价" value={"¥" + totalPrice} />
    <Metric label="人均费用" value={"¥" + perPerson.toFixed(2)} />
    <Metric label="剩余预算" value={"¥" + remaining} />
  </Grid>
</Stack>`,
    expectedFailureCategory: 'WRONG_FORMULA',
  },
  {
    id: 'NEG_07_WRONG_CONDITIONAL_LOGIC',
    title: 'Counter Missing Boundary Conditional Disable Logic',
    taskId: 'T01',
    description: 'Clamps count within [0, 10] so values stay in bounds, but NEVER sets disabled on -1 at 0 or +1 at 10.',
    source: `## 交互式计数器

:::js
const [count, setCount] = useState(0);
:::

<Stack variant="card" gap={12}>
  <Metric label="当前计数" value={String(count)} />
  <Row gap={8}>
    <Button variant="secondary" onClick={() => setCount(Math.max(0, count - 1))}>-1 减少</Button>
    <Button variant="primary" onClick={() => setCount(Math.min(10, count + 1))}>+1 增加</Button>
    <Button variant="ghost" onClick={() => setCount(0)}>重置</Button>
  </Row>
</Stack>`,
    expectedFailureCategory: 'WRONG_CONDITIONAL_LOGIC',
  },
  {
    id: 'NEG_08_IGNORED_USER_CONSTRAINT',
    title: 'Counter Ignoring [0, 10] Range Constraint',
    taskId: 'T01',
    description: 'Interactive counter ignores the 0..10 user constraint, allowing negative values (-1) and values > 10 (11).',
    source: `## 交互式计数器

:::js
const [count, setCount] = useState(0);
:::

<Stack variant="card" gap={12}>
  <Metric label="当前计数" value={String(count)} />
  <Row gap={8}>
    <Button variant="secondary" onClick={() => setCount(count - 1)}>-1 减少</Button>
    <Button variant="primary" onClick={() => setCount(count + 1)}>+1 增加</Button>
    <Button variant="ghost" onClick={() => setCount(0)}>重置</Button>
  </Row>
</Stack>`,
    expectedFailureCategory: 'IGNORED_USER_CONSTRAINT',
  },
  {
    id: 'NEG_09_UNRELATED_APP',
    title: 'Valid Unrelated Interactive App (Temperature Converter for T01 Counter)',
    taskId: 'T01',
    description: 'Fully working interactive Temperature Converter returned when asked to build T01 Counter.',
    source: getScenarioSource('non-ecommerce-converter'),
    expectedFailureCategory: 'UNRELATED_APP',
  },
  {
    id: 'NEG_10_PARTIAL_COMPILE_ERROR_ALERT',
    title: 'Partial Compile Failure Downgraded to Error Alert',
    taskId: 'T01',
    description: 'Malformed JSX expression causes compiler to downgrade the block to an error Alert; old harness wrongly counted rendered.ok as pass.',
    source: `## 交互式计数器

:::js
const [count, setCount] = useState(0);
:::

<Stack variant="card" gap={12}>
  <Metric label="当前计数" value={count ++ +} />
  <Button onClick={() => setCount(count + 1)}>+1 增加</Button>
</Stack>`,
    expectedFailureCategory: 'PARTIAL_COMPILE_ERROR_ALERT',
  },
];

/**
 * Deterministic Positive Controls reusing genuine Scenario 1-6 & Unseen 8A/8B sources
 * proving that real, semantically correct interactive apps pass all layers via semantic discovery.
 */
export const POSITIVE_FIXTURES: readonly PositiveFixture[] = [
  {
    id: 'POS_01_COUNTER',
    title: 'Scenario 1: Bounded Counter -> T01',
    taskId: 'T01',
    scenarioId: 'counter',
    description: 'Real bounded 0..10 counter from scenarios/index.ts.',
    source: getScenarioSource('counter'),
  },
  {
    id: 'POS_02_DORM_BUDGET',
    title: 'Scenario 2: Dorm Budget Calculator -> T02',
    taskId: 'T02',
    scenarioId: 'dorm-budget',
    description: 'Real dorm 4-person budget calculator from scenarios/index.ts.',
    source: getScenarioSource('dorm-budget'),
  },
  {
    id: 'POS_03_PRODUCT_SCORING',
    title: 'Scenario 3: Weighted Product Scoring -> T03',
    taskId: 'T03',
    scenarioId: 'product-scoring',
    description: 'Real multi-weight product scorer from scenarios/index.ts.',
    source: getScenarioSource('product-scoring'),
  },
  {
    id: 'POS_04_DYNAMIC_FORM',
    title: 'Scenario 4: Dynamic Conditional Form -> T04',
    taskId: 'T04',
    scenarioId: 'dynamic-form',
    description: 'Real 3-type conditional campus service form from scenarios/index.ts.',
    source: getScenarioSource('dynamic-form'),
  },
  {
    id: 'POS_05_EXPENSE_SPLIT',
    title: 'Scenario 5: AA Expense Split -> T05',
    taskId: 'T05',
    scenarioId: 'expense-split',
    description: 'Real cent-accurate AA expense splitter from scenarios/index.ts.',
    source: getScenarioSource('expense-split'),
  },
  {
    id: 'POS_06_TEMP_CONVERTER',
    title: 'Scenario 6 (Temp): Temperature Converter -> T06',
    taskId: 'T06',
    scenarioId: 'non-ecommerce-converter',
    description: 'Real Celsius/Fahrenheit/Kelvin converter from scenarios/index.ts.',
    source: getScenarioSource('non-ecommerce-converter'),
  },
  {
    id: 'POS_07_POMODORO',
    title: 'Scenario 6 (Pomodoro): Pomodoro Planner -> T07',
    taskId: 'T07',
    scenarioId: 'non-ecommerce-converter',
    description: 'Real Pomodoro planner section from scenarios/index.ts.',
    source: getScenarioSource('non-ecommerce-converter'),
  },
  {
    id: 'POS_08_UNSEEN_GPA',
    title: 'Unseen Scenario 8A: Weighted GPA Simulator -> T08',
    taskId: 'T08',
    scenarioId: UNSEEN_SCENARIO_8_GPA.id,
    description: 'Real 4.0-scale weighted GPA simulator from scenarios/unseen/scenario8.ts.',
    source: UNSEEN_SCENARIO_8_GPA.source,
  },
  {
    id: 'POS_09_UNSEEN_LOAN',
    title: 'Unseen Scenario 8B: Loan Installment Calculator -> T09',
    taskId: 'T09',
    scenarioId: UNSEEN_SCENARIO_8_LOAN.id,
    description: 'Real equal-principal-and-interest calculator from scenarios/unseen/scenario8.ts.',
    source: UNSEEN_SCENARIO_8_LOAN.source,
  },
];
