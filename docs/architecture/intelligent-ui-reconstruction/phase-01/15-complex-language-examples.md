# 15 — 12 组完整复杂语言能力示例（`EX01` – `EX12`）

- **机器可读完整源码与断言库**：[examples/complex-examples.json](examples/complex-examples.json)
- **离线验证实测结果**：全部 **12 / 12** 组示例均已通过 Node.js 参考识别器（每组经 5 种字节分片共 `60 / 60` 等价通过）、Ajv Draft 2020-12 与 Python `jsonschema.Draft202012Validator` + UTF-8 字节偏移双语言独立校验（`0` 错误）。
- **边界声明**：本阶段仅验证语言表达能力与静态语义合法性，**绝不冒充已完成 Phase 03 运行时执行或真实浏览器交互验收**。

---

## 1. 十二组示例总览矩阵

| ID | 场景主题 | 顶层节点结构（AST 摘要） | 作用域与状态 | 涉及原子组件契约 | 状态与执行资格 |
| :-: | :--- | :--- | :--- | :--- | :---: |
| **`EX01`** | 纯文本超市营业时间问答 | `[Markdown]`（0 UI / 0 JS） | `doc`（无状态） | —（克制零 UI） | `COMMITTED` / `NOT_APPLICABLE` |
| **`EX02`** | 双 UI Block 穿插三段 Markdown | `[Md, JS, Card, Md, JS, Card, Md]` | 2 隔离块：`bottles` / `selectedPack` | `Card`, `Stack`, `Slider`, `Metric`, `Select` | `COMMITTED` / `ELIGIBLE` |
| **`EX03`** | 三滑块固定 200 元锁定比例联动（`C01`） | `[Md, JS, Card]` | `block:ui-1`：`values`, `locks`, `sumBudget` | `Card`, `Stack`, `Row`, `Metric`, `Badge`, `Slider`, `Checkbox` | `COMMITTED` / `ELIGIBLE` |
| **`EX04`** | 增删改与撤销重做编辑器（`C03`） | `[Md, JS, Card]` | `block:ui-1`：6 `state` + 3 `derived` + `batch()` | `Card`, `Stack`, `Row`, `Metric`, `Button`, `Input`, `Divider`, `Text` | `COMMITTED` / `ELIGIBLE` |
| **`EX05`** | 满减/封顶/运费悬崖模拟器（`H03`） | `[Md, JS, Card]` | `block:ui-1`：`subtotal` -> 4 `derived` DAG | `Card`, `Stack`, `Slider`, `Row`, `Metric`, `Chart` | `COMMITTED` / `ELIGIBLE` |
| **`EX06`** | 价格/整包装蛋白动态权重榜（`C04`） | `[Md, JS, Card]` | `block:ui-1`：`priceWeight`, `proteinWeight`, 纯排序 `rankedRows` | `Card`, `Stack`, `Row`, `Slider`, `Table` | `COMMITTED` / `ELIGIBLE` |
| **`EX07`** | 动态增删重排 + 只读权威快照草稿 | `[Md, JS, Card]` | 4 `resource()` 提前预取 + `plan` + `itemCount` | `Card`, `Stack`, `Metric`, `Row`, `AuthoritativeItem`, `Button`, `CommerceIntentBar` | `COMMITTED` / `ELIGIBLE` |
| **`EX08`** | 同名变量双独立计算器（`H02` 隔离） | `[Md, JS, Card, Md, JS, Card]` | 2 隔离块均含 `count/factor/extraFee/total` | `Card`, `Stack`, `Slider`, `Checkbox`, `Metric`, `Row` | `COMMITTED` / `ELIGIBLE` |
| **`EX09`** | 多 UI Block 显式共享文档级状态 | `[JS(doc), Md, Card, Md, Card]` | `doc`：`sharedBudget/Spent/Remaining` 跨 2 块共享 | `Card`, `Stack`, `Slider`, `Row`, `Button`, `Metric` | `COMMITTED` / `ELIGIBLE` |
| **`EX10`** | 流式途中块 1 可交互、块 2 仍在生成 | `[Md, JS, Card(committed), Md, Card(preview)]` | Block 1 已提交可执行；Block 2 `syntheticAutoClosed=true` | `Card`, `Row`, `Text`, `Button` | `PREVIEWABLE` / `ELIGIBLE` |
| **`EX11`** | Markdown 代码示例含 JSX/`:::js` | `[Markdown]`（0 UI / 0 JS） | `doc`（`containsFencedCode=true`, `containsInlineCode=true`） | —（零误识别） | `COMMITTED` / `NOT_APPLICABLE` |
| **`EX12`** | 通用非商城工具：物理斜抛 SVG 演示 | `[Md, JS, Card]` | `block:ui-1`：`velocity`, `angleDeg`, `gravity`, `physics` | `Card`, `Stack`, `Row`, `Slider`, `Metric`, `Svg`, `Line`, `Polyline`, `Circle` | `COMMITTED` / `ELIGIBLE` |

---

## 2. 重点代表性完整源码与语义拆解

*(其余全部 12 组完整源码、用户需求、预期 AST、作用域说明、交互语义与提交边界均机器可读地保存于 [examples/complex-examples.json](examples/complex-examples.json)。)*

### 示例 `EX02`：多块 Markdown + UI 混合回答（根治 `P00-01`）
- **用户需求**：先说明宿舍饮水规划思路，再给饮水滑块；接着说明零食搭配建议，再给独立零食对比卡，最后总结。
- **完整模型回答源码**：

~~~~text
### 一、饮水采购思路

宿舍常备饮用水建议按人均每天 2 瓶规划，先确定基础数量：

:::js
const bottles = state(12);
const waterCost = derived(() => bottles.value * 2);
:::
<Card title="饮水预算试算">
  <Stack gap="sm">
    <Slider label="饮用水瓶数" min={6} max={36} step={2} bind={bottles} unit="瓶" />
    <Metric label="本地试算小计" value={waterCost.value} format="currency_cny" />
  </Stack>
</Card>

### 二、零食搭配建议

确定饮水后，再挑选 2 款无糖/高蛋白补给品做轻量对比：

:::js
const selectedPack = state("nuts");
const packPrice = derived(() => (selectedPack.value === "nuts" ? 29.9 : 22.5));
:::
<Card title="零食方案对比">
  <Stack gap="sm">
    <Select label="主选零食" options={[{ label: "每日坚果 175g", value: "nuts" }, { label: "手撕牛肉干 100g", value: "jerky" }]} bind={selectedPack} />
    <Metric label="参考单价" value={packPrice.value} format="currency_cny" />
  </Stack>
</Card>

### 三、总结

以上两个模块相互独立，你可以分别微调饮水瓶数与零食类型，互不干扰。
~~~~

- **AST 与提交边界**：`Document.children` 为 `7` 个平级节点（`3 Markdown + 2 JavaScriptBlock + 2 JSXElement`），归属 `2` 个独立作用域（`block:ui-1`、`block:ui-2`）；`Block 1` 闭合时即已提交可交互，绝不泄露第二块源码至尾部正文。

---

### 示例 `EX03`：三滑块固定总预算 200 元锁定按比例联动（完整 `C01`）
- **用户需求**：三个预算滑块（饮品、零食、日用品）总预算固定 200 元，支持任意锁定，未锁定项按比例重分配且极端输入不超支。
- **完整模型回答源码**：

~~~~text
以下预算分配器将总预算严格恒定在 **200 元**；拖动任意未锁定滑块时，剩余未锁定项会按原权重比例重新分配，并在极端输入下自动夹紧防超支：

:::js
const TOTAL = 200;
const values = state([80, 70, 50]);
const locks = state([false, false, false]);
const labels = ["饮品", "零食", "日用品"];

const sumBudget = derived(() => values.value.reduce((acc, v) => acc + v, 0));

function rebalance(idx, rawNext) {
  if (locks.value[idx]) return;
  const cur = [...values.value];
  const lockedSum = cur.reduce((acc, v, i) => (i !== idx && locks.value[i] ? acc + v : acc), 0);
  const maxAllowed = Math.max(0, TOTAL - lockedSum);
  const nextVal = Math.max(0, Math.min(maxAllowed, Math.round(rawNext)));
  const others = [0, 1, 2].filter((i) => i !== idx && !locks.value[i]);
  if (others.length === 0) return;
  const remaining = TOTAL - lockedSum - nextVal;
  const otherWeightSum = others.reduce((acc, i) => acc + cur[i], 0);
  const next = [...cur];
  next[idx] = nextVal;
  let allocated = 0;
  for (let k = 0; k < others.length; k++) {
    const oi = others[k];
    if (k === others.length - 1) {
      next[oi] = Math.max(0, remaining - allocated);
    } else {
      const share = otherWeightSum > 0 ? Math.round((cur[oi] / otherWeightSum) * remaining) : Math.floor(remaining / others.length);
      next[oi] = share;
      allocated += share;
    }
  }
  values.value = next;
}

function toggleLock(idx) {
  const next = [...locks.value];
  next[idx] = !next[idx];
  locks.value = next;
}
:::
<Card title="200 元三项比例联动预算器">
  <Stack gap="md">
    <Row justify="between">
      <Metric label="总预算恒定校验" value={sumBudget.value} format="currency_cny" tone="brand" />
      <Badge tone="success">恒等 200 元</Badge>
    </Row>
    <Stack gap="sm">
      {labels.map((name, i) => (
        <Row key={name} justify="between" align="center">
          <Slider label={name} min={0} max={200} step={1} value={values.value[i]} disabled={locks.value[i]} onChange={(v) => rebalance(i, v)} unit="元" />
          <Checkbox label="锁定" checked={locks.value[i]} onChange={() => toggleLock(i)} />
        </Row>
      ))}
    </Stack>
  </Stack>
</Card>
~~~~

---

### 示例 `EX04`：支持增删改、撤销与重做的动态方案编辑器（完整 `C03`）
- **用户需求**：创建支持添加、调量、删除、Undo 与 Redo 的购物清单编辑器（零专用业务组件）。
- **完整模型回答源码**：

~~~~text
下面的方案编辑器使用不可变快照历史栈记录每次增删改操作，支持多步撤销与重做：

:::js
const items = state([
  { id: "i1", name: "农夫山泉 550ml", price: 2, qty: 6 },
  { id: "i2", name: "东方树叶乌龙茶 500ml", price: 5.5, qty: 2 }
]);
const past = state([]);
const future = state([]);
const draftName = state("");
const draftPrice = state("6");
const nextSeq = state(3);

const totalAmount = derived(() => items.value.reduce((s, it) => s + it.price * it.qty, 0));
const canUndo = derived(() => past.value.length > 0);
const canRedo = derived(() => future.value.length > 0);

function commitItems(nextList) {
  batch(() => {
    past.value = [...past.value, items.value];
    items.value = nextList;
    future.value = [];
  });
}

function addItem() {
  const title = draftName.value.trim();
  const p = Number(draftPrice.value);
  if (!title || !isFinite(p) || p <= 0) return;
  const id = `i${nextSeq.value}`;
  batch(() => {
    nextSeq.value = nextSeq.value + 1;
    commitItems([...items.value, { id, name: title, price: p, qty: 1 }]);
    draftName.value = "";
  });
}

function adjustQty(id, delta) {
  const nextList = items.value
    .map((it) => (it.id === id ? { ...it, qty: Math.max(0, it.qty + delta) } : it))
    .filter((it) => it.qty > 0);
  commitItems(nextList);
}

function removeItem(id) {
  commitItems(items.value.filter((it) => it.id !== id));
}

function undo() {
  if (past.value.length === 0) return;
  const prev = past.value[past.value.length - 1];
  batch(() => {
    future.value = [items.value, ...future.value];
    past.value = past.value.slice(0, -1);
    items.value = prev;
  });
}

function redo() {
  if (future.value.length === 0) return;
  const next = future.value[0];
  batch(() => {
    past.value = [...past.value, items.value];
    future.value = future.value.slice(1);
    items.value = next;
  });
}
:::
<Card title="可撤销重做购物方案编辑器">
  <Stack gap="md">
    <Row justify="between">
      <Metric label="当前方案小计" value={totalAmount.value} format="currency_cny" />
      <Row gap="xs">
        <Button variant="secondary" disabled={!canUndo.value} onClick={undo}>撤销</Button>
        <Button variant="secondary" disabled={!canRedo.value} onClick={redo}>重做</Button>
      </Row>
    </Row>
    <Row gap="sm">
      <Input label="新增商品名称" placeholder="如：每日坚果" bind={draftName} />
      <Input label="单价(元)" type="number" bind={draftPrice} />
      <Button variant="primary" onClick={addItem}>添加</Button>
    </Row>
    <Divider />
    <Stack gap="xs">
      {items.value.map((it) => (
        <Row key={it.id} justify="between" align="center">
          <Text>{it.name}（¥{it.price} × {it.qty}）</Text>
          <Row gap="xs">
            <Button size="sm" onClick={() => adjustQty(it.id, -1)}>-</Button>
            <Button size="sm" onClick={() => adjustQty(it.id, 1)}>+</Button>
            <Button size="sm" variant="danger" onClick={() => removeItem(it.id)}>删除</Button>
          </Row>
        </Row>
      ))}
    </Stack>
  </Stack>
</Card>
~~~~

---

### 示例 `EX11` 与 `EX12` 摘录要点
- **`EX11`（Markdown 代码示例保护）**：文档同时包含 ```` ```tsx ```` 围栏中的 `:::js` + `<Card>`、`~~~` 围栏中的 `<Slider/>`、行内代码 `` `<Button ...>` `` 与反斜杠转义 `\:::js` / `\<Card>`，解析结果严格为单个 `Markdown` 节点（`uiBlockCount = 0, jsBlockCount = 0`），经 5 种字节分片 100% 一致。
- **`EX12`（非商城物理斜抛运动轨迹演示器）**：在 `:::js` 内使用 `Math.PI`/`Math.cos`/`Math.sin` 与 25 步 `for` 循环实时采样抛物线，驱动 `<Svg>` + `<Line>` + `<Polyline>` + `<Circle>` 与 3 个 `<Slider>` + 3 个 `<Metric>`，证明本语言完全具备超越校园商城领域的通用交互程序表达上限。
