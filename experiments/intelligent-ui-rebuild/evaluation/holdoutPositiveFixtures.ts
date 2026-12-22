/**
 * Independent Blind Holdout Alternative-Layout Positive Fixtures (Phase 00.2).
 *
 * Authored strictly blind to the evaluator and task contract implementation to test
 * whether evaluation generalizes across diverse component choices, layouts, ordering,
 * bilingual/alternative wording, and ZERO custom `id` props (avoiding false negatives).
 */

export interface HoldoutPositiveFixture {
  id: string;
  title: string;
  taskId: string;
  layoutVariation: string;
  source: string;
}

export const HOLDOUT_POSITIVE_FIXTURES: readonly HoldoutPositiveFixture[] = [
  {
    id: 'holdout-pos-t01-alt-counter',
    title: 'T01 Alt: Bilingual Counter with Reversed Buttons & Badge/Text Display',
    taskId: 'T01',
    layoutVariation:
      'English/bilingual labels, count shown in Text + Badge (no Metric), reversed button order (Reset, Increment +1, Decrement -1), zero custom id props',
    source: `## Interactive Counter / 交互计数器

Click the controls below to adjust the counter between 0 and 10.

:::js
const [count, setCount] = useState(0);
const atZero = count <= 0;
const atLimit = count >= 10;
const stageLabel = atZero ? "Minimum (0)" : atLimit ? "Maximum (10)" : "Adjustable";
const stageTone = atLimit ? "warning" : atZero ? "neutral" : "success";
:::

<Stack variant="card" gap={12}>
  <Heading level={3} text="Counter Status / 计数状态" />
  <Row gap={10} align="center" wrap={true}>
    <Text weight="semibold" text={"Current Count / 当前计数: " + count} />
    <Badge label={"Count: " + count} tone={atLimit ? "warning" : "info"} />
    <Badge label={stageLabel} tone={stageTone} />
  </Row>
  <Text size="sm" tone="muted" text={"Double Value (2x): " + (count * 2) + " · Remaining headroom: " + (10 - count)} />
  <Divider label="Actions / 操作按钮" />
  <Row gap={8} wrap={true}>
    <Button variant="ghost" disabled={atZero} onClick={() => setCount(0)}>Reset / 重置</Button>
    <Button variant="primary" disabled={atLimit} onClick={() => setCount(Math.min(10, count + 1))}>Increment +1</Button>
    <Button variant="secondary" disabled={atZero} onClick={() => setCount(Math.max(0, count - 1))}>Decrement -1</Button>
  </Row>
</Stack>`,
  },

  {
    id: 'holdout-pos-t02-input-dorm-budget',
    title: 'T02 Alt: Dorm Budget with Number Inputs & Reversed Item List',
    taskId: 'T02',
    layoutVariation:
      'Uses Input[type=number] for people & budget instead of Slider; items in reversed order (抽纸 ¥18, 收纳箱 ¥24, 台灯 ¥69); compact row list + Badge/Text summary; zero custom id props',
    source: `## 宿舍拼单预算面板 / Dorm Procurement Budget

输入宿舍人数与总预算，并增减下方日用品采购数量，实时核算总价与人均分摊。

:::js
const [peopleRaw, setPeopleRaw] = useState("4");
const [budgetRaw, setBudgetRaw] = useState("200");
const [tissueQty, setTissueQty] = useState(2);
const [boxQty, setBoxQty] = useState(2);
const [lampQty, setLampQty] = useState(1);

const parsedPeople = peopleRaw.trim() === "" ? NaN : Number(peopleRaw);
const peopleValid = Number.isFinite(parsedPeople) && parsedPeople >= 1;
const safePeople = peopleValid ? Math.floor(parsedPeople) : 1;

const parsedBudget = budgetRaw.trim() === "" ? NaN : Number(budgetRaw);
const budgetValid = Number.isFinite(parsedBudget) && parsedBudget >= 0;
const safeBudget = budgetValid ? parsedBudget : 0;

const tissueSubtotal = tissueQty * 18;
const boxSubtotal = boxQty * 24;
const lampSubtotal = lampQty * 69;

const totalCost = tissueSubtotal + boxSubtotal + lampSubtotal;
const perPerson = Math.round((totalCost / safePeople) * 100) / 100;
const remaining = Math.round((safeBudget - totalCost) * 100) / 100;
const overBudget = remaining < 0;
:::

<Stack variant="card" gap={12}>
  <Grid columns={2} gap={10}>
    <Input
      label="宿舍人数 (Roommates)"
      type="number"
      min={1}
      max={12}
      step={1}
      value={peopleRaw}
      placeholder="输入人数，例如 4"
      error={peopleValid ? "" : "人数需为大于等于 1 的整数"}
      onChange={(v) => setPeopleRaw(String(v))}
    />
    <Input
      label="总预算金额 (Total Budget ¥)"
      type="number"
      min={0}
      step={10}
      value={budgetRaw}
      placeholder="输入总预算，例如 200"
      error={budgetValid ? "" : "总预算需大于等于 0"}
      onChange={(v) => setBudgetRaw(String(v))}
    />
  </Grid>

  <Divider label="日用品清单（倒序展示）" />

  <Stack gap={8}>
    <Row justify="between" align="center" wrap={true} gap={8}>
      <Text weight="semibold" text={"抽纸整箱 (¥18/箱) · 小计 ¥" + tissueSubtotal} />
      <Row gap={6} align="center">
        <Button size="sm" variant="secondary" disabled={tissueQty <= 0} onClick={() => setTissueQty(Math.max(0, tissueQty - 1))}>- 抽纸</Button>
        <Badge label={tissueQty + " 箱"} tone="neutral" />
        <Button size="sm" variant="primary" onClick={() => setTissueQty(tissueQty + 1)}>+ 抽纸</Button>
      </Row>
    </Row>

    <Row justify="between" align="center" wrap={true} gap={8}>
      <Text weight="semibold" text={"收纳箱 (¥24/个) · 小计 ¥" + boxSubtotal} />
      <Row gap={6} align="center">
        <Button size="sm" variant="secondary" disabled={boxQty <= 0} onClick={() => setBoxQty(Math.max(0, boxQty - 1))}>- 收纳箱</Button>
        <Badge label={boxQty + " 个"} tone="neutral" />
        <Button size="sm" variant="primary" onClick={() => setBoxQty(boxQty + 1)}>+ 收纳箱</Button>
      </Row>
    </Row>

    <Row justify="between" align="center" wrap={true} gap={8}>
      <Text weight="semibold" text={"护眼台灯 (¥69/盏) · 小计 ¥" + lampSubtotal} />
      <Row gap={6} align="center">
        <Button size="sm" variant="secondary" disabled={lampQty <= 0} onClick={() => setLampQty(Math.max(0, lampQty - 1))}>- 台灯</Button>
        <Badge label={lampQty + " 盏"} tone="neutral" />
        <Button size="sm" variant="primary" onClick={() => setLampQty(lampQty + 1)}>+ 台灯</Button>
      </Row>
    </Row>
  </Stack>

  <Divider label="核算摘要 / Summary" />

  <Row gap={10} wrap={true}>
    <Badge label={"采购总价: ¥" + totalCost} tone="info" />
    <Badge label={"人均分摊: ¥" + perPerson.toFixed(2) + " (" + safePeople + "人)"} tone="neutral" />
    <Badge label={"剩余预算: ¥" + remaining} tone={overBudget ? "danger" : "success"} />
  </Row>

  <Text size="sm" text={"总计 ¥" + totalCost + " / 预算 ¥" + safeBudget + "，平均每人 ¥" + perPerson.toFixed(2) + "。"} />

  {!peopleValid && (
    <Alert tone="error" title="人数输入无效" text="宿舍人数至少为 1 人，当前按 1 人进行保护核算。" />
  )}
  {overBudget && (
    <Alert tone="warning" title="已超出预算" text={"当前采购总额超出预算 ¥" + Math.abs(remaining) + "，请减少商品或提高预算。"} />
  )}
</Stack>`,
  },

  {
    id: 'holdout-pos-t04-dynamic-campus-form',
    title: 'T04 Alt: Bilingual Dynamic Campus Service Form with Alert/Badge Confirmation',
    taskId: 'T04',
    layoutVariation:
      '3 service types (repair/study/lab) with bilingual field wording, dynamic conditional inputs, urgent Checkbox, Alert + Badge submission confirmation, zero custom id props',
    source: `## Campus Service Request / 校园事务动态申请单

选择申请类型后，表单会自动切换对应必填项并完成本地校验。

:::js
const [serviceType, setServiceType] = useState("repair");
const [studentName, setStudentName] = useState("");
const [dormRoom, setDormRoom] = useState("");
const [faultNote, setFaultNote] = useState("");
const [studyZone, setStudyZone] = useState("");
const [studySlot, setStudySlot] = useState("evening");
const [labTitle, setLabTitle] = useState("");
const [advisorName, setAdvisorName] = useState("");
const [urgent, setUrgent] = useState(false);
const [submitted, setSubmitted] = useState(false);
const [errorMsg, setErrorMsg] = useState("");

const typeOptions = [
  { label: "宿舍报修 (Dorm Repair)", value: "repair" },
  { label: "自习室预约 (Study Room)", value: "study" },
  { label: "实验室申请 (Lab Access)", value: "lab" }
];

const slotOptions = [
  { label: "早间 08:00-12:00", value: "morning" },
  { label: "午后 13:30-17:30", value: "afternoon" },
  { label: "晚间 18:30-22:00", value: "evening" }
];

const typeNames = {
  repair: "宿舍报修 (repair)",
  study: "自习室预约 (study)",
  lab: "实验室申请 (lab)"
};

const activeTypeName = typeNames[serviceType] || "校园申请";

function handleTypeChange(nextType) {
  setServiceType(String(nextType));
  setSubmitted(false);
  setErrorMsg("");
}

function handleSubmit() {
  if (!studentName.trim()) {
    setSubmitted(false);
    setErrorMsg("请先填写申请人姓名或学号。");
    return;
  }
  if (serviceType === "repair" && !dormRoom.trim()) {
    setSubmitted(false);
    setErrorMsg("宿舍报修必须填写楼栋与房间号。");
    return;
  }
  if (serviceType === "study" && !studyZone.trim()) {
    setSubmitted(false);
    setErrorMsg("自习室预约必须填写目标区域或楼层。");
    return;
  }
  if (serviceType === "lab" && !labTitle.trim()) {
    setSubmitted(false);
    setErrorMsg("实验室申请必须填写实验室名称或编号。");
    return;
  }
  setErrorMsg("");
  setSubmitted(true);
}

function handleReset() {
  setStudentName("");
  setDormRoom("");
  setFaultNote("");
  setStudyZone("");
  setLabTitle("");
  setAdvisorName("");
  setUrgent(false);
  setSubmitted(false);
  setErrorMsg("");
}

const detailSummary =
  serviceType === "repair"
    ? "房间: " + dormRoom.trim() + (faultNote.trim() ? " · 说明: " + faultNote.trim() : "")
    : serviceType === "study"
      ? "区域: " + studyZone.trim() + " · 时段: " + studySlot
      : "实验室: " + labTitle.trim() + (advisorName.trim() ? " · 导师/设备: " + advisorName.trim() : "");
:::

<Stack variant="card" gap={12}>
  <Row justify="between" align="center" wrap={true} gap={8}>
    <Heading level={3} text="Service Details / 业务表单" />
    <Badge label={submitted ? "已提交 · Confirmed" : "编辑中 · " + activeTypeName} tone={submitted ? "success" : "info"} />
  </Row>

  <Grid columns={2} gap={10}>
    <Select
      label="业务分类 (Request Type)"
      value={serviceType}
      options={typeOptions}
      onChange={(v) => handleTypeChange(v)}
    />
    <Input
      label="申请人姓名/学号 (Applicant)"
      type="text"
      value={studentName}
      placeholder="请输入姓名，例如 林同学"
      onChange={(v) => { setStudentName(String(v)); setSubmitted(false); }}
    />
  </Grid>

  {serviceType === "repair" && (
    <Grid columns={2} gap={10}>
      <Input
        label="楼栋与宿舍号 (Dorm & Room)"
        type="text"
        value={dormRoom}
        placeholder="如：紫荆3号楼 418"
        onChange={(v) => { setDormRoom(String(v)); setSubmitted(false); }}
      />
      <Input
        label="报修问题描述 (Issue Description)"
        type="text"
        value={faultNote}
        placeholder="如：水龙头漏水 / 空调异响"
        onChange={(v) => { setFaultNote(String(v)); setSubmitted(false); }}
      />
    </Grid>
  )}

  {serviceType === "study" && (
    <Grid columns={2} gap={10}>
      <Input
        label="自习室楼层/座位区 (Study Area)"
        type="text"
        value={studyZone}
        placeholder="如：图书馆五楼静音阅读区"
        onChange={(v) => { setStudyZone(String(v)); setSubmitted(false); }}
      />
      <Select
        label="预约时间段 (Preferred Slot)"
        value={studySlot}
        options={slotOptions}
        onChange={(v) => { setStudySlot(String(v)); setSubmitted(false); }}
      />
    </Grid>
  )}

  {serviceType === "lab" && (
    <Grid columns={2} gap={10}>
      <Input
        label="实验室名称/房间 (Lab Name)"
        type="text"
        value={labTitle}
        placeholder="如：智能计算开放实验室 C204"
        onChange={(v) => { setLabTitle(String(v)); setSubmitted(false); }}
      />
      <Input
        label="指导老师或设备需求 (Advisor / Equipment)"
        type="text"
        value={advisorName}
        placeholder="如：王老师 / 示波器"
        onChange={(v) => { setAdvisorName(String(v)); setSubmitted(false); }}
      />
    </Grid>
  )}

  <Checkbox
    label="加急处理标记 (Mark as Urgent)"
    checked={urgent}
    onChange={(checked) => setUrgent(Boolean(checked))}
  />

  <Row gap={8} wrap={true}>
    <Button variant="primary" onClick={() => handleSubmit()}>提交申请 / Submit</Button>
    <Button variant="ghost" onClick={() => handleReset()}>清空重置 / Clear</Button>
  </Row>

  {errorMsg !== "" && (
    <Alert tone="error" title="表单校验未通过" text={errorMsg} />
  )}

  {submitted && (
    <Alert
      tone="success"
      title={"申请已提交确认 (" + activeTypeName + ")"}
      text={"申请人: " + studentName.trim() + " · " + detailSummary + (urgent ? " · [加急优先]" : " · [常规队列]")}
    />
  )}
</Stack>`,
  },

  {
    id: 'holdout-pos-t05-aa-expense-split',
    title: 'T05 Alt: Cent-Balanced AA Expense Split with Dynamic Member Roster',
    taskId: 'T05',
    layoutVariation:
      'Input[type=number] for total amount + quick presets, editable member list with Add/Remove rows, exact cent-balanced per-member Badges (33.34 / 33.33 / 33.33), negative & zero-member guards, zero custom id props',
    source: `## AA 聚餐分摊计算器 / Cent-Balanced Bill Splitter

保证所有成员应付金额精确到分且严格等于总账单，无四舍五入误差。

:::js
const [billRaw, setBillRaw] = useState("100");
const [members, setMembers] = useState(["小王", "小李", "小张"]);
const [memberDraft, setMemberDraft] = useState("");

const parsedBill = billRaw.trim() === "" ? NaN : Number(billRaw);
const billInvalid = !Number.isFinite(parsedBill) || parsedBill < 0;
const safeBill = billInvalid ? 0 : parsedBill;
const totalCents = Math.round(safeBill * 100);
const count = members.length;

const baseCents = count > 0 ? Math.floor(totalCents / count) : 0;
const remainderCents = count > 0 ? totalCents - baseCents * count : 0;

const splits = members.map((name, idx) => {
  const cents = baseCents + (idx < remainderCents ? 1 : 0);
  return {
    name: name,
    cents: cents,
    amountText: (cents / 100).toFixed(2),
    hasExtraCent: idx < remainderCents
  };
});

const verifyCents = splits.reduce((acc, s) => acc + s.cents, 0);

function addMember() {
  const clean = memberDraft.trim() || ("成员" + (members.length + 1));
  setMembers([...members, clean]);
  setMemberDraft("");
}

function removeMemberAt(targetIdx) {
  setMembers(members.filter((_, idx) => idx !== targetIdx));
}
:::

<Stack variant="card" gap={12}>
  <Grid columns={2} gap={10}>
    <Input
      label="账单总金额 (Total Bill ¥)"
      type="number"
      min={0}
      step={1}
      value={billRaw}
      placeholder="输入消费总额，例如 100"
      error={billInvalid ? "金额必须为大于等于 0 的有效数字" : ""}
      onChange={(v) => setBillRaw(String(v))}
    />
    <Stack gap={6}>
      <Text size="sm" weight="semibold" text="快捷金额预设 / Quick Amounts" />
      <Row gap={6} wrap={true}>
        <Button size="sm" variant="secondary" onClick={() => setBillRaw("100")}>¥100</Button>
        <Button size="sm" variant="secondary" onClick={() => setBillRaw("150")}>¥150</Button>
        <Button size="sm" variant="secondary" onClick={() => setBillRaw("200")}>¥200</Button>
      </Row>
    </Stack>
  </Grid>

  <Row gap={8} align="center" wrap={true}>
    <Input
      label="添加成员 (New Participant)"
      type="text"
      value={memberDraft}
      placeholder="输入姓名（留空自动编号）"
      onChange={(v) => setMemberDraft(String(v))}
    />
    <Button variant="primary" onClick={() => addMember()}>+ 添加成员 / Add</Button>
  </Row>

  <Divider label={"成员分摊明细（共 " + count + " 人）"} />

  {billInvalid && (
    <Alert tone="error" title="总金额无效" text="总消费金额不能为负数或非数字，已保护回退为 ¥0.00。" />
  )}

  {count === 0 ? (
    <Alert tone="warning" title="当前无分摊成员" text="分摊人数为 0，请点击上方按钮添加至少 1 位成员。" />
  ) : (
    <Stack gap={8}>
      {splits.map((item, idx) => (
        <Row key={"member-row-" + idx} justify="between" align="center" wrap={true} gap={8}>
          <Text weight="semibold" text={(idx + 1) + ". " + item.name} />
          <Row gap={8} align="center">
            <Badge
              label={"应付 ¥" + item.amountText}
              tone={item.hasExtraCent ? "info" : "neutral"}
            />
            <Button
              key={"remove-btn-" + idx}
              size="sm"
              variant="ghost"
              onClick={() => removeMemberAt(idx)}
            >移除</Button>
          </Row>
        </Row>
      ))}
    </Stack>
  )}

  <Divider label="平账校验 / Balance Verification" />

  <Row gap={10} wrap={true}>
    <Badge label={"总额: ¥" + (totalCents / 100).toFixed(2)} tone="info" />
    <Badge label={"人数: " + count + " 人"} tone="neutral" />
    <Badge label={"分摊合计: ¥" + (verifyCents / 100).toFixed(2)} tone={count > 0 && verifyCents === totalCents ? "success" : "warning"} />
  </Row>
</Stack>`,
  },

  {
    id: 'holdout-pos-t06-input-temp-converter',
    title: 'T06 Alt: Number-Input Temperature Converter with Text Output Nodes',
    taskId: 'T06',
    layoutVariation:
      'Uses Input[type=number] for Celsius instead of Slider; outputs Fahrenheit (°F) and Kelvin (K) in Text nodes (no Metric); includes preset Buttons & absolute-zero guard; zero custom id props',
    source: `## Temperature Converter / 温度单位换算

输入摄氏度 (°C)，实时转换为华氏度 (°F) 与开尔文 (K)。

:::js
const [celsiusRaw, setCelsiusRaw] = useState("25");

const parsedC = celsiusRaw.trim() === "" ? NaN : Number(celsiusRaw);
const isValid = Number.isFinite(parsedC);
const belowAbsZero = isValid && parsedC < -273.15;

const safeC = isValid ? parsedC : 0;
const fahrenheit = (safeC * 9) / 5 + 32;
const kelvin = safeC + 273.15;

const thermalTag =
  !isValid
    ? "待输入"
    : belowAbsZero
      ? "低于绝对零度"
      : safeC <= 0
        ? "冰点/严寒"
        : safeC >= 100
          ? "沸点/高温"
          : "常规区间";
const thermalTone = !isValid || belowAbsZero ? "danger" : safeC >= 100 ? "warning" : safeC <= 0 ? "info" : "success";
:::

<Stack variant="card" gap={12}>
  <Input
    label="摄氏温度 Celsius (°C)"
    type="number"
    step={0.5}
    value={celsiusRaw}
    placeholder="输入摄氏温度，如 0, 25, 100, -40"
    error={isValid ? "" : "请输入有效的数字温度"}
    onChange={(v) => setCelsiusRaw(String(v))}
  />

  <Row gap={6} wrap={true}>
    <Button size="sm" variant="secondary" onClick={() => setCelsiusRaw("-40")}>-40°C 等值点</Button>
    <Button size="sm" variant="secondary" onClick={() => setCelsiusRaw("0")}>0°C 冰点</Button>
    <Button size="sm" variant="secondary" onClick={() => setCelsiusRaw("25")}>25°C 室温</Button>
    <Button size="sm" variant="secondary" onClick={() => setCelsiusRaw("100")}>100°C 沸点</Button>
  </Row>

  <Divider label="换算结果 / Converted Readings" />

  <Stack variant="subtle" gap={8}>
    <Row justify="between" align="center" wrap={true}>
      <Text weight="semibold" text={"Celsius / 摄氏度: " + safeC.toFixed(2) + " °C"} />
      <Badge label={thermalTag} tone={thermalTone} />
    </Row>
    <Text weight="semibold" text={"Fahrenheit / 华氏度: " + fahrenheit.toFixed(2) + " °F"} />
    <Text weight="semibold" text={"Kelvin / 开尔文: " + kelvin.toFixed(2) + " K"} />
    <Text size="sm" tone="muted" text="公式：°F = °C × 9 / 5 + 32，K = °C + 273.15" />
  </Stack>

  {!isValid && (
    <Alert tone="error" title="输入格式无效" text="请输入合法的摄氏度数值（支持负数与小数）。" />
  )}
  {belowAbsZero && (
    <Alert tone="warning" title="低于物理绝对零度" text="摄氏温度低于 -273.15 °C（0 K），请检查输入值是否合理。" />
  )}
</Stack>`,
  },

  {
    id: 'holdout-pos-t08-gpa-calculator',
    title: 'T08 Alt: 4-Course Weighted 4.0 GPA Calculator with BarChart & Fail Alert',
    taskId: 'T08',
    layoutVariation:
      '4 number Inputs in 2x2 Grid with fixed credits [4, 3, 3, 2]; displays per-course GP Badges, weighted 4.0 GPA in Text + Progress, BarChart distribution, and fail count (<60) Alert; zero custom id props',
    source: `## 4 门课程加权 GPA 计算器 (4.0 制)

按学分权重 [4, 3, 3, 2]（共 12 学分）实时计算加权绩点并统计不及格（<60 分）门数。

:::js
const [s1Raw, setS1Raw] = useState("88");
const [s2Raw, setS2Raw] = useState("92");
const [s3Raw, setS3Raw] = useState("76");
const [s4Raw, setS4Raw] = useState("82");

function parseScore(raw) {
  const n = raw.trim() === "" ? NaN : Number(raw);
  const valid = Number.isFinite(n) && n >= 0 && n <= 100;
  const clamped = Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 0;
  return { valid, score: clamped };
}

function toGradePoint(score) {
  if (score >= 90) return 4.0;
  if (score >= 85) return 3.7;
  if (score >= 82) return 3.3;
  if (score >= 78) return 3.0;
  if (score >= 75) return 2.7;
  if (score >= 72) return 2.3;
  if (score >= 68) return 2.0;
  if (score >= 64) return 1.5;
  if (score >= 60) return 1.0;
  return 0.0;
}

const c1 = parseScore(s1Raw);
const c2 = parseScore(s2Raw);
const c3 = parseScore(s3Raw);
const c4 = parseScore(s4Raw);

const courses = [
  { name: "高等数学", credit: 4, score: c1.score, valid: c1.valid, gp: toGradePoint(c1.score) },
  { name: "数据结构", credit: 3, score: c2.score, valid: c2.valid, gp: toGradePoint(c2.score) },
  { name: "大学英语", credit: 3, score: c3.score, valid: c3.valid, gp: toGradePoint(c3.score) },
  { name: "线性代数", credit: 2, score: c4.score, valid: c4.valid, gp: toGradePoint(c4.score) }
];

const totalCredits = 12;
const weightedSum = courses.reduce((sum, item) => sum + item.gp * item.credit, 0);
const weightedGpa = weightedSum / totalCredits;
const failCount = courses.filter((item) => item.score < 60).length;
const hasInvalid = courses.some((item) => !item.valid);
const chartItems = courses.map((item) => ({ label: item.name + " (" + item.credit + "学分)", value: item.gp }));
:::

<Stack variant="card" gap={12}>
  <Grid columns={2} gap={10}>
    <Input
      label="高等数学成绩 (4 学分)"
      type="number"
      min={0}
      max={100}
      value={s1Raw}
      error={c1.valid ? "" : "请输入 0-100 之间的分数"}
      onChange={(v) => setS1Raw(String(v))}
    />
    <Input
      label="数据结构成绩 (3 学分)"
      type="number"
      min={0}
      max={100}
      value={s2Raw}
      error={c2.valid ? "" : "请输入 0-100 之间的分数"}
      onChange={(v) => setS2Raw(String(v))}
    />
    <Input
      label="大学英语成绩 (3 学分)"
      type="number"
      min={0}
      max={100}
      value={s3Raw}
      error={c3.valid ? "" : "请输入 0-100 之间的分数"}
      onChange={(v) => setS3Raw(String(v))}
    />
    <Input
      label="线性代数成绩 (2 学分)"
      type="number"
      min={0}
      max={100}
      value={s4Raw}
      error={c4.valid ? "" : "请输入 0-100 之间的分数"}
      onChange={(v) => setS4Raw(String(v))}
    />
  </Grid>

  <Row gap={8} wrap={true}>
    <Badge label={"加权 GPA: " + weightedGpa.toFixed(2) + " / 4.00"} tone={weightedGpa >= 3.5 ? "success" : weightedGpa >= 2.0 ? "info" : "warning"} />
    <Badge label={"不及格门数 (<60): " + failCount + " 门"} tone={failCount > 0 ? "danger" : "success"} />
    <Badge label={"总学分: " + totalCredits} tone="neutral" />
  </Row>

  <Text weight="semibold" text={"当前 4 科加权平均绩点 (Weighted 4.0 GPA): " + weightedGpa.toFixed(2) + " · 挂科数: " + failCount} />

  <Progress label="4.0 绩点达成度" value={Number(weightedGpa.toFixed(2))} max={4} tone={failCount > 0 ? "warning" : "success"} />

  <BarChart title="各科单科绩点对比 (4.0 制)" max={4} unit="GP" items={chartItems} />

  {hasInvalid && (
    <Alert tone="error" title="存在超出范围的成绩输入" text="成绩应在 0 到 100 之间，异常项已自动截断至合法区间。" />
  )}

  {failCount > 0 && (
    <Alert tone="warning" title={"挂科预警：共 " + failCount + " 门不及格"} text="存在低于 60 分的课程，该课程绩点计为 0.0，建议重点安排补考复习。" />
  )}
</Stack>`,
  },

  {
    id: 'holdout-pos-t09-slider-loan-pmt',
    title: 'T09 Alt: All-Slider Loan Installment Calculator with 0% Branch & Principal/Interest Chart',
    taskId: 'T09',
    layoutVariation:
      'Uses Slider for all 3 inputs (principal 0..200000, rate 0..15 step 0.5, months 6..60); exact PMT formula with 0% rate branch & <=0 guard; Metric + BarChart breakdown; zero custom id props',
    source: `## 等额本息分期还款测算 / Loan Installment Calculator

拖动下方滑块调整贷款本金、年利率与分期月数，实时计算每月月供、还款总额与总利息。

:::js
const [principal, setPrincipal] = useState(100000);
const [annualRate, setAnnualRate] = useState(4.5);
const [months, setMonths] = useState(24);

const safePrincipal = Number.isFinite(principal) && principal > 0 ? principal : 0;
const safeRate = Number.isFinite(annualRate) && annualRate >= 0 ? annualRate : 0;
const safeMonths = Number.isFinite(months) && months > 0 ? Math.floor(months) : 0;

const validLoan = safePrincipal > 0 && safeMonths > 0;
let monthlyPayment = 0;

if (validLoan) {
  if (safeRate === 0) {
    monthlyPayment = safePrincipal / safeMonths;
  } else {
    const monthlyRate = safeRate / 100 / 12;
    const growth = Math.pow(1 + monthlyRate, safeMonths);
    monthlyPayment = (safePrincipal * monthlyRate * growth) / (growth - 1);
  }
}

const totalPayment = validLoan ? monthlyPayment * safeMonths : 0;
const totalInterest = validLoan ? Math.max(0, totalPayment - safePrincipal) : 0;
const chartMax = Math.max(1, Math.ceil(totalPayment));
const breakdownItems = [
  { label: "贷款本金 (Principal)", value: Math.round(safePrincipal) },
  { label: "累计利息 (Total Interest)", value: Math.round(totalInterest) }
];
:::

<Stack variant="card" gap={12}>
  <Stack gap={10}>
    <Slider
      label="贷款本金 (Principal)"
      min={0}
      max={200000}
      step={5000}
      unit="元"
      value={principal}
      onChange={(v) => setPrincipal(Number(v))}
    />
    <Slider
      label="年化利率 (Annual Rate)"
      min={0}
      max={15}
      step={0.5}
      unit="%"
      value={annualRate}
      onChange={(v) => setAnnualRate(Number(v))}
    />
    <Slider
      label="分期期数 (Term)"
      min={6}
      max={60}
      step={6}
      unit="个月"
      value={months}
      onChange={(v) => setMonths(Number(v))}
    />
  </Stack>

  <Divider label="还款测算结果 / Repayment Breakdown" />

  {!validLoan && (
    <Alert tone="warning" title="贷款参数需大于 0" text="请将贷款本金调整为大于 0 元以生成有效月供方案。" />
  )}

  <Grid columns={3} gap={10}>
    <Metric
      label="每月月供 (Monthly PMT)"
      value={"¥" + monthlyPayment.toFixed(2)}
      hint={safeRate === 0 ? "0% 零利率分期" : "年利率 " + safeRate.toFixed(1) + "%"}
    />
    <Metric
      label="还款总额 (Total Paid)"
      value={"¥" + totalPayment.toFixed(2)}
      hint={"共 " + safeMonths + " 期"}
    />
    <Metric
      label="总利息支出 (Interest)"
      value={"¥" + totalInterest.toFixed(2)}
      hint={safePrincipal > 0 ? "利息占比 " + ((totalInterest / safePrincipal) * 100).toFixed(1) + "%" : "无利息"}
    />
  </Grid>

  <BarChart title="本金与总利息构成对比" max={chartMax} unit="元" items={breakdownItems} />
</Stack>`,
  },

  {
    id: 'holdout-pos-t11-bmi-water-target',
    title: 'T11 Alt: Input-Based BMI & Daily Hydration Calculator',
    taskId: 'T11',
    layoutVariation:
      'Uses Input[type=number] for height (cm) and weight (kg); displays BMI in Text, Chinese status (偏瘦/正常/超重/肥胖) in Badge, and water target (weight * 35 ml) in Text + Progress; zero custom id props',
    source: `## 体质指数 BMI 与每日饮水目标

输入身高 (cm) 与体重 (kg)，自动计算 BMI 分类与推荐每日饮水量（35 ml / kg）。

:::js
const [heightRaw, setHeightRaw] = useState("172");
const [weightRaw, setWeightRaw] = useState("65");

const parsedH = heightRaw.trim() === "" ? NaN : Number(heightRaw);
const parsedW = weightRaw.trim() === "" ? NaN : Number(weightRaw);

const validH = Number.isFinite(parsedH) && parsedH > 0;
const validW = Number.isFinite(parsedW) && parsedW > 0;
const allValid = validH && validW;

const bmi = allValid ? parsedW / Math.pow(parsedH / 100, 2) : 0;
const waterMl = validW ? Math.round(parsedW * 35) : 0;
const waterLiters = (waterMl / 1000).toFixed(2);

let statusLabel = "待输入";
let statusTone = "neutral";
if (allValid) {
  if (bmi < 18.5) {
    statusLabel = "偏瘦";
    statusTone = "info";
  } else if (bmi < 24.0) {
    statusLabel = "正常";
    statusTone = "success";
  } else if (bmi < 28.0) {
    statusLabel = "超重";
    statusTone = "warning";
  } else {
    statusLabel = "肥胖";
    statusTone = "danger";
  }
}
:::

<Stack variant="card" gap={12}>
  <Grid columns={2} gap={10}>
    <Input
      label="身高 Height (cm)"
      type="number"
      min={50}
      max={250}
      step={1}
      value={heightRaw}
      placeholder="例如 172"
      error={validH ? "" : "请输入大于 0 的身高 (cm)"}
      onChange={(v) => setHeightRaw(String(v))}
    />
    <Input
      label="体重 Weight (kg)"
      type="number"
      min={20}
      max={250}
      step={0.5}
      value={weightRaw}
      placeholder="例如 65"
      error={validW ? "" : "请输入大于 0 的体重 (kg)"}
      onChange={(v) => setWeightRaw(String(v))}
    />
  </Grid>

  <Divider label="健康评估结果 / Health Metrics" />

  <Row gap={10} align="center" wrap={true}>
    <Text weight="semibold" text={"BMI 指数: " + (allValid ? bmi.toFixed(2) : "--")} />
    <Badge label={"体型评估: " + statusLabel} tone={statusTone} />
    <Badge label={"饮水目标: " + waterMl + " ml"} tone="info" />
  </Row>

  <Text text={"建议每日饮水量 (Daily Water Target): " + waterMl + " ml（约 " + waterLiters + " L，按 35 ml/kg 计算）"} />

  <Progress
    label="每日饮水目标量（相对 3500 ml 上限参考）"
    value={Math.min(3500, waterMl)}
    max={3500}
    tone="default"
  />

  {!allValid && (
    <Alert tone="error" title="身高或体重数值无效" text="请确保身高 (cm) 与体重 (kg) 均为大于 0 的有效正数。" />
  )}
</Stack>`,
  },

  {
    id: 'holdout-pos-t15-timezone-overlap',
    title: 'T15 Alt: Number-Input Cross-Timezone & Awake Overlap Planner',
    taskId: 'T15',
    layoutVariation:
      'Uses Input[type=number] (0-23) + shift Buttons for Beijing hour; displays Beijing/London/San Francisco HH:00 in stacked city Rows with awake Badges and overlap Alert; zero custom id props',
    source: `## 跨时区会议时间换算 / Cross-Timezone Planner

输入北京时间小时数（0-23），同步查看北京、伦敦与旧金山的当地时间及清醒重叠时段（07:00-23:00）。

:::js
const [bjRaw, setBjRaw] = useState("15");

const parsedHour = bjRaw.trim() === "" ? NaN : Number(bjRaw);
const isValid = Number.isFinite(parsedHour) && parsedHour >= 0 && parsedHour <= 23;
const bjHour = isValid ? Math.floor(parsedHour) : 0;
const lonHour = (bjHour - 8 + 24) % 24;
const sfHour = (bjHour - 16 + 24) % 24;

function formatClock(h) {
  return (h < 10 ? "0" + h : String(h)) + ":00";
}

function isAwake(h) {
  return h >= 7 && h <= 23;
}

const bjAwake = isAwake(bjHour);
const lonAwake = isAwake(lonHour);
const sfAwake = isAwake(sfHour);
const awakeCities = (bjAwake ? 1 : 0) + (lonAwake ? 1 : 0) + (sfAwake ? 1 : 0);
const allAwake = awakeCities === 3;

function shiftHour(delta) {
  const next = (bjHour + delta + 24) % 24;
  setBjRaw(String(next));
}
:::

<Stack variant="card" gap={12}>
  <Row gap={10} align="center" wrap={true}>
    <Input
      label="北京小时数 Beijing Hour (0-23)"
      type="number"
      min={0}
      max={23}
      step={1}
      value={bjRaw}
      placeholder="输入 0 到 23 的整数"
      error={isValid ? "" : "请输入 0 到 23 之间的小时数"}
      onChange={(v) => setBjRaw(String(v))}
    />
    <Row gap={6} wrap={true}>
      <Button size="sm" variant="secondary" onClick={() => shiftHour(-1)}>-1 小时</Button>
      <Button size="sm" variant="secondary" onClick={() => shiftHour(1)}>+1 小时</Button>
      <Button size="sm" variant="ghost" onClick={() => setBjRaw("15")}>15:00 重叠推荐</Button>
    </Row>
  </Row>

  <Divider label="三地实时对照 / World Clocks" />

  <Stack variant="subtle" gap={8}>
    <Row justify="between" align="center" wrap={true}>
      <Text weight="semibold" text={"北京 Beijing (UTC+8): " + formatClock(bjHour)} />
      <Badge label={bjAwake ? "清醒 · Awake" : "休息 · Sleeping"} tone={bjAwake ? "success" : "neutral"} />
    </Row>
    <Row justify="between" align="center" wrap={true}>
      <Text weight="semibold" text={"伦敦 London (UTC+0): " + formatClock(lonHour)} />
      <Badge label={lonAwake ? "清醒 · Awake" : "休息 · Sleeping"} tone={lonAwake ? "success" : "neutral"} />
    </Row>
    <Row justify="between" align="center" wrap={true}>
      <Text weight="semibold" text={"旧金山 San Francisco (UTC-8): " + formatClock(sfHour)} />
      <Badge label={sfAwake ? "清醒 · Awake" : "休息 · Sleeping"} tone={sfAwake ? "success" : "neutral"} />
    </Row>
  </Stack>

  <Row gap={8} align="center" wrap={true}>
    <Badge
      label={allAwake ? "三城清醒重叠 (3/3 Awake Overlap)" : "部分重叠 (" + awakeCities + "/3 清醒)"}
      tone={allAwake ? "success" : "warning"}
    />
  </Row>

  {!isValid ? (
    <Alert tone="error" title="小时输入超出范围" text="北京时间小时数必须在 0 至 23 之间，已暂按 00:00 展示。" />
  ) : allAwake ? (
    <Alert tone="success" title="适合三方跨时区会议" text={"当前北京 " + formatClock(bjHour) + " / 伦敦 " + formatClock(lonHour) + " / 旧金山 " + formatClock(sfHour) + " 三城均处于清醒窗口。"} />
  ) : (
    <Alert tone="info" title="存在休息时区" text={"当前仅有 " + awakeCities + " 座城市处于清醒时段，建议尝试北京 07:00、15:00 或 23:00。"} />
  )}
</Stack>`,
  },

  {
    id: 'holdout-pos-t16-wms-safety-stock',
    title: 'T16 Alt: WMS Safety Stock & ROP Calculator with Badge/Text Output & BarChart',
    taskId: 'T16',
    layoutVariation:
      'Uses Input[type=number] for daily demand & lead time + Select for service factor; displays SS and ROP in Badge + Text (no Metric) plus BarChart comparison; zero custom id props',
    source: `## WMS 安全库存与再订货点测算 / Safety Stock & ROP

基于公式 SS = ceil(Z × sqrt(L) × D × 0.2) 与 ROP = D × L + SS 实时计算补货阈值。

:::js
const [demandRaw, setDemandRaw] = useState("120");
const [leadRaw, setLeadRaw] = useState("5");
const [factorStr, setFactorStr] = useState("1.65");

const factorOptions = [
  { label: "90% 服务水平 (Z = 1.28)", value: "1.28" },
  { label: "95% 服务水平 (Z = 1.65)", value: "1.65" },
  { label: "99% 服务水平 (Z = 2.33)", value: "2.33" }
];

const parsedDemand = demandRaw.trim() === "" ? NaN : Number(demandRaw);
const parsedLead = leadRaw.trim() === "" ? NaN : Number(leadRaw);
const parsedFactor = Number(factorStr);

const validDemand = Number.isFinite(parsedDemand) && parsedDemand >= 0;
const validLead = Number.isFinite(parsedLead) && parsedLead >= 0;

const safeDemand = validDemand ? parsedDemand : 0;
const safeLead = validLead ? parsedLead : 0;
const safeFactor = Number.isFinite(parsedFactor) && parsedFactor > 0 ? parsedFactor : 1.65;

const leadDemand = Math.round(safeDemand * safeLead * 100) / 100;
const ss = Math.ceil(safeFactor * Math.sqrt(safeLead) * safeDemand * 0.2);
const rop = Math.round((safeDemand * safeLead + ss) * 100) / 100;

const chartMax = Math.max(10, Math.ceil(rop));
const stockChart = [
  { label: "前置期需求 (D×L)", value: Math.round(leadDemand) },
  { label: "安全库存 (SS)", value: ss },
  { label: "再订货点 (ROP)", value: Math.round(rop) }
];
:::

<Stack variant="card" gap={12}>
  <Grid columns={3} gap={10}>
    <Input
      label="日均需求量 Demand (件/天)"
      type="number"
      min={0}
      step={10}
      value={demandRaw}
      placeholder="例如 120"
      error={validDemand ? "" : "日均需求需大于等于 0"}
      onChange={(v) => setDemandRaw(String(v))}
    />
    <Input
      label="采购前置期 Lead Time (天)"
      type="number"
      min={0}
      step={1}
      value={leadRaw}
      placeholder="例如 5"
      error={validLead ? "" : "前置期天数需大于等于 0"}
      onChange={(v) => setLeadRaw(String(v))}
    />
    <Select
      label="服务水平系数 (Z Factor)"
      value={factorStr}
      options={factorOptions}
      onChange={(v) => setFactorStr(String(v))}
    />
  </Grid>

  <Divider label="库存策略输出 / Inventory Thresholds" />

  <Row gap={10} wrap={true}>
    <Badge label={"安全库存 SS: " + ss + " 件"} tone="info" />
    <Badge label={"再订货点 ROP: " + rop + " 件"} tone="success" />
    <Badge label={"前置期消耗: " + leadDemand + " 件"} tone="neutral" />
  </Row>

  <Text
    weight="semibold"
    text={"计算结果：安全库存 (SS) = " + ss + " 件，再订货点 (ROP) = " + rop + " 件（系数 Z = " + safeFactor + "）。"}
  />

  <BarChart title="补货阈值构成图" max={chartMax} unit="件" items={stockChart} />

  {(!validDemand || !validLead) && (
    <Alert tone="error" title="参数输入异常" text="日均需求量与采购前置期必须为非负数值，异常项已按 0 保护处理。" />
  )}
</Stack>`,
  },

  {
    id: 'holdout-pos-t18-select-sla-triage',
    title: 'T18 Alt: Select-Driven Incident SLA Triage Matrix (Additive Score)',
    taskId: 'T18',
    layoutVariation:
      'Uses Select (1..5) for Urgency and Impact instead of Slider; additive score (urgency*10 + impact*10); SLA tier P0/P1/P2/P3 in Badge + response time in Text + Progress + high-severity Alert; zero custom id props',
    source: `## 工单优先级与 SLA 分级评估 / Incident SLA Triage

通过下拉菜单分别选择紧急度与影响面（1-5 级），采用加性模型计算总分并匹配 P0-P3 响应时效。

:::js
const [urgencyStr, setUrgencyStr] = useState("3");
const [impactStr, setImpactStr] = useState("3");

const urgencyOptions = [
  { label: "1 - 极低 (Low)", value: "1" },
  { label: "2 - 较低 (Minor)", value: "2" },
  { label: "3 - 中等 (Moderate)", value: "3" },
  { label: "4 - 较高 (High)", value: "4" },
  { label: "5 - 极高 (Critical)", value: "5" }
];

const impactOptions = [
  { label: "1 - 单个用户 (Single User)", value: "1" },
  { label: "2 - 局部小组 (Small Team)", value: "2" },
  { label: "3 - 单个服务模块 (Service Module)", value: "3" },
  { label: "4 - 核心业务链路 (Core Flow)", value: "4" },
  { label: "5 - 全站范围中断 (Site-wide)", value: "5" }
];

const urgency = Number(urgencyStr) || 1;
const impact = Number(impactStr) || 1;
const score = urgency * 10 + impact * 10;

let slaTier = "P3";
let responseWindow = "24 小时内响应 (24h)";
let badgeTone = "neutral";
let routingHint = "排入常规迭代维护队列";

if (score >= 90) {
  slaTier = "P0";
  responseWindow = "15 分钟内响应 (15 min)";
  badgeTone = "danger";
  routingHint = "立即启动应急指挥并通知值班负责人";
} else if (score >= 70) {
  slaTier = "P1";
  responseWindow = "30 分钟内响应 (30 min)";
  badgeTone = "warning";
  routingHint = "优先派单至 On-Call 工程师跟进";
} else if (score >= 50) {
  slaTier = "P2";
  responseWindow = "4 小时内响应 (4h)";
  badgeTone = "info";
  routingHint = "分配至当日值班处理队列";
}
:::

<Stack variant="card" gap={12}>
  <Grid columns={2} gap={10}>
    <Select
      label="紧急程度 Urgency (1-5)"
      value={urgencyStr}
      options={urgencyOptions}
      onChange={(v) => setUrgencyStr(String(v))}
    />
    <Select
      label="业务影响面 Impact (1-5)"
      value={impactStr}
      options={impactOptions}
      onChange={(v) => setImpactStr(String(v))}
    />
  </Grid>

  <Divider label="SLA 判定结果 / Triage Verdict" />

  <Row gap={10} align="center" wrap={true}>
    <Badge label={"SLA 等级: " + slaTier} tone={badgeTone} />
    <Badge label={"综合分: " + score + " / 100"} tone="info" />
    <Text weight="semibold" text={"响应时效 (Response Time): " + responseWindow} />
  </Row>

  <Text size="sm" text={"计算公式：紧急度(" + urgency + ") × 10 + 影响面(" + impact + ") × 10 = " + score + " 分 · 处置建议：" + routingHint} />

  <Progress
    label="严重程度评分进度"
    value={score}
    max={100}
    tone={badgeTone === "neutral" ? "default" : badgeTone}
  />

  {(slaTier === "P0" || slaTier === "P1") && (
    <Alert
      tone={slaTier === "P0" ? "error" : "warning"}
      title={slaTier + " 高优先级工单预警"}
      text={"当前综合评分为 " + score + " 分，必须在 " + responseWindow + " 内介入处理。"}
    />
  )}
</Stack>`,
  },

  {
    id: 'holdout-pos-t20-button-group-quiz',
    title: 'T20 Alt A: 3-Question Data Structure Quiz Using Option Button Groups',
    taskId: 'T20',
    layoutVariation:
      '3 distinct question Stack blocks, each with 3 answer Buttons (NOT Select); independent q1/q2/q3 state for idempotent clicks & live recalculation; explicit wrong-question feedback Alert; zero custom id props',
    source: `## 数据结构基础随堂测验（按钮选项版）

点击每道题下方的选项按钮作答，支持随时改选，系统实时统计得分并标出具体错题。

:::js
const [q1, setQ1] = useState("");
const [q2, setQ2] = useState("");
const [q3, setQ3] = useState("");

const q1Correct = q1 === "lifo";
const q2Correct = q2 === "ologn";
const q3Correct = q3 === "fifo";

const answeredCount = (q1 ? 1 : 0) + (q2 ? 1 : 0) + (q3 ? 1 : 0);
const correctCount = (q1Correct ? 1 : 0) + (q2Correct ? 1 : 0) + (q3Correct ? 1 : 0);
const scorePercent = Math.round((correctCount / 3) * 100);

const wrongDetails = [];
if (q1 && !q1Correct) wrongDetails.push("第 1 题（栈的存取原则应为 后进先出 LIFO）");
if (q2 && !q2Correct) wrongDetails.push("第 2 题（有序数组二分查找时间复杂度应为 O(log n)）");
if (q3 && !q3Correct) wrongDetails.push("第 3 题（队列的存取原则应为 先进先出 FIFO）");
:::

<Stack variant="card" gap={12}>
  <Stack variant="subtle" gap={8}>
    <Row justify="between" align="center" wrap={true}>
      <Text weight="semibold" text="第 1 题：栈（Stack）的存取原则是？" />
      <Badge
        label={!q1 ? "未作答" : q1Correct ? "Q1 正确" : "Q1 答错"}
        tone={!q1 ? "neutral" : q1Correct ? "success" : "danger"}
      />
    </Row>
    <Row gap={8} wrap={true}>
      <Button variant={q1 === "lifo" ? "primary" : "secondary"} onClick={() => setQ1("lifo")}>后进先出 (LIFO)</Button>
      <Button variant={q1 === "fifo" ? "primary" : "secondary"} onClick={() => setQ1("fifo")}>先进先出 (FIFO)</Button>
      <Button variant={q1 === "random" ? "primary" : "secondary"} onClick={() => setQ1("random")}>随机存取</Button>
    </Row>
  </Stack>

  <Stack variant="subtle" gap={8}>
    <Row justify="between" align="center" wrap={true}>
      <Text weight="semibold" text="第 2 题：有序数组二分查找的时间复杂度是？" />
      <Badge
        label={!q2 ? "未作答" : q2Correct ? "Q2 正确" : "Q2 答错"}
        tone={!q2 ? "neutral" : q2Correct ? "success" : "danger"}
      />
    </Row>
    <Row gap={8} wrap={true}>
      <Button variant={q2 === "on" ? "primary" : "secondary"} onClick={() => setQ2("on")}>O(n)</Button>
      <Button variant={q2 === "ologn" ? "primary" : "secondary"} onClick={() => setQ2("ologn")}>O(log n)</Button>
      <Button variant={q2 === "on2" ? "primary" : "secondary"} onClick={() => setQ2("on2")}>O(n^2)</Button>
    </Row>
  </Stack>

  <Stack variant="subtle" gap={8}>
    <Row justify="between" align="center" wrap={true}>
      <Text weight="semibold" text="第 3 题：队列（Queue）的存取原则是？" />
      <Badge
        label={!q3 ? "未作答" : q3Correct ? "Q3 正确" : "Q3 答错"}
        tone={!q3 ? "neutral" : q3Correct ? "success" : "danger"}
      />
    </Row>
    <Row gap={8} wrap={true}>
      <Button variant={q3 === "lifo" ? "primary" : "secondary"} onClick={() => setQ3("lifo")}>后进先出 (LIFO)</Button>
      <Button variant={q3 === "fifo" ? "primary" : "secondary"} onClick={() => setQ3("fifo")}>先进先出 (FIFO)</Button>
      <Button variant={q3 === "priority" ? "primary" : "secondary"} onClick={() => setQ3("priority")}>优先级优先</Button>
    </Row>
  </Stack>

  <Divider label="成绩统计 / Scoreboard" />

  <Row justify="between" align="center" wrap={true} gap={8}>
    <Row gap={8} wrap={true}>
      <Badge label={"答对: " + correctCount + " / 3"} tone={correctCount === 3 ? "success" : "info"} />
      <Badge label={"得分: " + scorePercent + " 分"} tone={scorePercent === 100 ? "success" : wrongDetails.length > 0 ? "warning" : "neutral"} />
    </Row>
    <Button
      size="sm"
      variant="ghost"
      disabled={answeredCount === 0}
      onClick={() => { setQ1(""); setQ2(""); setQ3(""); }}
    >重置答案 / Reset</Button>
  </Row>

  <Text text={"已完成 " + answeredCount + " / 3 题，当前答对 " + correctCount + " 题，百分制成绩 " + scorePercent + " 分。"} />
  <Progress label="答题正确进度" value={correctCount} max={3} tone={correctCount === 3 ? "success" : "default"} />

  {wrongDetails.length > 0 && (
    <Alert
      tone="error"
      title={"错题反馈（共 " + wrongDetails.length + " 题有误）"}
      text={"回答错误的题目：" + wrongDetails.join("；") + "。"}
    />
  )}

  {answeredCount === 3 && correctCount === 3 && (
    <Alert
      tone="success"
      title="全部答对 / Perfect Score!"
      text="恭喜！3 道数据结构选择题全部正确，得分 3/3（100 分）。"
    />
  )}
</Stack>`,
  },

  {
    id: 'holdout-pos-t20-select-bilingual-quiz',
    title: 'T20 Alt B: Bilingual Select-Based Data Structure Quiz with Metric Cards',
    taskId: 'T20',
    layoutVariation:
      'Uses 3 Select controls with English/bilingual prompts and options, Metric cards for score (0..3 and 0..100), explicit per-question wrong feedback Alert, zero custom id props',
    source: `## Data Structures Quick Quiz / 数据结构双语测验

Select an answer for each question below. Score and wrong-question diagnostics update immediately.

:::js
const [q1, setQ1] = useState("");
const [q2, setQ2] = useState("");
const [q3, setQ3] = useState("");

const q1Opts = [
  { label: "后进先出 (LIFO / Last-In First-Out)", value: "lifo" },
  { label: "先进先出 (FIFO / First-In First-Out)", value: "fifo" },
  { label: "随机存取 (Random Access)", value: "random" }
];

const q2Opts = [
  { label: "O(n)", value: "on" },
  { label: "O(log n)", value: "ologn" },
  { label: "O(n^2)", value: "on2" }
];

const q3Opts = [
  { label: "后进先出 (LIFO / Last-In First-Out)", value: "lifo" },
  { label: "先进先出 (FIFO / First-In First-Out)", value: "fifo" },
  { label: "优先级优先 (Priority Only)", value: "priority" }
];

const ok1 = q1 === "lifo";
const ok2 = q2 === "ologn";
const ok3 = q3 === "fifo";

const answered = (q1 ? 1 : 0) + (q2 ? 1 : 0) + (q3 ? 1 : 0);
const correct = (ok1 ? 1 : 0) + (ok2 ? 1 : 0) + (ok3 ? 1 : 0);
const score100 = Math.round((correct / 3) * 100);

const wrongItems = [];
if (q1 && !ok1) wrongItems.push("Q1 / 第1题 (Stack -> LIFO)");
if (q2 && !ok2) wrongItems.push("Q2 / 第2题 (Binary Search -> O(log n))");
if (q3 && !ok3) wrongItems.push("Q3 / 第3题 (Queue -> FIFO)");
:::

<Stack variant="card" gap={12}>
  <Select
    label="Q1: Stack access principle / 栈（Stack）的存取原则"
    placeholder="-- Choose an option / 请选择 --"
    value={q1}
    options={q1Opts}
    onChange={(v) => setQ1(String(v))}
  />
  <Select
    label="Q2: Binary search on sorted array / 有序数组二分查找时间复杂度"
    placeholder="-- Choose an option / 请选择 --"
    value={q2}
    options={q2Opts}
    onChange={(v) => setQ2(String(v))}
  />
  <Select
    label="Q3: Queue access principle / 队列（Queue）的存取原则"
    placeholder="-- Choose an option / 请选择 --"
    value={q3}
    options={q3Opts}
    onChange={(v) => setQ3(String(v))}
  />

  <Grid columns={2} gap={10}>
    <Metric label="Correct Answers / 答对题数" value={correct + " / 3"} hint={"Answered: " + answered + " / 3"} />
    <Metric label="Score / 百分制得分" value={score100 + " / 100"} hint={correct === 3 ? "Perfect!" : "Keep going"} />
  </Grid>

  <Row gap={8} wrap={true}>
    <Button
      size="sm"
      variant="ghost"
      disabled={answered === 0}
      onClick={() => { setQ1(""); setQ2(""); setQ3(""); }}
    >Reset Quiz / 重置</Button>
  </Row>

  {wrongItems.length > 0 && (
    <Alert
      tone="warning"
      title="Wrong Question Review / 错题提示"
      text={"Incorrect: " + wrongItems.join("; ") + "."}
    />
  )}

  {answered === 3 && correct === 3 && (
    <Alert
      tone="success"
      title="All Correct / 满分通关"
      text="All 3 questions answered accurately (3/3, 100 points)."
    />
  )}
</Stack>`,
  },
];
