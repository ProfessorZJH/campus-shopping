export interface UnseenScenarioDefinition {
  id: string;
  title: string;
  description: string;
  source: string;
}

/**
 * Unseen Scenario 8A: Weighted Course GPA & Scholarship Eligibility Simulator
 * Completely domain-independent from scenarios 1-7 (higher-education academic simulator).
 */
export const UNSEEN_SCENARIO_8_GPA: UnseenScenarioDefinition = {
  id: 'unseen-gpa-simulator',
  title: 'Weighted Course GPA & Scholarship Eligibility Simulator',
  description:
    'Interactive 4.0-scale weighted GPA calculator with course score sliders, credit inclusion toggles, retake simulation, pass/fail credit tracking, scholarship eligibility evaluation, and BarChart visualization.',
  source: `## 加权课程绩点与奖学金资格模拟器

调整各门课程成绩、学分计入状态或开启重修模拟，实时计算 4.0 制加权 GPA、及格/挂科学分与奖学金达标情况。

:::js
const [mathScore, setMathScore] = useState(88);
const [algoScore, setAlgoScore] = useState(82);
const [osScore, setOsScore] = useState(74);
const [ethicsScore, setEthicsScore] = useState(91);

const [includeMath, setIncludeMath] = useState(true);
const [includeAlgo, setIncludeAlgo] = useState(true);
const [includeOs, setIncludeOs] = useState(true);
const [includeEthics, setIncludeEthics] = useState(true);

const [retakeEnabled, setRetakeEnabled] = useState(false);
const [retakeCourse, setRetakeCourse] = useState('os');
const [retakeScore, setRetakeScore] = useState(88);

const [scholarshipTier, setScholarshipTier] = useState('first');

function round2(n) {
  return Math.round((n + 1e-9) * 100) / 100;
}

function round1(n) {
  return Math.round((n + 1e-9) * 10) / 10;
}

function scoreToGpa(score) {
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

const rawCourses = [
  { key: 'math', name: '高等数学', credits: 4, score: mathScore, included: includeMath },
  { key: 'algo', name: '数据结构', credits: 3, score: algoScore, included: includeAlgo },
  { key: 'os', name: '操作系统', credits: 3, score: osScore, included: includeOs },
  { key: 'ethics', name: '学术写作', credits: 2, score: ethicsScore, included: includeEthics },
];

const courses = rawCourses.map((c) => {
  const effectiveScore =
    retakeEnabled && retakeCourse === c.key ? Math.max(c.score, retakeScore) : c.score;
  const gpa = scoreToGpa(effectiveScore);
  const passed = effectiveScore >= 60;
  return {
    key: c.key,
    name: c.name,
    credits: c.credits,
    score: c.score,
    effectiveScore,
    gpa,
    passed,
    included: c.included,
  };
});

const activeCourses = courses.filter((c) => c.included);

let attemptedCredits = 0;
let passedCredits = 0;
let failedCredits = 0;
let failedCount = 0;
let weightedPoints = 0;
let weightedScoreSum = 0;

for (let i = 0; i < activeCourses.length; i++) {
  const c = activeCourses[i];
  attemptedCredits += c.credits;
  weightedPoints += c.credits * c.gpa;
  weightedScoreSum += c.credits * c.effectiveScore;
  if (c.passed) {
    passedCredits += c.credits;
  } else {
    failedCredits += c.credits;
    failedCount += 1;
  }
}

const hasActive = attemptedCredits > 0;
const weightedGpa = hasActive ? round2(weightedPoints / attemptedCredits) : 0;
const weightedAvgScore = hasActive ? round1(weightedScoreSum / attemptedCredits) : 0;
const passRatePct = hasActive ? Math.round((passedCredits / attemptedCredits) * 100) : 0;

const tierRules = {
  national: { label: '国家奖学金', minGpa: 3.7, minCredits: 10 },
  first: { label: '一等奖学金', minGpa: 3.4, minCredits: 8 },
  second: { label: '二等奖学金', minGpa: 3.0, minCredits: 6 },
};

const currentTier = tierRules[scholarshipTier] || tierRules.first;
const meetsGpa = weightedGpa >= currentTier.minGpa;
const meetsCredits = passedCredits >= currentTier.minCredits;
const noFails = failedCount === 0;
const eligible = hasActive && meetsGpa && meetsCredits && noFails;

const gpaGap = round2(Math.max(0, currentTier.minGpa - weightedGpa));

let eligibilityReason = '';
if (!hasActive) {
  eligibilityReason = '请至少勾选一门课程以参与绩点与奖学金评估。';
} else if (!noFails) {
  eligibilityReason =
    '存在 ' +
    failedCount +
    ' 门不及格课程（挂科 ' +
    failedCredits +
    ' 学分），一票否决暂不具备' +
    currentTier.label +
    '参评资格。';
} else if (!meetsCredits) {
  eligibilityReason =
    '已获有效学分 ' +
    passedCredits +
    ' 学分，低于' +
    currentTier.label +
    '最低要求（' +
    currentTier.minCredits +
    ' 学分）。';
} else if (!meetsGpa) {
  eligibilityReason =
    '当前加权 GPA ' +
    weightedGpa.toFixed(2) +
    '，距离' +
    currentTier.label +
    '门槛（' +
    currentTier.minGpa.toFixed(2) +
    '）还差 ' +
    gpaGap.toFixed(2) +
    '。';
} else {
  eligibilityReason =
    '恭喜！加权 GPA ' +
    weightedGpa.toFixed(2) +
    ' 且有效学分 ' +
    passedCredits +
    ' 分零挂科，符合' +
    currentTier.label +
    '申请条件。';
}

const chartItems = activeCourses.map((c) => ({
  label: c.name,
  value: c.gpa,
}));

const progressTone =
  !hasActive || failedCount > 0 ? 'danger' : eligible ? 'success' : 'warning';

function handleReset() {
  setMathScore(88);
  setAlgoScore(82);
  setOsScore(74);
  setEthicsScore(91);
  setIncludeMath(true);
  setIncludeAlgo(true);
  setIncludeOs(true);
  setIncludeEthics(true);
  setRetakeEnabled(false);
  setRetakeCourse('os');
  setRetakeScore(88);
  setScholarshipTier('first');
}
:::

<Stack id="gpa-root" gap="md" padding="md" variant="card" title="学业绩点与奖学金模拟器">
  <Row id="gpa-header-row" justify="between" align="center" wrap={true}>
    <Heading id="gpa-heading" text="4.0 制加权 GPA 实时评估" level={3} />
    <Badge
      id="gpa-eligibility-badge"
      label={eligible ? currentTier.label + ' · 达标' : currentTier.label + ' · 未达标'}
      tone={eligible ? 'success' : failedCount > 0 ? 'danger' : 'warning'}
    />
  </Row>

  <Grid id="gpa-metrics-grid" columns={4} gap="sm">
    <Metric
      id="metric-gpa"
      label="加权 GPA"
      value={weightedGpa.toFixed(2)}
      hint={'加权均分 ' + weightedAvgScore.toFixed(1)}
      trend={eligible ? 'up' : failedCount > 0 ? 'down' : 'neutral'}
    />
    <Metric
      id="metric-passed-credits"
      label="有效学分"
      value={String(passedCredits)}
      hint={'修读总学分 ' + attemptedCredits}
    />
    <Metric
      id="metric-failed-credits"
      label="挂科学分"
      value={String(failedCredits)}
      hint={'挂科门数 ' + failedCount}
      trend={failedCount > 0 ? 'down' : 'neutral'}
    />
    <Metric
      id="metric-pass-rate"
      label="学分通过率"
      value={passRatePct + '%'}
      hint={'目标门槛 ' + currentTier.minGpa.toFixed(2)}
    />
  </Grid>

  <Progress
    id="gpa-progress"
    label="加权 GPA 进度 (4.00 满绩)"
    value={weightedGpa}
    max={4}
    tone={progressTone}
    showPercent={true}
  />

  <Alert
    id="gpa-eligibility-alert"
    title={eligible ? '符合奖学金参评条件' : '暂未达到奖学金条件'}
    text={eligibilityReason}
    tone={eligible ? 'success' : failedCount > 0 || !hasActive ? 'error' : 'warning'}
  />

  <Divider id="gpa-div-courses" label="课程成绩与学分计入" />

  <Grid id="gpa-course-controls" columns={2} gap="sm">
    <Stack id="card-course-math" gap="xs" padding="sm" variant="subtle">
      <Checkbox
        id="chk-math"
        label="计入：高等数学 (4 学分)"
        checked={includeMath}
        onChange={(v) => setIncludeMath(v)}
      />
      <Slider
        id="slider-math"
        label="高等数学成绩"
        min={0}
        max={100}
        step={1}
        value={mathScore}
        unit="分"
        disabled={!includeMath}
        showValue={true}
        onChange={(v) => setMathScore(v)}
      />
    </Stack>

    <Stack id="card-course-algo" gap="xs" padding="sm" variant="subtle">
      <Checkbox
        id="chk-algo"
        label="计入：数据结构 (3 学分)"
        checked={includeAlgo}
        onChange={(v) => setIncludeAlgo(v)}
      />
      <Slider
        id="slider-algo"
        label="数据结构成绩"
        min={0}
        max={100}
        step={1}
        value={algoScore}
        unit="分"
        disabled={!includeAlgo}
        showValue={true}
        onChange={(v) => setAlgoScore(v)}
      />
    </Stack>

    <Stack id="card-course-os" gap="xs" padding="sm" variant="subtle">
      <Checkbox
        id="chk-os"
        label="计入：操作系统 (3 学分)"
        checked={includeOs}
        onChange={(v) => setIncludeOs(v)}
      />
      <Slider
        id="slider-os"
        label="操作系统成绩"
        min={0}
        max={100}
        step={1}
        value={osScore}
        unit="分"
        disabled={!includeOs}
        showValue={true}
        onChange={(v) => setOsScore(v)}
      />
    </Stack>

    <Stack id="card-course-ethics" gap="xs" padding="sm" variant="subtle">
      <Checkbox
        id="chk-ethics"
        label="计入：学术写作 (2 学分)"
        checked={includeEthics}
        onChange={(v) => setIncludeEthics(v)}
      />
      <Slider
        id="slider-ethics"
        label="学术写作成绩"
        min={0}
        max={100}
        step={1}
        value={ethicsScore}
        unit="分"
        disabled={!includeEthics}
        showValue={true}
        onChange={(v) => setEthicsScore(v)}
      />
    </Stack>
  </Grid>

  <Divider id="gpa-div-sim" label="重修模拟与奖学金档位" />

  <Grid id="gpa-sim-grid" columns={2} gap="sm">
    <Stack id="card-retake" gap="xs" padding="sm" variant="subtle">
      <Checkbox
        id="chk-retake"
        label="开启单科重修模拟 (取最高分)"
        checked={retakeEnabled}
        description="用重修成绩覆盖低于重修目标的原成绩"
        onChange={(v) => setRetakeEnabled(v)}
      />
      <Select
        id="select-retake-course"
        label="重修目标课程"
        value={retakeCourse}
        disabled={!retakeEnabled}
        options={[
          { label: '高等数学 (4 学分)', value: 'math' },
          { label: '数据结构 (3 学分)', value: 'algo' },
          { label: '操作系统 (3 学分)', value: 'os' },
          { label: '学术写作 (2 学分)', value: 'ethics' },
        ]}
        onChange={(v) => setRetakeCourse(v)}
      />
      <Slider
        id="slider-retake-score"
        label="重修目标分数"
        min={0}
        max={100}
        step={1}
        value={retakeScore}
        unit="分"
        disabled={!retakeEnabled}
        showValue={true}
        onChange={(v) => setRetakeScore(v)}
      />
    </Stack>

    <Stack id="card-tier" gap="xs" padding="sm" variant="subtle">
      <Select
        id="select-tier"
        label="奖学金评估档位"
        value={scholarshipTier}
        options={[
          { label: '国家奖学金 (GPA≥3.70, ≥10学分)', value: 'national' },
          { label: '一等奖学金 (GPA≥3.40, ≥8学分)', value: 'first' },
          { label: '二等奖学金 (GPA≥3.00, ≥6学分)', value: 'second' },
        ]}
        onChange={(v) => setScholarshipTier(v)}
      />
      <Text
        id="gpa-tier-summary"
        text={
          '当前标准：GPA ≥ ' +
          currentTier.minGpa.toFixed(2) +
          '，有效学分 ≥ ' +
          currentTier.minCredits +
          '，且零挂科'
        }
        tone="muted"
        size="sm"
      />
      <Row id="gpa-actions-row" justify="end">
        <Button id="btn-reset-gpa" label="重置所有成绩" variant="secondary" onClick={handleReset} />
      </Row>
    </Stack>
  </Grid>

  {hasActive ? (
    <BarChart
      id="gpa-bar-chart"
      title="计入课程绩点对比 (4.0 制)"
      items={chartItems}
      unit="GPA"
      max={4}
    />
  ) : (
    <Alert
      id="gpa-empty-alert"
      title="未选择课程"
      text="当前没有计入任何课程，图表已暂停显示。"
      tone="info"
    />
  )}
</Stack>
`,
};

/**
 * Unseen Scenario 8B: Equal-Principal-and-Interest Monthly Installment Calculator
 * Handles standard amortization, zero-interest edge case (rate === 0), single-month boundary,
 * optional upfront service fee, and invalid principal validation.
 */
export const UNSEEN_SCENARIO_8_LOAN: UnseenScenarioDefinition = {
  id: 'unseen-loan-installment',
  title: 'Equal-Principal-and-Interest Monthly Installment Calculator',
  description:
    'Financial amortization calculator computing exact monthly payment, total repayment, total interest, first-month principal/interest split, zero-interest edge case, and repayment breakdown chart.',
  source: `## 等额本息月供分期计算器

输入本金、年化利率与分期月数，实时计算等额本息月供、累计利息、首期本息拆分，并支持 0% 零息免息方案。

:::js
const [principalStr, setPrincipalStr] = useState('120000');
const [annualRate, setAnnualRate] = useState(4.8);
const [months, setMonths] = useState(36);
const [includeFee, setIncludeFee] = useState(false);

function round2(n) {
  return Math.round((n + 1e-9) * 100) / 100;
}

function fmtMoney(n) {
  return '¥' + round2(n).toFixed(2);
}

const parsedPrincipal = Number(principalStr);
const isValidPrincipal =
  principalStr.trim() !== '' && Number.isFinite(parsedPrincipal) && parsedPrincipal > 0;
const principalError = isValidPrincipal ? '' : '请输入大于 0 的有效本金金额';

const P = isValidPrincipal ? parsedPrincipal : 0;
const R = Math.max(0, Number(annualRate) || 0);
const N = Math.max(1, Math.round(Number(months) || 1));

let monthlyPayment = 0;
let totalPayment = 0;
let totalInterest = 0;
let firstMonthInterest = 0;
let firstMonthPrincipal = 0;

if (isValidPrincipal) {
  if (R === 0) {
    monthlyPayment = P / N;
    totalPayment = P;
    totalInterest = 0;
    firstMonthInterest = 0;
    firstMonthPrincipal = monthlyPayment;
  } else {
    const monthlyRate = R / 100 / 12;
    const factor = Math.pow(1 + monthlyRate, N);
    monthlyPayment = (P * monthlyRate * factor) / (factor - 1);
    totalPayment = monthlyPayment * N;
    totalInterest = totalPayment - P;
    firstMonthInterest = P * monthlyRate;
    firstMonthPrincipal = monthlyPayment - firstMonthInterest;
  }
}

const serviceFee = isValidPrincipal && includeFee ? P * 0.01 : 0;
const totalCost = totalPayment + serviceFee;
const principalSharePct =
  totalCost > 0 ? Math.min(100, Math.round((P / totalCost) * 100)) : 0;

const isZeroRate = isValidPrincipal && R === 0;

const breakdownItems = includeFee
  ? [
      { label: '贷款本金', value: round2(P) },
      { label: '累计利息', value: round2(totalInterest) },
      { label: '一次性手续费', value: round2(serviceFee) },
    ]
  : [
      { label: '贷款本金', value: round2(P) },
      { label: '累计利息', value: round2(totalInterest) },
    ];

function applyZeroRate() {
  setAnnualRate(0);
}

function resetLoan() {
  setPrincipalStr('120000');
  setAnnualRate(4.8);
  setMonths(36);
  setIncludeFee(false);
}
:::

<Stack id="loan-root" gap="md" padding="md" variant="card" title="等额本息分期测算">
  <Row id="loan-header-row" justify="between" align="center" wrap={true}>
    <Heading id="loan-heading" text="等额本息还款计划" level={3} />
    <Badge
      id="loan-rate-badge"
      label={!isValidPrincipal ? '输入有误' : isZeroRate ? '零息免息方案' : '年化 ' + R.toFixed(2) + '%'}
      tone={!isValidPrincipal ? 'danger' : isZeroRate ? 'success' : 'neutral'}
    />
  </Row>

  <Grid id="loan-inputs-grid" columns={2} gap="sm">
    <Input
      id="input-principal"
      label="贷款本金 (元)"
      type="number"
      value={principalStr}
      placeholder="请输入贷款本金"
      error={principalError}
      onChange={(v) => setPrincipalStr(v)}
    />
    <Checkbox
      id="chk-include-fee"
      label="计入 1% 一次性手续费"
      checked={includeFee}
      description="将一次性平台服务费计入总还款成本"
      onChange={(v) => setIncludeFee(v)}
    />
  </Grid>

  <Slider
    id="slider-rate"
    label="年化利率 (%)"
    min={0}
    max={18}
    step={0.25}
    value={annualRate}
    unit="%"
    showValue={true}
    onChange={(v) => setAnnualRate(v)}
  />

  <Slider
    id="slider-months"
    label="分期期数 (月)"
    min={1}
    max={360}
    step={1}
    value={months}
    unit="期"
    showValue={true}
    onChange={(v) => setMonths(v)}
  />

  <Row id="loan-actions-row" gap="sm" justify="end" wrap={true}>
    <Button id="btn-zero-rate" label="切换零息 (0%)" variant="secondary" onClick={applyZeroRate} />
    <Button id="btn-reset-loan" label="重置参数" variant="ghost" onClick={resetLoan} />
  </Row>

  {!isValidPrincipal ? (
    <Alert
      id="loan-error-alert"
      title="本金输入无效"
      text="请输入大于 0 的数字本金后查看月供与利息测算。"
      tone="error"
    />
  ) : null}

  {isZeroRate ? (
    <Alert
      id="loan-zero-rate-alert"
      title="零息免息模式已生效"
      text={'年化利率为 0%，总利息为 ¥0.00，每期仅需均摊本金 ' + fmtMoney(monthlyPayment) + '。'}
      tone="success"
    />
  ) : null}

  <Divider id="loan-div-results" label="核心测算结果" />

  <Grid id="loan-metrics-grid" columns={4} gap="sm">
    <Metric
      id="metric-monthly"
      label="每月月供"
      value={fmtMoney(monthlyPayment)}
      hint={'共 ' + N + ' 期'}
    />
    <Metric
      id="metric-total-interest"
      label="累计利息"
      value={fmtMoney(totalInterest)}
      hint={isZeroRate ? '免息' : '等额本息总利息'}
      trend={totalInterest === 0 ? 'up' : 'neutral'}
    />
    <Metric
      id="metric-total-payment"
      label="本息合计"
      value={fmtMoney(totalPayment)}
      hint={includeFee ? '含手续费总成本 ' + fmtMoney(totalCost) : '无额外手续费'}
    />
    <Metric
      id="metric-first-split"
      label="首期利息"
      value={fmtMoney(firstMonthInterest)}
      hint={'首期本金 ' + fmtMoney(firstMonthPrincipal)}
    />
  </Grid>

  <Progress
    id="loan-principal-progress"
    label="本金占总成本比例"
    value={principalSharePct}
    max={100}
    tone={isZeroRate ? 'success' : 'default'}
    showPercent={true}
  />

  <BarChart
    id="loan-breakdown-chart"
    title="还款金额构成 (元)"
    items={breakdownItems}
    unit="元"
  />
</Stack>
`,
};

export const UNSEEN_SCENARIOS: readonly UnseenScenarioDefinition[] = [
  UNSEEN_SCENARIO_8_GPA,
  UNSEEN_SCENARIO_8_LOAN,
];
