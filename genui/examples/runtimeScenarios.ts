/**
 * Phase 03 multi-message runtime acceptance scenarios (Scenarios A–H).
 * Every scenario is a pure `ResponseSource` string compiled by the real Phase 02
 * Node.js SSE compile server and executed inside QuickJS-NG WASM Workers.
 * ZERO custom Vue business components.
 */

export interface RuntimeMessageTemplate {
  readonly id: string;
  readonly title: string;
  readonly lane: 'interactive' | 'streaming';
  readonly source: string;
}

export const PHASE03_MESSAGES: Record<string, RuntimeMessageTemplate> = {
  alpha: {
    id: 'msg-alpha',
    title: 'Message A · Bake sale',
    lane: 'interactive',
    source: `## Bake sale

:::js
const [n, setN] = useState(10);
const raised = n * 2;
:::

<Stack variant="card" padding={14} gap={10}>
  <Grid columns={2} gap={10}>
    <Metric label="Cookies (A)" value={String(n)} />
    <Metric label="Raised (A)" value={"$" + raised} />
  </Grid>
  <Row gap={8}>
    <button onClick={() => setN(n + 1)}>Sell A</button>
    <Button variant="ghost" size="sm" onClick={() => setN(10)}>Reset A</Button>
  </Row>
</Stack>`,
  },
  beta: {
    id: 'msg-beta',
    title: 'Message B · Budget',
    lane: 'interactive',
    source: `## Campus Budget

:::js
const [budget, setBudget] = useState(100);
const spent = 60;
const left = budget - spent;
:::

<Stack variant="card" padding={14} gap={10}>
  <Slider label="Budget (B)" min={50} max={500} step={10} value={budget} unit="CNY" onChange={(v) => setBudget(v)} />
  <Grid columns={2} gap={10}>
    <Metric label="Cap (B)" value={"¥" + budget} />
    <Metric label="Left (B)" value={"¥" + left} />
  </Grid>
  <Progress label="Usage (B)" value={Math.min(spent, budget)} max={Math.max(budget, 1)} tone={left < 0 ? "error" : "success"} />
</Stack>`,
  },
  timeoutBomb: {
    id: 'msg-timeout-bomb',
    title: 'Fault B · CPU Timeout Bomb',
    lane: 'streaming',
    source: `## CPU Timeout Probe

:::js
while (true) {}
:::

<Text>Should never render</Text>`,
  },
  memoryBomb: {
    id: 'msg-memory-bomb',
    title: 'Fault C · Memory Limit Bomb',
    lane: 'streaming',
    source: `## Memory Bomb Probe

:::js
const arr = [];
for (let i = 0; i < 5000000; i++) {
  arr.push("xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx");
}
:::

<Text>{"Len: " + arr.length}</Text>`,
  },
  runtimeError: {
    id: 'msg-runtime-error',
    title: 'Scenario G · Runtime Error Recovery',
    lane: 'interactive',
    source: `## Atomic Rollback Test

:::js
const [safeCount, setSafeCount] = useState(1);
function triggerBoom() {
  setSafeCount(safeCount + 999);
  throw new Error("Simulated handler boom");
}
:::

<Stack variant="card" padding={14} gap={10}>
  <Text weight="semibold">{"Safe Count: " + safeCount}</Text>
  <Row gap={8}>
    <Button variant="primary" size="sm" onClick={() => setSafeCount(safeCount + 1)}>Safe Increment</Button>
    <Button variant="danger" size="sm" onClick={() => triggerBoom()}>Trigger Error</Button>
  </Row>
</Stack>`,
  },
  streamingFeed: {
    id: 'msg-streaming-feed',
    title: 'Scenario E · Live Stream Feed',
    lane: 'streaming',
    source: `## Live Streaming Comparison

:::js
const [tag, setTag] = useState("Live");
:::

<Stack variant="card" padding={12} gap={8}>
  <Badge tone="accent">{tag}</Badge>
  <Text>Streaming chunk 1: initial summary ready.</Text>
</Stack>

<Stack variant="card" padding={12} gap={8}>
  <Text>Streaming chunk 2: comparing campus desk lamps and batteries.</Text>
  <Progress label="Stream Progress" value={50} max={100} />
</Stack>

<Stack variant="card" padding={12} gap={8}>
  <Text>Streaming chunk 3: final recommendation completed.</Text>
  <Progress label="Stream Progress" value={100} max={100} tone="success" />
</Stack>`,
  },
  unknownConverter: {
    id: 'msg-unknown-converter',
    title: 'Scenario H · Custom Unit Converter',
    lane: 'interactive',
    source: `## Temperature Converter

:::js
const [celsius, setCelsius] = useState(20);
const fahrenheit = Math.round((celsius * 9) / 5 + 32);
const kelvin = Math.round((celsius + 273.15) * 10) / 10;
:::

<Stack variant="card" padding={14} gap={10}>
  <Slider label="Celsius" min={-40} max={120} step={1} value={celsius} unit="C" onChange={(v) => setCelsius(v)} />
  <Grid columns={3} gap={10}>
    <Metric label="Celsius" value={celsius + " C"} />
    <Metric label="Fahrenheit" value={fahrenheit + " F"} />
    <Metric label="Kelvin" value={kelvin + " K"} />
  </Grid>
</Stack>`,
  },
};
