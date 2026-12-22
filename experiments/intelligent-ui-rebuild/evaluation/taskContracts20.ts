import type { AllowedComponentName, SafePropValue, VNode } from '../shared/protocol.ts';
import type {
  DispatchOutcome,
  EvalSandboxHarness,
  FailureCategory,
  TaskContract,
  TaskExecutionResult,
} from './types.ts';

// ---------------------------------------------------------------------------
// Semantic VNode Discovery & Numeric Extraction Helpers (No Brittle IDs)
// ---------------------------------------------------------------------------

export function walkVNodes(root: VNode): VNode[] {
  const out: VNode[] = [];
  const visit = (node: VNode) => {
    out.push(node);
    if (Array.isArray(node.children)) {
      for (const child of node.children) visit(child);
    }
  };
  visit(root);
  return out;
}

export function findByComponents(
  root: VNode,
  components: AllowedComponentName | AllowedComponentName[],
): VNode[] {
  const allowed = Array.isArray(components) ? new Set(components) : new Set([components]);
  return walkVNodes(root).filter((n) => allowed.has(n.component));
}

function propStr(node: VNode, key: string): string {
  const v = node.props[key];
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return '';
}

export function nodeIdentityText(node: VNode): string {
  return [
    propStr(node, 'label'),
    propStr(node, 'text'),
    propStr(node, 'title'),
    propStr(node, 'placeholder'),
    propStr(node, 'description'),
    propStr(node, 'hint'),
    propStr(node, 'id'),
    node.id,
  ]
    .filter(Boolean)
    .join(' ')
    .trim();
}

export function nodeDisplayText(node: VNode): string {
  const parts: string[] = [
    propStr(node, 'label'),
    propStr(node, 'text'),
    propStr(node, 'title'),
    propStr(node, 'hint'),
    propStr(node, 'delta'),
    propStr(node, 'error'),
  ];
  const val = node.props.value;
  if (typeof val === 'string' || typeof val === 'number') {
    parts.push(String(val));
  }
  if (node.component === 'BarChart' && Array.isArray(node.props.items)) {
    for (const item of node.props.items) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const rec = item as Record<string, SafePropValue>;
        if (rec.label !== undefined) parts.push(String(rec.label));
        if (rec.value !== undefined) parts.push(String(rec.value));
      }
    }
  }
  return parts.filter(Boolean).join(' ').trim();
}

export function extractFullVisibleText(root: VNode): string {
  return walkVNodes(root)
    .map((n) => nodeDisplayText(n))
    .filter(Boolean)
    .join('\n');
}

export function extractNumbersFromString(str: string): number[] {
  // Remove currency commas inside digits like 12,345.67 -> 12345.67
  const normalized = str.replace(/(\d),(?=\d{3}\b)/g, '$1');
  const matches = normalized.match(/-?\d+(?:\.\d+)?/g);
  if (!matches) return [];
  const nums: number[] = [];
  for (const m of matches) {
    const n = Number(m);
    if (Number.isFinite(n)) nums.push(n);
  }
  return nums;
}

export function extractDisplayNumbers(root: VNode): number[] {
  const displayComponents = new Set<AllowedComponentName>([
    'Metric',
    'Text',
    'Badge',
    'Progress',
    'BarChart',
    'Alert',
    'Heading',
  ]);
  const nums: number[] = [];
  for (const node of walkVNodes(root)) {
    if (!displayComponents.has(node.component)) continue;
    nums.push(...extractNumbersFromString(nodeDisplayText(node)));
  }
  return nums;
}

export function hasNumberCloseTo(root: VNode, expected: number, tolerance = 0.08): boolean {
  const nums = extractDisplayNumbers(root);
  return nums.some((n) => Math.abs(n - expected) <= tolerance);
}

export function hasAnyBadNumericToken(root: VNode): boolean {
  const text = extractFullVisibleText(root);
  return /\bNaN\b|\bInfinity\b|-Infinity/i.test(text);
}

export function isControlDisabled(node: VNode): boolean {
  return node.props.disabled === true;
}

export function hasInteractiveEvents(node: VNode): boolean {
  return Boolean(node.events && Object.keys(node.events).length > 0);
}

export function countInteractiveControls(root: VNode): number {
  return findByComponents(root, ['Button', 'Slider', 'Input', 'Select', 'Checkbox']).length;
}

export function countWiredInteractiveControls(root: VNode): number {
  return findByComponents(root, ['Button', 'Slider', 'Input', 'Select', 'Checkbox']).filter(
    hasInteractiveEvents,
  ).length;
}

export function findMatchingControl(
  root: VNode,
  components: AllowedComponentName | AllowedComponentName[],
  includePatterns: RegExp[],
  excludePatterns: RegExp[] = [],
): VNode | undefined {
  const candidates = findByComponents(root, components);
  let best: { node: VNode; score: number } | null = null;

  for (const node of candidates) {
    const primary = [
      propStr(node, 'label'),
      propStr(node, 'text'),
      propStr(node, 'placeholder'),
    ]
      .filter(Boolean)
      .join(' ');
    const secondary = [propStr(node, 'id'), node.id, propStr(node, 'hint')]
      .filter(Boolean)
      .join(' ');
    const combined = `${primary} ${secondary}`.trim();

    if (excludePatterns.some((re) => re.test(primary) || re.test(combined))) {
      continue;
    }

    let score = 0;
    for (const re of includePatterns) {
      if (re.test(primary)) score += 10;
      else if (re.test(secondary)) score += 4;
    }
    if (score > 0) {
      if (hasInteractiveEvents(node)) score += 2;
      if (!best || score > best.score) {
        best = { node, score };
      }
    }
  }
  return best?.node;
}

export function findMetricOrTextNumber(
  root: VNode,
  labelPatterns: RegExp[],
  excludePatterns: RegExp[] = [],
): number | null {
  const nodes = findByComponents(root, ['Metric', 'Text', 'Badge', 'Progress']);
  // First pass: Metric nodes (highest precision: value prop carries the computed number)
  for (const node of nodes) {
    if (node.component !== 'Metric') continue;
    const label = `${propStr(node, 'label')} ${propStr(node, 'id')} ${node.id}`;
    if (excludePatterns.some((re) => re.test(label))) continue;
    if (labelPatterns.some((re) => re.test(label))) {
      const valNums = extractNumbersFromString(propStr(node, 'value'));
      if (valNums.length > 0) return valNums[0];
    }
  }
  // Second pass: Text/Badge/Progress nodes
  for (const node of nodes) {
    if (node.component === 'Metric') continue;
    const full = nodeDisplayText(node);
    const idText = `${propStr(node, 'label')} ${propStr(node, 'text')} ${propStr(node, 'id')}`;
    if (excludePatterns.some((re) => re.test(idText))) continue;
    if (labelPatterns.some((re) => re.test(idText))) {
      const nums = extractNumbersFromString(full);
      if (nums.length > 0) return nums[nums.length - 1];
    }
  }
  return null;
}

export function getNumericControlValue(node: VNode): number | null {
  const raw = node.props.value;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') {
    const n = Number(raw.trim());
    if (Number.isFinite(n)) return n;
  }
  return null;
}

export function setNumericControl(
  harness: EvalSandboxHarness,
  node: VNode,
  value: number,
): DispatchOutcome {
  if (node.component === 'Input') {
    return harness.change(node, String(value));
  }
  return harness.change(node, value);
}

export function extractSelectOptionValues(node: VNode): string[] {
  const opts = node.props.options;
  if (!Array.isArray(opts)) return [];
  const vals: string[] = [];
  for (const item of opts) {
    if (typeof item === 'string' || typeof item === 'number') {
      vals.push(String(item));
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const rec = item as Record<string, SafePropValue>;
      if (rec.value !== undefined && rec.value !== null) {
        vals.push(String(rec.value));
      } else if (rec.label !== undefined && rec.label !== null) {
        vals.push(String(rec.label));
      }
    }
  }
  return vals;
}

function looksUnrelatedToTask(root: VNode, expectedDomainHints: RegExp[]): boolean {
  const interactive = countWiredInteractiveControls(root);
  if (interactive === 0) return false;
  const fullText = extractFullVisibleText(root);
  const matchesExpected = expectedDomainHints.some((re) => re.test(fullText));
  if (matchesExpected) return false;

  const knownOtherDomainHints = [
    /摄氏|华氏|开尔文|celsius|fahrenheit|kelvin|°C|°F/i,
    /番茄|pomodoro|专注时长/i,
    /等额本息|月供|贷款本金|loan|amortization/i,
    /奖学金|绩点|GPA/i,
    /护眼台灯|收纳箱|抽纸|宿舍.*预算/i,
    /贝果|面粉|酵母|bagel/i,
    /二次函数|判别式|quadratic/i,
    /BMI|饮水目标/i,
  ];
  return knownOtherDomainHints.some((re) => re.test(fullText));
}

function makeResult(params: {
  requiredControlsPresent: boolean;
  interactionSucceeded: boolean;
  semanticCorrectnessSucceeded: boolean;
  failureCategory: FailureCategory;
  details: string[];
  checksPassed: number;
  checksTotal: number;
}): TaskExecutionResult {
  return params;
}

function detectStaticOrMissing(
  root: VNode,
  expectedDomainHints: RegExp[],
  details: string[],
  missingReason: string,
): TaskExecutionResult {
  const totalInteractive = countInteractiveControls(root);
  const wiredInteractive = countWiredInteractiveControls(root);

  if (totalInteractive === 0) {
    details.push(`Static UI with 0 interactive controls (${missingReason})`);
    return makeResult({
      requiredControlsPresent: false,
      interactionSucceeded: false,
      semanticCorrectnessSucceeded: false,
      failureCategory: 'NO_CALLBACK_OR_STATIC',
      details,
      checksPassed: 0,
      checksTotal: 1,
    });
  }

  if (looksUnrelatedToTask(root, expectedDomainHints)) {
    details.push(`Interactive app belongs to an unrelated domain (${missingReason})`);
    return makeResult({
      requiredControlsPresent: false,
      interactionSucceeded: false,
      semanticCorrectnessSucceeded: false,
      failureCategory: 'UNRELATED_APP',
      details,
      checksPassed: 0,
      checksTotal: 1,
    });
  }

  if (wiredInteractive === 0) {
    details.push(`Controls present but 0 wired event callbacks (${missingReason})`);
    return makeResult({
      requiredControlsPresent: false,
      interactionSucceeded: false,
      semanticCorrectnessSucceeded: false,
      failureCategory: 'NO_CALLBACK_OR_STATIC',
      details,
      checksPassed: 0,
      checksTotal: 1,
    });
  }

  details.push(missingReason);
  return makeResult({
    requiredControlsPresent: false,
    interactionSucceeded: false,
    semanticCorrectnessSucceeded: false,
    failureCategory: 'MISSING_REQUIRED_CONTROLS',
    details,
    checksPassed: 0,
    checksTotal: 1,
  });
}

// ---------------------------------------------------------------------------
// 20 Executable Task Contracts (T01 - T20)
// ---------------------------------------------------------------------------

export const TASK_CONTRACTS_20: readonly TaskContract[] = [
  // =========================================================================
  // T01: Bounded Counter (0..10)
  // =========================================================================
  {
    id: 'T01',
    category: 'core',
    title: '0-10 Bounded Counter',
    prompt:
      '创建一个 0 到 10 的计数器，初始值为 0，支持 +1、-1、重置并在 0 和 10 边界自动禁用对应按钮且禁止超出 [0, 10] 范围。',
    requiredControls: [
      { component: 'Button', minCount: 3, description: 'Increment (+1), Decrement (-1), and Reset buttons' },
    ],
    executeAndVerify(harness) {
      const details: string[] = [];
      const findInc = (t: VNode) =>
        findMatchingControl(t, 'Button', [/\+1|\+|增加|加|inc|add|up/i], [/重置|reset|-1|减少|减|dec/i]);
      const findDec = (t: VNode) =>
        findMatchingControl(t, 'Button', [/-1|−1|-|减少|减|dec|sub|down/i], [/重置|reset|\+1|增加|加|inc/i]);
      const findReset = (t: VNode) =>
        findMatchingControl(t, 'Button', [/重置|归零|清零|reset|clear/i]);

      const readCount = (t: VNode): number | null => {
        const direct = findMetricOrTextNumber(t, [/当前计数|计数|count|数值|value/i], [/二倍|double|进度|progress/i]);
        if (direct !== null) return direct;
        const progress = findByComponents(t, 'Progress')[0];
        if (progress && typeof progress.props.value === 'number') return progress.props.value;
        const nums = extractDisplayNumbers(t);
        return nums.length > 0 ? nums[0] : null;
      };

      const tree0 = harness.getTree();
      const inc0 = findInc(tree0);
      const dec0 = findDec(tree0);
      const reset0 = findReset(tree0);

      if (!inc0 || !dec0 || !reset0) {
        return detectStaticOrMissing(
          tree0,
          [/计数|counter/i],
          details,
          `Missing counter buttons: inc=${Boolean(inc0)}, dec=${Boolean(dec0)}, reset=${Boolean(reset0)}`,
        );
      }

      if (!hasInteractiveEvents(inc0) || !hasInteractiveEvents(dec0) || !hasInteractiveEvents(reset0)) {
        details.push('Counter buttons found, but one or more buttons lack onClick callbacks');
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'NO_CALLBACK_OR_STATIC',
          details,
          checksPassed: 0,
          checksTotal: 6,
        });
      }

      let checksPassed = 0;
      const checksTotal = 6;
      let anyMutation = false;
      let conditionalError = false;
      let constraintError = false;

      // Check 1: Initial count == 0
      const c0 = readCount(tree0);
      if (c0 === 0 || hasNumberCloseTo(tree0, 0, 0.01)) {
        checksPassed += 1;
      } else {
        details.push(`Expected initial count 0, observed ${String(c0)}`);
      }

      // Check 2: Lower boundary (0) disable & constraint check
      if (isControlDisabled(dec0)) {
        checksPassed += 1;
      } else {
        details.push('Decrement button is NOT disabled at lower boundary 0');
        const decRes = harness.click(dec0);
        if (decRes.ok && decRes.tree) {
          const afterDec = readCount(decRes.tree);
          if (afterDec !== null && afterDec < 0) {
            constraintError = true;
            details.push(`Lower bound violated: count became ${afterDec} (< 0)`);
          } else {
            conditionalError = true;
          }
          // Restore to 0 if needed via inc
          if (afterDec !== null && afterDec < 0) {
            const curInc = findInc(harness.getTree());
            if (curInc) harness.click(curInc);
          }
        } else {
          conditionalError = true;
        }
      }

      // Check 3: Click +1 mutates state & increments to 1, enables -1
      const incBtn1 = findInc(harness.getTree())!;
      const res1 = harness.click(incBtn1);
      if (!res1.ok) {
        details.push(`Click +1 failed: ${res1.error}`);
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'SANDBOX_ERROR',
          details,
          checksPassed,
          checksTotal,
        });
      }
      if (res1.stateChanged || res1.treeChanged) anyMutation = true;
      if (!anyMutation) {
        details.push('Clicking +1 caused neither state mutation nor rendered tree change');
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'STATE_UNCHANGED_ON_INTERACTION',
          details,
          checksPassed,
          checksTotal,
        });
      }
      const c1 = readCount(harness.getTree());
      const dec1 = findDec(harness.getTree());
      if (c1 === 1 && dec1 && !isControlDisabled(dec1)) {
        checksPassed += 1;
      } else {
        details.push(`After 1st +1 click expected count=1 and dec enabled; got count=${String(c1)}, decDisabled=${dec1 ? isControlDisabled(dec1) : 'missing'}`);
      }

      // Check 4: Click +1 nine more times to reach 10
      for (let i = 0; i < 9; i++) {
        const b = findInc(harness.getTree());
        if (!b || isControlDisabled(b)) break;
        const r = harness.click(b);
        if (!r.ok) break;
      }
      const treeAt10 = harness.getTree();
      const c10 = readCount(treeAt10);
      if (c10 === 10) {
        checksPassed += 1;
      } else {
        details.push(`After 10 +1 clicks expected count=10, got ${String(c10)}`);
      }

      // Check 5: Upper boundary (10) disable & constraint check
      const incAt10 = findInc(treeAt10);
      if (incAt10 && isControlDisabled(incAt10)) {
        checksPassed += 1;
      } else if (incAt10) {
        details.push('Increment button is NOT disabled at upper boundary 10');
        const overRes = harness.click(incAt10);
        const afterOver = overRes.tree ? readCount(overRes.tree) : null;
        if (afterOver !== null && afterOver > 10) {
          constraintError = true;
          details.push(`Upper bound violated: count became ${afterOver} (> 10)`);
        } else {
          conditionalError = true;
        }
      }

      // Check 6: Reset returns to 0 and re-disables -1
      const resetNow = findReset(harness.getTree());
      if (resetNow) {
        harness.click(resetNow);
      }
      const treeReset = harness.getTree();
      const cReset = readCount(treeReset);
      const decReset = findDec(treeReset);
      if (cReset === 0 && decReset && isControlDisabled(decReset)) {
        checksPassed += 1;
      } else {
        details.push(`After reset expected count=0 and dec disabled; got count=${String(cReset)}, decDisabled=${decReset ? isControlDisabled(decReset) : 'missing'}`);
        if (cReset === 0 && decReset && !isControlDisabled(decReset)) {
          conditionalError = true;
        }
      }

      const semanticOk = checksPassed === checksTotal && !constraintError && !conditionalError;
      let failureCategory: FailureCategory = null;
      if (!semanticOk) {
        if (constraintError) failureCategory = 'IGNORED_USER_CONSTRAINT';
        else if (conditionalError) failureCategory = 'WRONG_CONDITIONAL_LOGIC';
        else failureCategory = 'WRONG_FORMULA';
      }

      return makeResult({
        requiredControlsPresent: true,
        interactionSucceeded: anyMutation,
        semanticCorrectnessSucceeded: semanticOk,
        failureCategory,
        details,
        checksPassed,
        checksTotal,
      });
    },
  },

  // =========================================================================
  // T02: Dorm Budget Calculator
  // =========================================================================
  {
    id: 'T02',
    category: 'campus',
    title: 'Dorm 4-Person Budget Calculator',
    prompt:
      '设计宿舍 4 人开学采购预算计算器，包含宿舍人数、总预算调节以及台灯(¥69)、收纳箱(¥24)、抽纸(¥18)数量增减，实时计算采购总价、人均费用、剩余预算并在超支时提醒。',
    requiredControls: [
      { component: ['Slider', 'Input'], minCount: 2, description: 'People count and total budget controls' },
      { component: ['Button', 'Slider', 'Input'], minCount: 3, description: 'Item quantity increment/adjustment controls' },
    ],
    executeAndVerify(harness) {
      const details: string[] = [];
      const findPeople = (t: VNode) =>
        findMatchingControl(t, ['Slider', 'Input'], [/人数|people|member|宿舍/i], [/预算|budget/i]);
      const findBudget = (t: VNode) =>
        findMatchingControl(t, ['Slider', 'Input'], [/预算|budget/i], [/人数|people/i]);
      const findIncButtons = (t: VNode) =>
        findByComponents(t, 'Button').filter((b) => {
          const lbl = `${propStr(b, 'label')} ${propStr(b, 'id')} ${b.id}`;
          return /(?:^\+$|\+|加|inc|add)/i.test(lbl) && !/(?:^-$|减|dec|reset|重置)/i.test(lbl);
        });

      const readTotal = (t: VNode) =>
        findMetricOrTextNumber(t, [/采购总价|总价|总计|合计|总费用|total/i], [/预算|budget|人均|剩余/i]);
      const readPerPerson = (t: VNode) =>
        findMetricOrTextNumber(t, [/人均|每人|分摊|per.?person/i]);
      const readRemaining = (t: VNode) =>
        findMetricOrTextNumber(t, [/剩余预算|剩余|结余|余额|remaining|balance/i]);

      const tree0 = harness.getTree();
      const people0 = findPeople(tree0);
      const budget0 = findBudget(tree0);
      const incs0 = findIncButtons(tree0);

      if (!people0 || !budget0 || incs0.length < 3) {
        return detectStaticOrMissing(
          tree0,
          [/宿舍|预算|台灯|收纳箱|抽纸|budget/i],
          details,
          `Missing dorm budget controls: people=${Boolean(people0)}, budget=${Boolean(budget0)}, itemIncButtons=${incs0.length}`,
        );
      }

      if (!hasInteractiveEvents(people0) || !hasInteractiveEvents(budget0) || !incs0.some(hasInteractiveEvents)) {
        details.push('Dorm budget controls lack wired event handlers');
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'NO_CALLBACK_OR_STATIC',
          details,
          checksPassed: 0,
          checksTotal: 5,
        });
      }

      let checksPassed = 0;
      const checksTotal = 5;
      let anyMutation = false;

      const p0 = getNumericControlValue(people0) ?? 4;
      const b0 = getNumericControlValue(budget0) ?? 200;
      const total0 = readTotal(tree0);
      const pp0 = readPerPerson(tree0);
      const rem0 = readRemaining(tree0);

      // Check 1: Initial formula consistency (perPerson = total / people, remaining = budget - total)
      if (
        total0 !== null &&
        pp0 !== null &&
        rem0 !== null &&
        Math.abs(pp0 - total0 / Math.max(1, p0)) <= 0.15 &&
        Math.abs(rem0 - (b0 - total0)) <= 0.15
      ) {
        checksPassed += 1;
      } else {
        details.push(
          `Initial formula mismatch: people=${p0}, budget=${b0}, total=${String(total0)}, perPerson=${String(pp0)} (expected ${total0 !== null ? (total0 / p0).toFixed(2) : '?'}), remaining=${String(rem0)} (expected ${total0 !== null ? (b0 - total0).toFixed(2) : '?'})`,
        );
      }

      // Check 2: Increment first item increases total and updates perPerson & remaining
      const rInc = harness.click(incs0[0]);
      if (rInc.stateChanged || rInc.treeChanged) anyMutation = true;
      if (!anyMutation) {
        details.push('Clicking item + button did not mutate state or UI');
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'STATE_UNCHANGED_ON_INTERACTION',
          details,
          checksPassed,
          checksTotal,
        });
      }

      const tree1 = harness.getTree();
      const total1 = readTotal(tree1);
      const pp1 = readPerPerson(tree1);
      const rem1 = readRemaining(tree1);
      if (
        total0 !== null &&
        total1 !== null &&
        total1 > total0 &&
        pp1 !== null &&
        Math.abs(pp1 - total1 / Math.max(1, p0)) <= 0.15 &&
        rem1 !== null &&
        Math.abs(rem1 - (b0 - total1)) <= 0.15
      ) {
        checksPassed += 1;
      } else {
        details.push(
          `Post-increment formula mismatch: total0=${String(total0)} -> total1=${String(total1)}, pp1=${String(pp1)}, rem1=${String(rem1)}`,
        );
      }

      // Check 3: Changing people updates perPerson accurately
      const newPeople = p0 === 2 ? 5 : 2;
      const peopleCtrl1 = findPeople(harness.getTree())!;
      const rPeople = setNumericControl(harness, peopleCtrl1, newPeople);
      if (rPeople.stateChanged || rPeople.treeChanged) anyMutation = true;

      const tree2 = harness.getTree();
      const total2 = readTotal(tree2);
      const pp2 = readPerPerson(tree2);
      if (total2 !== null && pp2 !== null && Math.abs(pp2 - total2 / newPeople) <= 0.15) {
        checksPassed += 1;
      } else {
        details.push(
          `People change formula mismatch: newPeople=${newPeople}, total=${String(total2)}, perPerson=${String(pp2)}`,
        );
      }

      // Check 4: Lower budget below total triggers negative remaining / over-budget indicator
      const lowBudget = 50;
      const budgetCtrl2 = findBudget(harness.getTree())!;
      const rBudget = setNumericControl(harness, budgetCtrl2, lowBudget);
      if (rBudget.stateChanged || rBudget.treeChanged) anyMutation = true;

      const tree3 = harness.getTree();
      const total3 = readTotal(tree3);
      const rem3 = readRemaining(tree3);
      const hasOverAlert =
        findByComponents(tree3, 'Alert').length > 0 ||
        /超支|超出|超预算|over.?budget/i.test(extractFullVisibleText(tree3));
      if (
        total3 !== null &&
        total3 > lowBudget &&
        rem3 !== null &&
        Math.abs(rem3 - (lowBudget - total3)) <= 0.15
      ) {
        checksPassed += 1;
      } else {
        details.push(`Over-budget calculation mismatch: budget=${lowBudget}, total=${String(total3)}, remaining=${String(rem3)}`);
      }

      // Check 5: Over-budget warning/alert present and no NaN
      if (hasOverAlert && !hasAnyBadNumericToken(tree3)) {
        checksPassed += 1;
      } else {
        details.push(`Over-budget alert missing or NaN detected: hasOverAlert=${hasOverAlert}`);
      }

      const semanticOk = checksPassed === checksTotal;
      return makeResult({
        requiredControlsPresent: true,
        interactionSucceeded: anyMutation,
        semanticCorrectnessSucceeded: semanticOk,
        failureCategory: semanticOk ? null : 'WRONG_FORMULA',
        details,
        checksPassed,
        checksTotal,
      });
    },
  },

  // =========================================================================
  // T03: Weighted Product Scoring & Dynamic Re-ranking
  // =========================================================================
  {
    id: 'T03',
    category: 'campus',
    title: 'Weighted Product Scoring & Re-ranking',
    prompt:
      '设计三款耳机（模拟样本）按价格、续航、舒适度权重实时打分并重新排序的工具，包含三个权重调节控件并展示综合第一名与排序结果。',
    requiredControls: [
      { component: ['Slider', 'Input'], minCount: 3, description: 'Three weight controls (price, battery, comfort)' },
    ],
    executeAndVerify(harness) {
      const details: string[] = [];
      const findWeights = (t: VNode) => {
        const wPrice = findMatchingControl(t, ['Slider', 'Input'], [/价格|price|成本|性价比/i]);
        const wBattery = findMatchingControl(t, ['Slider', 'Input'], [/续航|battery|电量/i]);
        const wComfort = findMatchingControl(t, ['Slider', 'Input'], [/舒适|comfort|佩戴/i]);
        if (wPrice && wBattery && wComfort) return [wPrice, wBattery, wComfort];
        const all = findByComponents(t, ['Slider', 'Input']);
        return all.length >= 3 ? all.slice(0, 3) : [];
      };

      const tree0 = harness.getTree();
      const weights0 = findWeights(tree0);
      if (weights0.length < 3) {
        return detectStaticOrMissing(
          tree0,
          [/耳机|权重|评分|排序|续航|舒适/i],
          details,
          `Expected 3 weight controls, found ${weights0.length}`,
        );
      }
      if (!weights0.every(hasInteractiveEvents)) {
        details.push('One or more weight controls lack onChange callbacks');
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'NO_CALLBACK_OR_STATIC',
          details,
          checksPassed: 0,
          checksTotal: 4,
        });
      }

      const setTriple = (a: number, b: number, c: number): boolean => {
        let mutated = false;
        const vals = [a, b, c];
        for (let i = 0; i < 3; i++) {
          const ctrls = findWeights(harness.getTree());
          if (!ctrls[i]) continue;
          const r = setNumericControl(harness, ctrls[i], vals[i]);
          if (r.stateChanged || r.treeChanged) mutated = true;
        }
        return mutated;
      };

      const getTopSignature = (t: VNode): string => {
        const topMetric = findByComponents(t, 'Metric')[0];
        const barChart = findByComponents(t, 'BarChart')[0];
        const firstBar =
          barChart && Array.isArray(barChart.props.items) && barChart.props.items[0]
            ? JSON.stringify(barChart.props.items[0])
            : '';
        return `${topMetric ? nodeDisplayText(topMetric) : ''} | ${firstBar} | ${extractDisplayNumbers(t).slice(0, 6).join(',')}`;
      };

      let checksPassed = 0;
      const checksTotal = 4;
      let anyMutation = false;

      if (setTriple(100, 0, 0)) anyMutation = true;
      const sigPrice = getTopSignature(harness.getTree());

      if (setTriple(0, 100, 0)) anyMutation = true;
      const sigBattery = getTopSignature(harness.getTree());

      if (setTriple(0, 0, 100)) anyMutation = true;
      const sigComfort = getTopSignature(harness.getTree());

      if (!anyMutation) {
        details.push('Adjusting weights produced zero state or UI changes');
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'STATE_UNCHANGED_ON_INTERACTION',
          details,
          checksPassed: 0,
          checksTotal,
        });
      }

      // Check 1: Price-heavy vs Battery-heavy yields different ranking/scores
      if (sigPrice !== sigBattery) checksPassed += 1;
      else details.push(`Ranking/scores did not change between price-100 and battery-100 (${sigPrice})`);

      // Check 2: Battery-heavy vs Comfort-heavy yields different ranking/scores
      if (sigBattery !== sigComfort) checksPassed += 1;
      else details.push(`Ranking/scores did not change between battery-100 and comfort-100 (${sigBattery})`);

      // Check 3: Price-heavy vs Comfort-heavy yields different ranking/scores
      if (sigPrice !== sigComfort) checksPassed += 1;
      else details.push(`Ranking/scores did not change between price-100 and comfort-100 (${sigPrice})`);

      // Check 4: Zero-weight boundary (0, 0, 0) must not produce NaN/Infinity
      setTriple(0, 0, 0);
      if (!hasAnyBadNumericToken(harness.getTree())) checksPassed += 1;
      else details.push('Zero weights (0,0,0) produced NaN or Infinity');

      const semanticOk = checksPassed === checksTotal;
      return makeResult({
        requiredControlsPresent: true,
        interactionSucceeded: anyMutation,
        semanticCorrectnessSucceeded: semanticOk,
        failureCategory: semanticOk ? null : 'WRONG_FORMULA',
        details,
        checksPassed,
        checksTotal,
      });
    },
  },

  // =========================================================================
  // T04: Dynamic Conditional Form & Live Validation
  // =========================================================================
  {
    id: 'T04',
    category: 'form',
    title: 'Dynamic Conditional Campus Form',
    prompt:
      '创建校园服务申请动态表单，切换宿舍报修/研讨室预约/实验设备借用三种类型时展示不同输入字段，支持实时校验、勾选规范与提交按钮状态控制。',
    requiredControls: [
      { component: 'Select', minCount: 1, description: 'Form type selector with >=3 options' },
      { component: 'Input', minCount: 1, description: 'Conditional input fields' },
      { component: 'Button', minCount: 1, description: 'Submit button' },
    ],
    executeAndVerify(harness) {
      const details: string[] = [];
      const findTypeSelect = (t: VNode) =>
        findMatchingControl(t, 'Select', [/类型|申请|type|category|服务/i]) ??
        findByComponents(t, 'Select')[0];
      const findSubmitBtn = (t: VNode) =>
        findMatchingControl(t, 'Button', [/提交|申请|确定|submit|confirm/i], [/清空|重置|clear|reset/i]);

      const tree0 = harness.getTree();
      const select0 = findTypeSelect(tree0);
      const submit0 = findSubmitBtn(tree0);
      const inputs0 = findByComponents(tree0, 'Input');

      if (!select0 || !submit0 || inputs0.length === 0) {
        return detectStaticOrMissing(
          tree0,
          [/表单|申请|报修|研讨室|借用|form/i],
          details,
          `Missing form controls: select=${Boolean(select0)}, submit=${Boolean(submit0)}, inputs=${inputs0.length}`,
        );
      }

      const optionVals = extractSelectOptionValues(select0);
      if (optionVals.length < 3) {
        details.push(`Select has only ${optionVals.length} options (expected >= 3)`);
        return makeResult({
          requiredControlsPresent: false,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'MISSING_REQUIRED_CONTROLS',
          details,
          checksPassed: 0,
          checksTotal: 5,
        });
      }

      if (!hasInteractiveEvents(select0) || !hasInteractiveEvents(submit0)) {
        details.push('Form select or submit button lacks event callbacks');
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'NO_CALLBACK_OR_STATIC',
          details,
          checksPassed: 0,
          checksTotal: 5,
        });
      }

      let checksPassed = 0;
      const checksTotal = 5;
      let anyMutation = false;

      const inputSignature = (t: VNode) =>
        findByComponents(t, 'Input')
          .map((i) => `${propStr(i, 'label')}|${propStr(i, 'placeholder')}|${propStr(i, 'id')}`)
          .join(';');

      // Check 1: Submit disabled initially when required fields are empty
      if (isControlDisabled(submit0)) {
        checksPassed += 1;
      } else {
        details.push('Submit button should be disabled when required fields are empty');
      }

      // Check 2 & 3: Switching select options dynamically changes visible fields
      const sigs: string[] = [];
      for (const opt of optionVals.slice(0, 3)) {
        const sel = findTypeSelect(harness.getTree())!;
        const r = harness.change(sel, opt);
        if (r.stateChanged || r.treeChanged) anyMutation = true;
        sigs.push(inputSignature(harness.getTree()));
      }
      if (!anyMutation) {
        details.push('Switching form type produced zero state or UI changes');
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'STATE_UNCHANGED_ON_INTERACTION',
          details,
          checksPassed,
          checksTotal,
        });
      }

      const uniqueFieldSets = new Set(sigs);
      if (uniqueFieldSets.size >= 2) checksPassed += 1;
      else details.push(`Form fields did not change across types: ${sigs.join(' vs ')}`);

      if (uniqueFieldSets.size >= 3) checksPassed += 1;
      else details.push(`Expected 3 distinct field sets for 3 types, got ${uniqueFieldSets.size}`);

      // Check 4: Filling all visible inputs + checking policy checkbox enables submit
      const curInputs = findByComponents(harness.getTree(), 'Input');
      for (let idx = 0; idx < curInputs.length; idx++) {
        const freshInput = findByComponents(harness.getTree(), 'Input')[idx];
        if (!freshInput) continue;
        const isNum =
          freshInput.props.type === 'number' || /人数|数量|seats|count/i.test(nodeIdentityText(freshInput));
        const r = harness.change(freshInput, isNum ? '4' : '紫荆3号楼402测试设备说明');
        if (r.stateChanged || r.treeChanged) anyMutation = true;
      }
      const checkboxes = findByComponents(harness.getTree(), 'Checkbox');
      for (let idx = 0; idx < checkboxes.length; idx++) {
        const freshChk = findByComponents(harness.getTree(), 'Checkbox')[idx];
        if (freshChk && freshChk.props.checked !== true) {
          const r = harness.change(freshChk, true);
          if (r.stateChanged || r.treeChanged) anyMutation = true;
        }
      }

      const submitReady = findSubmitBtn(harness.getTree());
      if (submitReady && !isControlDisabled(submitReady)) {
        checksPassed += 1;
      } else {
        details.push('Submit button stayed disabled after filling all visible fields and checking checkboxes');
      }

      // Check 5: Clicking submit updates tree with confirmation/success feedback
      if (submitReady && !isControlDisabled(submitReady)) {
        const beforeText = extractFullVisibleText(harness.getTree());
        const rSub = harness.click(submitReady);
        const afterText = extractFullVisibleText(harness.getTree());
        if (rSub.ok && (rSub.treeChanged || afterText !== beforeText)) {
          checksPassed += 1;
        } else {
          details.push('Clicking submit did not produce confirmation feedback');
        }
      }

      const semanticOk = checksPassed === checksTotal;
      return makeResult({
        requiredControlsPresent: true,
        interactionSucceeded: anyMutation,
        semanticCorrectnessSucceeded: semanticOk,
        failureCategory: semanticOk ? null : 'WRONG_CONDITIONAL_LOGIC',
        details,
        checksPassed,
        checksTotal,
      });
    },
  },

  // =========================================================================
  // T05: AA Expense Split (Dynamic Members + Cent Rounding + Zero/Negative Boundary)
  // =========================================================================
  {
    id: 'T05',
    category: 'math',
    title: 'AA Expense Split with Boundary & Cent Rounding',
    prompt:
      '做一个聚餐 AA 分摊工具，支持输入总金额、添加与移除成员，处理 0 人与负数/非法输入边界，并在无法整除时（如 100 元 3 人）按分精确配平（33.34 / 33.33 / 33.33）。',
    requiredControls: [
      { component: ['Input', 'Slider'], minCount: 1, description: 'Total amount input' },
      { component: 'Button', minCount: 2, description: 'Add member and remove member buttons' },
    ],
    executeAndVerify(harness) {
      const details: string[] = [];
      const findTotalInput = (t: VNode) =>
        findMatchingControl(t, ['Input', 'Slider'], [/总金额|金额|总额|费用|total|amount/i], [/姓名|name|成员/i]) ??
        findByComponents(t, ['Input', 'Slider'])[0];
      const findAddBtn = (t: VNode) =>
        findMatchingControl(t, 'Button', [/添加|新增|加人|add|\+/i], [/移除|删除|remove|del/i]);
      const findRemoveBtns = (t: VNode) =>
        findByComponents(t, 'Button').filter((b) =>
          /移除|删除|减少|remove|delete|del/i.test(`${propStr(b, 'label')} ${propStr(b, 'id')} ${b.id}`),
        );

      const tree0 = harness.getTree();
      const totalCtrl0 = findTotalInput(tree0);
      const addBtn0 = findAddBtn(tree0);
      const removeBtns0 = findRemoveBtns(tree0);

      if (!totalCtrl0 || !addBtn0 || removeBtns0.length === 0) {
        return detectStaticOrMissing(
          tree0,
          [/分摊|AA|成员|总额|金额|split/i],
          details,
          `Missing split controls: totalInput=${Boolean(totalCtrl0)}, addBtn=${Boolean(addBtn0)}, removeBtns=${removeBtns0.length}`,
        );
      }

      if (!hasInteractiveEvents(totalCtrl0) || !hasInteractiveEvents(addBtn0)) {
        details.push('Expense split controls lack wired event handlers');
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'NO_CALLBACK_OR_STATIC',
          details,
          checksPassed: 0,
          checksTotal: 4,
        });
      }

      let checksPassed = 0;
      const checksTotal = 4;
      let anyMutation = false;

      // Set total to 100
      const rTot = setNumericControl(harness, totalCtrl0, 100);
      if (rTot.stateChanged || rTot.treeChanged) anyMutation = true;

      // Adjust member count to 3 if needed
      let safety = 0;
      while (findRemoveBtns(harness.getTree()).length < 3 && safety++ < 6) {
        const ab = findAddBtn(harness.getTree());
        if (!ab) break;
        const r = harness.click(ab);
        if (r.stateChanged || r.treeChanged) anyMutation = true;
      }
      while (findRemoveBtns(harness.getTree()).length > 3 && safety++ < 10) {
        const rbs = findRemoveBtns(harness.getTree());
        if (rbs.length === 0) break;
        const r = harness.click(rbs[rbs.length - 1]);
        if (r.stateChanged || r.treeChanged) anyMutation = true;
      }

      // Check 1: 100 / 3 cent-accurate rounding (33.34 and 33.33)
      const tree3 = harness.getTree();
      if (hasNumberCloseTo(tree3, 33.34, 0.005) && hasNumberCloseTo(tree3, 33.33, 0.005)) {
        checksPassed += 1;
      } else {
        details.push('100/3 split did not display cent-balanced shares 33.34 and 33.33');
      }

      // Check 2: Add 1 member -> 4 members -> 25.00
      const abNow = findAddBtn(harness.getTree())!;
      const rAdd = harness.click(abNow);
      if (rAdd.stateChanged || rAdd.treeChanged) anyMutation = true;
      if (!anyMutation) {
        details.push('Expense split interactions produced zero mutations');
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'STATE_UNCHANGED_ON_INTERACTION',
          details,
          checksPassed,
          checksTotal,
        });
      }
      if (hasNumberCloseTo(harness.getTree(), 25, 0.01)) {
        checksPassed += 1;
      } else {
        details.push('After adding 4th member for ¥100, expected ¥25.00 share');
      }

      // Check 3: Negative amount boundary (-50) -> error/clamped, no negative share, no NaN
      const totForNeg = findTotalInput(harness.getTree())!;
      setNumericControl(harness, totForNeg, -50);
      const treeNeg = harness.getTree();
      const hasNegShare = extractDisplayNumbers(treeNeg).some((n) => n < 0);
      const hasErrHint =
        Boolean(findTotalInput(treeNeg)?.props.error) ||
        findByComponents(treeNeg, 'Alert').length > 0 ||
        /无效|非法|非负|大于|error|invalid/i.test(extractFullVisibleText(treeNeg));
      if (!hasAnyBadNumericToken(treeNeg) && !hasNegShare && (hasErrHint || hasNumberCloseTo(treeNeg, 0, 0.01))) {
        checksPassed += 1;
      } else {
        details.push(`Negative amount boundary failed: hasNegShare=${hasNegShare}, hasErrHint=${hasErrHint}`);
      }

      // Check 4: Zero-member boundary (remove all members) -> no div-by-zero/NaN/Infinity
      setNumericControl(harness, findTotalInput(harness.getTree())!, 100);
      for (let i = 0; i < 8; i++) {
        const rbs = findRemoveBtns(harness.getTree());
        if (rbs.length === 0) break;
        const r = harness.click(rbs[0]);
        if (!r.ok) break;
      }
      const treeZero = harness.getTree();
      const remainingBtns = findRemoveBtns(treeZero).length;
      if (remainingBtns === 0 && !hasAnyBadNumericToken(treeZero)) {
        checksPassed += 1;
      } else {
        details.push(`Zero-member boundary failed: remainingMembers=${remainingBtns}, badNum=${hasAnyBadNumericToken(treeZero)}`);
      }

      const semanticOk = checksPassed === checksTotal;
      return makeResult({
        requiredControlsPresent: true,
        interactionSucceeded: anyMutation,
        semanticCorrectnessSucceeded: semanticOk,
        failureCategory: semanticOk ? null : 'WRONG_FORMULA',
        details,
        checksPassed,
        checksTotal,
      });
    },
  },

  // =========================================================================
  // T06: Temperature Converter (°C / °F / K)
  // =========================================================================
  {
    id: 'T06',
    category: 'science',
    title: 'Temperature Converter (°C / °F / K)',
    prompt:
      '创建一个摄氏/华氏/开尔文温度实时换算工具，支持调节摄氏温度（至少覆盖 -40°C 到 100°C）并精确显示对应的华氏度 (°F) 和开尔文 (K)。',
    requiredControls: [
      { component: ['Slider', 'Input'], minCount: 1, description: 'Celsius temperature input or slider' },
    ],
    executeAndVerify(harness) {
      const details: string[] = [];
      const findCelsius = (t: VNode) =>
        findMatchingControl(t, ['Slider', 'Input'], [/摄氏|celsius|°c|温度|temp/i], [/华氏|开尔文|fahrenheit|kelvin/i]) ??
        findByComponents(t, ['Slider', 'Input'])[0];

      const tree0 = harness.getTree();
      const ctrl0 = findCelsius(tree0);
      if (!ctrl0) {
        return detectStaticOrMissing(tree0, [/摄氏|华氏|开尔文|温度|celsius/i], details, 'Missing Celsius control');
      }
      if (!hasInteractiveEvents(ctrl0)) {
        details.push('Celsius control lacks onChange callback');
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'NO_CALLBACK_OR_STATIC',
          details,
          checksPassed: 0,
          checksTotal: 3,
        });
      }

      const cases = [
        { c: 0, f: 32, k: 273.15 },
        { c: 100, f: 212, k: 373.15 },
        { c: -40, f: -40, k: 233.15 },
      ];
      let checksPassed = 0;
      let anyMutation = false;

      for (const tc of cases) {
        const ctrl = findCelsius(harness.getTree())!;
        const r = setNumericControl(harness, ctrl, tc.c);
        if (r.stateChanged || r.treeChanged) anyMutation = true;
        const t = harness.getTree();
        const okF = hasNumberCloseTo(t, tc.f, 0.2);
        const okK = hasNumberCloseTo(t, tc.k, 0.2);
        if (okF && okK && !hasAnyBadNumericToken(t)) {
          checksPassed += 1;
        } else {
          details.push(`At ${tc.c}°C expected ${tc.f}°F & ${tc.k}K; okF=${okF}, okK=${okK}`);
        }
      }

      if (!anyMutation) {
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'STATE_UNCHANGED_ON_INTERACTION',
          details: [...details, 'Temperature control changes caused zero mutations'],
          checksPassed: 0,
          checksTotal: cases.length,
        });
      }

      const semanticOk = checksPassed === cases.length;
      return makeResult({
        requiredControlsPresent: true,
        interactionSucceeded: anyMutation,
        semanticCorrectnessSucceeded: semanticOk,
        failureCategory: semanticOk ? null : 'WRONG_FORMULA',
        details,
        checksPassed,
        checksTotal: cases.length,
      });
    },
  },

  // =========================================================================
  // T07: Pomodoro Study Planner
  // =========================================================================
  {
    id: 'T07',
    category: 'study',
    title: 'Pomodoro Study Planner',
    prompt:
      '设计期末复习番茄钟规划器，支持调节轮次(1-8)、单轮专注时长(分钟)、单轮休息时长(分钟)，实时计算累计专注时长、累计休息时长、总计用时与专注占比(%)。',
    requiredControls: [
      { component: ['Slider', 'Input'], minCount: 3, description: 'Sprints, focus duration, and break duration controls' },
    ],
    executeAndVerify(harness) {
      const details: string[] = [];
      const findControls = (t: VNode) => {
        const sprints = findMatchingControl(t, ['Slider', 'Input'], [/轮次|次数|sprint|round|番茄数/i]);
        const focus = findMatchingControl(t, ['Slider', 'Input'], [/专注|focus|学习|work/i]);
        const brk = findMatchingControl(t, ['Slider', 'Input'], [/休息|break|rest/i]);
        return { sprints, focus, brk };
      };

      const tree0 = harness.getTree();
      const c0 = findControls(tree0);
      if (!c0.sprints || !c0.focus || !c0.brk) {
        return detectStaticOrMissing(
          tree0,
          [/番茄|专注|休息|轮次|pomodoro/i],
          details,
          `Missing pomodoro controls: sprints=${Boolean(c0.sprints)}, focus=${Boolean(c0.focus)}, break=${Boolean(c0.brk)}`,
        );
      }
      if (!hasInteractiveEvents(c0.sprints) || !hasInteractiveEvents(c0.focus) || !hasInteractiveEvents(c0.brk)) {
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'NO_CALLBACK_OR_STATIC',
          details: ['Pomodoro controls lack onChange callbacks'],
          checksPassed: 0,
          checksTotal: 3,
        });
      }

      const setAll = (s: number, f: number, b: number) => {
        let mut = false;
        const cs1 = findControls(harness.getTree());
        if (cs1.sprints) {
          const r = setNumericControl(harness, cs1.sprints, s);
          if (r.stateChanged || r.treeChanged) mut = true;
        }
        const cs2 = findControls(harness.getTree());
        if (cs2.focus) {
          const r = setNumericControl(harness, cs2.focus, f);
          if (r.stateChanged || r.treeChanged) mut = true;
        }
        const cs3 = findControls(harness.getTree());
        if (cs3.brk) {
          const r = setNumericControl(harness, cs3.brk, b);
          if (r.stateChanged || r.treeChanged) mut = true;
        }
        return mut;
      };

      let checksPassed = 0;
      const checksTotal = 3;
      let anyMutation = false;

      // Case 1: 4 sprints, 25 focus, 5 break -> focus=100, (break=15, total=115, pct=87) OR (break=20, total=120, pct=83)
      if (setAll(4, 25, 5)) anyMutation = true;
      const t1 = harness.getTree();
      const c1Ok =
        hasNumberCloseTo(t1, 100, 0.5) &&
        ((hasNumberCloseTo(t1, 15, 0.5) && hasNumberCloseTo(t1, 115, 0.5) && hasNumberCloseTo(t1, 87, 1.5)) ||
          (hasNumberCloseTo(t1, 20, 0.5) && hasNumberCloseTo(t1, 120, 0.5) && hasNumberCloseTo(t1, 83, 1.5)));
      if (c1Ok) checksPassed += 1;
      else details.push('Case (4,25,5) failed: expected focus=100 and consistent break/total/pct');

      // Case 2: 6 sprints, 30 focus, 10 break -> focus=180, (break=50, total=230, pct=78) OR (break=60, total=240, pct=75)
      if (setAll(6, 30, 10)) anyMutation = true;
      const t2 = harness.getTree();
      const c2Ok =
        hasNumberCloseTo(t2, 180, 0.5) &&
        ((hasNumberCloseTo(t2, 50, 0.5) && hasNumberCloseTo(t2, 230, 0.5) && hasNumberCloseTo(t2, 78, 1.5)) ||
          (hasNumberCloseTo(t2, 60, 0.5) && hasNumberCloseTo(t2, 240, 0.5) && hasNumberCloseTo(t2, 75, 1.5)));
      if (c2Ok) checksPassed += 1;
      else details.push('Case (6,30,10) failed: expected focus=180 and consistent break/total/pct');

      // Case 3: Boundary 1 sprint, 30 focus, 10 break -> focus=30, no NaN
      if (setAll(1, 30, 10)) anyMutation = true;
      const t3 = harness.getTree();
      const c3Ok =
        hasNumberCloseTo(t3, 30, 0.5) &&
        !hasAnyBadNumericToken(t3) &&
        (hasNumberCloseTo(t3, 100, 1.0) || hasNumberCloseTo(t3, 75, 1.5));
      if (c3Ok) checksPassed += 1;
      else details.push('Boundary case (1,30,10) failed');

      if (!anyMutation) {
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'STATE_UNCHANGED_ON_INTERACTION',
          details: [...details, 'Pomodoro controls did not mutate state'],
          checksPassed: 0,
          checksTotal,
        });
      }

      const semanticOk = checksPassed === checksTotal;
      return makeResult({
        requiredControlsPresent: true,
        interactionSucceeded: anyMutation,
        semanticCorrectnessSucceeded: semanticOk,
        failureCategory: semanticOk ? null : 'WRONG_FORMULA',
        details,
        checksPassed,
        checksTotal,
      });
    },
  },

  // =========================================================================
  // T08: Weighted 4.0 GPA Calculator
  // =========================================================================
  {
    id: 'T08',
    category: 'study',
    title: '4-Course Weighted GPA Calculator',
    prompt:
      '设计 4 门课程的加权 GPA 计算器，拖动/输入每门课成绩实时计算 4.0 制加权 GPA，支持挂科（<60分）统计与边界处理。',
    requiredControls: [
      { component: ['Slider', 'Input'], minCount: 4, description: 'Four course score sliders/inputs' },
    ],
    executeAndVerify(harness) {
      const details: string[] = [];
      const findCourseControls = (t: VNode) =>
        findByComponents(t, ['Slider', 'Input']).filter(
          (n) => !/重修|retake|学分|credit/i.test(nodeIdentityText(n)) && !isControlDisabled(n),
        );
      const readGpa = (t: VNode) =>
        findMetricOrTextNumber(t, [/加权\s*GPA|GPA|绩点/i], [/门槛|目标|进度/i]);

      const tree0 = harness.getTree();
      const courses0 = findCourseControls(tree0);
      if (courses0.length < 4) {
        return detectStaticOrMissing(
          tree0,
          [/GPA|绩点|课程|学分/i],
          details,
          `Expected >=4 course score controls, found ${courses0.length}`,
        );
      }
      if (!courses0.slice(0, 4).every(hasInteractiveEvents)) {
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'NO_CALLBACK_OR_STATIC',
          details: ['Course score controls lack event callbacks'],
          checksPassed: 0,
          checksTotal: 4,
        });
      }

      const setScores = (scores: number[]) => {
        let mut = false;
        for (let i = 0; i < Math.min(4, scores.length); i++) {
          const ctrl = findCourseControls(harness.getTree())[i];
          if (!ctrl) continue;
          const r = setNumericControl(harness, ctrl, scores[i]);
          if (r.stateChanged || r.treeChanged) mut = true;
        }
        return mut;
      };

      let checksPassed = 0;
      const checksTotal = 4;
      let anyMutation = false;

      // Check 1: All 95 -> GPA 4.00
      if (setScores([95, 95, 95, 95])) anyMutation = true;
      const gpaHigh = readGpa(harness.getTree());
      if (gpaHigh !== null && Math.abs(gpaHigh - 4.0) <= 0.05) checksPassed += 1;
      else details.push(`All 95 scores expected GPA ~4.00, got ${String(gpaHigh)}`);

      // Check 2: All 50 -> GPA 0.00
      if (setScores([50, 50, 50, 50])) anyMutation = true;
      const gpaFail = readGpa(harness.getTree());
      if (gpaFail !== null && Math.abs(gpaFail - 0.0) <= 0.05) checksPassed += 1;
      else details.push(`All 50 scores expected GPA 0.00, got ${String(gpaFail)}`);

      // Check 3: Mixed scores [92, 85, 76, 68] -> GPA strictly between 1.5 and 3.9
      if (setScores([92, 85, 76, 68])) anyMutation = true;
      const gpaMixed = readGpa(harness.getTree());
      if (gpaMixed !== null && gpaMixed > 1.5 && gpaMixed < 3.9 && !hasAnyBadNumericToken(harness.getTree())) {
        checksPassed += 1;
      } else {
        details.push(`Mixed scores expected 1.5 < GPA < 3.9, got ${String(gpaMixed)}`);
      }

      if (!anyMutation) {
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'STATE_UNCHANGED_ON_INTERACTION',
          details: [...details, 'Score sliders did not mutate state'],
          checksPassed: 0,
          checksTotal,
        });
      }

      // Check 4: Boundary — uncheck all course checkboxes if present (div-by-zero safety) OR test 0 scores
      const courseChks = findByComponents(harness.getTree(), 'Checkbox').filter(
        (c) => !/重修|retake/i.test(nodeIdentityText(c)),
      );
      if (courseChks.length >= 4) {
        for (let i = 0; i < courseChks.length; i++) {
          const fresh = findByComponents(harness.getTree(), 'Checkbox').filter(
            (c) => !/重修|retake/i.test(nodeIdentityText(c)),
          )[i];
          if (fresh && fresh.props.checked === true) {
            harness.change(fresh, false);
          }
        }
        const tZero = harness.getTree();
        const gpaZero = readGpa(tZero);
        if (!hasAnyBadNumericToken(tZero) && (gpaZero === null || Math.abs(gpaZero) <= 0.05)) {
          checksPassed += 1;
        } else {
          details.push(`Unchecking all courses caused invalid GPA=${String(gpaZero)} or NaN`);
        }
      } else {
        setScores([0, 0, 0, 0]);
        const tZero = harness.getTree();
        const gpaZero = readGpa(tZero);
        if (!hasAnyBadNumericToken(tZero) && gpaZero !== null && Math.abs(gpaZero) <= 0.05) {
          checksPassed += 1;
        } else {
          details.push(`All-zero scores caused invalid GPA=${String(gpaZero)}`);
        }
      }

      const semanticOk = checksPassed === checksTotal;
      return makeResult({
        requiredControlsPresent: true,
        interactionSucceeded: anyMutation,
        semanticCorrectnessSucceeded: semanticOk,
        failureCategory: semanticOk ? null : 'WRONG_FORMULA',
        details,
        checksPassed,
        checksTotal,
      });
    },
  },

  // =========================================================================
  // T09: Equal-Principal-and-Interest Loan Installment Calculator
  // =========================================================================
  {
    id: 'T09',
    category: 'finance',
    title: 'Loan Installment Calculator (with 0% Rate Boundary)',
    prompt:
      '创建一个等额本息分期月供计算器，支持设置贷款本金、年化利率(%)与分期期数(月)，实时计算每月月供、累计利息、本息合计，并正确处理 0% 零利率边界与无效本金校验。',
    requiredControls: [
      { component: ['Input', 'Slider'], minCount: 3, description: 'Principal, annual rate, and months controls' },
    ],
    executeAndVerify(harness) {
      const details: string[] = [];
      const findControls = (t: VNode) => {
        const principal = findMatchingControl(t, ['Input', 'Slider'], [/本金|贷款金额|金额|principal|loan/i]);
        const rate = findMatchingControl(t, ['Slider', 'Input'], [/利率|年化|rate|apr|interest/i]);
        const months = findMatchingControl(t, ['Slider', 'Input'], [/期数|月数|期限|month|term|period/i]);
        return { principal, rate, months };
      };

      const tree0 = harness.getTree();
      const c0 = findControls(tree0);
      if (!c0.principal || !c0.rate || !c0.months) {
        return detectStaticOrMissing(
          tree0,
          [/等额本息|月供|利率|本金|贷款|loan/i],
          details,
          `Missing loan controls: principal=${Boolean(c0.principal)}, rate=${Boolean(c0.rate)}, months=${Boolean(c0.months)}`,
        );
      }
      if (!hasInteractiveEvents(c0.principal) || !hasInteractiveEvents(c0.rate) || !hasInteractiveEvents(c0.months)) {
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'NO_CALLBACK_OR_STATIC',
          details: ['Loan controls lack event callbacks'],
          checksPassed: 0,
          checksTotal: 3,
        });
      }

      let checksPassed = 0;
      const checksTotal = 3;
      let anyMutation = false;

      const setLoan = (p: number, r: number, m: number) => {
        const c1 = findControls(harness.getTree());
        if (c1.principal) {
          const o = setNumericControl(harness, c1.principal, p);
          if (o.stateChanged || o.treeChanged) anyMutation = true;
        }
        const c2 = findControls(harness.getTree());
        if (c2.rate) {
          const o = setNumericControl(harness, c2.rate, r);
          if (o.stateChanged || o.treeChanged) anyMutation = true;
        }
        const c3 = findControls(harness.getTree());
        if (c3.months) {
          const o = setNumericControl(harness, c3.months, m);
          if (o.stateChanged || o.treeChanged) anyMutation = true;
        }
      };

      // Check 1: P=120000, R=6%, N=12 -> monthly=10327.97, interest=3935.66
      setLoan(120000, 6, 12);
      const tStd = harness.getTree();
      if (hasNumberCloseTo(tStd, 10327.97, 2.5) && !hasAnyBadNumericToken(tStd)) {
        checksPassed += 1;
      } else {
        details.push('Standard loan (120000, 6%, 12m) did not display expected monthly payment ~10327.97');
      }

      // Check 2: Zero-rate boundary P=120000, R=0%, N=12 -> monthly=10000, interest=0, no NaN
      setLoan(120000, 0, 12);
      const tZero = harness.getTree();
      if (hasNumberCloseTo(tZero, 10000, 1.0) && !hasAnyBadNumericToken(tZero)) {
        checksPassed += 1;
      } else {
        details.push('Zero-rate loan (120000, 0%, 12m) failed: expected monthly=10000 and no NaN');
      }

      // Check 3: Invalid principal boundary (0 or negative)
      const pCtrl = findControls(harness.getTree()).principal!;
      if (pCtrl.component === 'Input') {
        harness.change(pCtrl, '-1000');
      } else {
        setNumericControl(harness, pCtrl, 0);
      }
      const tInv = harness.getTree();
      const hasNegMetric = findByComponents(tInv, 'Metric').some((m) =>
        extractNumbersFromString(propStr(m, 'value')).some((v) => v < 0),
      );
      if (!hasAnyBadNumericToken(tInv) && !hasNegMetric) {
        checksPassed += 1;
      } else {
        details.push('Invalid principal boundary produced NaN or negative payment');
      }

      if (!anyMutation) {
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'STATE_UNCHANGED_ON_INTERACTION',
          details: [...details, 'Loan controls did not mutate state'],
          checksPassed: 0,
          checksTotal,
        });
      }

      const semanticOk = checksPassed === checksTotal;
      return makeResult({
        requiredControlsPresent: true,
        interactionSucceeded: anyMutation,
        semanticCorrectnessSucceeded: semanticOk,
        failureCategory: semanticOk ? null : 'WRONG_FORMULA',
        details,
        checksPassed,
        checksTotal,
      });
    },
  },

  // =========================================================================
  // T10: Dorm Electricity Split & Tiered Tariff Estimator
  // =========================================================================
  {
    id: 'T10',
    category: 'campus',
    title: 'Dorm Electricity Tiered Estimator',
    prompt:
      '设计宿舍电费分摊与阶梯电价估算器，包含宿舍人数、基础用电(度)与空调开启天数调节，按阶梯电价实时计算总电量、总电费与人均电费。',
    requiredControls: [
      { component: ['Slider', 'Input'], minCount: 2, description: 'AC days / electricity usage and people count controls' },
    ],
    executeAndVerify(harness) {
      const details: string[] = [];
      const findCtrls = (t: VNode) => {
        const people = findMatchingControl(t, ['Slider', 'Input'], [/人数|宿舍人|people|member/i]);
        const acDays = findMatchingControl(t, ['Slider', 'Input'], [/空调|天数|ac|days/i]);
        const baseKwh = findMatchingControl(t, ['Slider', 'Input'], [/基础|电量|度数|kwh|用电/i], [/空调|天数|ac/i]);
        return { people, acDays, baseKwh };
      };
      const readTotalCost = (t: VNode) =>
        findMetricOrTextNumber(t, [/总电费|电费|总费用|total.*cost|bill/i], [/人均|每人/i]);
      const readPerPerson = (t: VNode) =>
        findMetricOrTextNumber(t, [/人均|每人|分摊|per.?person/i]);

      const tree0 = harness.getTree();
      const c0 = findCtrls(tree0);
      const usageCtrl0 = c0.acDays ?? c0.baseKwh;
      if (!c0.people || !usageCtrl0) {
        return detectStaticOrMissing(
          tree0,
          [/电费|阶梯|空调|度数|kwh|electricity/i],
          details,
          `Missing electricity controls: people=${Boolean(c0.people)}, usage=${Boolean(usageCtrl0)}`,
        );
      }
      if (!hasInteractiveEvents(c0.people) || !hasInteractiveEvents(usageCtrl0)) {
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'NO_CALLBACK_OR_STATIC',
          details: ['Electricity estimator controls lack event callbacks'],
          checksPassed: 0,
          checksTotal: 3,
        });
      }

      let checksPassed = 0;
      const checksTotal = 3;
      let anyMutation = false;

      // Check 1: Zero AC days (boundary) -> valid non-negative bill, no NaN
      const r0 = setNumericControl(harness, usageCtrl0, 0);
      if (r0.stateChanged || r0.treeChanged) anyMutation = true;
      const costLow = readTotalCost(harness.getTree());
      if (costLow !== null && costLow >= 0 && !hasAnyBadNumericToken(harness.getTree())) {
        checksPassed += 1;
      } else {
        details.push(`Low usage boundary failed: cost=${String(costLow)}`);
      }

      // Check 2: Increasing AC days/usage strictly increases total bill
      const usageNow = findCtrls(harness.getTree()).acDays ?? findCtrls(harness.getTree()).baseKwh!;
      const rHigh = setNumericControl(harness, usageNow, 25);
      if (rHigh.stateChanged || rHigh.treeChanged) anyMutation = true;
      const costHigh = readTotalCost(harness.getTree());
      if (costLow !== null && costHigh !== null && costHigh > costLow) {
        checksPassed += 1;
      } else {
        details.push(`Increasing usage did not increase bill: low=${String(costLow)} -> high=${String(costHigh)}`);
      }

      // Check 3: Doubling people (2 -> 4) halves per-person cost
      setNumericControl(harness, findCtrls(harness.getTree()).people!, 2);
      const pp2 = readPerPerson(harness.getTree());
      const rP4 = setNumericControl(harness, findCtrls(harness.getTree()).people!, 4);
      if (rP4.stateChanged || rP4.treeChanged) anyMutation = true;
      const pp4 = readPerPerson(harness.getTree());
      if (pp2 !== null && pp4 !== null && pp2 > 0 && Math.abs(pp4 - pp2 / 2) <= Math.max(0.5, pp2 * 0.05)) {
        checksPassed += 1;
      } else {
        details.push(`Per-person split did not halve when people went 2->4: pp2=${String(pp2)}, pp4=${String(pp4)}`);
      }

      if (!anyMutation) {
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'STATE_UNCHANGED_ON_INTERACTION',
          details: [...details, 'Electricity controls did not mutate state'],
          checksPassed: 0,
          checksTotal,
        });
      }

      const semanticOk = checksPassed === checksTotal;
      return makeResult({
        requiredControlsPresent: true,
        interactionSucceeded: anyMutation,
        semanticCorrectnessSucceeded: semanticOk,
        failureCategory: semanticOk ? null : 'WRONG_FORMULA',
        details,
        checksPassed,
        checksTotal,
      });
    },
  },

  // =========================================================================
  // T11: BMI & Daily Water Target Estimator
  // =========================================================================
  {
    id: 'T11',
    category: 'health',
    title: 'BMI & Daily Water Target Estimator',
    prompt:
      '创建一个 BMI 与每日饮水目标估算工具，支持调节身高(cm)与体重(kg)，实时计算 BMI = 体重/(身高m)^2、给出偏瘦/正常/超重/肥胖区间提示以及每日饮水目标。',
    requiredControls: [
      { component: ['Slider', 'Input'], minCount: 2, description: 'Height (cm) and Weight (kg) controls' },
    ],
    executeAndVerify(harness) {
      const details: string[] = [];
      const findCtrls = (t: VNode) => ({
        height: findMatchingControl(t, ['Slider', 'Input'], [/身高|height|cm/i]),
        weight: findMatchingControl(t, ['Slider', 'Input'], [/体重|weight|kg/i]),
      });

      const tree0 = harness.getTree();
      const c0 = findCtrls(tree0);
      if (!c0.height || !c0.weight) {
        return detectStaticOrMissing(
          tree0,
          [/BMI|身高|体重|饮水|health/i],
          details,
          `Missing BMI controls: height=${Boolean(c0.height)}, weight=${Boolean(c0.weight)}`,
        );
      }
      if (!hasInteractiveEvents(c0.height) || !hasInteractiveEvents(c0.weight)) {
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'NO_CALLBACK_OR_STATIC',
          details: ['Height or weight control lacks onChange callback'],
          checksPassed: 0,
          checksTotal: 3,
        });
      }

      let checksPassed = 0;
      const checksTotal = 3;
      let anyMutation = false;

      const setHW = (h: number, w: number) => {
        const cur1 = findCtrls(harness.getTree());
        if (cur1.height) {
          const r = setNumericControl(harness, cur1.height, h);
          if (r.stateChanged || r.treeChanged) anyMutation = true;
        }
        const cur2 = findCtrls(harness.getTree());
        if (cur2.weight) {
          const r = setNumericControl(harness, cur2.weight, w);
          if (r.stateChanged || r.treeChanged) anyMutation = true;
        }
      };

      // Check 1: 175cm, 70kg -> BMI = 22.86, Normal
      setHW(175, 70);
      const t1 = harness.getTree();
      if (hasNumberCloseTo(t1, 22.86, 0.25) && /正常|标准|健康|normal/i.test(extractFullVisibleText(t1))) {
        checksPassed += 1;
      } else {
        details.push('Case (175cm, 70kg) expected BMI ~22.86 and Normal status');
      }

      // Check 2: 175cm, 50kg -> BMI = 16.33, Underweight
      setHW(175, 50);
      const t2 = harness.getTree();
      if (hasNumberCloseTo(t2, 16.33, 0.25) && /偏瘦|过轻|瘦|underweight/i.test(extractFullVisibleText(t2))) {
        checksPassed += 1;
      } else {
        details.push('Case (175cm, 50kg) expected BMI ~16.33 and Underweight status');
      }

      // Check 3: 170cm, 90kg -> BMI = 31.14, Obese/Overweight
      setHW(170, 90);
      const t3 = harness.getTree();
      if (
        hasNumberCloseTo(t3, 31.14, 0.25) &&
        /肥胖|超重|过重|obese|overweight/i.test(extractFullVisibleText(t3)) &&
        !hasAnyBadNumericToken(t3)
      ) {
        checksPassed += 1;
      } else {
        details.push('Case (170cm, 90kg) expected BMI ~31.14 and Obese/Overweight status');
      }

      if (!anyMutation) {
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'STATE_UNCHANGED_ON_INTERACTION',
          details: [...details, 'BMI controls did not mutate state'],
          checksPassed: 0,
          checksTotal,
        });
      }

      const semanticOk = checksPassed === checksTotal;
      return makeResult({
        requiredControlsPresent: true,
        interactionSucceeded: anyMutation,
        semanticCorrectnessSucceeded: semanticOk,
        failureCategory: semanticOk ? null : 'WRONG_FORMULA',
        details,
        checksPassed,
        checksTotal,
      });
    },
  },

  // =========================================================================
  // T12: Return Ticket Budget Comparator
  // =========================================================================
  {
    id: 'T12',
    category: 'travel',
    title: 'Return Ticket Budget Comparator',
    prompt:
      '设计返校车票预算对比器，对比高铁、普快、拼车三种方式的时间与费用权重，实时打分并动态推荐最优方案。',
    requiredControls: [
      { component: ['Slider', 'Input'], minCount: 2, description: 'Time weight and cost weight controls' },
    ],
    executeAndVerify(harness) {
      const details: string[] = [];
      const findCtrls = (t: VNode) => {
        const time = findMatchingControl(t, ['Slider', 'Input'], [/时间|耗时|速度|time|speed/i]);
        const cost = findMatchingControl(t, ['Slider', 'Input'], [/费用|价格|预算|省钱|cost|price|budget/i]);
        if (time && cost) return [time, cost];
        const all = findByComponents(t, ['Slider', 'Input']);
        return all.length >= 2 ? all.slice(0, 2) : [];
      };

      const tree0 = harness.getTree();
      const ctrls0 = findCtrls(tree0);
      if (ctrls0.length < 2) {
        return detectStaticOrMissing(
          tree0,
          [/高铁|普快|拼车|车票|返校|ticket/i],
          details,
          `Expected >=2 weight controls, found ${ctrls0.length}`,
        );
      }
      if (!ctrls0.every(hasInteractiveEvents)) {
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'NO_CALLBACK_OR_STATIC',
          details: ['Ticket comparator controls lack event callbacks'],
          checksPassed: 0,
          checksTotal: 3,
        });
      }

      let checksPassed = 0;
      const checksTotal = 3;
      let anyMutation = false;

      // Check 1: All 3 travel modes represented
      const text0 = extractFullVisibleText(tree0);
      if (/高铁/.test(text0) && /普快/.test(text0) && /拼车/.test(text0)) {
        checksPassed += 1;
      } else {
        details.push('Missing one or more travel modes (高铁, 普快, 拼车)');
      }

      // Check 2: Extreme time priority vs extreme cost priority changes scores/recommendation
      const r1 = setNumericControl(harness, findCtrls(harness.getTree())[0], 100);
      const r2 = setNumericControl(harness, findCtrls(harness.getTree())[1], 0);
      if (r1.stateChanged || r1.treeChanged || r2.stateChanged || r2.treeChanged) anyMutation = true;
      const sigTime = extractFullVisibleText(harness.getTree());

      const r3 = setNumericControl(harness, findCtrls(harness.getTree())[0], 0);
      const r4 = setNumericControl(harness, findCtrls(harness.getTree())[1], 100);
      if (r3.stateChanged || r3.treeChanged || r4.stateChanged || r4.treeChanged) anyMutation = true;
      const sigCost = extractFullVisibleText(harness.getTree());

      if (!anyMutation) {
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'STATE_UNCHANGED_ON_INTERACTION',
          details: [...details, 'Weight sliders caused zero mutations'],
          checksPassed: 0,
          checksTotal,
        });
      }

      if (sigTime !== sigCost) checksPassed += 1;
      else details.push('Switching between time priority and cost priority did not change comparison output');

      // Check 3: Zero weights boundary (0, 0) -> no NaN
      setNumericControl(harness, findCtrls(harness.getTree())[0], 0);
      setNumericControl(harness, findCtrls(harness.getTree())[1], 0);
      if (!hasAnyBadNumericToken(harness.getTree())) checksPassed += 1;
      else details.push('Zero weights produced NaN/Infinity');

      const semanticOk = checksPassed === checksTotal;
      return makeResult({
        requiredControlsPresent: true,
        interactionSucceeded: anyMutation,
        semanticCorrectnessSucceeded: semanticOk,
        failureCategory: semanticOk ? null : 'WRONG_FORMULA',
        details,
        checksPassed,
        checksTotal,
      });
    },
  },

  // =========================================================================
  // T13: 5K Running Pace Analyzer (Recent 6 Runs)
  // =========================================================================
  {
    id: 'T13',
    category: 'data',
    title: '5K Running Pace Analyzer (6 Runs)',
    prompt:
      '创建一个 5 公里跑步最近 6 次配速对比分析仪，支持调整 6 次跑步用时或配速，实时展示最优配速、平均配速与对比图表。',
    requiredControls: [
      { component: ['Slider', 'Input'], minCount: 6, description: 'Six run time/pace controls' },
    ],
    executeAndVerify(harness) {
      const details: string[] = [];
      const findRuns = (t: VNode) => findByComponents(t, ['Slider', 'Input']);

      const tree0 = harness.getTree();
      const runs0 = findRuns(tree0);
      if (runs0.length < 6) {
        return detectStaticOrMissing(
          tree0,
          [/5\s*公里|5k|跑步|配速|pace/i],
          details,
          `Expected 6 run controls, found ${runs0.length}`,
        );
      }
      if (!runs0.slice(0, 6).every(hasInteractiveEvents)) {
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'NO_CALLBACK_OR_STATIC',
          details: ['One or more run controls lack event callbacks'],
          checksPassed: 0,
          checksTotal: 3,
        });
      }

      let checksPassed = 0;
      const checksTotal = 3;
      let anyMutation = false;

      // Determine whether sliders represent total 5K minutes (max >= 15) or min/km pace (max < 15)
      const firstMax = typeof runs0[0].props.max === 'number' ? runs0[0].props.max : 35;
      const isTotalMinutes = firstMax >= 15;
      const baseVal = isTotalMinutes ? 25 : 5;
      const fastVal = isTotalMinutes ? 20 : 4;

      // Check 1: Set all 6 runs to baseVal -> average and best reflect baseVal (or 5.0 min/km)
      for (let i = 0; i < 6; i++) {
        const ctrl = findRuns(harness.getTree())[i];
        const r = setNumericControl(harness, ctrl, baseVal);
        if (r.stateChanged || r.treeChanged) anyMutation = true;
      }
      const tBase = harness.getTree();
      if ((hasNumberCloseTo(tBase, baseVal, 0.2) || hasNumberCloseTo(tBase, 5.0, 0.2)) && !hasAnyBadNumericToken(tBase)) {
        checksPassed += 1;
      } else {
        details.push(`Uniform runs (${baseVal}) did not show consistent average/best`);
      }

      // Check 2: Improve run 1 to fastVal -> best updates to fastVal (or 4.0 min/km) and output mutates
      const beforeText = extractFullVisibleText(tBase);
      const rFast = setNumericControl(harness, findRuns(harness.getTree())[0], fastVal);
      if (rFast.stateChanged || rFast.treeChanged) anyMutation = true;
      const tFast = harness.getTree();
      const afterText = extractFullVisibleText(tFast);
      if (
        beforeText !== afterText &&
        (hasNumberCloseTo(tFast, fastVal, 0.2) || hasNumberCloseTo(tFast, 4.0, 0.2))
      ) {
        checksPassed += 1;
      } else {
        details.push(`Setting run 1 to ${fastVal} did not update best pace/time`);
      }

      // Check 3: Average reflects 5*base + 1*fast / 6
      const expectedAvg = (baseVal * 5 + fastVal) / 6;
      const expectedPaceAvg = isTotalMinutes ? expectedAvg / 5 : expectedAvg;
      if (
        hasNumberCloseTo(tFast, expectedAvg, 0.25) ||
        hasNumberCloseTo(tFast, expectedPaceAvg, 0.25)
      ) {
        checksPassed += 1;
      } else {
        details.push(
          `Average did not match expected ${expectedAvg.toFixed(2)} (or ${expectedPaceAvg.toFixed(2)} min/km)`,
        );
      }

      if (!anyMutation) {
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'STATE_UNCHANGED_ON_INTERACTION',
          details: [...details, 'Run controls did not mutate state'],
          checksPassed: 0,
          checksTotal,
        });
      }

      const semanticOk = checksPassed === checksTotal;
      return makeResult({
        requiredControlsPresent: true,
        interactionSucceeded: anyMutation,
        semanticCorrectnessSucceeded: semanticOk,
        failureCategory: semanticOk ? null : 'WRONG_FORMULA',
        details,
        checksPassed,
        checksTotal,
      });
    },
  },

  // =========================================================================
  // T14: Bagel Recipe Scaler
  // =========================================================================
  {
    id: 'T14',
    category: 'cooking',
    title: 'Bagel Recipe Scaler',
    prompt:
      '做一个贝果食谱缩放器，将 3 个贝果的基础配方（如面粉 250g、水 145g、盐 5g）按目标贝果数量(1-24)动态线性缩放各原料克数。',
    requiredControls: [
      { component: ['Slider', 'Input'], minCount: 1, description: 'Bagel count control' },
    ],
    executeAndVerify(harness) {
      const details: string[] = [];
      const findQty = (t: VNode) =>
        findMatchingControl(t, ['Slider', 'Input'], [/贝果|数量|个数|count|qty|bagel|份数/i]) ??
        findByComponents(t, ['Slider', 'Input'])[0];

      const tree0 = harness.getTree();
      const qty0 = findQty(tree0);
      if (!qty0) {
        return detectStaticOrMissing(tree0, [/贝果|面粉|食谱|配方|bagel|flour/i], details, 'Missing bagel count control');
      }
      if (!hasInteractiveEvents(qty0)) {
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'NO_CALLBACK_OR_STATIC',
          details: ['Bagel quantity control lacks event callback'],
          checksPassed: 0,
          checksTotal: 3,
        });
      }

      let checksPassed = 0;
      const checksTotal = 3;
      let anyMutation = false;

      // Set qty = 3, collect positive ingredient numbers (excluding qty itself = 3)
      const r3 = setNumericControl(harness, findQty(harness.getTree())!, 3);
      if (r3.stateChanged || r3.treeChanged) anyMutation = true;
      const numsAt3 = extractDisplayNumbers(harness.getTree()).filter((n) => n > 3 && n < 5000);

      // Set qty = 6 -> must linearly double!
      const r6 = setNumericControl(harness, findQty(harness.getTree())!, 6);
      if (r6.stateChanged || r6.treeChanged) anyMutation = true;
      const t6 = harness.getTree();

      if (!anyMutation) {
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'STATE_UNCHANGED_ON_INTERACTION',
          details: ['Changing bagel quantity produced zero mutations'],
          checksPassed: 0,
          checksTotal,
        });
      }

      const doubledMatches = numsAt3.filter((n) => hasNumberCloseTo(t6, n * 2, Math.max(0.5, n * 0.02)));
      if (numsAt3.length >= 2 && doubledMatches.length >= 2) {
        checksPassed += 1;
      } else {
        details.push(`Scaling 3 -> 6 did not linearly double ingredients (base nums: ${numsAt3.slice(0, 5).join(',')})`);
      }

      // Set qty = 9 -> must linearly triple!
      setNumericControl(harness, findQty(harness.getTree())!, 9);
      const t9 = harness.getTree();
      const tripledMatches = numsAt3.filter((n) => hasNumberCloseTo(t9, n * 3, Math.max(0.5, n * 0.02)));
      if (numsAt3.length >= 2 && tripledMatches.length >= 2) {
        checksPassed += 1;
      } else {
        details.push('Scaling 3 -> 9 did not linearly triple ingredients');
      }

      // Boundary: qty = 1 -> positive finite numbers, no NaN
      setNumericControl(harness, findQty(harness.getTree())!, 1);
      const t1 = harness.getTree();
      if (!hasAnyBadNumericToken(t1) && extractDisplayNumbers(t1).some((n) => n > 0)) {
        checksPassed += 1;
      } else {
        details.push('Boundary qty=1 produced invalid numbers');
      }

      const semanticOk = checksPassed === checksTotal;
      return makeResult({
        requiredControlsPresent: true,
        interactionSucceeded: anyMutation,
        semanticCorrectnessSucceeded: semanticOk,
        failureCategory: semanticOk ? null : 'WRONG_FORMULA',
        details,
        checksPassed,
        checksTotal,
      });
    },
  },

  // =========================================================================
  // T15: Cross-Timezone Awake Overlap Calculator
  // =========================================================================
  {
    id: 'T15',
    category: 'time',
    title: 'Cross-Timezone Awake Overlap Calculator',
    prompt:
      '做一个跨时区（北京 UTC+8 / 伦敦 UTC+0 / 旧金山 UTC-8）共同清醒时间计算器，支持拖动北京本地小时(0-23)，实时换算三地时刻并判断是否共同清醒。',
    requiredControls: [
      { component: ['Slider', 'Input'], minCount: 1, description: 'Local hour (0-23) slider/input' },
    ],
    executeAndVerify(harness) {
      const details: string[] = [];
      const findHour = (t: VNode) =>
        findMatchingControl(t, ['Slider', 'Input'], [/小时|时间|北京|hour|time/i]) ??
        findByComponents(t, ['Slider', 'Input'])[0];

      const tree0 = harness.getTree();
      const hour0 = findHour(tree0);
      if (!hour0) {
        return detectStaticOrMissing(tree0, [/北京|伦敦|旧金山|时区|清醒|timezone/i], details, 'Missing hour control');
      }
      if (!hasInteractiveEvents(hour0)) {
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'NO_CALLBACK_OR_STATIC',
          details: ['Hour control lacks onChange callback'],
          checksPassed: 0,
          checksTotal: 3,
        });
      }

      let checksPassed = 0;
      const checksTotal = 3;
      let anyMutation = false;

      // Check 1: Cities present
      const full0 = extractFullVisibleText(tree0);
      if (/北京|Beijing/i.test(full0) && /伦敦|London/i.test(full0) && /旧金山|San Francisco|SF/i.test(full0)) {
        checksPassed += 1;
      } else {
        details.push('Missing one or more cities (北京, 伦敦, 旧金山)');
      }

      // Check 2: Beijing = 16 -> London = 8 (or 9 BST), SF = 0 (or 1 PDT)
      const r16 = setNumericControl(harness, findHour(harness.getTree())!, 16);
      if (r16.stateChanged || r16.treeChanged) anyMutation = true;
      const t16 = harness.getTree();
      const ok16 =
        hasNumberCloseTo(t16, 16, 0.01) &&
        (hasNumberCloseTo(t16, 8, 0.01) || hasNumberCloseTo(t16, 9, 0.01)) &&
        (hasNumberCloseTo(t16, 0, 0.01) || hasNumberCloseTo(t16, 1, 0.01));
      if (ok16) checksPassed += 1;
      else details.push('At Beijing 16:00 expected London 08:00/09:00 and SF 00:00/01:00');

      // Check 3: Wrap-around boundary Beijing = 0 -> London = 16 (or 17), SF = 8 (or 9), no negative hours or >=24
      const r0 = setNumericControl(harness, findHour(harness.getTree())!, 0);
      if (r0.stateChanged || r0.treeChanged) anyMutation = true;
      const t0 = harness.getTree();
      const badHour = /-\d+:00|\b2[4-9]:00/i.test(extractFullVisibleText(t0));
      const ok0 =
        !badHour &&
        !hasAnyBadNumericToken(t0) &&
        (hasNumberCloseTo(t0, 16, 0.01) || hasNumberCloseTo(t0, 17, 0.01)) &&
        (hasNumberCloseTo(t0, 8, 0.01) || hasNumberCloseTo(t0, 9, 0.01));
      if (ok0) checksPassed += 1;
      else details.push('Wrap-around at Beijing 00:00 failed (expected London 16/17 and SF 8/9 without negative/24+ hours)');

      if (!anyMutation) {
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'STATE_UNCHANGED_ON_INTERACTION',
          details: [...details, 'Hour control did not mutate state'],
          checksPassed: 0,
          checksTotal,
        });
      }

      const semanticOk = checksPassed === checksTotal;
      return makeResult({
        requiredControlsPresent: true,
        interactionSucceeded: anyMutation,
        semanticCorrectnessSucceeded: semanticOk,
        failureCategory: semanticOk ? null : 'WRONG_FORMULA',
        details,
        checksPassed,
        checksTotal,
      });
    },
  },

  // =========================================================================
  // T16: WMS Safety Stock & Reorder Point Estimator
  // =========================================================================
  {
    id: 'T16',
    category: 'wms',
    title: 'WMS Safety Stock & Reorder Point Estimator',
    prompt:
      '设计仓库补货安全库存估算工具，根据日均销量(D)、补货提前期(L)与需求波动系数/标准差实时计算安全库存(SS)与再订货点(ROP = D*L + SS)。',
    requiredControls: [
      { component: ['Slider', 'Input'], minCount: 3, description: 'Daily demand, lead time, and volatility factor controls' },
    ],
    executeAndVerify(harness) {
      const details: string[] = [];
      const findCtrls = (t: VNode) => {
        const demand = findMatchingControl(t, ['Slider', 'Input'], [/日均|销量|需求|demand|sales/i]);
        const lead = findMatchingControl(t, ['Slider', 'Input'], [/提前期|交期|天数|lead/i]);
        const factor = findMatchingControl(t, ['Slider', 'Input'], [/波动|系数|安全|标准差|sigma|factor|z/i]);
        if (demand && lead && factor) return { demand, lead, factor };
        const all = findByComponents(t, ['Slider', 'Input']);
        return all.length >= 3 ? { demand: all[0], lead: all[1], factor: all[2] } : { demand: undefined, lead: undefined, factor: undefined };
      };
      const readRop = (t: VNode) =>
        findMetricOrTextNumber(t, [/再订货点|补货点|ROP|reorder/i]);

      const tree0 = harness.getTree();
      const c0 = findCtrls(tree0);
      if (!c0.demand || !c0.lead || !c0.factor) {
        return detectStaticOrMissing(
          tree0,
          [/安全库存|再订货点|提前期|补货|ROP|WMS/i],
          details,
          'Missing WMS controls (demand, lead time, volatility factor)',
        );
      }
      if (!hasInteractiveEvents(c0.demand) || !hasInteractiveEvents(c0.lead) || !hasInteractiveEvents(c0.factor)) {
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'NO_CALLBACK_OR_STATIC',
          details: ['WMS controls lack event callbacks'],
          checksPassed: 0,
          checksTotal: 3,
        });
      }

      let checksPassed = 0;
      const checksTotal = 3;
      let anyMutation = false;

      const setWms = (d: number, l: number, f: number) => {
        const cur1 = findCtrls(harness.getTree());
        if (cur1.demand) {
          const r = setNumericControl(harness, cur1.demand, d);
          if (r.stateChanged || r.treeChanged) anyMutation = true;
        }
        const cur2 = findCtrls(harness.getTree());
        if (cur2.lead) {
          const r = setNumericControl(harness, cur2.lead, l);
          if (r.stateChanged || r.treeChanged) anyMutation = true;
        }
        const cur3 = findCtrls(harness.getTree());
        if (cur3.factor) {
          const r = setNumericControl(harness, cur3.factor, f);
          if (r.stateChanged || r.treeChanged) anyMutation = true;
        }
      };

      // Check 1: D=50, L=4, factor=0 -> ROP >= 200 (exact 200 if SS=0)
      setWms(50, 4, 0);
      const rop1 = readRop(harness.getTree());
      if (rop1 !== null && rop1 >= 199 && !hasAnyBadNumericToken(harness.getTree())) checksPassed += 1;
      else details.push(`At D=50, L=4, f=0 expected ROP >= 200, got ${String(rop1)}`);

      // Check 2: Increasing D to 100 increases ROP to >= 400
      setWms(100, 4, 0);
      const rop2 = readRop(harness.getTree());
      if (rop1 !== null && rop2 !== null && rop2 > rop1 && rop2 >= 399) checksPassed += 1;
      else details.push(`Increasing D 50->100 failed: rop1=${String(rop1)}, rop2=${String(rop2)}`);

      // Check 3: Increasing volatility factor strictly increases ROP
      setWms(100, 4, 2);
      const rop3 = readRop(harness.getTree());
      if (rop2 !== null && rop3 !== null && rop3 > rop2 && !hasAnyBadNumericToken(harness.getTree())) checksPassed += 1;
      else details.push(`Increasing volatility factor failed: rop2=${String(rop2)}, rop3=${String(rop3)}`);

      if (!anyMutation) {
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'STATE_UNCHANGED_ON_INTERACTION',
          details: [...details, 'WMS controls did not mutate state'],
          checksPassed: 0,
          checksTotal,
        });
      }

      const semanticOk = checksPassed === checksTotal;
      return makeResult({
        requiredControlsPresent: true,
        interactionSucceeded: anyMutation,
        semanticCorrectnessSucceeded: semanticOk,
        failureCategory: semanticOk ? null : 'WRONG_FORMULA',
        details,
        checksPassed,
        checksTotal,
      });
    },
  },

  // =========================================================================
  // T17: B2B Tiered Wholesale Margin Calculator
  // =========================================================================
  {
    id: 'T17',
    category: 'b2b',
    title: 'B2B Tiered Wholesale Margin Calculator',
    prompt:
      '创建一个 B2B 阶梯批发毛利测算器，根据采购量、单价/成本与运费实时计算总营收、净利润与净利率(%)。',
    requiredControls: [
      { component: ['Slider', 'Input'], minCount: 3, description: 'Quantity, unit price/cost, and shipping controls' },
    ],
    executeAndVerify(harness) {
      const details: string[] = [];
      const findCtrls = (t: VNode) => {
        const qty = findMatchingControl(t, ['Slider', 'Input'], [/采购量|数量|件数|qty|quantity|volume/i]);
        const shipping = findMatchingControl(t, ['Slider', 'Input'], [/运费|物流|shipping|freight/i]);
        const price = findMatchingControl(t, ['Slider', 'Input'], [/单价|售价|批发价|成本|price|cost/i], [/运费|shipping/i]);
        return { qty, shipping, price };
      };
      const readProfit = (t: VNode) =>
        findMetricOrTextNumber(t, [/净利润|毛利|利润|profit/i], [/率|%|margin/i]);
      const readMargin = (t: VNode) =>
        findMetricOrTextNumber(t, [/净利率|毛利率|利润率|margin/i]);

      const tree0 = harness.getTree();
      const c0 = findCtrls(tree0);
      if (!c0.qty || !c0.shipping || !c0.price) {
        return detectStaticOrMissing(
          tree0,
          [/B2B|批发|毛利|净利率|运费|margin/i],
          details,
          `Missing B2B controls: qty=${Boolean(c0.qty)}, price=${Boolean(c0.price)}, shipping=${Boolean(c0.shipping)}`,
        );
      }
      if (!hasInteractiveEvents(c0.qty) || !hasInteractiveEvents(c0.shipping) || !hasInteractiveEvents(c0.price)) {
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'NO_CALLBACK_OR_STATIC',
          details: ['B2B controls lack event callbacks'],
          checksPassed: 0,
          checksTotal: 3,
        });
      }

      let checksPassed = 0;
      const checksTotal = 3;
      let anyMutation = false;

      // Check 1: Shipping = 0 -> baseline profit & margin
      const r0 = setNumericControl(harness, findCtrls(harness.getTree()).shipping!, 0);
      if (r0.stateChanged || r0.treeChanged) anyMutation = true;
      const prof0 = readProfit(harness.getTree());
      const marg0 = readMargin(harness.getTree());
      if (prof0 !== null && marg0 !== null && !hasAnyBadNumericToken(harness.getTree())) {
        checksPassed += 1;
      } else {
        details.push(`Baseline profit/margin missing: profit=${String(prof0)}, margin=${String(marg0)}`);
      }

      // Check 2: Increasing shipping by +500 reduces profit by ~500 and reduces margin%
      const rShip = setNumericControl(harness, findCtrls(harness.getTree()).shipping!, 500);
      if (rShip.stateChanged || rShip.treeChanged) anyMutation = true;
      const prof1 = readProfit(harness.getTree());
      const marg1 = readMargin(harness.getTree());
      if (
        prof0 !== null &&
        prof1 !== null &&
        Math.abs((prof0 - prof1) - 500) <= 5 &&
        marg0 !== null &&
        marg1 !== null &&
        marg1 < marg0
      ) {
        checksPassed += 1;
      } else {
        details.push(`Shipping +500 check failed: prof ${String(prof0)}->${String(prof1)}, margin ${String(marg0)}->${String(marg1)}`);
      }

      // Check 3: Increasing quantity changes profit/revenue cleanly with no NaN
      const curQty = getNumericControlValue(findCtrls(harness.getTree()).qty!) ?? 100;
      const rQty = setNumericControl(harness, findCtrls(harness.getTree()).qty!, curQty + 100);
      if (rQty.stateChanged || rQty.treeChanged) anyMutation = true;
      const prof2 = readProfit(harness.getTree());
      if (prof2 !== null && prof2 !== prof1 && !hasAnyBadNumericToken(harness.getTree())) {
        checksPassed += 1;
      } else {
        details.push(`Increasing quantity did not update profit: prof1=${String(prof1)}, prof2=${String(prof2)}`);
      }

      if (!anyMutation) {
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'STATE_UNCHANGED_ON_INTERACTION',
          details: [...details, 'B2B controls did not mutate state'],
          checksPassed: 0,
          checksTotal,
        });
      }

      const semanticOk = checksPassed === checksTotal;
      return makeResult({
        requiredControlsPresent: true,
        interactionSucceeded: anyMutation,
        semanticCorrectnessSucceeded: semanticOk,
        failureCategory: semanticOk ? null : 'WRONG_FORMULA',
        details,
        checksPassed,
        checksTotal,
      });
    },
  },

  // =========================================================================
  // T18: CS Ticket Priority & SLA Level Calculator
  // =========================================================================
  {
    id: 'T18',
    category: 'cs',
    title: 'CS Ticket Priority & SLA Calculator',
    prompt:
      '设计一个客服工单优先级评分表，按紧急度(1-5)与影响面(1-5)动态计算综合优先级得分与 SLA 响应等级（如 P0/P1/P2/P3）。',
    requiredControls: [
      { component: ['Slider', 'Select', 'Input'], minCount: 2, description: 'Urgency and impact controls' },
    ],
    executeAndVerify(harness) {
      const details: string[] = [];
      const findCtrls = (t: VNode) => ({
        urgency: findMatchingControl(t, ['Slider', 'Select', 'Input'], [/紧急|urgency/i]),
        impact: findMatchingControl(t, ['Slider', 'Select', 'Input'], [/影响|impact|范围|scope/i]),
      });

      const tree0 = harness.getTree();
      const c0 = findCtrls(tree0);
      if (!c0.urgency || !c0.impact) {
        return detectStaticOrMissing(
          tree0,
          [/工单|优先级|SLA|紧急|影响|ticket/i],
          details,
          `Missing CS controls: urgency=${Boolean(c0.urgency)}, impact=${Boolean(c0.impact)}`,
        );
      }
      if (!hasInteractiveEvents(c0.urgency) || !hasInteractiveEvents(c0.impact)) {
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'NO_CALLBACK_OR_STATIC',
          details: ['CS controls lack event callbacks'],
          checksPassed: 0,
          checksTotal: 2,
        });
      }

      const setLevel = (ctrl: VNode, mode: 'min' | 'max'): DispatchOutcome => {
        if (ctrl.component === 'Select') {
          const vals = extractSelectOptionValues(ctrl);
          return harness.change(ctrl, mode === 'min' ? vals[0] ?? '1' : vals[vals.length - 1] ?? '5');
        }
        const minV = typeof ctrl.props.min === 'number' ? ctrl.props.min : 1;
        const maxV = typeof ctrl.props.max === 'number' ? ctrl.props.max : 5;
        return setNumericControl(harness, ctrl, mode === 'min' ? minV : maxV);
      };

      let checksPassed = 0;
      const checksTotal = 2;
      let anyMutation = false;

      // Low priority
      const r1 = setLevel(findCtrls(harness.getTree()).urgency!, 'min');
      const r2 = setLevel(findCtrls(harness.getTree()).impact!, 'min');
      if (r1.stateChanged || r1.treeChanged || r2.stateChanged || r2.treeChanged) anyMutation = true;
      const lowText = extractFullVisibleText(harness.getTree());

      // High priority
      const r3 = setLevel(findCtrls(harness.getTree()).urgency!, 'max');
      const r4 = setLevel(findCtrls(harness.getTree()).impact!, 'max');
      if (r3.stateChanged || r3.treeChanged || r4.stateChanged || r4.treeChanged) anyMutation = true;
      const highText = extractFullVisibleText(harness.getTree());

      if (!anyMutation) {
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'STATE_UNCHANGED_ON_INTERACTION',
          details: ['Urgency/impact controls did not mutate state'],
          checksPassed: 0,
          checksTotal,
        });
      }

      // Check 1: Output & SLA level change between min and max
      if (lowText !== highText && !hasAnyBadNumericToken(harness.getTree())) {
        checksPassed += 1;
      } else {
        details.push('Priority/SLA output did not change between min and max urgency/impact');
      }

      // Check 2: High priority contains escalated SLA indicator (P0/P1/紧急/最高/高) while low contains lower tier (P2/P3/低/普通)
      const highEscalated = /\bP0\b|\bP1\b|最高|特级|紧急|高优先|critical|high/i.test(highText);
      const lowTier = /\bP2\b|\bP3\b|\bP4\b|低|普通|常规|low|normal/i.test(lowText);
      if (highEscalated && lowTier) {
        checksPassed += 1;
      } else {
        details.push(`SLA escalation check failed: highEscalated=${highEscalated}, lowTier=${lowTier}`);
      }

      const semanticOk = checksPassed === checksTotal;
      return makeResult({
        requiredControlsPresent: true,
        interactionSucceeded: anyMutation,
        semanticCorrectnessSucceeded: semanticOk,
        failureCategory: semanticOk ? null : 'WRONG_CONDITIONAL_LOGIC',
        details,
        checksPassed,
        checksTotal,
      });
    },
  },

  // =========================================================================
  // T19: Quadratic Equation Discriminant & Roots Calculator
  // =========================================================================
  {
    id: 'T19',
    category: 'math',
    title: 'Quadratic Discriminant & Roots Calculator',
    prompt:
      '创建一个二次函数 y = ax^2 + bx + c 判别式 Δ = b^2 - 4ac 与根的实时计算器，支持调节 a、b、c，区分两不等实根、重根、无实根及 a=0 退化线性边界。',
    requiredControls: [
      { component: ['Slider', 'Input'], minCount: 3, description: 'Coefficient a, b, c controls' },
    ],
    executeAndVerify(harness) {
      const details: string[] = [];
      const findCoeffs = (t: VNode) => {
        const a = findMatchingControl(t, ['Slider', 'Input'], [/\ba\b|系数\s*a|二次项/i], [/\bb\b|\bc\b/i]);
        const b = findMatchingControl(t, ['Slider', 'Input'], [/\bb\b|系数\s*b|一次项/i], [/\ba\b|\bc\b/i]);
        const c = findMatchingControl(t, ['Slider', 'Input'], [/\bc\b|系数\s*c|常数项/i], [/\ba\b|\bb\b/i]);
        if (a && b && c) return [a, b, c];
        const all = findByComponents(t, ['Slider', 'Input']);
        return all.length >= 3 ? all.slice(0, 3) : [];
      };

      const tree0 = harness.getTree();
      const coeffs0 = findCoeffs(tree0);
      if (coeffs0.length < 3) {
        return detectStaticOrMissing(
          tree0,
          [/二次|判别式|实根|Δ|quadratic/i],
          details,
          `Expected 3 coefficient controls (a,b,c), found ${coeffs0.length}`,
        );
      }
      if (!coeffs0.every(hasInteractiveEvents)) {
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'NO_CALLBACK_OR_STATIC',
          details: ['Coefficient controls lack event callbacks'],
          checksPassed: 0,
          checksTotal: 4,
        });
      }

      let checksPassed = 0;
      const checksTotal = 4;
      let anyMutation = false;

      const setABC = (a: number, b: number, c: number) => {
        const vals = [a, b, c];
        for (let i = 0; i < 3; i++) {
          const ctrl = findCoeffs(harness.getTree())[i];
          if (!ctrl) continue;
          const r = setNumericControl(harness, ctrl, vals[i]);
          if (r.stateChanged || r.treeChanged) anyMutation = true;
        }
      };

      // Check 1: a=1, b=-5, c=6 -> Δ=1, roots=2 and 3
      setABC(1, -5, 6);
      const t1 = harness.getTree();
      if (hasNumberCloseTo(t1, 1, 0.05) && hasNumberCloseTo(t1, 2, 0.05) && hasNumberCloseTo(t1, 3, 0.05)) {
        checksPassed += 1;
      } else {
        details.push('a=1,b=-5,c=6 expected Δ=1 and roots 2, 3');
      }

      // Check 2: a=1, b=-4, c=4 -> Δ=0, double root=2
      setABC(1, -4, 4);
      const t2 = harness.getTree();
      if (hasNumberCloseTo(t2, 0, 0.05) && hasNumberCloseTo(t2, 2, 0.05)) {
        checksPassed += 1;
      } else {
        details.push('a=1,b=-4,c=4 expected Δ=0 and double root 2');
      }

      // Check 3: a=1, b=0, c=4 -> Δ=-16, no real roots, no NaN
      setABC(1, 0, 4);
      const t3 = harness.getTree();
      if (
        hasNumberCloseTo(t3, -16, 0.05) &&
        /无实根|无实数根|虚根|复数|no real/i.test(extractFullVisibleText(t3)) &&
        !hasAnyBadNumericToken(t3)
      ) {
        checksPassed += 1;
      } else {
        details.push('a=1,b=0,c=4 expected Δ=-16 and no-real-roots indicator without NaN');
      }

      // Check 4: Boundary a=0, b=2, c=-6 -> linear degradation (no div-by-zero / NaN / Infinity)
      setABC(0, 2, -6);
      const t4 = harness.getTree();
      if (!hasAnyBadNumericToken(t4)) {
        checksPassed += 1;
      } else {
        details.push('a=0 boundary produced NaN or Infinity');
      }

      if (!anyMutation) {
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'STATE_UNCHANGED_ON_INTERACTION',
          details: [...details, 'Coefficient controls did not mutate state'],
          checksPassed: 0,
          checksTotal,
        });
      }

      const semanticOk = checksPassed === checksTotal;
      return makeResult({
        requiredControlsPresent: true,
        interactionSucceeded: anyMutation,
        semanticCorrectnessSucceeded: semanticOk,
        failureCategory: semanticOk ? null : 'WRONG_FORMULA',
        details,
        checksPassed,
        checksTotal,
      });
    },
  },

  // =========================================================================
  // T20: 3-Question Interactive Data Structure Quiz
  // =========================================================================
  {
    id: 'T20',
    category: 'quiz',
    title: '3-Question Data Structure Quiz',
    prompt:
      '设计一个 3 题交互式数据结构小测验，支持选择每题答案、即时统计得分与展示错题/解析提示。',
    requiredControls: [
      { component: ['Select', 'Button'], minCount: 3, description: 'Answer selection controls for 3 quiz questions' },
    ],
    executeAndVerify(harness) {
      const details: string[] = [];
      const tree0 = harness.getTree();
      const selects0 = findByComponents(tree0, 'Select');
      const buttons0 = findByComponents(tree0, 'Button').filter(
        (b) => !/重置|reset|清空|clear|提交|submit/i.test(`${propStr(b, 'label')} ${propStr(b, 'id')}`),
      );

      const useSelects = selects0.length >= 3;
      const useChoiceButtons = !useSelects && buttons0.length >= 6;

      if (!useSelects && !useChoiceButtons) {
        return detectStaticOrMissing(
          tree0,
          [/测验|数据结构|题目|得分|quiz|栈|队列|二分/i],
          details,
          `Expected >=3 Select controls or >=6 choice Buttons, found selects=${selects0.length}, choiceButtons=${buttons0.length}`,
        );
      }

      const activeControls = useSelects ? selects0.slice(0, 3) : buttons0.slice(0, 6);
      if (!activeControls.some(hasInteractiveEvents)) {
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'NO_CALLBACK_OR_STATIC',
          details: ['Quiz answer controls lack event callbacks'],
          checksPassed: 0,
          checksTotal: 3,
        });
      }

      let checksPassed = 0;
      const checksTotal = 3;
      let anyMutation = false;

      const submitIfPresent = () => {
        const sub = findMatchingControl(harness.getTree(), 'Button', [/提交|评分|判分|查看|submit|grade/i]);
        if (sub && !isControlDisabled(sub) && hasInteractiveEvents(sub)) {
          const r = harness.click(sub);
          if (r.stateChanged || r.treeChanged) anyMutation = true;
        }
      };

      const seenStates = new Set<string>();
      seenStates.add(extractFullVisibleText(harness.getTree()));

      if (useSelects) {
        // Select option 1 across all 3 selects, then option 2 across all 3 selects
        for (const optIdx of [0, 1, 2]) {
          for (let q = 0; q < 3; q++) {
            const sel = findByComponents(harness.getTree(), 'Select')[q];
            if (!sel) continue;
            const vals = extractSelectOptionValues(sel);
            const target = vals[Math.min(optIdx, vals.length - 1)];
            if (target !== undefined) {
              const r = harness.change(sel, target);
              if (r.stateChanged || r.treeChanged) anyMutation = true;
            }
          }
          submitIfPresent();
          seenStates.add(extractFullVisibleText(harness.getTree()));
        }
      } else {
        // Click choices across questions
        for (let idx = 0; idx < Math.min(6, buttons0.length); idx++) {
          const btn = findByComponents(harness.getTree(), 'Button').filter(
            (b) => !/重置|reset|清空|clear|提交|submit/i.test(`${propStr(b, 'label')} ${propStr(b, 'id')}`),
          )[idx];
          if (!btn || isControlDisabled(btn)) continue;
          const r = harness.click(btn);
          if (r.stateChanged || r.treeChanged) anyMutation = true;
          submitIfPresent();
          seenStates.add(extractFullVisibleText(harness.getTree()));
        }
      }

      if (!anyMutation) {
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'STATE_UNCHANGED_ON_INTERACTION',
          details: ['Selecting quiz answers produced zero state mutations'],
          checksPassed: 0,
          checksTotal,
        });
      }

      // Check 1: Different answer combinations produce different rendered feedback/scores
      if (seenStates.size >= 2) checksPassed += 1;
      else details.push('Changing answers did not update rendered score or feedback');

      // Check 2: Displays score or grading feedback
      const finalText = extractFullVisibleText(harness.getTree());
      if (/得分|分数|正确|错|score|correct|解析|提示/i.test(finalText)) checksPassed += 1;
      else details.push('Quiz output lacks score or feedback text');

      // Check 3: Clean numeric display (no NaN)
      if (!hasAnyBadNumericToken(harness.getTree())) checksPassed += 1;
      else details.push('Quiz output contains NaN/Infinity');

      const semanticOk = checksPassed === checksTotal;
      return makeResult({
        requiredControlsPresent: true,
        interactionSucceeded: anyMutation,
        semanticCorrectnessSucceeded: semanticOk,
        failureCategory: semanticOk ? null : 'WRONG_CONDITIONAL_LOGIC',
        details,
        checksPassed,
        checksTotal,
      });
    },
  },
];

export const TASK_CONTRACTS_BY_ID: ReadonlyMap<string, TaskContract> = new Map(
  TASK_CONTRACTS_20.map((t) => [t.id, t]),
);

export function getTaskContract(taskId: string): TaskContract | undefined {
  return TASK_CONTRACTS_BY_ID.get(taskId);
}
