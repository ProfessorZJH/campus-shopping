import { describe, expect, it } from 'vitest';
import { createStateIdentity } from '../protocol/index.ts';
import { BlockDeltaAssembler, IncrementalCompilerSession } from '../compiler/index.ts';
import { QuickJsSandboxHost } from '../runtime/quickjsSandbox.ts';
import { PHASE06_EVAL_TASKS } from '../eval/dataset.ts';
import { evaluateWithOracle } from '../eval/oracle.ts';

function compileLoad(host: QuickJsSandboxHost, conv: string, source: string) {
  const identity = createStateIdentity({ conversationId: conv, messageId: 'm1' });
  const comp = new IncrementalCompilerSession(identity);
  const pushed = comp.pushChunk(source, true);
  comp.dispose();
  const asm = new BlockDeltaAssembler(identity);
  const applied = asm.apply(pushed.delta);
  if (applied.status !== 'applied' || !applied.program) {
    throw new Error(`compileLoad failed: ${applied.status} ${JSON.stringify(pushed.diagnostics)}`);
  }
  const loaded = host.loadProgram(applied.program);
  if (!loaded.ok) {
    throw new Error(`sandbox failed: ${loaded.error.errorCode} ${loaded.error.message}`);
  }
  return { identity, program: applied.program, tree: loaded.value.tree };
}

describe('Phase 06 Oracle Counterexample Regression Tests (Permanent)', () => {
  it('rejects buggy AA splitter with hardcoded 999 and no-op setQty(qty) buttons', async () => {
    const host = await QuickJsSandboxHost.create();
    try {
      const task = PHASE06_EVAL_TASKS.find((t) => t.id === 'cat01-dev-02')!;
      const buggyAaSource = `## 班级聚会 AA 分摊器（示例数据）

:::js
const [total, setTotal] = useState(1000);
const [people, setPeople] = useState(10);
const perPerson = 999;
:::

<Stack gap={8}>
  <Slider label="总金额" min={300} max={3000} step={100} value={total} onChange={(v) => setTotal(total)} />
  <Slider label="人数" min={5} max={50} step={1} value={people} onChange={(v) => setPeople(people)} />
  <Row gap={8}>
    <Button onClick={() => setPeople(people)}>人数 -1</Button>
    <Button onClick={() => setPeople(people)}>人数 +1</Button>
  </Row>
  <Metric label="人均费用" value={"¥" + perPerson} />
  <Text>{"人均: ¥" + perPerson + "，当前状态正常"}</Text>
</Stack>
`;
      const loaded = compileLoad(host, 'reg-aa-hardcoded-999', buggyAaSource);
      const res = evaluateWithOracle({
        identity: loaded.identity,
        rawSource: buggyAaSource,
        program: loaded.program,
        initialTree: loaded.tree,
        sandbox: host,
        oracle: task.oracle,
      });
      expect(res.interactiveCorrect).not.toBe(true);
      expect(res.passed).toBe(false);
    } finally {
      host.disposeAll();
    }
  });

  it('rejects AA splitter with wrong formula (total * people instead of total / people)', async () => {
    const host = await QuickJsSandboxHost.create();
    try {
      const task = PHASE06_EVAL_TASKS.find((t) => t.id === 'cat01-dev-02')!;
      const wrongFormulaSource = `## 班级聚会 AA 分摊器（示例数据）

:::js
const [total, setTotal] = useState(1000);
const [people, setPeople] = useState(10);
const perPerson = total * people;
:::

<Stack gap={8}>
  <Slider label="总金额" min={300} max={3000} step={100} value={total} onChange={(v) => setTotal(v)} />
  <Slider label="人数" min={5} max={50} step={1} value={people} onChange={(v) => setPeople(v)} />
  <Metric label="人均费用" value={"¥" + perPerson} />
  <Text>{"人均: ¥" + perPerson}</Text>
</Stack>
`;
      const loaded = compileLoad(host, 'reg-aa-wrong-formula', wrongFormulaSource);
      const res = evaluateWithOracle({
        identity: loaded.identity,
        rawSource: wrongFormulaSource,
        program: loaded.program,
        initialTree: loaded.tree,
        sandbox: host,
        oracle: task.oracle,
      });
      expect(res.interactiveCorrect).not.toBe(true);
      expect(res.passed).toBe(false);
    } finally {
      host.disposeAll();
    }
  });

  it('rejects empty event handler () => {} on interactive tasks', async () => {
    const host = await QuickJsSandboxHost.create();
    try {
      const task = PHASE06_EVAL_TASKS.find((t) => t.id === 'cat01-dev-02')!;
      const emptyHandlerSource = `## 班级聚会 AA 分摊器（示例数据）

:::js
const [total, setTotal] = useState(1000);
const [people, setPeople] = useState(10);
const perPerson = Math.round(total / people);
:::

<Stack gap={8}>
  <Slider label="总金额" min={300} max={3000} step={100} value={total} onChange={() => {}} />
  <Slider label="人数" min={5} max={50} step={1} value={people} onChange={() => {}} />
  <Metric label="人均费用" value={"¥" + perPerson} />
  <Text>{"人均: ¥" + perPerson}</Text>
</Stack>
`;
      const loaded = compileLoad(host, 'reg-empty-handler', emptyHandlerSource);
      const res = evaluateWithOracle({
        identity: loaded.identity,
        rawSource: emptyHandlerSource,
        program: loaded.program,
        initialTree: loaded.tree,
        sandbox: host,
        oracle: task.oracle,
      });
      expect(res.interactiveCorrect).not.toBe(true);
      expect(res.passed).toBe(false);
    } finally {
      host.disposeAll();
    }
  });

  it('rejects broken form linkage where switching select leaves UI unchanged', async () => {
    const host = await QuickJsSandboxHost.create();
    try {
      const task = PHASE06_EVAL_TASKS.find((t) => t.id === 'cat04-dev-01')!;
      const brokenLinkageSource = `## 校园活动动态报名表

:::js
const [mode, setMode] = useState("solo");
:::

<Stack gap={8}>
  <Select
    label="报名类型"
    value={mode}
    options={[
      { label: "个人参赛", value: "solo" },
      { label: "团队参赛", value: "team" },
    ]}
    onChange={() => {}}
  />
  <Input label="学号" value="" onInput={() => {}} />
  <Text>当前模式：个人参赛 团队参赛</Text>
</Stack>
`;
      const loaded = compileLoad(host, 'reg-broken-linkage', brokenLinkageSource);
      const res = evaluateWithOracle({
        identity: loaded.identity,
        rawSource: brokenLinkageSource,
        program: loaded.program,
        initialTree: loaded.tree,
        sandbox: host,
        oracle: task.oracle,
      });
      expect(res.interactiveCorrect).not.toBe(true);
      expect(res.passed).toBe(false);
    } finally {
      host.disposeAll();
    }
  });

  it('rejects wrong state update direction in budget calculator (+ button subtracts)', async () => {
    const host = await QuickJsSandboxHost.create();
    try {
      const task = PHASE06_EVAL_TASKS.find((t) => t.id === 'cat01-dev-01')!;
      const wrongDirSource = `## 宿舍开学采购预算（示例数据）

:::js
const budget = 1000;
const unitPrice = 200;
const [qty, setQty] = useState(2);
const total = qty * unitPrice;
const remaining = budget - total;
:::

<Stack gap={8}>
  <Metric label="总预算" value={"¥" + budget} />
  <Metric label="当前总价" value={"¥" + total} />
  <Metric label="剩余预算" value={"¥" + remaining} />
  <Text>{"数量: " + qty}</Text>
  <Button onClick={() => setQty(qty + 1)}>-</Button>
  <Button onClick={() => setQty(Math.max(0, qty - 1))}>+</Button>
</Stack>
`;
      const loaded = compileLoad(host, 'reg-wrong-state-update', wrongDirSource);
      const res = evaluateWithOracle({
        identity: loaded.identity,
        rawSource: wrongDirSource,
        program: loaded.program,
        initialTree: loaded.tree,
        sandbox: host,
        oracle: task.oracle,
      });
      expect(res.interactiveCorrect).not.toBe(true);
      expect(res.passed).toBe(false);
    } finally {
      host.disposeAll();
    }
  });

  it('rejects smoke-only interactive pass: marks NEEDS_REVIEW when semantic assertions are missing or unverifiable', async () => {
    const host = await QuickJsSandboxHost.create();
    try {
      const source = `## 演示组件\n\n:::js\nconst [x, setX] = useState(1);\n:::\n\n<Stack><Text>{"V=" + x}</Text><Button onClick={() => setX(x + 1)}>点我</Button></Stack>\n`;
      const loaded = compileLoad(host, 'reg-needs-review', source);
      const res = evaluateWithOracle({
        identity: loaded.identity,
        rawSource: source,
        program: loaded.program,
        initialTree: loaded.tree,
        sandbox: host,
        oracle: {
          expectsInteractiveUi: true,
          minControls: 1,
        },
      });
      expect(res.interactiveCorrect).not.toBe(true);
      expect(res.passed).toBe(false);
      expect(res.status).toBe('NEEDS_REVIEW');
    } finally {
      host.disposeAll();
    }
  });

  it('accepts a genuinely correct AA bill splitter across >= 2 distinct inputs', async () => {
    const host = await QuickJsSandboxHost.create();
    try {
      const task = PHASE06_EVAL_TASKS.find((t) => t.id === 'cat01-dev-02')!;
      const goodAaSource = `## 班级聚会 AA 分摊器（示例数据）

:::js
const [total, setTotal] = useState(1000);
const [people, setPeople] = useState(10);
const perPerson = Math.round(total / Math.max(1, people));
const over = perPerson > 150;
:::

<Stack gap={8}>
  <Slider label="总金额" min={300} max={3000} step={100} value={total} onChange={(v) => setTotal(v)} />
  <Slider label="人数" min={5} max={50} step={1} value={people} onChange={(v) => setPeople(v)} />
  <Metric label="人均费用" value={"¥" + perPerson} />
  <Alert tone={over ? "warning" : "success"} title={over ? "超支提醒" : "预算正常"} text={"人均 ¥" + perPerson} />
</Stack>
`;
      const loaded = compileLoad(host, 'reg-aa-good', goodAaSource);
      const res = evaluateWithOracle({
        identity: loaded.identity,
        rawSource: goodAaSource,
        program: loaded.program,
        initialTree: loaded.tree,
        sandbox: host,
        oracle: task.oracle,
      });
      expect(res.passed, res.reasons.join('; ')).toBe(true);
      expect(res.interactiveCorrect).toBe(true);
      expect(res.stepsExecuted).toBeGreaterThanOrEqual(2);
    } finally {
      host.disposeAll();
    }
  });
});
