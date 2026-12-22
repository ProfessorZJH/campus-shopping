/**
 * Phase 04 State Management & Custom Reconciler acceptance scenarios (Scenarios A–I).
 *
 * Every scenario is pure `ResponseSource` (Markdown + JS + JSX) compiled by the real
 * Phase 02 Node SSE compile server and executed inside QuickJS-NG WASM Workers.
 * ZERO business-specific Vue components are added.
 */
import type { RuntimeMessageTemplate } from './runtimeScenarios.ts';

export const PHASE04_SCENARIOS: Record<string, RuntimeMessageTemplate> = {
  budgetConfirm: {
    id: 'p4-budget-confirm',
    title: 'P04-A · Budget Confirm Barrier (P0-01)',
    lane: 'interactive',
    source: `## Budget Confirm Barrier

:::js
const [budget, setBudget] = useState(100);
const [confirmed, setConfirmed] = useState(0);
const [confirmCount, setConfirmCount] = useState(0);
:::

<Stack variant="card" padding={14} gap={10}>
  <Slider label="Target Budget" min={50} max={500} step={10} value={budget} unit="CNY" onChange={(v) => setBudget(v)} />
  <Row gap={8}>
    <Button variant="primary" size="sm" onClick={() => { setConfirmed(budget); setConfirmCount(confirmCount + 1); }}>Confirm Budget</Button>
    <Button variant="ghost" size="sm" onClick={() => { setBudget(100); setConfirmed(0); setConfirmCount(0); }}>Reset</Button>
  </Row>
  <Grid columns={3} gap={10}>
    <Metric label="Current Budget" value={String(budget)} />
    <Metric label="Confirmed Budget" value={String(confirmed)} />
    <Metric label="Confirm Count" value={String(confirmCount)} />
  </Grid>
</Stack>`,
  },

  products100: {
    id: 'p4-products-100',
    title: 'P04-B · 100 Items Keyed Partial Patch',
    lane: 'interactive',
    source: `## 100 Keyed Products

:::js
const [qtyMap, setQtyMap] = useState({});
const items = Array.from({ length: 100 }, (_, i) => ({
  id: "sku-" + i,
  name: "Item #" + i,
  price: 10 + (i % 9) * 5
}));
function getQty(id) {
  return qtyMap[id] === undefined ? 1 : qtyMap[id];
}
function inc(id) {
  const next = Object.assign({}, qtyMap);
  next[id] = getQty(id) + 1;
  setQtyMap(next);
}
:::

<Stack variant="card" padding={12} gap={6}>
  <Metric label="Total Items" value={String(items.length)} />
  <Metric label="Item #37 Qty" value={String(getQty("sku-37"))} />
  <Stack gap={4}>
    {items.map((item) => (
      <Row key={item.id} gap={8} align="center" justify="space-between">
        <Text>{item.name + " · ¥" + item.price + " · Qty " + getQty(item.id)}</Text>
        <Button size="sm" onClick={() => inc(item.id)}>{"+1 " + item.id}</Button>
      </Row>
    ))}
  </Stack>
</Stack>`,
  },

  productReorder: {
    id: 'p4-reorder',
    title: 'P04-C · Reorder Entity Continuity',
    lane: 'interactive',
    source: `## Keyed Reorder Continuity

:::js
const [order, setOrder] = useState("asc");
const [qtys, setQtys] = useState({ p1: 1, p2: 2, p3: 1, p4: 3 });
const [picked, setPicked] = useState({ p1: false, p2: false, p3: false, p4: false });
const base = [
  { id: "p1", name: "Lamp", price: 69 },
  { id: "p2", name: "Notebook", price: 18 },
  { id: "p3", name: "Bottle", price: 45 },
  { id: "p4", name: "Earbuds", price: 129 }
];
const list = order === "asc"
  ? base
  : order === "desc"
    ? base.slice().reverse()
    : base.slice().sort((a, b) => a.price - b.price);
function incQty(id) {
  const next = Object.assign({}, qtys);
  next[id] = (next[id] || 0) + 1;
  setQtys(next);
}
function togglePick(id, val) {
  const next = Object.assign({}, picked);
  next[id] = Boolean(val);
  setPicked(next);
}
:::

<Stack variant="card" padding={14} gap={10}>
  <Row gap={8}>
    <Button size="sm" variant={order === "asc" ? "primary" : "secondary"} onClick={() => setOrder("asc")}>Order: Asc</Button>
    <Button size="sm" variant={order === "desc" ? "primary" : "secondary"} onClick={() => setOrder("desc")}>Order: Reverse</Button>
    <Button size="sm" variant={order === "price" ? "primary" : "secondary"} onClick={() => setOrder("price")}>Order: Price</Button>
  </Row>
  <Stack gap={6}>
    {list.map((item) => (
      <Row key={item.id} gap={8} align="center" justify="space-between">
        <Checkbox label={item.name + " (¥" + item.price + ")"} checked={Boolean(picked[item.id])} onChange={(v) => togglePick(item.id, v)} />
        <Row gap={6} align="center">
          <Badge tone="info">{"Qty=" + qtys[item.id]}</Badge>
          <Button size="sm" onClick={() => incQty(item.id)}>{"Add " + item.id}</Button>
        </Row>
      </Row>
    ))}
  </Stack>
</Stack>`,
  },

  imeFormStream: {
    id: 'p4-ime-form',
    title: 'P04-D · Chinese IME & Streaming Tail',
    lane: 'streaming',
    source: `## Interactive Note Form

:::js
const [note, setNote] = useState("");
const [category, setCategory] = useState("desk");
:::

<Stack variant="card" padding={14} gap={10}>
  <Input label="Chinese Note" placeholder="输入中文备注…" value={note} onInput={(v) => setNote(v)} />
  <Select label="Category" value={category} options={[{ label: "Desk Gear", value: "desk" }, { label: "Books", value: "books" }, { label: "Snacks", value: "snacks" }]} onChange={(v) => setCategory(v)} />
  <Metric label="Current Note" value={note || "(empty)"} />
</Stack>

` + Array.from({ length: 18 }, (_, i) => `Streaming note ${i + 1}: Model keeps appending campus tips while your Chinese IME input, caret position, and focus stay completely undisturbed.`).join('\n\n') + `\n\nIME_STREAM_END`,
  },

  budgetPartial: {
    id: 'p4-budget-partial',
    title: 'P04-E · Scoped Budget Stats & Chart',
    lane: 'interactive',
    source: `## Scoped Budget Update

:::js
const [food, setFood] = useState(120);
const books = 80;
const transit = 50;
const total = food + books + transit;
const cap = 300;
const alertText = total > cap ? "Over budget" : "Within budget";
:::

<Stack variant="card" padding={14} gap={10}>
  <Stack key="static-intro" variant="subtle" padding={10} gap={4}>
    <Heading level={3}>Static Overview</Heading>
    <Text>This unrelated guidance block must remain mounted and untouched on budget changes.</Text>
  </Stack>
  <Slider key="food-slider" label="Food Budget" min={40} max={240} step={10} value={food} unit="CNY" onChange={(v) => setFood(v)} />
  <Grid key="stats-grid" columns={2} gap={10}>
    <Metric key="m-total" label="Total Spend" value={"¥" + total} />
    <Metric key="m-status" label="Budget Status" value={alertText} />
  </Grid>
  <BarChart key="spend-chart" title="Spend Breakdown" unit="CNY" items={[{ label: "Food", value: food }, { label: "Books", value: books }, { label: "Transit", value: transit }]} />
  <Alert key="status-alert" tone={total > cap ? "warning" : "success"} title="Tip" text={alertText + ": ¥" + total + " / ¥" + cap} />
</Stack>`,
  },

  dynamicForm: {
    id: 'p4-dynamic-form',
    title: 'P04-F · Dynamic Form Field Deletion',
    lane: 'interactive',
    source: `## Dynamic Form Fields

:::js
const [fields, setFields] = useState(["fieldA", "fieldB", "fieldC"]);
const [counts, setCounts] = useState({ fieldA: 0, fieldB: 0, fieldC: 0 });
function bump(fid) {
  const next = Object.assign({}, counts);
  next[fid] = (next[fid] || 0) + 1;
  setCounts(next);
}
function removeField(fid) {
  setFields(fields.filter((f) => f !== fid));
}
:::

<Stack variant="card" padding={14} gap={10}>
  <Metric label="Active Fields" value={String(fields.length)} />
  <Metric label="Total Clicks" value={String((counts.fieldA || 0) + (counts.fieldB || 0) + (counts.fieldC || 0))} />
  <Stack gap={6}>
    {fields.map((fid) => (
      <Row key={fid} gap={8} align="center" justify="space-between">
        <Text>{fid + " · clicks=" + (counts[fid] || 0)}</Text>
        <Row gap={6}>
          <Button size="sm" onClick={() => bump(fid)}>{"Ping " + fid}</Button>
          <Button size="sm" variant="danger" onClick={() => removeField(fid)}>{"Delete " + fid}</Button>
        </Row>
      </Row>
    ))}
  </Stack>
</Stack>`,
  },

  longStreamConcurrent: {
    id: 'p4-long-stream',
    title: 'P04-H · Long Stream + Concurrent Input',
    lane: 'streaming',
    source: `## Concurrent Stream Workspace

:::js
const [clicks, setClicks] = useState(0);
const [budget, setBudget] = useState(120);
const [memo, setMemo] = useState("");
:::

<Stack variant="card" padding={14} gap={10}>
  <Grid columns={2} gap={10}>
    <Metric label="Stream Clicks" value={String(clicks)} />
    <Metric label="Stream Budget" value={"¥" + budget} />
  </Grid>
  <Slider label="Stream Slider" min={50} max={500} step={10} value={budget} unit="CNY" onChange={(v) => setBudget(v)} />
  <Input label="Stream Memo" placeholder="Type while streaming..." value={memo} onInput={(v) => setMemo(v)} />
  <Row gap={8}>
    <button onClick={() => setClicks(clicks + 1)}>Stream Click</button>
  </Row>
</Stack>

` + Array.from({ length: 30 }, (_, i) => `Long response section ${i + 1}: Ongoing prose streaming produces incremental program versions continuously while interactive controls remain responsive and isolated.`).join('\n\n') + `\n\nLONG_STREAM_DONE`,
  },

  localItemCards: {
    id: 'p4-item-cards',
    title: 'P04-J · Local Component Instance State',
    lane: 'interactive',
    source: `## Local Component Instances

:::js
const [order, setOrder] = useState("ab");
const [showA, setShowA] = useState(true);
function ItemCard({ title }) {
  const [qty, setQty] = useState(0);
  return (
    <Row gap={8} align="center">
      <Text>{title + "=" + qty}</Text>
      <Button size="sm" onClick={() => setQty(qty + 1)}>{"Add " + title}</Button>
    </Row>
  );
}
const list = order === "ab" ? ["A", "B"] : ["B", "A"];
:::

<Stack variant="card" padding={14} gap={8}>
  <Row gap={8}>
    <Button size="sm" onClick={() => setOrder(order === "ab" ? "ba" : "ab")}>Swap Order</Button>
    <Button size="sm" variant="ghost" onClick={() => setShowA(!showA)}>Toggle A</Button>
  </Row>
  <Stack gap={6}>
    {list.filter((name) => name !== "A" || showA).map((name) => (
      <ItemCard key={name} title={name} />
    ))}
  </Stack>
</Stack>`,
  },

  localItemCards100: {
    id: 'p4-item-cards-100',
    title: 'P04-K · 100 Local ItemCard Instances',
    lane: 'interactive',
    source: `## 100 Local Component Instances

:::js
function ItemCard({ id }) {
  const [qty, setQty] = useState(0);
  return (
    <Row gap={8} align="center" justify="space-between">
      <Text>{id + "=" + qty}</Text>
      <Button size="sm" onClick={() => setQty(qty + 1)}>{"Add " + id}</Button>
    </Row>
  );
}
const items = Array.from({ length: 100 }, (_, i) => "item-" + i);
:::

<Stack variant="card" padding={12} gap={4}>
  {items.map((id) => (
    <ItemCard key={id} id={id} />
  ))}
</Stack>`,
  },

  sameKeyDifferentParents: {
    id: 'p4-same-key-parents',
    title: 'P04-L · Same Key Across Different Parents',
    lane: 'interactive',
    source: `## Same Key Different Parents

:::js
const [show, setShow] = useState(true);
function ItemCard({ title }) {
  const [qty, setQty] = useState(0);
  return (
    <Row gap={8} align="center">
      <Text>{title + "=" + qty}</Text>
      <Button size="sm" onClick={() => setQty(qty + 1)}>
        Add {title}
      </Button>
    </Row>
  );
}
:::

<Stack variant="card" padding={14} gap={8}>
  <Stack>
    {show ? <ItemCard key="sku1" title="A" /> : null}
  </Stack>
  <Stack>
    <ItemCard key="sku1" title="B" />
  </Stack>
  <Button size="sm" variant="ghost" onClick={() => setShow(!show)}>Toggle</Button>
</Stack>`,
  },
};
