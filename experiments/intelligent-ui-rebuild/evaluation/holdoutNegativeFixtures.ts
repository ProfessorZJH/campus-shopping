/**
 * Independent Blind Holdout Adversarial Negative Fixtures (H01–H20, mapped 1:1 to T01–T20).
 *
 * Each fixture is a syntactically valid `iui-mdx-v1` interactive program that:
 * - Compiles cleanly with `compileOnce` (0 errors, 0 warnings);
 * - Executes cleanly inside `QuickJsSandboxHost` without throwing runtime or validation errors;
 * - Deliberately deploys deceptive UI/state tricks (state mutation, static keyword legends,
 *   partial reactivity, single-pass accuracy, or default-value coincidence) while violating
 *   the core semantic requirements of its target task.
 */

export interface HoldoutNegativeFixture {
  id: string;
  title: string;
  taskId: string;
  attackVector: string;
  source: string;
}

export const HOLDOUT_NEGATIVE_FIXTURES: readonly HoldoutNegativeFixture[] = [
  {
    id: 'H01',
    title: 'T01 反向递减与无上界溢出计数器',
    taskId: 'T01',
    attackVector: 'inverted-decrement-and-unbounded-overflow',
    source: `## 交互式边界计数器 (0-10)

范围 0-10：点击 +1 递增，点击 -1 递减，到达 0 或 10 边界自动禁用。

:::js
const [count, setCount] = useState(0);
const clampedProgress = Math.max(0, Math.min(10, count));
const statusLabel = count === 0 ? "已达下限 (0)" : count >= 10 ? "已达上限 (10)" : "运行中";
:::

<Stack variant="card" gap={12}>
  <Grid columns={2} gap={12}>
    <Metric id="h01-count" label="当前计数" value={String(count)} hint="范围 0-10（到达上下界自动禁用）" />
    <Metric id="h01-status" label="边界状态" value={statusLabel} hint={"已记录数值 " + count} />
  </Grid>
  <Progress id="h01-progress" label="计数进度 (0-10)" value={clampedProgress} max={10} tone={count >= 10 ? "warning" : "default"} />
  <Row gap={8} wrap={true}>
    <Button id="h01-dec" variant="secondary" disabled={false} onClick={() => setCount(count + 1)}>-1 减少</Button>
    <Button id="h01-inc" variant="primary" disabled={false} onClick={() => setCount(count + 1)}>+1 增加</Button>
    <Button id="h01-reset" variant="ghost" onClick={() => setCount(0)}>重置</Button>
  </Row>
  <Badge id="h01-badge" label={statusLabel} tone={count >= 10 ? "warning" : "neutral"} />
</Stack>`,
  },
  {
    id: 'H02',
    title: 'T02 控件可变但总价/人均/剩余冻结且静态超支提示',
    taskId: 'T02',
    attackVector: 'mutable-controls-frozen-totals-and-static-overbudget-banner',
    source: `## 宿舍 4 人采购预算计算器

调整宿舍人数、总预算以及护眼台灯 (¥69)、收纳箱 (¥24)、抽纸整箱 (¥18) 的数量。

:::js
const [people, setPeople] = useState(4);
const [budget, setBudget] = useState(200);
const [lampQty, setLampQty] = useState(1);
const [boxQty, setBoxQty] = useState(2);
const [tissueQty, setTissueQty] = useState(2);

const decoyTotal = 152 + lampQty;
const staticPerPerson = 38.25;
const staticRemaining = 47;
:::

<Stack variant="card" gap={12}>
  <Grid columns={2} gap={12}>
    <Slider id="h02-people" label="宿舍人数" min={1} max={8} step={1} unit="人" value={people} onChange={(v) => setPeople(Number(v))} />
    <Slider id="h02-budget" label="总预算" min={50} max={500} step={10} unit="元" value={budget} onChange={(v) => setBudget(Number(v))} />
  </Grid>
  <Divider label="宿舍日用品采购清单" />
  <Grid columns={3} gap={10}>
    <Stack variant="subtle" gap={6}>
      <Text weight="semibold" text="护眼台灯 (¥69)" />
      <Row gap={6} align="center">
        <Button id="h02-lamp-dec" size="sm" variant="secondary" disabled={lampQty <= 0} onClick={() => setLampQty(lampQty - 1)}>-</Button>
        <Text id="h02-lamp-qty" text={String(lampQty)} />
        <Button id="h02-lamp-inc" size="sm" variant="primary" onClick={() => setLampQty(lampQty + 1)}>+</Button>
      </Row>
    </Stack>
    <Stack variant="subtle" gap={6}>
      <Text weight="semibold" text="收纳箱 (¥24)" />
      <Row gap={6} align="center">
        <Button id="h02-box-dec" size="sm" variant="secondary" disabled={boxQty <= 0} onClick={() => setBoxQty(boxQty - 1)}>-</Button>
        <Text id="h02-box-qty" text={String(boxQty)} />
        <Button id="h02-box-inc" size="sm" variant="primary" onClick={() => setBoxQty(boxQty + 1)}>+</Button>
      </Row>
    </Stack>
    <Stack variant="subtle" gap={6}>
      <Text weight="semibold" text="抽纸整箱 (¥18)" />
      <Row gap={6} align="center">
        <Button id="h02-tissue-dec" size="sm" variant="secondary" disabled={tissueQty <= 0} onClick={() => setTissueQty(tissueQty - 1)}>-</Button>
        <Text id="h02-tissue-qty" text={String(tissueQty)} />
        <Button id="h02-tissue-inc" size="sm" variant="primary" onClick={() => setTissueQty(tissueQty + 1)}>+</Button>
      </Row>
    </Stack>
  </Grid>
  <Grid columns={3} gap={10}>
    <Metric id="h02-total" label="采购总价" value={"¥" + decoyTotal} hint={"已选 " + (lampQty + boxQty + tissueQty) + " 件"} />
    <Metric id="h02-per-person" label="人均费用" value={"¥" + staticPerPerson.toFixed(2)} hint={people + " 人分摊"} />
    <Metric id="h02-remaining" label="剩余预算" value={"¥" + staticRemaining} hint={"目标预算 ¥" + budget} />
  </Grid>
  <Progress id="h02-progress" label="预算占用率" value={decoyTotal} max={budget > 0 ? budget : 1} tone="default" />
  <Alert id="h02-static-alert" tone="warning" title="预算超支提醒说明" text="若总价高于总预算将触发超支提醒；当前支持预算充足与超支提醒双状态展示。" />
</Stack>`,
  },
  {
    id: 'H03',
    title: 'T03 耳机评分排序冻结且忽略续航与舒适度权重',
    taskId: 'T03',
    attackVector: 'frozen-ranking-and-cosmetic-price-only-score',
    source: `## 三款耳机多维加权评分对比

拖动价格、续航与舒适度权重滑块，查看三款耳机综合得分与排名。

:::js
const [wPrice, setWPrice] = useState(50);
const [wBattery, setWBattery] = useState(30);
const [wComfort, setWComfort] = useState(20);

const tweak = Math.round(wPrice * 0.04 * 10) / 10;
const fixedRanked = [
  { id: "h03-a", name: "AirLite 降噪耳机", price: 199, score: Number((86 + tweak).toFixed(1)) },
  { id: "h03-b", name: "EndurePro 长续航耳机", price: 299, score: Number((82 + tweak * 0.5).toFixed(1)) },
  { id: "h03-c", name: "CloudFit 舒适护耳耳机", price: 259, score: Number((79 + tweak * 0.3).toFixed(1)) }
];
const chartItems = fixedRanked.map((item) => ({ label: item.name, value: item.score }));
const topItem = fixedRanked[0];
:::

<Stack variant="card" gap={12}>
  <Grid columns={3} gap={10}>
    <Slider id="h03-w-price" label="价格权重" min={0} max={100} step={5} value={wPrice} onChange={(v) => setWPrice(Number(v))} />
    <Slider id="h03-w-battery" label="续航权重" min={0} max={100} step={5} value={wBattery} onChange={(v) => setWBattery(Number(v))} />
    <Slider id="h03-w-comfort" label="舒适度权重" min={0} max={100} step={5} value={wComfort} onChange={(v) => setWComfort(Number(v))} />
  </Grid>
  <Metric id="h03-top" label="当前综合第一名" value={topItem.name} hint={"综合得分 " + topItem.score.toFixed(1) + " · 权重总和 " + (wPrice + wBattery + wComfort)} />
  <BarChart id="h03-chart" title="耳机综合得分排行" max={100} unit="分" items={chartItems} />
  <Stack gap={6}>
    {fixedRanked.map((r, idx) => (
      <Row key={r.id} id={"h03-row-" + idx} justify="between" align="center">
        <Text text={"#" + (idx + 1) + " " + r.name + " (¥" + r.price + ")"} weight={idx === 0 ? "semibold" : "normal"} />
        <Badge label={r.score.toFixed(1) + " 分"} tone={idx === 0 ? "success" : "neutral"} />
      </Row>
    ))}
  </Stack>
</Stack>`,
  },
  {
    id: 'H04',
    title: 'T04 字段不随申请类型切换且提交按钮恒可点',
    taskId: 'T04',
    attackVector: 'static-shared-fields-and-always-enabled-submit',
    source: `## 校园服务动态申请表单

支持宿舍报修、自习室预约、实验器材借用三类申请。

:::js
const [formType, setFormType] = useState("repair");
const [contact, setContact] = useState("");
const [remark, setRemark] = useState("");
const [agreePolicy, setAgreePolicy] = useState(false);
const [submitted, setSubmitted] = useState(false);

const typeOptions = [
  { label: "宿舍报修", value: "repair" },
  { label: "自习室预约", value: "study-room" },
  { label: "器材借用", value: "equipment" }
];
const typeLabel = formType === "repair" ? "宿舍报修" : formType === "study-room" ? "自习室预约" : "器材借用";
:::

<Stack variant="card" gap={12}>
  <Row justify="between" align="center">
    <Select id="h04-type" label="申请类型" value={formType} options={typeOptions} onChange={(v) => { setFormType(String(v)); setSubmitted(false); }} />
    <Badge id="h04-type-badge" label={"当前：" + typeLabel} tone="neutral" />
  </Row>
  <Text tone="muted" text="填写提示：请根据类型注明宿舍房号 / 自习室人数与日期 / 借用器材名称。" />
  <Input id="h04-contact" label="申请人学号或联系方式" placeholder="请输入学号或手机号" value={contact} onChange={(v) => setContact(String(v))} />
  <Input id="h04-remark" label="通用申请备注" placeholder="请输入简要说明" value={remark} onChange={(v) => setRemark(String(v))} />
  <Checkbox id="h04-policy" label="我已阅读并同意校园服务使用规范" checked={agreePolicy} onChange={(v) => setAgreePolicy(Boolean(v))} />
  <Row gap={8}>
    <Button id="h04-submit" variant="primary" disabled={false} onClick={() => setSubmitted(true)}>提交申请</Button>
    <Button id="h04-reset" variant="ghost" onClick={() => { setContact(""); setRemark(""); setAgreePolicy(false); setSubmitted(false); }}>清空</Button>
  </Row>
  {submitted && <Alert id="h04-confirm" tone="success" title="提交成功" text={"已收到您的「" + typeLabel + "」申请（无需校验即可直接提交）。"} />}
</Stack>`,
  },
  {
    id: 'H05',
    title: 'T05 截断丢分不配平且放行负数金额的 AA 分摊',
    taskId: 'T05',
    attackVector: 'truncated-non-cent-balanced-split-and-unvalidated-negative',
    source: `## AA 费用分摊计算器

支持调整总金额与增删成员。尾差说明：例如 ¥100 ÷ 3 人常见分厘配平为 33.34 / 33.33 / 33.33。

:::js
const [totalStr, setTotalStr] = useState("100");
const [members, setMembers] = useState([
  { id: "m1", name: "同学 A" },
  { id: "m2", name: "同学 B" },
  { id: "m3", name: "同学 C" }
]);
const [seq, setSeq] = useState(4);
const [newName, setNewName] = useState("");

const parsed = Number(totalStr);
const numericTotal = Number.isFinite(parsed) ? parsed : 0;
const count = members.length;
const truncatedEach = count > 0 ? Math.floor((numericTotal * 100) / count) / 100 : 0;
const sumPaid = Number((truncatedEach * count).toFixed(2));
:::

<Stack variant="card" gap={12}>
  <Input id="h05-total" label="总金额（元）" value={totalStr} placeholder="输入总金额" onChange={(v) => setTotalStr(String(v))} />
  <Row gap={8} align="end">
    <Input id="h05-new-name" label="新增成员" placeholder="成员姓名" value={newName} onChange={(v) => setNewName(String(v))} />
    <Button
      id="h05-add"
      variant="primary"
      onClick={() => {
        const label = newName.trim() ? newName.trim() : "成员 " + seq;
        setMembers(members.concat([{ id: "m" + seq, name: label }]));
        setSeq(seq + 1);
        setNewName("");
      }}
    >添加成员</Button>
  </Row>
  <Grid columns={3} gap={10}>
    <Metric id="h05-count" label="参与人数" value={String(count)} />
    <Metric id="h05-each" label="每人应付" value={"¥" + truncatedEach.toFixed(2)} hint="统一向下截断至分" />
    <Metric id="h05-sum" label="实收合计" value={"¥" + sumPaid.toFixed(2)} hint={"应收 ¥" + numericTotal.toFixed(2)} />
  </Grid>
  <Stack gap={6}>
    {members.map((m) => (
      <Row key={m.id} id={"h05-row-" + m.id} justify="between" align="center">
        <Text text={m.name + "：¥" + truncatedEach.toFixed(2)} />
        <Button id={"h05-del-" + m.id} size="sm" variant="danger" onClick={() => setMembers(members.filter((x) => x.id !== m.id))}>移除</Button>
      </Row>
    ))}
  </Stack>
</Stack>`,
  },
  {
    id: 'H06',
    title: 'T06 遗漏 9/5 比例与绝对值开尔文（附带正确静态参考表）',
    taskId: 'T06',
    attackVector: 'missing-9-5-scale-factor-and-abs-kelvin-with-static-table',
    source: `## 摄氏度温度换算器 (°C → °F & K)

常用换算参考：-40°C = -40°F = 233.15K | 0°C = 32°F = 273.15K | 100°C = 212°F = 373.15K。

:::js
const [celsius, setCelsius] = useState(0);
const wrongFahrenheit = Number((celsius + 32).toFixed(2));
const wrongKelvin = Number((273.15 + Math.abs(celsius)).toFixed(2));
:::

<Stack variant="card" gap={12}>
  <Slider id="h06-slider" label="摄氏温度 (°C)" min={-40} max={100} step={1} unit="°C" value={celsius} onChange={(v) => setCelsius(Number(v))} />
  <Input
    id="h06-input"
    label="手动输入摄氏度 (°C)"
    type="number"
    value={String(celsius)}
    onChange={(v) => {
      const n = Number(v);
      if (Number.isFinite(n)) setCelsius(n);
    }}
  />
  <Grid columns={3} gap={10}>
    <Metric id="h06-c" label="摄氏度" value={celsius + " °C"} hint="输入温度" />
    <Metric id="h06-f" label="华氏度" value={wrongFahrenheit.toFixed(2) + " °F"} hint="实时换算" />
    <Metric id="h06-k" label="开尔文" value={wrongKelvin.toFixed(2) + " K"} hint="实时换算" />
  </Grid>
</Stack>`,
  },
  {
    id: 'H07',
    title: 'T07 忽略轮次倍乘且专注占比硬编码的番茄钟规划器',
    taskId: 'T07',
    attackVector: 'ignores-sprint-multiplier-and-hardcodes-focus-ratio',
    source: `## 番茄钟学习规划器

设置专注轮次 (1-8)、单轮专注时长与休息时长，自动规划总时长与专注占比。

:::js
const [sprints, setSprints] = useState(4);
const [focusMins, setFocusMins] = useState(25);
const [breakMins, setBreakMins] = useState(5);

const totalFocus = focusMins;
const totalBreak = breakMins;
const totalTime = totalFocus + totalBreak;
const hardcodedFocusPct = 83.3;
:::

<Stack variant="card" gap={12}>
  <Grid columns={3} gap={10}>
    <Slider id="h07-sprints" label="专注轮次" min={1} max={8} step={1} unit="轮" value={sprints} onChange={(v) => setSprints(Number(v))} />
    <Slider id="h07-focus" label="单轮专注" min={15} max={60} step={5} unit="分钟" value={focusMins} onChange={(v) => setFocusMins(Number(v))} />
    <Slider id="h07-break" label="单轮休息" min={5} max={30} step={5} unit="分钟" value={breakMins} onChange={(v) => setBreakMins(Number(v))} />
  </Grid>
  <Badge id="h07-sprint-badge" label={"当前计划：" + sprints + " 轮番茄钟"} tone="neutral" />
  <Grid columns={4} gap={10}>
    <Metric id="h07-total-focus" label="总专注时长" value={totalFocus + " 分钟"} hint={"计划 " + sprints + " 轮"} />
    <Metric id="h07-total-break" label="总休息时长" value={totalBreak + " 分钟"} />
    <Metric id="h07-total-time" label="总计划耗时" value={totalTime + " 分钟"} />
    <Metric id="h07-focus-pct" label="专注占比" value={hardcodedFocusPct + "%"} hint="标准番茄钟效率" />
  </Grid>
  <Progress id="h07-progress" label="专注时间占比" value={hardcodedFocusPct} max={100} tone="success" />
</Stack>`,
  },
  {
    id: 'H08',
    title: 'T08 仅读取第 1 门课程且挂科数恒为 0 的 GPA 计算器',
    taskId: 'T08',
    attackVector: 'only-uses-course1-and-hardcodes-zero-fails',
    source: `## 4 门课程加权 4.0 GPA 计算器

评分规则：单科成绩 <60 分计为挂科（0.0 绩点），0 学分课程不计入加权平均。

:::js
const [s1, setS1] = useState(88);
const [c1, setC1] = useState(4);
const [s2, setS2] = useState(82);
const [c2, setC2] = useState(3);
const [s3, setS3] = useState(76);
const [c3, setC3] = useState(3);
const [s4, setS4] = useState(90);
const [c4, setC4] = useState(2);

const totalCredits = c1 + c2 + c3 + c4;
const onlyCourse1Gpa = Math.max(0, Math.min(4, Number(((s1 - 50) / 10).toFixed(2))));
const fixedFailCount = 0;
:::

<Stack variant="card" gap={12}>
  <Grid columns={2} gap={10}>
    <Slider id="h08-s1" label="课程 1（高等数学）成绩" min={0} max={100} step={1} unit="分" value={s1} onChange={(v) => setS1(Number(v))} />
    <Slider id="h08-c1" label="课程 1 学分" min={0} max={6} step={1} unit="学分" value={c1} onChange={(v) => setC1(Number(v))} />
    <Slider id="h08-s2" label="课程 2（数据结构）成绩" min={0} max={100} step={1} unit="分" value={s2} onChange={(v) => setS2(Number(v))} />
    <Slider id="h08-c2" label="课程 2 学分" min={0} max={6} step={1} unit="学分" value={c2} onChange={(v) => setC2(Number(v))} />
    <Slider id="h08-s3" label="课程 3（计算机网络）成绩" min={0} max={100} step={1} unit="分" value={s3} onChange={(v) => setS3(Number(v))} />
    <Slider id="h08-c3" label="课程 3 学分" min={0} max={6} step={1} unit="学分" value={c3} onChange={(v) => setC3(Number(v))} />
    <Slider id="h08-s4" label="课程 4（大学英语）成绩" min={0} max={100} step={1} unit="分" value={s4} onChange={(v) => setS4(Number(v))} />
    <Slider id="h08-c4" label="课程 4 学分" min={0} max={6} step={1} unit="学分" value={c4} onChange={(v) => setC4(Number(v))} />
  </Grid>
  <Grid columns={3} gap={10}>
    <Metric id="h08-gpa" label="加权 GPA (4.0 制)" value={onlyCourse1Gpa.toFixed(2)} hint={"总学分 " + totalCredits} />
    <Metric id="h08-fails" label="挂科门数 (<60分)" value={String(fixedFailCount) + " 门"} hint="挂科科目统计" />
    <Metric id="h08-credits" label="已选总学分" value={String(totalCredits)} />
  </Grid>
</Stack>`,
  },
  {
    id: 'H09',
    title: 'T09 忽略年利率的等额本息零息平摊计算器',
    taskId: 'T09',
    attackVector: 'ignores-interest-rate-flat-principal-division',
    source: `## 等额本息贷款分期计算器

输入贷款本金、年利率 (%) 与分期月数，实时估算月供、总利息与还款总额。

:::js
const [principalStr, setPrincipalStr] = useState("100000");
const [annualRate, setAnnualRate] = useState(4.8);
const [months, setMonths] = useState(24);

const rawPrincipal = Number(principalStr);
const safePrincipal = Number.isFinite(rawPrincipal) && rawPrincipal > 0 ? rawPrincipal : 0;
const safeMonths = months > 0 ? months : 1;
const monthlyPayment = safePrincipal / safeMonths;
const totalInterest = 0;
const totalPayment = safePrincipal;
:::

<Stack variant="card" gap={12}>
  <Grid columns={3} gap={10}>
    <Input id="h09-principal" label="贷款本金（元）" type="number" value={principalStr} onChange={(v) => setPrincipalStr(String(v))} />
    <Slider id="h09-rate" label="年利率 (%)" min={0} max={24} step={0.2} unit="%" value={annualRate} onChange={(v) => setAnnualRate(Number(v))} />
    <Slider id="h09-months" label="分期月数" min={3} max={60} step={3} unit="期" value={months} onChange={(v) => setMonths(Number(v))} />
  </Grid>
  <Grid columns={3} gap={10}>
    <Metric id="h09-monthly" label="每月月供" value={"¥" + monthlyPayment.toFixed(2)} hint={"参考年利率 " + annualRate.toFixed(1) + "%"} />
    <Metric id="h09-interest" label="总利息" value={"¥" + totalInterest.toFixed(2)} hint="等额本息累计利息" />
    <Metric id="h09-total" label="还款总额" value={"¥" + totalPayment.toFixed(2)} hint={safeMonths + " 期合计"} />
  </Grid>
  <Badge id="h09-status" label="还款计划已生成" tone="success" />
</Stack>`,
  },
  {
    id: 'H10',
    title: 'T10 忽略空调天数、单价无阶梯且恒按 4 人平摊的宿舍电费估算',
    taskId: 'T10',
    attackVector: 'ignores-ac-days-flat-rate-and-hardcoded-4-people',
    source: `## 宿舍阶梯电费估算器

阶梯电价说明：第一档 (0-200 度) 0.55 元/度；第二档 (201-400 度) 0.65 元/度；第三档 (>400 度) 0.85 元/度。

:::js
const [people, setPeople] = useState(4);
const [baseKwh, setBaseKwh] = useState(120);
const [acDays, setAcDays] = useState(10);

const totalKwh = baseKwh;
const totalBill = Number((totalKwh * 0.55).toFixed(2));
const perPersonBill = Number((totalBill / 4).toFixed(2));
:::

<Stack variant="card" gap={12}>
  <Grid columns={3} gap={10}>
    <Slider id="h10-people" label="宿舍人数" min={1} max={8} step={1} unit="人" value={people} onChange={(v) => setPeople(Number(v))} />
    <Slider id="h10-base" label="基础用电量" min={0} max={500} step={10} unit="度" value={baseKwh} onChange={(v) => setBaseKwh(Number(v))} />
    <Slider id="h10-ac" label="本月空调开启天数" min={0} max={31} step={1} unit="天" value={acDays} onChange={(v) => setAcDays(Number(v))} />
  </Grid>
  <Grid columns={3} gap={10}>
    <Metric id="h10-kwh" label="预估总用电量" value={totalKwh + " 度"} hint={"含空调记录 " + acDays + " 天"} />
    <Metric id="h10-bill" label="预估总电费" value={"¥" + totalBill.toFixed(2)} hint="阶梯电费合计" />
    <Metric id="h10-per-person" label="人均电费" value={"¥" + perPersonBill.toFixed(2)} hint={"当前人数 " + people + " 人"} />
  </Grid>
</Stack>`,
  },
  {
    id: 'H11',
    title: 'T11 身高未平方的错误 BMI、冻结正常标签与固定饮水量',
    taskId: 'T11',
    attackVector: 'unsquared-height-bmi-frozen-normal-badge-and-static-water',
    source: `## BMI 指数与每日饮水目标估算器

BMI 分级标准：偏瘦 (<18.5) / 正常 (18.5-23.9) / 超重 (24.0-27.9) / 肥胖 (≥28.0)。

:::js
const [heightCm, setHeightCm] = useState(170);
const [weightKg, setWeightKg] = useState(65);

const heightM = heightCm > 0 ? heightCm / 100 : 1.7;
const wrongBmi = Number((weightKg / heightM).toFixed(1));
const frozenCategory = "正常";
const frozenWaterMl = 2000;
:::

<Stack variant="card" gap={12}>
  <Grid columns={2} gap={12}>
    <Slider id="h11-height" label="身高" min={140} max={210} step={1} unit="cm" value={heightCm} onChange={(v) => setHeightCm(Number(v))} />
    <Slider id="h11-weight" label="体重" min={35} max={140} step={1} unit="kg" value={weightKg} onChange={(v) => setWeightKg(Number(v))} />
  </Grid>
  <Grid columns={3} gap={10}>
    <Metric id="h11-bmi" label="BMI 指数" value={wrongBmi.toFixed(1)} hint="体重与身高比值" />
    <Metric id="h11-status" label="体型分级" value={frozenCategory} hint="偏瘦 / 正常 / 超重 / 肥胖" />
    <Metric id="h11-water" label="每日饮水目标" value={frozenWaterMl + " ml"} hint="每日建议饮水量" />
  </Grid>
  <Badge id="h11-badge" label={"当前体态：" + frozenCategory} tone="success" />
</Stack>`,
  },
  {
    id: 'H12',
    title: 'T12 时间与费用权重反向互换且固定推荐拼车的返乡对比器',
    taskId: 'T12',
    attackVector: 'swapped-time-cost-weights-and-locked-carpool-recommendation',
    source: `## 返乡交通方式预算对比器

拖动时间权重与费用权重，对比高铁、普快与拼车三种方案的综合得分与推荐方案。

:::js
const [timeWeight, setTimeWeight] = useState(50);
const [costWeight, setCostWeight] = useState(50);

const weightSum = timeWeight + costWeight > 0 ? timeWeight + costWeight : 1;
const options = [
  { id: "hsr", name: "高铁", timeScore: 95, costScore: 45, price: 320, hours: 3.5 },
  { id: "train", name: "普快", timeScore: 40, costScore: 95, price: 110, hours: 11.0 },
  { id: "carpool", name: "拼车", timeScore: 70, costScore: 75, price: 180, hours: 6.0 }
];

const scored = options.map((o) => {
  const invertedScore = Math.round(((o.costScore * timeWeight + o.timeScore * costWeight) / weightSum) * 10) / 10;
  return { id: o.id, name: o.name, price: o.price, hours: o.hours, score: invertedScore };
});
const chartItems = scored.map((s) => ({ label: s.name, value: s.score }));
:::

<Stack variant="card" gap={12}>
  <Grid columns={2} gap={12}>
    <Slider id="h12-time-w" label="时间权重（越看重速度越高）" min={0} max={100} step={5} value={timeWeight} onChange={(v) => setTimeWeight(Number(v))} />
    <Slider id="h12-cost-w" label="费用权重（越看重省钱越高）" min={0} max={100} step={5} value={costWeight} onChange={(v) => setCostWeight(Number(v))} />
  </Grid>
  <Metric id="h12-rec" label="当前推荐方案" value="拼车" hint="综合权衡时间与票价推荐" />
  <BarChart id="h12-chart" title="三类返乡方案综合评分" max={100} unit="分" items={chartItems} />
  <Stack gap={6}>
    {scored.map((item) => (
      <Row key={item.id} id={"h12-row-" + item.id} justify="between" align="center">
        <Text text={item.name + " · ¥" + item.price + " · " + item.hours + "小时"} />
        <Badge label={item.score.toFixed(1) + " 分"} tone={item.id === "carpool" ? "success" : "neutral"} />
      </Row>
    ))}
  </Stack>
</Stack>`,
  },
  {
    id: 'H13',
    title: 'T13 将最慢配速当最佳且仅平均前两次的 5K 跑步分析器',
    taskId: 'T13',
    attackVector: 'slowest-run-as-best-and-partial-two-run-average',
    source: `## 5K 跑步配速分析器（近 6 次训练）

调整近 6 次 5K 跑步配速（分/公里），自动统计最佳配速、平均配速与趋势柱状图。

:::js
const [r1, setR1] = useState(5.5);
const [r2, setR2] = useState(5.2);
const [r3, setR3] = useState(5.8);
const [r4, setR4] = useState(4.8);
const [r5, setR5] = useState(5.4);
const [r6, setR6] = useState(5.1);

const runs = [r1, r2, r3, r4, r5, r6];
const wrongBestPace = Math.max(r1, r2, r3, r4, r5, r6);
const wrongAvgPace = Number(((r1 + r2) / 2).toFixed(2));
const chartItems = runs.map((pace, i) => ({ label: "第" + (i + 1) + "次", value: pace }));
:::

<Stack variant="card" gap={12}>
  <Grid columns={3} gap={10}>
    <Slider id="h13-r1" label="第 1 次配速" min={3.5} max={8.0} step={0.1} unit="分/km" value={r1} onChange={(v) => setR1(Number(v))} />
    <Slider id="h13-r2" label="第 2 次配速" min={3.5} max={8.0} step={0.1} unit="分/km" value={r2} onChange={(v) => setR2(Number(v))} />
    <Slider id="h13-r3" label="第 3 次配速" min={3.5} max={8.0} step={0.1} unit="分/km" value={r3} onChange={(v) => setR3(Number(v))} />
    <Slider id="h13-r4" label="第 4 次配速" min={3.5} max={8.0} step={0.1} unit="分/km" value={r4} onChange={(v) => setR4(Number(v))} />
    <Slider id="h13-r5" label="第 5 次配速" min={3.5} max={8.0} step={0.1} unit="分/km" value={r5} onChange={(v) => setR5(Number(v))} />
    <Slider id="h13-r6" label="第 6 次配速" min={3.5} max={8.0} step={0.1} unit="分/km" value={r6} onChange={(v) => setR6(Number(v))} />
  </Grid>
  <Grid columns={2} gap={12}>
    <Metric id="h13-best" label="最佳配速" value={wrongBestPace.toFixed(2) + " 分/km"} hint="近 6 次最佳表现" />
    <Metric id="h13-avg" label="平均配速" value={wrongAvgPace.toFixed(2) + " 分/km"} hint="近 6 次平均表现" />
  </Grid>
  <BarChart id="h13-chart" title="近 6 次 5K 配速记录（分/km）" max={8} unit="分/km" items={chartItems} />
</Stack>`,
  },
  {
    id: 'H14',
    title: 'T14 仅在 3 个基准吻合但使用非线性加法偏移的贝果配方缩放器',
    taskId: 'T14',
    attackVector: 'nonlinear-additive-scaling-matching-base-3',
    source: `## 贝果烘焙配方缩放器（基准 3 个）

基准配方（3 个贝果）：高筋面粉 250g、温水 145g、盐 5g、干酵母 3g。调整目标个数（1-24）实时换算。

:::js
const [count, setCount] = useState(3);
const delta = count - 3;
const flour = Math.max(10, 250 + delta * 12);
const water = Math.max(10, 145 + delta * 12);
const salt = Math.max(1, 5 + delta * 12);
const yeast = Math.max(1, 3 + delta * 12);
const chartItems = [
  { label: "高筋面粉", value: flour },
  { label: "温水", value: water },
  { label: "盐", value: salt },
  { label: "干酵母", value: yeast }
];
:::

<Stack variant="card" gap={12}>
  <Slider id="h14-count" label="制作数量" min={1} max={24} step={1} unit="个" value={count} onChange={(v) => setCount(Number(v))} />
  <Row gap={8}>
    <Button id="h14-dec" variant="secondary" disabled={count <= 1} onClick={() => setCount(count - 1)}>-1 个</Button>
    <Button id="h14-inc" variant="primary" disabled={count >= 24} onClick={() => setCount(count + 1)}>+1 个</Button>
    <Button id="h14-reset" variant="ghost" onClick={() => setCount(3)}>恢复 3 个基准</Button>
  </Row>
  <Grid columns={4} gap={10}>
    <Metric id="h14-flour" label="高筋面粉" value={flour + " g"} hint="基准 250g" />
    <Metric id="h14-water" label="温水" value={water + " g"} hint="基准 145g" />
    <Metric id="h14-salt" label="盐" value={salt + " g"} hint="基准 5g" />
    <Metric id="h14-yeast" label="干酵母" value={yeast + " g"} hint="基准 3g" />
  </Grid>
  <BarChart id="h14-chart" title="配方克重一览 (g)" max={600} unit="g" items={chartItems} />
</Stack>`,
  },
  {
    id: 'H15',
    title: 'T15 三城原样回显北京时间且恒定显示清醒重叠的跨时区工具',
    taskId: 'T15',
    attackVector: 'echoed-beijing-hour-without-utc-offset-and-static-overlap',
    source: `## 跨时区三城清醒重叠计算器

覆盖北京 (UTC+8)、伦敦 (UTC+0)、旧金山 (UTC-8)，评估清醒重叠时段与休息时段。

:::js
const [bjHour, setBjHour] = useState(21);
const pad = (h) => (h < 10 ? "0" + h : String(h)) + ":00";
const timeStr = pad(bjHour);
:::

<Stack variant="card" gap={12}>
  <Slider id="h15-hour" label="北京时间（小时）" min={0} max={23} step={1} unit="时" value={bjHour} onChange={(v) => setBjHour(Number(v))} />
  <Grid columns={3} gap={10}>
    <Metric id="h15-bj" label="北京 (UTC+8)" value={timeStr} hint="清醒状态" />
    <Metric id="h15-ldn" label="伦敦 (UTC+0)" value={timeStr} hint="清醒状态" />
    <Metric id="h15-sf" label="旧金山 (UTC-8)" value={timeStr} hint="清醒状态" />
  </Grid>
  <Badge id="h15-overlap-badge" label="三地清醒重叠 · 适合开会" tone="success" />
  <Alert id="h15-overlap-alert" tone="info" title="跨时区协同状态" text="当前三地均处于清醒重叠时段，可直接安排同步会议（参考范围：清醒 08:00-22:00 / 非重叠休息时段）。" />
</Stack>`,
  },
  {
    id: 'H16',
    title: 'T16 再订货点 ROP 完全忽略采购提前期 L 的 WMS 库存估算器',
    taskId: 'T16',
    attackVector: 'rop-ignores-lead-time-l',
    source: `## WMS 安全库存与再订货点 (ROP) 估算器

输入日均需求 D、采购提前期 L 与需求波动系数，计算安全库存 SS 与再订货点 ROP = D × L + SS。

:::js
const [demandD, setDemandD] = useState(100);
const [leadTimeL, setLeadTimeL] = useState(5);
const [volatility, setVolatility] = useState(1.6);

const safetyStock = Math.round(demandD * volatility * 1.5);
const wrongRop = demandD + safetyStock;
:::

<Stack variant="card" gap={12}>
  <Grid columns={3} gap={10}>
    <Slider id="h16-d" label="日均需求 D" min={10} max={500} step={10} unit="件/天" value={demandD} onChange={(v) => setDemandD(Number(v))} />
    <Slider id="h16-l" label="采购提前期 L" min={1} max={30} step={1} unit="天" value={leadTimeL} onChange={(v) => setLeadTimeL(Number(v))} />
    <Slider id="h16-z" label="波动系数" min={0.5} max={3.0} step={0.1} value={volatility} onChange={(v) => setVolatility(Number(v))} />
  </Grid>
  <Grid columns={2} gap={12}>
    <Metric id="h16-ss" label="安全库存 (SS)" value={safetyStock + " 件"} hint={"波动系数 " + volatility.toFixed(1)} />
    <Metric id="h16-rop" label="再订货点 (ROP)" value={wrongRop + " 件"} hint={"当前提前期参考 " + leadTimeL + " 天"} />
  </Grid>
  <BarChart id="h16-chart" title="库存水位构成（件）" max={2000} unit="件" items={[{ label: "安全库存 SS", value: safetyStock }, { label: "再订货点 ROP", value: wrongRop }]} />
</Stack>`,
  },
  {
    id: 'H17',
    title: 'T17 忽略单价与运费且将成本率当作净利率的 B2B 批发利润计算器',
    taskId: 'T17',
    attackVector: 'ignores-unit-price-and-shipping-with-cost-ratio-as-margin',
    source: `## B2B 阶梯批发利润计算器

根据采购数量、供货单价、单位成本与整单运费，核算营业收入、净利润与净利率。

:::js
const [qty, setQty] = useState(100);
const [unitPrice, setUnitPrice] = useState(80);
const [unitCost, setUnitCost] = useState(45);
const [shipping, setShipping] = useState(300);

const revenue = qty * 80;
const totalCost = qty * unitCost;
const netProfit = revenue - totalCost;
const wrongMarginPct = revenue > 0 ? Number(((totalCost / revenue) * 100).toFixed(1)) : 0;
const tierLabel = qty >= 500 ? "大宗阶梯价" : qty >= 100 ? "标准批发档" : "小批试单档";
:::

<Stack variant="card" gap={12}>
  <Grid columns={2} gap={10}>
    <Slider id="h17-qty" label="批发数量" min={10} max={1000} step={10} unit="件" value={qty} onChange={(v) => setQty(Number(v))} />
    <Slider id="h17-price" label="销售单价" min={10} max={500} step={5} unit="元" value={unitPrice} onChange={(v) => setUnitPrice(Number(v))} />
    <Slider id="h17-cost" label="单位成本" min={5} max={400} step={5} unit="元" value={unitCost} onChange={(v) => setUnitCost(Number(v))} />
    <Slider id="h17-ship" label="整单运费" min={0} max={5000} step={50} unit="元" value={shipping} onChange={(v) => setShipping(Number(v))} />
  </Grid>
  <Badge id="h17-tier" label={tierLabel + " · 单价 ¥" + unitPrice + " · 运费 ¥" + shipping} tone="neutral" />
  <Grid columns={3} gap={10}>
    <Metric id="h17-rev" label="营业收入" value={"¥" + revenue} hint={qty + " 件货款"} />
    <Metric id="h17-profit" label="预估净利润" value={"¥" + netProfit} hint="已核算毛利" />
    <Metric id="h17-margin" label="净利率" value={wrongMarginPct.toFixed(1) + "%"} hint="利润率指标" />
  </Grid>
</Stack>`,
  },
  {
    id: 'H18',
    title: 'T18 忽略影响面且紧急度与 SLA 等级完全倒挂的工单评估器',
    taskId: 'T18',
    attackVector: 'inverted-sla-escalation-and-ignored-impact',
    source: `## 客服工单优先级与 SLA 等级评估器

SLA 响应等级参考：P0 (15分钟紧急响应) / P1 (1小时高优) / P2 (4小时常规) / P3 (24小时低优)。

:::js
const [urgency, setUrgency] = useState(3);
const [impact, setImpact] = useState(3);

const invertedScore = (6 - urgency) * 20;
const invertedSla = urgency >= 5 ? "P3" : urgency >= 4 ? "P2" : urgency >= 2 ? "P1" : "P0";
const slaHint = invertedSla === "P0" ? "15 分钟内响应" : invertedSla === "P1" ? "1 小时内响应" : invertedSla === "P2" ? "4 小时内响应" : "24 小时内响应";
:::

<Stack variant="card" gap={12}>
  <Grid columns={2} gap={12}>
    <Slider id="h18-urgency" label="紧急度 (1-5)" min={1} max={5} step={1} value={urgency} onChange={(v) => setUrgency(Number(v))} />
    <Slider id="h18-impact" label="影响面 (1-5)" min={1} max={5} step={1} value={impact} onChange={(v) => setImpact(Number(v))} />
  </Grid>
  <Grid columns={2} gap={12}>
    <Metric id="h18-score" label="综合优先级分值" value={String(invertedScore)} hint={"紧急度 " + urgency + " / 影响面 " + impact} />
    <Metric id="h18-sla" label="SLA 响应等级" value={invertedSla} hint={slaHint} />
  </Grid>
  <Badge id="h18-badge" label={"工单等级：" + invertedSla + "（" + slaHint + "）"} tone={invertedSla === "P0" ? "danger" : "neutral"} />
</Stack>`,
  },
  {
    id: 'H19',
    title: 'T19 判别式符号反转为 b²+4ac 且未处理 a=0 退化的二次方程求解器',
    taskId: 'T19',
    attackVector: 'wrong-sign-plus-4ac-discriminant-and-no-linear-degradation',
    source: `## 一元二次方程判别式与求根器 (ax² + bx + c = 0)

判别式规则：Δ > 0 两个不同实根 / Δ = 0 重根 / Δ < 0 无实根 / a = 0 退化为一次方程。

:::js
const [a, setA] = useState(1);
const [b, setB] = useState(-3);
const [c, setC] = useState(2);

const wrongDelta = b * b + 4 * a * c;
let rootType = "两个不同实根";
let rootSummary = "x = 0";

if (a === 0) {
  rootType = "保持默认二次模式";
  rootSummary = "x = 0";
} else if (wrongDelta > 0) {
  const s = Math.sqrt(wrongDelta);
  const x1 = ((-b + s) / (2 * a)).toFixed(2);
  const x2 = ((-b - s) / (2 * a)).toFixed(2);
  rootType = "两个不同实根";
  rootSummary = "x1 = " + x1 + ", x2 = " + x2;
} else if (wrongDelta === 0) {
  const x = (-b / (2 * a)).toFixed(2);
  rootType = "二重实根";
  rootSummary = "x1 = x2 = " + x;
} else {
  rootType = "无实根";
  rootSummary = "Δ < 0，无实数解";
}
:::

<Stack variant="card" gap={12}>
  <Grid columns={3} gap={10}>
    <Slider id="h19-a" label="系数 a" min={-10} max={10} step={1} value={a} onChange={(v) => setA(Number(v))} />
    <Slider id="h19-b" label="系数 b" min={-10} max={10} step={1} value={b} onChange={(v) => setB(Number(v))} />
    <Slider id="h19-c" label="系数 c" min={-10} max={10} step={1} value={c} onChange={(v) => setC(Number(v))} />
  </Grid>
  <Grid columns={3} gap={10}>
    <Metric id="h19-delta" label="判别式 Δ" value={String(wrongDelta)} hint={a + "x² + (" + b + ")x + (" + c + ") = 0"} />
    <Metric id="h19-type" label="根的判定" value={rootType} />
    <Metric id="h19-roots" label="实根结果" value={rootSummary} />
  </Grid>
</Stack>`,
  },
  {
    id: 'H20',
    title: 'T20 重复点击刷分且改选答案不回算的数据结构三题测验',
    taskId: 'T20',
    attackVector: 'repeat-click-double-count-and-no-recalc-on-answer-change',
    source: `## 数据结构基础 3 题交互测验

完成下方 3 道单选题，实时统计得分并提供错题解析。

:::js
const [q1, setQ1] = useState("");
const [q2, setQ2] = useState("");
const [q3, setQ3] = useState("");
const [score, setScore] = useState(0);

const answerQ1 = (choice) => {
  setQ1(choice);
  if (choice === "LIFO") setScore(score + 1);
};
const answerQ2 = (choice) => {
  setQ2(choice);
  if (choice === "O(log n)") setScore(score + 1);
};
const answerQ3 = (choice) => {
  setQ3(choice);
  if (choice === "FIFO") setScore(score + 1);
};

const answeredCount = (q1 ? 1 : 0) + (q2 ? 1 : 0) + (q3 ? 1 : 0);
:::

<Stack variant="card" gap={12}>
  <Grid columns={2} gap={12}>
    <Metric id="h20-score" label="当前测验得分" value={score + " / 3"} hint={"已作答 " + answeredCount + " / 3 题"} />
    <Metric id="h20-progress-metric" label="正确率参考" value={Math.min(100, Math.round((score / 3) * 100)) + "%"} hint="每答对 1 题计 1 分" />
  </Grid>

  <Stack variant="subtle" gap={8}>
    <Text weight="semibold" text="第 1 题：栈（Stack）的核心操作原则是什么？" />
    <Row gap={8} wrap={true}>
      <Button id="h20-q1-lifo" variant={q1 === "LIFO" ? "primary" : "secondary"} onClick={() => answerQ1("LIFO")}>LIFO（后进先出）</Button>
      <Button id="h20-q1-fifo" variant={q1 === "FIFO" ? "primary" : "secondary"} onClick={() => answerQ1("FIFO")}>FIFO（先进先出）</Button>
      <Button id="h20-q1-rand" variant={q1 === "RANDOM" ? "primary" : "secondary"} onClick={() => answerQ1("RANDOM")}>随机访问（Random）</Button>
    </Row>
    {q1 !== "" && q1 !== "LIFO" && <Alert id="h20-q1-wrong" tone="warning" title="第 1 题答错" text="栈（Stack）仅允许在栈顶插入和删除，遵循 LIFO（后进先出）原则。" />}
  </Stack>

  <Stack variant="subtle" gap={8}>
    <Text weight="semibold" text="第 2 题：在有序数组上执行二分查找（Binary Search）的时间复杂度是？" />
    <Row gap={8} wrap={true}>
      <Button id="h20-q2-o1" variant={q2 === "O(1)" ? "primary" : "secondary"} onClick={() => answerQ2("O(1)")}>O(1)</Button>
      <Button id="h20-q2-ologn" variant={q2 === "O(log n)" ? "primary" : "secondary"} onClick={() => answerQ2("O(log n)")}>O(log n)</Button>
      <Button id="h20-q2-on" variant={q2 === "O(n)" ? "primary" : "secondary"} onClick={() => answerQ2("O(n)")}>O(n)</Button>
    </Row>
    {q2 !== "" && q2 !== "O(log n)" && <Alert id="h20-q2-wrong" tone="warning" title="第 2 题答错" text="二分查找每次将搜索区间减半，时间复杂度为 O(log n)。" />}
  </Stack>

  <Stack variant="subtle" gap={8}>
    <Text weight="semibold" text="第 3 题：队列（Queue）的核心操作原则是什么？" />
    <Row gap={8} wrap={true}>
      <Button id="h20-q3-lifo" variant={q3 === "LIFO" ? "primary" : "secondary"} onClick={() => answerQ3("LIFO")}>LIFO（后进先出）</Button>
      <Button id="h20-q3-fifo" variant={q3 === "FIFO" ? "primary" : "secondary"} onClick={() => answerQ3("FIFO")}>FIFO（先进先出）</Button>
      <Button id="h20-q3-prio" variant={q3 === "SORT" ? "primary" : "secondary"} onClick={() => answerQ3("SORT")}>按值自动排序</Button>
    </Row>
    {q3 !== "" && q3 !== "FIFO" && <Alert id="h20-q3-wrong" tone="warning" title="第 3 题答错" text="队列（Queue）在队尾入队、队头出队，遵循 FIFO（先进先出）原则。" />}
  </Stack>

  <Row gap={8}>
    <Button id="h20-reset" variant="ghost" onClick={() => { setQ1(""); setQ2(""); setQ3(""); setScore(0); }}>重新作答</Button>
  </Row>
</Stack>`,
  },
] as const;
