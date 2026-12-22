export interface ScenarioDefinition {
  id: string;
  number: number;
  title: string;
  category: 'core' | 'ecommerce-fixture' | 'general' | 'streaming';
  description: string;
  /** Single full source for one-shot or chunked streaming */
  source: string;
  /** Explicit streaming batches (used for streaming tests & Scenario 7 barrier) */
  batches?: string[];
  hasBarrierAfterBatch?: number;
}

export const SCENARIOS: ScenarioDefinition[] = [
  {
    id: 'counter',
    number: 1,
    title: '场景 1：计数器（状态与条件禁用）',
    category: 'core',
    description: '模型格式程序自主声明计数状态，实现 +1、-1、重置及上下界条件禁用。',
    source: `## 交互式计数器

通过模型声明的状态与回调实现本地即时更新，不产生额外 LLM 请求。

:::js
const [count, setCount] = useState(0);
const atMin = count <= 0;
const atMax = count >= 10;
const statusText = count === 0 ? "初始值" : count >= 10 ? "已达上限" : "可继续调整";
:::

<Stack variant="card" gap={12}>
  <Grid columns={2} gap={12}>
    <Metric id="counter-value" label="当前计数" value={String(count)} hint={statusText} />
    <Metric id="counter-double" label="二倍派生值" value={String(count * 2)} hint="纯本地派生计算" />
  </Grid>
  <Progress id="counter-progress" label="计数进度 (0-10)" value={count} max={10} tone={atMax ? "warning" : "default"} />
  <Row gap={8} wrap={true}>
    <Button id="btn-dec" variant="secondary" disabled={atMin} onClick={() => setCount(count - 1)}>-1 减少</Button>
    <Button id="btn-inc" variant="primary" disabled={atMax} onClick={() => setCount(count + 1)}>+1 增加</Button>
    <Button id="btn-reset" variant="ghost" disabled={atMin} onClick={() => setCount(0)}>重置</Button>
  </Row>
</Stack>`,
  },
  {
    id: 'dorm-budget',
    number: 2,
    title: '场景 2：宿舍预算计算器',
    category: 'ecommerce-fixture',
    description: '调整人数、总预算及实验样本商品数量，实时计算总价、人均费用和剩余预算。',
    source: `## 宿舍采购预算计算器（实验样本数据）

调整宿舍人数、总预算与各日用品数量，下方指标实时重算。

:::js
const [people, setPeople] = useState(4);
const [budget, setBudget] = useState(200);
const [lampQty, setLampQty] = useState(1);
const [boxQty, setBoxQty] = useState(2);
const [tissueQty, setTissueQty] = useState(2);

const lampPrice = 69;
const boxPrice = 24;
const tissuePrice = 18;

const totalPrice = lampQty * lampPrice + boxQty * boxPrice + tissueQty * tissuePrice;
const safePeople = people > 0 ? people : 1;
const perPerson = Math.round((totalPrice / safePeople) * 100) / 100;
const remaining = budget - totalPrice;
const isOver = remaining < 0;
:::

<Stack variant="card" gap={12}>
  <Grid columns={2} gap={12}>
    <Slider id="slider-people" label="宿舍人数" min={1} max={8} step={1} unit="人" value={people} onChange={(v) => setPeople(v)} />
    <Slider id="slider-budget" label="总预算" min={50} max={500} step={10} unit="元" value={budget} onChange={(v) => setBudget(v)} />
  </Grid>
  <Divider label="实验样本清单（非真实库存）" />
  <Grid columns={3} gap={10}>
    <Stack variant="subtle" gap={6}>
      <Text weight="semibold" text="护眼台灯 (¥69)" />
      <Row gap={6} align="center">
        <Button id="lamp-dec" size="sm" variant="secondary" disabled={lampQty <= 0} onClick={() => setLampQty(lampQty - 1)}>-</Button>
        <Text id="lamp-qty" text={String(lampQty)} />
        <Button id="lamp-inc" size="sm" variant="primary" onClick={() => setLampQty(lampQty + 1)}>+</Button>
      </Row>
    </Stack>
    <Stack variant="subtle" gap={6}>
      <Text weight="semibold" text="收纳箱 (¥24)" />
      <Row gap={6} align="center">
        <Button id="box-dec" size="sm" variant="secondary" disabled={boxQty <= 0} onClick={() => setBoxQty(boxQty - 1)}>-</Button>
        <Text id="box-qty" text={String(boxQty)} />
        <Button id="box-inc" size="sm" variant="primary" onClick={() => setBoxQty(boxQty + 1)}>+</Button>
      </Row>
    </Stack>
    <Stack variant="subtle" gap={6}>
      <Text weight="semibold" text="抽纸整箱 (¥18)" />
      <Row gap={6} align="center">
        <Button id="tissue-dec" size="sm" variant="secondary" disabled={tissueQty <= 0} onClick={() => setTissueQty(tissueQty - 1)}>-</Button>
        <Text id="tissue-qty" text={String(tissueQty)} />
        <Button id="tissue-inc" size="sm" variant="primary" onClick={() => setTissueQty(tissueQty + 1)}>+</Button>
      </Row>
    </Stack>
  </Grid>
  <Grid columns={3} gap={10}>
    <Metric id="metric-total" label="采购总价" value={"¥" + totalPrice} />
    <Metric id="metric-per-person" label="人均费用" value={"¥" + perPerson.toFixed(2)} hint={safePeople + " 人分摊"} />
    <Metric id="metric-remaining" label="剩余预算" value={"¥" + remaining} trend={isOver ? "down" : "up"} hint={isOver ? "已超支" : "预算充足"} />
  </Grid>
  <Progress id="budget-progress" label="预算占用率" value={totalPrice} max={budget > 0 ? budget : 1} tone={isOver ? "danger" : "success"} />
  {isOver && <Alert id="over-budget-alert" tone="warning" title="预算超出提醒" text={"当前超出预算 ¥" + Math.abs(remaining) + "，可减少商品数量或提高总预算。"} />}
</Stack>`,
  },
  {
    id: 'product-scoring',
    number: 3,
    title: '场景 3：商品权重评分与动态重排',
    category: 'ecommerce-fixture',
    description: '分别调整价格、续航、舒适度权重，基于明确标注的实验 fixture 动态评分并实时重新排序。',
    source: `## 商品多维度权重评分（Experimental Fixture）

> 以下数据为 Phase 00 实验固定样本（EXPERIMENTAL_FIXTURE），非实时商品库查询结果。

:::js
const [wPrice, setWPrice] = useState(50);
const [wBattery, setWBattery] = useState(30);
const [wComfort, setWComfort] = useState(20);

const fixtures = [
  { id: "fx-a", name: "AirLite 降噪款 [Fixture A]", price: 199, priceScore: 92, batteryScore: 76, comfortScore: 80 },
  { id: "fx-b", name: "EndurePro 长续航款 [Fixture B]", price: 299, priceScore: 68, batteryScore: 98, comfortScore: 84 },
  { id: "fx-c", name: "CloudFit 舒适款 [Fixture C]", price: 259, priceScore: 78, batteryScore: 82, comfortScore: 96 }
];

const weightSum = wPrice + wBattery + wComfort;
const safeSum = weightSum > 0 ? weightSum : 1;

const ranked = fixtures
  .map((item) => {
    const score = Math.round(
      ((item.priceScore * wPrice + item.batteryScore * wBattery + item.comfortScore * wComfort) / safeSum) * 10
    ) / 10;
    return { id: item.id, name: item.name, price: item.price, score: score };
  })
  .sort((a, b) => b.score - a.score);

const chartItems = ranked.map((r) => ({ label: r.name, value: r.score }));
const topItem = ranked[0];
:::

<Stack variant="card" gap={12}>
  <Grid columns={3} gap={10}>
    <Slider id="w-price" label="价格权重" min={0} max={100} step={5} value={wPrice} onChange={(v) => setWPrice(v)} />
    <Slider id="w-battery" label="续航权重" min={0} max={100} step={5} value={wBattery} onChange={(v) => setWBattery(v)} />
    <Slider id="w-comfort" label="舒适度权重" min={0} max={100} step={5} value={wComfort} onChange={(v) => setWComfort(v)} />
  </Grid>
  <Metric id="top-choice" label="当前综合第一名" value={topItem.name} hint={"综合得分 " + topItem.score.toFixed(1) + " · 样本价 ¥" + topItem.price} />
  <BarChart id="score-chart" title="综合评分实时排序（满分 100）" max={100} unit="分" items={chartItems} />
  <Stack gap={6}>
    {ranked.map((r, idx) => (
      <Row key={r.id} id={"rank-row-" + idx} justify="between" align="center">
        <Text text={"#" + (idx + 1) + " " + r.name + " (¥" + r.price + ")"} weight={idx === 0 ? "semibold" : "normal"} />
        <Badge label={r.score.toFixed(1) + " 分"} tone={idx === 0 ? "success" : "neutral"} />
      </Row>
    ))}
  </Stack>
</Stack>`,
  },
  {
    id: 'dynamic-form',
    number: 4,
    title: '场景 4：动态条件表单与实时校验',
    category: 'core',
    description: '切换不同申请类型后动态显示对应输入项，填写状态与校验提示实时更新。',
    source: `## 校园服务动态申请表单

选择不同申请类型，表单字段与校验逻辑会由模型代码实时切换。

:::js
const [formType, setFormType] = useState("repair");
const [dormRoom, setDormRoom] = useState("");
const [issueDesc, setIssueDesc] = useState("");
const [studySeats, setStudySeats] = useState("4");
const [studyDate, setStudyDate] = useState("");
const [deviceName, setDeviceName] = useState("");
const [agreePolicy, setAgreePolicy] = useState(false);
const [submitted, setSubmitted] = useState(false);

const typeOptions = [
  { label: "宿舍报修", value: "repair" },
  { label: "研讨室预约", value: "study-room" },
  { label: "实验设备借用", value: "equipment" }
];

let fieldError = "";
if (formType === "repair") {
  if (!dormRoom.trim()) fieldError = "请填写宿舍楼栋与房号";
  else if (issueDesc.trim().length < 4) fieldError = "故障描述至少需要 4 个字符";
} else if (formType === "study-room") {
  const n = Number(studySeats);
  if (!Number.isFinite(n) || n < 2 || n > 12) fieldError = "研讨室人数需在 2-12 人之间";
  else if (!studyDate.trim()) fieldError = "请填写预约日期";
} else {
  if (!deviceName.trim()) fieldError = "请填写借用设备名称";
}

const isValid = fieldError === "" && agreePolicy;
:::

<Stack variant="card" gap={12}>
  <Select
    id="form-type"
    label="申请类型"
    value={formType}
    options={typeOptions}
    onChange={(v) => { setFormType(v); setSubmitted(false); }}
  />

  {formType === "repair" && (
    <Stack gap={10}>
      <Input id="input-dorm" label="宿舍房号" placeholder="如：紫荆 3 号楼 402" value={dormRoom} onChange={(v) => { setDormRoom(v); setSubmitted(false); }} />
      <Input id="input-issue" label="故障描述" placeholder="请描述具体故障（至少 4 字）" value={issueDesc} onChange={(v) => { setIssueDesc(v); setSubmitted(false); }} />
    </Stack>
  )}

  {formType === "study-room" && (
    <Stack gap={10}>
      <Input id="input-seats" label="预约人数 (2-12)" type="number" value={studySeats} onChange={(v) => { setStudySeats(v); setSubmitted(false); }} />
      <Input id="input-date" label="预约日期" placeholder="如：2026-12-25 14:00" value={studyDate} onChange={(v) => { setStudyDate(v); setSubmitted(false); }} />
    </Stack>
  )}

  {formType === "equipment" && (
    <Stack gap={10}>
      <Input id="input-device" label="借用设备名称" placeholder="如：示波器 / 树莓派套件" value={deviceName} onChange={(v) => { setDeviceName(v); setSubmitted(false); }} />
    </Stack>
  )}

  <Checkbox id="chk-policy" label="我已阅读并遵守校园服务使用规范" checked={agreePolicy} onChange={(v) => { setAgreePolicy(v); setSubmitted(false); }} />

  {fieldError !== "" && <Alert id="form-error" tone="warning" title="校验未通过" text={fieldError} />}
  {fieldError === "" && !agreePolicy && <Alert id="form-policy-hint" tone="info" title="待确认" text="请先勾选同意使用规范后再提交。" />}
  {submitted && isValid && <Alert id="form-success" tone="success" title="本地校验通过" text={"已生成「" + formType + "」申请草稿（实验环境不写库）。"} />}

  <Row gap={8}>
    <Button id="btn-submit" variant="primary" disabled={!isValid} onClick={() => setSubmitted(true)}>提交草稿</Button>
    <Button id="btn-clear" variant="ghost" onClick={() => { setDormRoom(""); setIssueDesc(""); setStudyDate(""); setDeviceName(""); setAgreePolicy(false); setSubmitted(false); }}>清空</Button>
  </Row>
</Stack>`,
  },
  {
    id: 'expense-split',
    number: 5,
    title: '场景 5：费用分摊（增删成员与边界舍入）',
    category: 'core',
    description: '支持动态添加/删除成员、调整金额，处理零人数、非法输入及分厘精确舍入边界。',
    source: `## AA 费用分摊计算器（含边界与分厘配平）

处理零成员、非法/负数输入与无法整除时的 1 分钱精确配平。

:::js
const [totalStr, setTotalStr] = useState("100");
const [members, setMembers] = useState([
  { id: "m1", name: "同学 A" },
  { id: "m2", name: "同学 B" },
  { id: "m3", name: "同学 C" }
]);
const [nextMemberSeq, setNextMemberSeq] = useState(4);
const [newName, setNewName] = useState("");

const parsedTotal = Number(totalStr);
const invalidTotal = totalStr.trim() === "" || !Number.isFinite(parsedTotal) || parsedTotal < 0;
const totalCents = invalidTotal ? 0 : Math.round(parsedTotal * 100);
const memberCount = members.length;

const shares = [];
if (!invalidTotal && memberCount > 0) {
  const baseCents = Math.floor(totalCents / memberCount);
  const remainderCents = totalCents - baseCents * memberCount;
  for (let i = 0; i < memberCount; i++) {
    const cents = baseCents + (i < remainderCents ? 1 : 0);
    shares.push({
      id: members[i].id,
      name: members[i].name,
      cents: cents,
      yuan: (cents / 100).toFixed(2)
    });
  }
}

const sumCheckCents = shares.reduce((acc, s) => acc + s.cents, 0);
:::

<Stack variant="card" gap={12}>
  <Input
    id="input-total"
    label="待分摊总金额（元）"
    placeholder="请输入非负金额，如 100"
    value={totalStr}
    error={invalidTotal ? "请输入有效的非负数字金额" : ""}
    onChange={(v) => setTotalStr(v)}
  />

  <Row gap={8} align="end">
    <Input id="input-member-name" label="新增成员姓名" placeholder="留空自动命名" value={newName} onChange={(v) => setNewName(v)} />
    <Button
      id="btn-add-member"
      variant="primary"
      onClick={() => {
        const label = newName.trim() ? newName.trim() : "成员 " + nextMemberSeq;
        setMembers(members.concat([{ id: "m" + nextMemberSeq, name: label }]));
        setNextMemberSeq(nextMemberSeq + 1);
        setNewName("");
      }}
    >添加成员</Button>
  </Row>

  <Grid columns={3} gap={10}>
    <Metric id="split-count" label="参与人数" value={String(memberCount)} />
    <Metric id="split-total" label="有效总额" value={"¥" + (totalCents / 100).toFixed(2)} />
    <Metric id="split-sum-check" label="分摊校验和" value={"¥" + (sumCheckCents / 100).toFixed(2)} hint={memberCount > 0 && !invalidTotal && sumCheckCents === totalCents ? "精确配平" : "等待有效分摊"} />
  </Grid>

  {memberCount === 0 && <Alert id="zero-member-alert" tone="warning" title="当前无参与成员" text="请至少添加 1 名成员以计算分摊金额（已安全规避除零错误）。" />}

  <Stack gap={6}>
    {members.map((m, idx) => {
      const share = shares[idx];
      return (
        <Row key={m.id} id={"member-row-" + m.id} justify="between" align="center">
          <Text text={m.name + (share ? "：¥" + share.yuan : "：--")} />
          <Button
            id={"btn-remove-" + m.id}
            size="sm"
            variant="danger"
            onClick={() => setMembers(members.filter((x) => x.id !== m.id))}
          >移除</Button>
        </Row>
      );
    })}
  </Stack>
</Stack>`,
  },
  {
    id: 'non-ecommerce-converter',
    number: 6,
    title: '场景 6：非电商通用工具（温度换算与学习计时规划）',
    category: 'general',
    description: '与校园商品完全无关的通用交互式小工具，验证引擎的跨领域通用性。',
    source: `## 通用科学换算与番茄钟规划工具

完全脱离电商场景，验证同一编译器、沙箱与基础组件库的通用表达能力。

:::js
const [celsius, setCelsius] = useState(25);
const [sprints, setSprints] = useState(4);
const [focusMin, setFocusMin] = useState(25);
const [breakMin, setBreakMin] = useState(5);

const fahrenheit = Math.round(((celsius * 9) / 5 + 32) * 10) / 10;
const kelvin = Math.round((celsius + 273.15) * 100) / 100;

const totalFocus = sprints * focusMin;
const totalBreak = sprints > 1 ? (sprints - 1) * breakMin : 0;
const totalDuration = totalFocus + totalBreak;
const efficiencyPct = totalDuration > 0 ? Math.round((totalFocus / totalDuration) * 100) : 0;
:::

<Stack variant="card" gap={12}>
  <Heading level={3} text="1. 温度单位实时换算" />
  <Slider id="slider-celsius" label="摄氏温度 (°C)" min={-40} max={120} step={1} unit="°C" value={celsius} onChange={(v) => setCelsius(v)} />
  <Grid columns={3} gap={10}>
    <Metric id="temp-c" label="摄氏 (°C)" value={celsius + " °C"} />
    <Metric id="temp-f" label="华氏 (°F)" value={fahrenheit.toFixed(1) + " °F"} />
    <Metric id="temp-k" label="开尔文 (K)" value={kelvin.toFixed(2) + " K"} />
  </Grid>

  <Divider label="2. 番茄学习时间规划" />
  <Grid columns={3} gap={10}>
    <Slider id="slider-sprints" label="轮次" min={1} max={8} step={1} unit="轮" value={sprints} onChange={(v) => setSprints(v)} />
    <Slider id="slider-focus" label="单轮专注" min={15} max={60} step={5} unit="分钟" value={focusMin} onChange={(v) => setFocusMin(v)} />
    <Slider id="slider-break" label="单轮休息" min={5} max={20} step={5} unit="分钟" value={breakMin} onChange={(v) => setBreakMin(v)} />
  </Grid>
  <Grid columns={3} gap={10}>
    <Metric id="plan-focus" label="累计专注" value={totalFocus + " 分钟"} />
    <Metric id="plan-break" label="累计休息" value={totalBreak + " 分钟"} />
    <Metric id="plan-total" label="总计用时" value={totalDuration + " 分钟"} hint={"专注占比 " + efficiencyPct + "%"} />
  </Grid>
  <Progress id="plan-efficiency" label="专注时间占比" value={efficiencyPct} max={100} tone="success" />
</Stack>`,
  },
  {
    id: 'streaming-state-preservation',
    number: 7,
    title: '场景 7：流式状态保持（可控流屏障核心验收）',
    category: 'streaming',
    description:
      '第一批到达预算滑块（默认 100），在后续程序尚未到达前用户改为 200；第二批到达后滑块保持 200 且新统计组件读取 200。',
    hasBarrierAfterBatch: 0,
    batches: [
      `## 宿舍预算流式交互演示

第一批程序已到达，你现在即可拖动下方滑块调整预算（后续统计模块将在流继续后到达）：

:::js
const [budget, setBudget] = useState(100);
:::

<Stack id="stream-card-top" variant="card" gap={10}>
  <Slider id="budget-slider" label="宿舍总预算" min={50} max={400} step={10} unit="元" value={budget} onChange={(v) => setBudget(v)} />
  <Text id="live-budget-text" text={"当前设定预算：¥" + budget} weight="semibold" />
</Stack>
`,
      `
:::js
const [members, setMembers] = useState(4);
const perPerson = Math.round((budget / members) * 100) / 100;
const fixedCost = 120;
const remaining = budget - fixedCost;
const statusHint = remaining >= 0 ? "覆盖基础采购" : "尚有缺口";
:::

<Stack id="stream-card-stats" variant="card" gap={12}>
  <Heading level={3} text="流式到达的实时统计模块" />
  <Grid columns={3} gap={10}>
    <Metric id="stream-metric-budget" label="继承的总预算" value={"¥" + budget} hint="来自流式前用户设定" />
    <Metric id="stream-metric-per-person" label="人均预算 (4人)" value={"¥" + perPerson.toFixed(2)} />
    <Metric id="stream-metric-remaining" label="扣除基础项 (¥120) 结余" value={"¥" + remaining} trend={remaining >= 0 ? "up" : "down"} hint={statusHint} />
  </Grid>
  <Progress id="stream-budget-progress" label="目标预算达成 (目标 ¥250)" value={budget} max={250} tone={budget >= 200 ? "success" : "default"} />
  <AsyncResource id="async-dorm-tip" resourceId="dorm-tip" query="dorm-budget-tips" label="宿舍预算异步提示" />
</Stack>
`,
    ],
    source: `## 宿舍预算流式交互演示

第一批程序已到达，你现在即可拖动下方滑块调整预算（后续统计模块将在流继续后到达）：

:::js
const [budget, setBudget] = useState(100);
:::

<Stack id="stream-card-top" variant="card" gap={10}>
  <Slider id="budget-slider" label="宿舍总预算" min={50} max={400} step={10} unit="元" value={budget} onChange={(v) => setBudget(v)} />
  <Text id="live-budget-text" text={"当前设定预算：¥" + budget} weight="semibold" />
</Stack>

:::js
const [members, setMembers] = useState(4);
const perPerson = Math.round((budget / members) * 100) / 100;
const fixedCost = 120;
const remaining = budget - fixedCost;
const statusHint = remaining >= 0 ? "覆盖基础采购" : "尚有缺口";
:::

<Stack id="stream-card-stats" variant="card" gap={12}>
  <Heading level={3} text="流式到达的实时统计模块" />
  <Grid columns={3} gap={10}>
    <Metric id="stream-metric-budget" label="继承的总预算" value={"¥" + budget} hint="来自流式前用户设定" />
    <Metric id="stream-metric-per-person" label="人均预算 (4人)" value={"¥" + perPerson.toFixed(2)} />
    <Metric id="stream-metric-remaining" label="扣除基础项 (¥120) 结余" value={"¥" + remaining} trend={remaining >= 0 ? "up" : "down"} hint={statusHint} />
  </Grid>
  <Progress id="stream-budget-progress" label="目标预算达成 (目标 ¥250)" value={budget} max={250} tone={budget >= 200 ? "success" : "default"} />
  <AsyncResource id="async-dorm-tip" resourceId="dorm-tip" query="dorm-budget-tips" label="宿舍预算异步提示" />
</Stack>`,
  },
  {
    id: 'streaming-staged-timing',
    number: 8,
    title: '场景 7B：三阶段分时流式测量（TTFT / TTFC / TTFI / Completion）',
    category: 'streaming',
    description:
      'Batch 0 仅输出可见文本（测 TTFT）；Batch 1 到达首个滑块与独立派生指标（测 TTFC 与真实交互 TTFI）；Batch 2 到达最终统计并完成（测 Completion）。',
    batches: [
      `## 宿舍预算三阶段流式测量

正在生成交互式宿舍预算工具，首批说明文本已先于交互控件到达。
`,
      `
:::js
const [budget, setBudget] = useState(100);
const targetGap = 250 - budget;
:::

<Stack id="staged-card-top" variant="card" gap={10}>
  <Slider id="staged-budget-slider" label="宿舍总预算" min={50} max={400} step={10} unit="元" value={budget} onChange={(v) => setBudget(v)} />
  <Metric id="staged-derived-gap" label="距目标 ¥250 差额（独立派生）" value={"¥" + targetGap} />
</Stack>
`,
      `
:::js
const [members, setMembers] = useState(4);
const perPerson = Math.round((budget / members) * 100) / 100;
const remaining = budget - 120;
:::

<Stack id="staged-card-final" variant="card" gap={10}>
  <Grid columns={3} gap={10}>
    <Metric id="staged-final-budget" label="最终继承预算" value={"¥" + budget} />
    <Metric id="staged-final-per-person" label="人均预算" value={"¥" + perPerson.toFixed(2)} />
    <Metric id="staged-final-remaining" label="扣除基础项结余" value={"¥" + remaining} />
  </Grid>
</Stack>
`,
    ],
    source: `## 宿舍预算三阶段流式测量

正在生成交互式宿舍预算工具，首批说明文本已先于交互控件到达。

:::js
const [budget, setBudget] = useState(100);
const targetGap = 250 - budget;
:::

<Stack id="staged-card-top" variant="card" gap={10}>
  <Slider id="staged-budget-slider" label="宿舍总预算" min={50} max={400} step={10} unit="元" value={budget} onChange={(v) => setBudget(v)} />
  <Metric id="staged-derived-gap" label="距目标 ¥250 差额（独立派生）" value={"¥" + targetGap} />
</Stack>

:::js
const [members, setMembers] = useState(4);
const perPerson = Math.round((budget / members) * 100) / 100;
const remaining = budget - 120;
:::

<Stack id="staged-card-final" variant="card" gap={10}>
  <Grid columns={3} gap={10}>
    <Metric id="staged-final-budget" label="最终继承预算" value={"¥" + budget} />
    <Metric id="staged-final-per-person" label="人均预算" value={"¥" + perPerson.toFixed(2)} />
    <Metric id="staged-final-remaining" label="扣除基础项结余" value={"¥" + remaining} />
  </Grid>
</Stack>`,
  },
];

export function getScenarioById(id: string): ScenarioDefinition | undefined {
  return SCENARIOS.find((s) => s.id === id);
}
