import type { AllowedComponentName, SafePropValue, VNode } from '../shared/protocol.ts';
import type {
  DispatchOutcome,
  EvalSandboxHarness,
  FailureCategory,
  SemanticStatus,
  TaskContract,
  TaskExecutionResult,
} from './types.ts';

// ---------------------------------------------------------------------------
// Semantic VNode Discovery & Strict Input / Derived-Output Separation Helpers
// ---------------------------------------------------------------------------

export const INPUT_COMPONENT_SET: ReadonlySet<AllowedComponentName> = new Set([
  'Button',
  'Slider',
  'Input',
  'Select',
  'Checkbox',
]);

/**
 * Derived output components ONLY.
 * Explicitly excludes all input controls (Slider, Input, Select, Checkbox, Button)
 * AND excludes Heading (which normally holds static titles/instructions).
 */
export const OUTPUT_COMPONENT_SET: ReadonlySet<AllowedComponentName> = new Set([
  'Metric',
  'Text',
  'Badge',
  'Progress',
  'BarChart',
  'Alert',
]);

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

/**
 * Full visible text including controls & headings — use ONLY for coarse domain
 * unrelated-app checks or NaN/Infinity scanning, NEVER for derived output assertions.
 */
export function extractFullVisibleText(root: VNode): string {
  return walkVNodes(root)
    .map((n) => nodeDisplayText(n))
    .filter(Boolean)
    .join('\n');
}

/**
 * Returns ONLY derived output nodes (Metric, Text, Badge, Progress, BarChart, Alert).
 * Input controls (Slider, Input, Select, Checkbox, Button) and Headings are excluded.
 */
export function extractDerivedOutputNodes(root: VNode): VNode[] {
  return walkVNodes(root).filter((n) => OUTPUT_COMPONENT_SET.has(n.component));
}

export function extractDerivedOutputLines(root: VNode): string[] {
  return extractDerivedOutputNodes(root)
    .map((n) => `${n.component}:${nodeDisplayText(n)}`)
    .filter((s) => s.length > 0);
}

export function extractDerivedOutputText(root: VNode): string {
  return extractDerivedOutputNodes(root)
    .map((n) => nodeDisplayText(n))
    .filter(Boolean)
    .join('\n');
}

/**
 * Returns ONLY derived output lines that are NEW or MODIFIED in `afterTree`
 * compared to `beforeTree` (multiset difference). Static legends/instructions
 * that stay identical across inputs are completely eliminated.
 */
export function extractChangedOutputLines(beforeTree: VNode, afterTree: VNode): string[] {
  const beforeCounts = new Map<string, number>();
  for (const line of extractDerivedOutputLines(beforeTree)) {
    beforeCounts.set(line, (beforeCounts.get(line) ?? 0) + 1);
  }
  const changed: string[] = [];
  for (const line of extractDerivedOutputLines(afterTree)) {
    const rem = beforeCounts.get(line) ?? 0;
    if (rem > 0) {
      beforeCounts.set(line, rem - 1);
    } else {
      changed.push(line);
    }
  }
  return changed;
}

export function extractChangedOutputText(beforeTree: VNode, afterTree: VNode): string {
  return extractChangedOutputLines(beforeTree, afterTree).join('\n');
}

export function hasDerivedOutputChanged(beforeTree: VNode, afterTree: VNode): boolean {
  return extractDerivedOutputLines(beforeTree).join('\n') !== extractDerivedOutputLines(afterTree).join('\n');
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

/**
 * Extracts numeric values strictly from derived output components ONLY
 * (Metric, Text, Badge, Progress, BarChart, Alert — NO Heading, NO Slider/Input/Select).
 */
export function extractDerivedOutputNumbers(root: VNode): number[] {
  const nums: number[] = [];
  for (const node of extractDerivedOutputNodes(root)) {
    nums.push(...extractNumbersFromString(nodeDisplayText(node)));
  }
  return nums;
}

// Backward-compatible alias that now strictly reads derived output nodes only
export function extractDisplayNumbers(root: VNode): number[] {
  return extractDerivedOutputNumbers(root);
}

export function hasDerivedNumberCloseTo(root: VNode, expected: number, tolerance = 0.08): boolean {
  const nums = extractDerivedOutputNumbers(root);
  return nums.some((n) => Math.abs(n - expected) <= tolerance);
}

export function hasNumberCloseTo(root: VNode, expected: number, tolerance = 0.08): boolean {
  return hasDerivedNumberCloseTo(root, expected, tolerance);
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
  const nodes = findByComponents(root, ['Metric', 'Text', 'Badge', 'Progress', 'Alert']);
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
  // Second pass: Progress value prop
  for (const node of nodes) {
    if (node.component !== 'Progress') continue;
    const label = `${propStr(node, 'label')} ${propStr(node, 'id')} ${node.id}`;
    if (excludePatterns.some((re) => re.test(label))) continue;
    if (labelPatterns.some((re) => re.test(label)) && typeof node.props.value === 'number') {
      return node.props.value;
    }
  }
  // Third pass: Badge (compact KPI pills before prose Text/Alert), then Text / Alert
  const orderedRest = [
    ...nodes.filter((n) => n.component === 'Badge'),
    ...nodes.filter((n) => n.component === 'Text' || n.component === 'Alert'),
  ];
  for (const node of orderedRest) {
    const full = nodeDisplayText(node);
    const idText = `${propStr(node, 'label')} ${propStr(node, 'text')} ${propStr(node, 'title')} ${propStr(node, 'id')}`;
    if (excludePatterns.some((re) => re.test(idText))) continue;
    const matchedRe = labelPatterns.find((re) => re.test(idText));
    if (!matchedRe) continue;

    // Focus search window starting from the matched label keyword to avoid picking numbers
    // from an earlier unrelated clause (e.g. "SS = ... * 0.2 与 ROP = D * L + SS")
    const mHit = matchedRe.exec(full);
    const tail = mHit ? full.slice(mHit.index) : full;

    // 1. Prefer currency-prefixed number (e.g. "人均分摊: ¥38.25 (4人)" -> 38.25, NOT 4!)
    const currMatch = /[¥￥$]\s*(-?\d[\d,]*(?:\.\d+)?)/.exec(tail) ?? /[¥￥$]\s*(-?\d[\d,]*(?:\.\d+)?)/.exec(full);
    if (currMatch) {
      const val = Number(currMatch[1].replace(/,/g, ''));
      if (Number.isFinite(val)) return val;
    }
    // 2. Prefer fraction numerator (e.g. "加权 GPA: 3.45 / 4.00" or "得分 2 / 3")
    const fracMatch = /(-?\d+(?:\.\d+)?)\s*\/\s*\d+(?:\.\d+)?/.exec(tail);
    if (fracMatch) {
      const val = Number(fracMatch[1]);
      if (Number.isFinite(val)) return val;
    }
    // 3. Otherwise take number immediately following ":" / "=" after the keyword, else first number after keyword
    const afterColon = /[:：=]\s*[^\d-]*(-?\d[\d,]*(?:\.\d+)?)/.exec(tail);
    if (afterColon) {
      const val = Number(afterColon[1].replace(/,/g, ''));
      if (Number.isFinite(val)) return val;
    }
    const nums = extractNumbersFromString(tail);
    if (nums.length > 0) return nums[0];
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

export function extractSelectOptions(node: VNode): Array<{ label: string; value: string }> {
  const opts = node.props.options;
  if (!Array.isArray(opts)) return [];
  const out: Array<{ label: string; value: string }> = [];
  for (const item of opts) {
    if (typeof item === 'string' || typeof item === 'number') {
      const s = String(item);
      out.push({ label: s, value: s });
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const rec = item as Record<string, SafePropValue>;
      const value = rec.value !== undefined && rec.value !== null ? String(rec.value) : String(rec.label ?? '');
      const label = rec.label !== undefined && rec.label !== null ? String(rec.label) : value;
      out.push({ label, value });
    }
  }
  return out;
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
  semanticStatus?: SemanticStatus;
  failureCategory: FailureCategory;
  details: string[];
  checksPassed: number;
  checksTotal: number;
}): TaskExecutionResult {
  const semanticStatus: SemanticStatus =
    params.semanticStatus ?? (params.semanticCorrectnessSucceeded ? 'passed' : 'failed');
  return {
    ...params,
    semanticStatus,
  };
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
// 20 Executable Task Contracts (T01 - T20) — Phase 00.2 Rebuilt Semantics
// ---------------------------------------------------------------------------

export const TASK_CONTRACTS_20: readonly TaskContract[] = [
  // =========================================================================
  // T01: Bounded Counter (0..10)
  // =========================================================================
  {
    id: 'T01',
    category: 'core',
    title: '0-10 Bounded Counter',
    verificationMode: 'deterministic_formula',
    prompt:
      '创建一个 0 到 10 的计数器，初始值为 0，支持 +1、-1、重置并在 0 和 10 边界自动禁用对应按钮且禁止超出 [0, 10] 范围。',
    requiredControls: [
      { component: 'Button', minCount: 3, description: 'Increment (+1), Decrement (-1), and Reset buttons' },
    ],
    executeAndVerify(harness) {
      const details: string[] = [];
      const findInc = (t: VNode) =>
        findMatchingControl(t, 'Button', [/\+1|\+|增加|加|inc|add|up/i], [/重置|reset|-1|−1|减少|减|dec/i]);
      const findDec = (t: VNode) =>
        findMatchingControl(t, 'Button', [/-1|−1|-|减少|减|dec|sub|down/i], [/重置|reset|\+1|增加|加|inc/i]);
      const findReset = (t: VNode) =>
        findMatchingControl(t, 'Button', [/重置|归零|清零|reset|clear/i]);

      const readCount = (t: VNode): number | null => {
        const direct = findMetricOrTextNumber(
          t,
          [/当前计数|当前值|计数|count|数值|value/i],
          [/二倍|double|进度|progress|范围|上限|下限|max|min|between\s+\d+\s+and\s+\d+|0\s*[-~到]\s*10/i],
        );
        if (direct !== null) return direct;
        // Fallback: single-number Badge/Metric/Text in OUTPUT_COMPONENT_SET (excluding Heading & range descriptions)
        for (const n of findByComponents(t, ['Metric', 'Badge', 'Text'])) {
          const txt = nodeDisplayText(n);
          if (/二倍|double|0\s*[-~到]\s*10|上限|下限/i.test(txt)) continue;
          const nums = extractNumbersFromString(n.component === 'Metric' ? propStr(n, 'value') : txt);
          if (nums.length === 1) return nums[0];
        }
        const progress = findByComponents(t, 'Progress')[0];
        if (progress && typeof progress.props.value === 'number') return progress.props.value;
        return null;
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
          checksTotal: 7,
        });
      }

      let checksPassed = 0;
      const checksTotal = 7;
      let anyMutation = false;
      let conditionalError = false;
      let constraintError = false;

      // Check 1: Initial count == 0 in derived output (strict, no Heading fallback)
      const c0 = readCount(tree0);
      if (c0 === 0) {
        checksPassed += 1;
      } else {
        details.push(`Expected initial derived count 0, observed ${String(c0)}`);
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
            const curInc = findInc(harness.getTree());
            if (curInc) harness.click(curInc);
          } else {
            conditionalError = true;
          }
        } else {
          conditionalError = true;
        }
      }

      // Check 3: Click +1 twice -> count reaches 1 then 2, dec enabled
      const res1 = harness.click(findInc(harness.getTree())!);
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
      const res2 = harness.click(findInc(harness.getTree())!);
      const c2 = readCount(harness.getTree());
      if (c1 === 1 && c2 === 2 && dec1 && !isControlDisabled(dec1) && res2.ok) {
        checksPassed += 1;
      } else {
        details.push(
          `Expected +1 sequence 0->1->2 with dec enabled; got c1=${String(c1)}, c2=${String(c2)}, decDisabled=${dec1 ? isControlDisabled(dec1) : 'missing'}`,
        );
      }

      // Check 4: Click -1 once from 2 -> MUST decrement back to 1 (catches broken/inverted decrement!)
      const decAt2 = findDec(harness.getTree());
      if (decAt2 && !isControlDisabled(decAt2)) {
        harness.click(decAt2);
      }
      const cAfterDec = readCount(harness.getTree());
      if (cAfterDec === 1) {
        checksPassed += 1;
      } else {
        details.push(`Clicking -1 from 2 expected count=1, got ${String(cAfterDec)}`);
      }

      // Check 5: Click +1 nine more times from 1 -> reaches 10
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
        details.push(`After reaching upper bound expected count=10, got ${String(c10)}`);
      }

      // Check 6: Upper boundary (10) disable & constraint check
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

      // Check 7: Reset returns to 0 and re-disables -1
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
        details.push(
          `After reset expected count=0 and dec disabled; got count=${String(cReset)}, decDisabled=${decReset ? isControlDisabled(decReset) : 'missing'}`,
        );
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
    verificationMode: 'deterministic_formula',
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
      const findItemQtyInputs = (t: VNode) =>
        findByComponents(t, ['Slider', 'Input']).filter((n) =>
          /台灯|收纳箱|抽纸|lamp|box|tissue|纸巾/i.test(nodeIdentityText(n)),
        );

      const readTotal = (t: VNode) =>
        findMetricOrTextNumber(t, [/采购总价|总价|总计|合计|总费用|total.*price|total.*cost|total/i], [/预算|budget|人均|剩余/i]);
      const readPerPerson = (t: VNode) =>
        findMetricOrTextNumber(t, [/人均|每人|分摊|per.?person/i]);
      const readRemaining = (t: VNode) =>
        findMetricOrTextNumber(t, [/剩余预算|剩余|结余|余额|remaining|balance/i]);

      const tree0 = harness.getTree();
      const people0 = findPeople(tree0);
      const budget0 = findBudget(tree0);
      const incs0 = findIncButtons(tree0);
      const qtyInputs0 = findItemQtyInputs(tree0);
      const useButtons = incs0.length >= 3;
      const useQtyInputs = !useButtons && qtyInputs0.length >= 3;

      if (!people0 || !budget0 || (!useButtons && !useQtyInputs)) {
        return detectStaticOrMissing(
          tree0,
          [/宿舍|预算|台灯|收纳箱|抽纸|budget/i],
          details,
          `Missing dorm budget controls: people=${Boolean(people0)}, budget=${Boolean(budget0)}, itemIncButtons=${incs0.length}, itemQtyInputs=${qtyInputs0.length}`,
        );
      }

      if (
        !hasInteractiveEvents(people0) ||
        !hasInteractiveEvents(budget0) ||
        (useButtons ? !incs0.slice(0, 3).every(hasInteractiveEvents) : !qtyInputs0.slice(0, 3).every(hasInteractiveEvents))
      ) {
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

      // Check 1: Initial formula consistency in derived outputs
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
          `Initial formula mismatch: people=${p0}, budget=${b0}, total=${String(total0)}, perPerson=${String(pp0)}, remaining=${String(rem0)}`,
        );
      }

      // Check 2: Incrementing all 3 items increases total by exact sum 69 + 24 + 18 = 111 (order-independent!)
      const beforeAllItems = readTotal(harness.getTree());
      let allItemsIncreased = true;
      let itemFormulaOk = true;
      for (let i = 0; i < 3; i++) {
        const tBefore = readTotal(harness.getTree());
        const r = useButtons
          ? harness.click(findIncButtons(harness.getTree())[i]!)
          : setNumericControl(
              harness,
              findItemQtyInputs(harness.getTree())[i]!,
              (getNumericControlValue(findItemQtyInputs(harness.getTree())[i]!) ?? 0) + 1,
            );
        if (r.stateChanged || r.treeChanged) anyMutation = true;
        const curT = harness.getTree();
        const tAfter = readTotal(curT);
        const ppAfter = readPerPerson(curT);
        const remAfter = readRemaining(curT);
        if (tBefore === null || tAfter === null || tAfter <= tBefore) {
          allItemsIncreased = false;
        }
        if (
          tAfter === null ||
          ppAfter === null ||
          remAfter === null ||
          Math.abs(ppAfter - tAfter / Math.max(1, p0)) > 0.15 ||
          Math.abs(remAfter - (b0 - tAfter)) > 0.15
        ) {
          itemFormulaOk = false;
        }
      }

      if (!anyMutation) {
        details.push('Adjusting item quantities did not mutate state or UI');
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

      const afterAllItems = readTotal(harness.getTree());
      const sumDelta =
        beforeAllItems !== null && afterAllItems !== null ? afterAllItems - beforeAllItems : -1;
      if (allItemsIncreased && itemFormulaOk && Math.abs(sumDelta - 111) <= 0.5) {
        checksPassed += 1;
      } else {
        details.push(
          `3-item increment failed: allItemsIncreased=${allItemsIncreased}, itemFormulaOk=${itemFormulaOk}, totalDelta=${sumDelta} (expected 69+24+18=111)`,
        );
      }

      // Check 3: Changing people updates perPerson accurately
      const newPeople = p0 === 2 ? 5 : 2;
      const rPeople = setNumericControl(harness, findPeople(harness.getTree())!, newPeople);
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

      // Check 4: Safe high budget vs low over-budget remaining formula
      const safeBudget = Math.max(500, Math.ceil(((total2 ?? 200) + 100) / 10) * 10);
      setNumericControl(harness, findBudget(harness.getTree())!, safeBudget);
      const treeSafe = harness.getTree();
      const lowBudget = 50;
      const rBudget = setNumericControl(harness, findBudget(harness.getTree())!, lowBudget);
      if (rBudget.stateChanged || rBudget.treeChanged) anyMutation = true;
      const treeOver = harness.getTree();
      const total3 = readTotal(treeOver);
      const rem3 = readRemaining(treeOver);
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

      // Check 5: Dynamic over-budget alert/warning in CHANGED derived outputs (defeats static text!)
      const safeAlertCount = findByComponents(treeSafe, 'Alert').length;
      const overAlertCount = findByComponents(treeOver, 'Alert').length;
      const changedText = extractChangedOutputText(treeSafe, treeOver);
      const hasDynamicOverAlert =
        overAlertCount > safeAlertCount ||
        /超支|超出|超预算|不足|over.?budget|exceed|deficit/i.test(changedText);
      if (hasDynamicOverAlert && !hasAnyBadNumericToken(treeOver)) {
        checksPassed += 1;
      } else {
        details.push(`Dynamic over-budget indicator missing in changed outputs (alerts ${safeAlertCount}->${overAlertCount})`);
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
    verificationMode: 'invariant_bounded',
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

      // Extract top choice & ranking strictly from derived outputs, NEVER echoed slider weights
      const extractRankingInfo = (t: VNode) => {
        const topMetric = findByComponents(t, ['Metric', 'Badge', 'Alert']).find((n) =>
          /第一|首选|推荐|最优|冠军|top|winner|best|#1/i.test(nodeIdentityText(n)),
        );
        const topName = topMetric
          ? (topMetric.component === 'Metric' ? propStr(topMetric, 'value') : nodeDisplayText(topMetric)).trim()
          : '';
        const barChart = findByComponents(t, 'BarChart')[0];
        const barItems =
          barChart && Array.isArray(barChart.props.items)
            ? barChart.props.items
                .filter((it): it is Record<string, SafePropValue> => Boolean(it && typeof it === 'object' && !Array.isArray(it)))
                .map((it) => ({ label: String(it.label ?? ''), value: Number(it.value ?? NaN) }))
            : [];
        const rankTextNodes = findByComponents(t, ['Metric', 'Text', 'Badge']).filter((n) => {
          const txt = nodeDisplayText(n);
          // Exclude nodes that merely echo raw weight settings
          if (/权重|weight/i.test(txt) && !/得分|评分|综合|score|第一|#|Fixture|耳机|款/i.test(txt)) return false;
          return true;
        });
        const winnerKey = topName || barItems[0]?.label || '';
        const orderKey = barItems.length > 0
          ? barItems.map((b) => `${b.label}:${b.value}`).join('|')
          : rankTextNodes.map((n) => nodeDisplayText(n)).join('|');
        return { winnerKey, orderKey, barCount: barItems.length, rankNodeCount: rankTextNodes.length };
      };

      let checksPassed = 0;
      const checksTotal = 4;
      let anyMutation = false;

      if (setTriple(100, 0, 0)) anyMutation = true;
      const tPrice = harness.getTree();
      const infoPrice = extractRankingInfo(tPrice);

      if (setTriple(0, 100, 0)) anyMutation = true;
      const tBattery = harness.getTree();
      const infoBattery = extractRankingInfo(tBattery);

      if (setTriple(0, 0, 100)) anyMutation = true;
      const tComfort = harness.getTree();
      const infoComfort = extractRankingInfo(tComfort);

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

      // Check 1: Derived outputs actually change (not input-only or weight-echo) and show distinct products
      const distinctOrders = new Set([infoPrice.orderKey, infoBattery.orderKey, infoComfort.orderKey]);
      const distinctWinners = new Set(
        [infoPrice.winnerKey, infoBattery.winnerKey, infoComfort.winnerKey].filter((w) => w.length > 0),
      );
      if (distinctOrders.size === 3 && (infoPrice.barCount >= 3 || infoPrice.rankNodeCount >= 3)) {
        checksPassed += 1;
      } else {
        details.push(`Derived ranking output did not vary across all 3 pure-weight axes (distinctOrders=${distinctOrders.size})`);
      }

      // Check 2: Top-ranked winner genuinely re-ranks across weight axes (at least 2 distinct winners, ideally 3)
      if (distinctWinners.size >= 2) {
        checksPassed += 1;
      } else {
        details.push(
          `Top-ranked product did not re-rank across extreme weights: winners=[${infoPrice.winnerKey}, ${infoBattery.winnerKey}, ${infoComfort.winnerKey}]`,
        );
      }

      // Check 3: Scale invariance — equal weights (50,50,50) vs (100,100,100) keep identical top winner & ranking order
      setTriple(50, 50, 50);
      const infoEq50 = extractRankingInfo(harness.getTree());
      setTriple(100, 100, 100);
      const infoEq100 = extractRankingInfo(harness.getTree());
      if (
        infoEq50.winnerKey === infoEq100.winnerKey &&
        infoEq50.winnerKey.length > 0 &&
        !hasAnyBadNumericToken(harness.getTree())
      ) {
        checksPassed += 1;
      } else {
        details.push(`Scale invariance failed between (50,50,50) and (100,100,100): "${infoEq50.winnerKey}" vs "${infoEq100.winnerKey}"`);
      }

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
    verificationMode: 'deterministic_formula',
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
          checksTotal: 6,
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
          checksTotal: 6,
        });
      }

      let checksPassed = 0;
      const checksTotal = 6;
      let anyMutation = false;

      const inputSignature = (t: VNode) =>
        findByComponents(t, 'Input')
          .map((i) => `${propStr(i, 'label')}|${propStr(i, 'placeholder')}`)
          .join(';');

      // Check 1: Empty form MUST be blocked — either submit is disabled OR clicking submit refuses with error (no success!)
      const usesDisabledValidation = isControlDisabled(submit0);
      if (usesDisabledValidation) {
        checksPassed += 1;
      } else {
        const emptyClickRes = harness.click(submit0);
        const afterEmptyTree = harness.getTree();
        const hasErrorAlert =
          findByComponents(afterEmptyTree, 'Alert').some((a) => a.props.tone === 'error' || a.props.tone === 'warning') ||
          /请先填写|必填|未通过|不能为空|required|error|invalid/i.test(extractChangedOutputText(tree0, afterEmptyTree));
        const hasFalseSuccess =
          findByComponents(afterEmptyTree, 'Alert').some((a) => a.props.tone === 'success') ||
          /已提交|提交成功|confirmed|submitted/i.test(extractChangedOutputText(tree0, afterEmptyTree));
        if (emptyClickRes.ok && hasErrorAlert && !hasFalseSuccess) {
          checksPassed += 1;
        } else {
          details.push('Empty form was neither blocked by disabled submit button nor rejected with validation error');
        }
      }

      // Check 2: Switching select options dynamically yields 3 distinct input field sets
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
      if (uniqueFieldSets.size >= 3) checksPassed += 1;
      else details.push(`Expected 3 distinct field sets for 3 types, got ${uniqueFieldSets.size} (${sigs.join(' vs ')})`);

      // Check 3: Filling all inputs WITHOUT checking mandatory policy checkbox keeps submit disabled (if policy checkbox exists)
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
      const policyCheckboxes = checkboxes.filter((c) =>
        /规范|协议|同意|承诺|遵守|须知|policy|agree|terms|confirm/i.test(nodeIdentityText(c)),
      );
      if (policyCheckboxes.length > 0) {
        const submitUnchecked = findSubmitBtn(harness.getTree());
        if (submitUnchecked && isControlDisabled(submitUnchecked)) {
          checksPassed += 1;
        } else {
          details.push('Submit button was enabled even though mandatory policy checkbox was unchecked');
        }
        for (let idx = 0; idx < checkboxes.length; idx++) {
          const freshChk = findByComponents(harness.getTree(), 'Checkbox')[idx];
          if (freshChk && freshChk.props.checked !== true) {
            const r = harness.change(freshChk, true);
            if (r.stateChanged || r.treeChanged) anyMutation = true;
          }
        }
      } else {
        // Optional checkbox (e.g., urgent flag) or no checkbox: verify valid submission works cleanly
        checksPassed += 1;
      }

      // Check 4: All visible inputs filled + mandatory checkbox checked -> submit is ENABLED
      const submitReady = findSubmitBtn(harness.getTree());
      if (submitReady && !isControlDisabled(submitReady)) {
        checksPassed += 1;
      } else {
        details.push('Submit button stayed disabled after filling all visible fields and checking checkboxes');
      }

      // Check 5: Clicking submit updates DERIVED OUTPUT with confirmation (and no error alert)
      if (submitReady && !isControlDisabled(submitReady)) {
        const beforeTree = harness.getTree();
        const rSub = harness.click(submitReady);
        const afterTree = harness.getTree();
        const hasErrAfterValid = findByComponents(afterTree, 'Alert').some((a) => a.props.tone === 'error');
        if (rSub.ok && hasDerivedOutputChanged(beforeTree, afterTree) && !hasErrAfterValid) {
          checksPassed += 1;
        } else {
          details.push('Clicking submit with valid fields did not produce clean confirmation in derived outputs');
        }
      }

      // Check 6: Live re-validation — clearing a required input re-disables submit OR blocks re-submission with error!
      const firstInputAfter = findByComponents(harness.getTree(), 'Input')[0];
      if (firstInputAfter) {
        harness.change(firstInputAfter, '');
        const submitAfterClear = findSubmitBtn(harness.getTree());
        if (submitAfterClear && isControlDisabled(submitAfterClear)) {
          checksPassed += 1;
        } else if (submitAfterClear && !usesDisabledValidation) {
          const tBeforeReSub = harness.getTree();
          harness.click(submitAfterClear);
          const tAfterReSub = harness.getTree();
          const hasErrNow = findByComponents(tAfterReSub, 'Alert').some((a) => a.props.tone === 'error');
          const hasSuccNow = findByComponents(tAfterReSub, 'Alert').some((a) => a.props.tone === 'success');
          if (hasErrNow && !hasSuccNow && hasDerivedOutputChanged(tBeforeReSub, tAfterReSub)) {
            checksPassed += 1;
          } else {
            details.push('Re-validation failed: clearing required input allowed submission without error');
          }
        } else {
          details.push('Live validation failed: clearing required input did not re-disable submit button');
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
    verificationMode: 'deterministic_formula',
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
          checksTotal: 5,
        });
      }

      let checksPassed = 0;
      const checksTotal = 5;
      let anyMutation = false;

      // Set total to 100
      const rTot = setNumericControl(harness, totalCtrl0, 100);
      if (rTot.stateChanged || rTot.treeChanged) anyMutation = true;

      // Adjust member count to 3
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

      // Check 1: 100 / 3 cent-accurate rounding in derived outputs (33.34 and 33.33)
      const tree3 = harness.getTree();
      if (hasDerivedNumberCloseTo(tree3, 33.34, 0.005) && hasDerivedNumberCloseTo(tree3, 33.33, 0.005)) {
        checksPassed += 1;
      } else {
        details.push('100/3 split did not display cent-balanced shares 33.34 and 33.33 in derived outputs');
      }

      // Check 2: Dynamic cent-rounding verification at 10 / 3 -> 3.34 and 3.33 (defeats hardcoded 33.34!)
      const r10 = setNumericControl(harness, findTotalInput(harness.getTree())!, 10);
      if (r10.stateChanged || r10.treeChanged) anyMutation = true;
      const tree10 = harness.getTree();
      if (
        hasDerivedNumberCloseTo(tree10, 3.34, 0.005) &&
        hasDerivedNumberCloseTo(tree10, 3.33, 0.005) &&
        !hasDerivedNumberCloseTo(tree10, 33.34, 0.005)
      ) {
        checksPassed += 1;
      } else {
        details.push('Dynamic cent-rounding check (10/3 -> 3.34 & 3.33) failed');
      }

      // Restore total=100, add 4th member -> 25.00 (and 33.34 must disappear)
      setNumericControl(harness, findTotalInput(harness.getTree())!, 100);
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
      const tree4 = harness.getTree();
      if (hasDerivedNumberCloseTo(tree4, 25, 0.01) && !hasDerivedNumberCloseTo(tree4, 33.34, 0.005)) {
        checksPassed += 1;
      } else {
        details.push('After adding 4th member for ¥100, expected ¥25.00 share (without stale 33.34)');
      }

      // Check 4: Negative amount boundary (-50) -> no negative share in derived outputs + error/0 handling
      setNumericControl(harness, findTotalInput(harness.getTree())!, -50);
      const treeNeg = harness.getTree();
      const hasNegShare = extractDerivedOutputNumbers(treeNeg).some((n) => n < 0);
      const hasErrHint =
        Boolean(findTotalInput(treeNeg)?.props.error) ||
        findByComponents(treeNeg, 'Alert').length > 0 ||
        /无效|非法|非负|大于|error|invalid/i.test(extractDerivedOutputText(treeNeg));
      if (!hasAnyBadNumericToken(treeNeg) && !hasNegShare && (hasErrHint || hasDerivedNumberCloseTo(treeNeg, 0, 0.01))) {
        checksPassed += 1;
      } else {
        details.push(`Negative amount boundary failed: hasNegShare=${hasNegShare}, hasErrHint=${hasErrHint}`);
      }

      // Check 5: Zero-member boundary (remove all members) -> no div-by-zero/NaN/Infinity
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
    verificationMode: 'deterministic_formula',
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

      const readF = (t: VNode) =>
        findMetricOrTextNumber(t, [/华氏|fahrenheit|°f/i], [/摄氏|celsius|开尔文|kelvin/i]);
      const readK = (t: VNode) =>
        findMetricOrTextNumber(t, [/开尔文|kelvin|\bK\b/i], [/摄氏|celsius|华氏|fahrenheit/i]);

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
          checksTotal: 5,
        });
      }

      const cases = [
        { c: 0, f: 32, k: 273.15 },
        { c: 25, f: 77, k: 298.15 },
        { c: 100, f: 212, k: 373.15 },
        { c: -40, f: -40, k: 233.15 },
      ];
      let checksPassed = 0;
      const checksTotal = 5;
      let anyMutation = false;
      const outputSnapshots: string[] = [];

      for (const tc of cases) {
        const ctrl = findCelsius(harness.getTree())!;
        const r = setNumericControl(harness, ctrl, tc.c);
        if (r.stateChanged || r.treeChanged) anyMutation = true;
        const t = harness.getTree();
        outputSnapshots.push(extractDerivedOutputText(t));

        const fVal = readF(t);
        const kVal = readK(t);
        const okF = fVal !== null ? Math.abs(fVal - tc.f) <= 0.25 : hasDerivedNumberCloseTo(t, tc.f, 0.25);
        const okK = kVal !== null ? Math.abs(kVal - tc.k) <= 0.25 : hasDerivedNumberCloseTo(t, tc.k, 0.25);
        if (okF && okK && !hasAnyBadNumericToken(t)) {
          checksPassed += 1;
        } else {
          details.push(`At ${tc.c}°C expected ${tc.f}°F & ${tc.k}K; readF=${String(fVal)}, readK=${String(kVal)}`);
        }
      }

      // Check 5: Anti-static-table check — derived outputs MUST be distinct across all 4 temperatures!
      const uniqueOutputs = new Set(outputSnapshots);
      if (uniqueOutputs.size === 4) {
        checksPassed += 1;
      } else {
        details.push(`Derived temperature output did not change across all 4 test points (unique=${uniqueOutputs.size}/4)`);
      }

      if (!anyMutation) {
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'STATE_UNCHANGED_ON_INTERACTION',
          details: [...details, 'Temperature control changes caused zero mutations'],
          checksPassed: 0,
          checksTotal,
        });
      }

      const semanticOk = checksPassed === checksTotal;
      return makeResult({
        requiredControlsPresent: true,
        interactionSucceeded: anyMutation,
        semanticCorrectnessSucceeded: semanticOk,
        failureCategory: semanticOk ? null : uniqueOutputs.size < 2 ? 'STATIC_OR_UNCHANGED_OUTPUT' : 'WRONG_FORMULA',
        details,
        checksPassed,
        checksTotal,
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
    verificationMode: 'deterministic_formula',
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
          checksTotal: 4,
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
      const checksTotal = 4;
      let anyMutation = false;

      // Case 1: (4, 25, 5)
      if (setAll(4, 25, 5)) anyMutation = true;
      const t1 = harness.getTree();
      const out1 = extractDerivedOutputText(t1);
      const c1Ok =
        hasDerivedNumberCloseTo(t1, 100, 0.5) &&
        ((hasDerivedNumberCloseTo(t1, 15, 0.5) && hasDerivedNumberCloseTo(t1, 115, 0.5) && hasDerivedNumberCloseTo(t1, 87, 1.5)) ||
          (hasDerivedNumberCloseTo(t1, 20, 0.5) && hasDerivedNumberCloseTo(t1, 120, 0.5) && hasDerivedNumberCloseTo(t1, 83, 1.5)));
      if (c1Ok) checksPassed += 1;
      else details.push('Case (4,25,5) failed: expected focus=100 and consistent break/total/pct');

      // Case 2: Asymmetric non-overlapping (5, 35, 7) -> focus=175, break=28|35, total=203|210, pct=86|83
      if (setAll(5, 35, 7)) anyMutation = true;
      const t2 = harness.getTree();
      const out2 = extractDerivedOutputText(t2);
      const c2Ok =
        out2 !== out1 &&
        hasDerivedNumberCloseTo(t2, 175, 0.5) &&
        ((hasDerivedNumberCloseTo(t2, 28, 0.5) && hasDerivedNumberCloseTo(t2, 203, 0.5) && hasDerivedNumberCloseTo(t2, 86, 1.5)) ||
          (hasDerivedNumberCloseTo(t2, 35, 0.5) && hasDerivedNumberCloseTo(t2, 210, 0.5) && hasDerivedNumberCloseTo(t2, 83, 1.5)));
      if (c2Ok) checksPassed += 1;
      else details.push('Case (5,35,7) failed: expected focus=175 and consistent break/total/pct');

      // Case 3: (6, 30, 10) -> focus=180, break=50|60, total=230|240, pct=78|75
      if (setAll(6, 30, 10)) anyMutation = true;
      const t3 = harness.getTree();
      const out3 = extractDerivedOutputText(t3);
      const c3Ok =
        out3 !== out2 &&
        hasDerivedNumberCloseTo(t3, 180, 0.5) &&
        ((hasDerivedNumberCloseTo(t3, 50, 0.5) && hasDerivedNumberCloseTo(t3, 230, 0.5) && hasDerivedNumberCloseTo(t3, 78, 1.5)) ||
          (hasDerivedNumberCloseTo(t3, 60, 0.5) && hasDerivedNumberCloseTo(t3, 240, 0.5) && hasDerivedNumberCloseTo(t3, 75, 1.5)));
      if (c3Ok) checksPassed += 1;
      else details.push('Case (6,30,10) failed: expected focus=180 and consistent break/total/pct');

      // Case 4: Boundary (1, 30, 10) -> focus=30, no NaN
      if (setAll(1, 30, 10)) anyMutation = true;
      const t4 = harness.getTree();
      const c4Ok =
        hasDerivedNumberCloseTo(t4, 30, 0.5) &&
        !hasAnyBadNumericToken(t4) &&
        (hasDerivedNumberCloseTo(t4, 100, 1.0) || hasDerivedNumberCloseTo(t4, 75, 1.5));
      if (c4Ok) checksPassed += 1;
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
    verificationMode: 'deterministic_formula',
    prompt:
      '设计 4 门课程的加权 GPA 计算器，拖动/输入每门课成绩实时计算 4.0 制加权 GPA，支持挂科（<60分）统计与边界处理。',
    requiredControls: [
      { component: ['Slider', 'Input'], minCount: 4, description: 'Four course score sliders/inputs' },
    ],
    executeAndVerify(harness) {
      const details: string[] = [];
      const findCourseControls = (t: VNode) =>
        findByComponents(t, ['Slider', 'Input']).filter((n) => {
          if (isControlDisabled(n)) return false;
          const idTxt = nodeIdentityText(n);
          if (/重修|retake/i.test(idTxt)) return false;
          // Exclude pure credit inputs (e.g., "学分" without "成绩/分数/课程"),
          // while KEEPING course score inputs whose label mentions credits like "高等数学成绩 (4 学分)"!
          const isPureCredit =
            /学分|credit/i.test(idTxt) &&
            !/成绩|分数|score|课程|course/i.test(idTxt);
          return !isPureCredit;
        });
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
          checksTotal: 5,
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
      const checksTotal = 5;
      let anyMutation = false;

      // Check 1: All 95 -> GPA 4.00
      if (setScores([95, 95, 95, 95])) anyMutation = true;
      const treeAll95 = harness.getTree();
      const gpaHigh = readGpa(treeAll95);
      if (gpaHigh !== null && Math.abs(gpaHigh - 4.0) <= 0.05) checksPassed += 1;
      else details.push(`All 95 scores expected GPA ~4.00, got ${String(gpaHigh)}`);

      // Check 2: All 50 -> GPA 0.00
      if (setScores([50, 50, 50, 50])) anyMutation = true;
      const treeAll50 = harness.getTree();
      const gpaFail = readGpa(treeAll50);
      if (gpaFail !== null && Math.abs(gpaFail - 0.0) <= 0.05) checksPassed += 1;
      else details.push(`All 50 scores expected GPA 0.00, got ${String(gpaFail)}`);

      // Check 3: Sensitivity to EVERY course (proves courses 1, 2, 3, 4 ALL contribute to weighted GPA!)
      const singlePassPermutations = [
        [95, 50, 50, 50],
        [50, 95, 50, 50],
        [50, 50, 95, 50],
        [50, 50, 50, 95],
      ];
      const permGpas: Array<number | null> = [];
      for (const perm of singlePassPermutations) {
        if (setScores(perm)) anyMutation = true;
        permGpas.push(readGpa(harness.getTree()));
      }
      const allCoursesContribute = permGpas.every((g) => g !== null && g > 0.15 && g < 3.85);
      if (allCoursesContribute && !hasAnyBadNumericToken(harness.getTree())) {
        checksPassed += 1;
      } else {
        details.push(`Not all 4 courses contributed to GPA: single-pass GPAs=${JSON.stringify(permGpas)}`);
      }

      // Check 4: Fail count (<60) indicator changes between all-95 (0 fails) and all-50 (4 fails)
      const changedPassToFail = extractChangedOutputText(treeAll95, treeAll50);
      const failMetric95 = findMetricOrTextNumber(treeAll95, [/挂科|不及格|fail/i]);
      const failMetric50 = findMetricOrTextNumber(treeAll50, [/挂科|不及格|fail/i]);
      const hasFailTracking =
        (failMetric95 === 0 && failMetric50 === 4) ||
        (/4/.test(changedPassToFail) && /挂科|不及格|fail/i.test(changedPassToFail));
      if (hasFailTracking) {
        checksPassed += 1;
      } else {
        details.push(`Fail (<60) count tracking missing or wrong: fail95=${String(failMetric95)}, fail50=${String(failMetric50)}`);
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

      // Check 5: Zero-credit / all-zero boundary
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
    verificationMode: 'deterministic_formula',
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
          checksTotal: 4,
        });
      }

      let checksPassed = 0;
      const checksTotal = 4;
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

      // Check 1: P=120000, R=6%, N=12 -> monthly=10327.97, interest=3935.66, total=123935.66
      setLoan(120000, 6, 12);
      const tStd = harness.getTree();
      const hasStdIntOrTot =
        hasDerivedNumberCloseTo(tStd, 3935.66, 12) || hasDerivedNumberCloseTo(tStd, 123935.66, 15);
      if (hasDerivedNumberCloseTo(tStd, 10327.97, 2.5) && hasStdIntOrTot && !hasAnyBadNumericToken(tStd)) {
        checksPassed += 1;
      } else {
        details.push('Standard loan (120000, 6%, 12m) did not display expected monthly ~10327.97 and interest ~3935.66 / total ~123935.66');
      }

      // Check 2: P=60000, R=12%, N=24 -> monthly=2824.41, interest=7785.81, total=67785.81
      setLoan(60000, 12, 24);
      const tStd2 = harness.getTree();
      const hasStd2IntOrTot =
        hasDerivedNumberCloseTo(tStd2, 7785.81, 15) || hasDerivedNumberCloseTo(tStd2, 67785.81, 20);
      if (hasDerivedNumberCloseTo(tStd2, 2824.41, 2.5) && hasStd2IntOrTot && !hasAnyBadNumericToken(tStd2)) {
        checksPassed += 1;
      } else {
        details.push('Second loan (60000, 12%, 24m) did not display expected monthly ~2824.41 and interest ~7785.81');
      }

      // Check 3: Zero-rate boundary P=120000, R=0%, N=12 -> monthly=10000, interest=0, no NaN
      setLoan(120000, 0, 12);
      const tZero = harness.getTree();
      const zeroInterestOk = hasDerivedNumberCloseTo(tZero, 0, 0.05) && !hasDerivedNumberCloseTo(tZero, 3935.66, 10);
      if (hasDerivedNumberCloseTo(tZero, 10000, 1.0) && zeroInterestOk && !hasAnyBadNumericToken(tZero)) {
        checksPassed += 1;
      } else {
        details.push('Zero-rate loan (120000, 0%, 12m) failed: expected monthly=10000, interest=0, no NaN');
      }

      // Check 4: Invalid principal boundary (negative or 0)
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
    verificationMode: 'invariant_bounded',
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
          checksTotal: 4,
        });
      }

      let checksPassed = 0;
      const checksTotal = 4;
      let anyMutation = false;

      // Check 1: Zero AC/usage boundary -> valid non-negative bill, no NaN
      const r0 = setNumericControl(harness, usageCtrl0, 0);
      if (r0.stateChanged || r0.treeChanged) anyMutation = true;
      const costLow = readTotalCost(harness.getTree());
      if (costLow !== null && costLow >= 0 && !hasAnyBadNumericToken(harness.getTree())) {
        checksPassed += 1;
      } else {
        details.push(`Low usage boundary failed: cost=${String(costLow)}`);
      }

      // Check 2: 3-point strict monotonicity (0 -> 10 -> 25)
      const uMid = findCtrls(harness.getTree()).acDays ?? findCtrls(harness.getTree()).baseKwh!;
      const rMid = setNumericControl(harness, uMid, 10);
      if (rMid.stateChanged || rMid.treeChanged) anyMutation = true;
      const costMid = readTotalCost(harness.getTree());

      const uHigh = findCtrls(harness.getTree()).acDays ?? findCtrls(harness.getTree()).baseKwh!;
      const rHigh = setNumericControl(harness, uHigh, 25);
      if (rHigh.stateChanged || rHigh.treeChanged) anyMutation = true;
      const costHigh = readTotalCost(harness.getTree());

      if (costLow !== null && costMid !== null && costHigh !== null && costHigh > costMid && costMid > costLow) {
        checksPassed += 1;
      } else {
        details.push(`3-point usage monotonicity failed: low=${String(costLow)}, mid=${String(costMid)}, high=${String(costHigh)}`);
      }

      // Check 3: If separate baseKwh control exists, increasing baseKwh MUST strictly increase totalCost
      const baseCtrl = findCtrls(harness.getTree()).baseKwh;
      if (baseCtrl && baseCtrl !== (findCtrls(harness.getTree()).acDays ?? null)) {
        setNumericControl(harness, baseCtrl, 50);
        const cBaseLow = readTotalCost(harness.getTree());
        setNumericControl(harness, findCtrls(harness.getTree()).baseKwh!, 250);
        const cBaseHigh = readTotalCost(harness.getTree());
        if (cBaseLow !== null && cBaseHigh !== null && cBaseHigh > cBaseLow) {
          checksPassed += 1;
        } else {
          details.push(`baseKwh increase did not increase totalCost: ${String(cBaseLow)} -> ${String(cBaseHigh)}`);
        }
      } else {
        checksPassed += 1;
      }

      // Check 4: Exact per-person division at people=2 and people=4
      setNumericControl(harness, findCtrls(harness.getTree()).people!, 2);
      const tP2 = harness.getTree();
      const costP2 = readTotalCost(tP2);
      const pp2 = readPerPerson(tP2);
      const rP4 = setNumericControl(harness, findCtrls(harness.getTree()).people!, 4);
      if (rP4.stateChanged || rP4.treeChanged) anyMutation = true;
      const tP4 = harness.getTree();
      const costP4 = readTotalCost(tP4);
      const pp4 = readPerPerson(tP4);
      if (
        costP2 !== null &&
        costP4 !== null &&
        pp2 !== null &&
        pp4 !== null &&
        costP2 > 0 &&
        Math.abs(pp2 - costP2 / 2) <= Math.max(0.5, costP2 * 0.03) &&
        Math.abs(pp4 - costP4 / 4) <= Math.max(0.5, costP4 * 0.03) &&
        pp4 < pp2
      ) {
        checksPassed += 1;
      } else {
        details.push(`Per-person split formula failed: cost2=${String(costP2)} pp2=${String(pp2)}, cost4=${String(costP4)} pp4=${String(pp4)}`);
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
    verificationMode: 'deterministic_formula',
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
      const readWater = (t: VNode) =>
        findMetricOrTextNumber(t, [/饮水|喝水|水分|water|ml|升/i], [/BMI|身高|体重/i]);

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
          checksTotal: 4,
        });
      }

      let checksPassed = 0;
      const checksTotal = 4;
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

      // Gather 3 states
      setHW(175, 70);
      const tNorm = harness.getTree();
      const wNorm = readWater(tNorm);

      setHW(175, 50);
      const tUnder = harness.getTree();
      const wUnder = readWater(tUnder);

      setHW(170, 90);
      const tObese = harness.getTree();
      const wObese = readWater(tObese);

      // Check 1: (175, 70) -> BMI ~22.86 AND dynamic status in CHANGED output shows Normal (defeats static legends!)
      const chToNorm = extractChangedOutputText(tUnder, tNorm);
      if (hasDerivedNumberCloseTo(tNorm, 22.86, 0.25) && /正常|标准|健康|normal/i.test(chToNorm)) {
        checksPassed += 1;
      } else {
        details.push('Case (175cm, 70kg) expected derived BMI ~22.86 and dynamic Normal status');
      }

      // Check 2: (175, 50) -> BMI ~16.33 AND dynamic status in CHANGED output shows Underweight
      const chToUnder = extractChangedOutputText(tNorm, tUnder);
      if (
        hasDerivedNumberCloseTo(tUnder, 16.33, 0.25) &&
        /偏瘦|过轻|瘦|体重不足|underweight/i.test(chToUnder) &&
        !/肥胖|obese/i.test(chToUnder)
      ) {
        checksPassed += 1;
      } else {
        details.push('Case (175cm, 50kg) expected derived BMI ~16.33 and dynamic Underweight status');
      }

      // Check 3: (170, 90) -> BMI ~31.14 AND dynamic status in CHANGED output shows Obese/Overweight
      const chToObese = extractChangedOutputText(tNorm, tObese);
      if (
        hasDerivedNumberCloseTo(tObese, 31.14, 0.25) &&
        /肥胖|超重|过重|obese|overweight/i.test(chToObese) &&
        !/偏瘦|underweight/i.test(chToObese) &&
        !hasAnyBadNumericToken(tObese)
      ) {
        checksPassed += 1;
      } else {
        details.push('Case (170cm, 90kg) expected derived BMI ~31.14 and dynamic Obese/Overweight status');
      }

      // Check 4: Daily water target exists and increases monotonically with weight (50 -> 70 -> 90kg)
      if (wUnder !== null && wNorm !== null && wObese !== null && wObese > wNorm && wNorm > wUnder && wUnder > 0) {
        checksPassed += 1;
      } else {
        details.push(`Daily water target missing or not monotonic with weight: w50=${String(wUnder)}, w70=${String(wNorm)}, w90=${String(wObese)}`);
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
    verificationMode: 'invariant_bounded',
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

      const extractRecommendedMode = (t: VNode): string => {
        const recNode = findByComponents(t, ['Metric', 'Badge', 'Alert', 'Text']).find((n) =>
          /推荐|最优|首选|第一|best|recommend|winner/i.test(nodeIdentityText(n)),
        );
        if (recNode) {
          const val = recNode.component === 'Metric' ? propStr(recNode, 'value') : nodeDisplayText(recNode);
          const m = /(高铁|普快|拼车)/.exec(val);
          if (m) return m[1];
        }
        const bar = findByComponents(t, 'BarChart')[0];
        if (bar && Array.isArray(bar.props.items) && bar.props.items.length > 0) {
          const items = bar.props.items
            .filter((it): it is Record<string, SafePropValue> => Boolean(it && typeof it === 'object' && !Array.isArray(it)))
            .map((it) => ({ label: String(it.label ?? ''), value: Number(it.value ?? -Infinity) }));
          items.sort((a, b) => b.value - a.value);
          const m = /(高铁|普快|拼车)/.exec(items[0]?.label ?? '');
          if (m) return m[1];
        }
        return '';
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
          checksTotal: 4,
        });
      }

      let checksPassed = 0;
      const checksTotal = 4;
      let anyMutation = false;

      // Check 1: All 3 travel modes represented in DERIVED OUTPUTS (not just Heading/Slider)
      const out0 = extractDerivedOutputText(tree0);
      if (/高铁/.test(out0) && /普快/.test(out0) && /拼车/.test(out0)) {
        checksPassed += 1;
      } else {
        details.push('Missing one or more travel modes (高铁, 普快, 拼车) in derived outputs');
      }

      // Extreme time priority (100, 0) vs extreme cost priority (0, 100)
      const r1 = setNumericControl(harness, findCtrls(harness.getTree())[0], 100);
      const r2 = setNumericControl(harness, findCtrls(harness.getTree())[1], 0);
      if (r1.stateChanged || r1.treeChanged || r2.stateChanged || r2.treeChanged) anyMutation = true;
      const tTime = harness.getTree();
      const outTime = extractDerivedOutputText(tTime);
      const recTime = extractRecommendedMode(tTime);

      const r3 = setNumericControl(harness, findCtrls(harness.getTree())[0], 0);
      const r4 = setNumericControl(harness, findCtrls(harness.getTree())[1], 100);
      if (r3.stateChanged || r3.treeChanged || r4.stateChanged || r4.treeChanged) anyMutation = true;
      const tCost = harness.getTree();
      const outCost = extractDerivedOutputText(tCost);
      const recCost = extractRecommendedMode(tCost);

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

      // Check 2: Derived output ONLY (excluding Slider controls!) actually changes
      if (outTime !== outCost) checksPassed += 1;
      else details.push('Derived comparison outputs did not change between time-priority (100,0) and cost-priority (0,100)');

      // Check 3: Recommended mode genuinely changes (time -> 高铁, cost -> 普快/拼车)
      if (recTime === '高铁' && (recCost === '普快' || recCost === '拼车')) {
        checksPassed += 1;
      } else {
        details.push(`Recommendation did not switch appropriately: timePriority="${recTime}" (expected 高铁), costPriority="${recCost}" (expected 普快/拼车)`);
      }

      // Check 4: Zero weights boundary (0, 0) -> no NaN
      setNumericControl(harness, findCtrls(harness.getTree())[0], 0);
      setNumericControl(harness, findCtrls(harness.getTree())[1], 0);
      if (!hasAnyBadNumericToken(harness.getTree())) checksPassed += 1;
      else details.push('Zero weights produced NaN/Infinity');

      const semanticOk = checksPassed === checksTotal;
      return makeResult({
        requiredControlsPresent: true,
        interactionSucceeded: anyMutation,
        semanticCorrectnessSucceeded: semanticOk,
        failureCategory: semanticOk ? null : outTime === outCost ? 'STATIC_OR_UNCHANGED_OUTPUT' : 'WRONG_FORMULA',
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
    verificationMode: 'deterministic_formula',
    prompt:
      '创建一个 5 公里跑步最近 6 次配速对比分析仪，支持调整 6 次跑步用时或配速，实时展示最优配速、平均配速与对比图表。',
    requiredControls: [
      { component: ['Slider', 'Input'], minCount: 6, description: 'Six run time/pace controls' },
    ],
    executeAndVerify(harness) {
      const details: string[] = [];
      const findRuns = (t: VNode) => findByComponents(t, ['Slider', 'Input']);

      const readBest = (t: VNode) =>
        findMetricOrTextNumber(t, [/最优|最佳|最快|best|fastest|min.?pace/i], [/平均|avg|average/i]);
      const readAvg = (t: VNode) =>
        findMetricOrTextNumber(t, [/平均|均值|avg|average/i], [/最优|最佳|最快|best/i]);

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
          checksTotal: 4,
        });
      }

      let checksPassed = 0;
      const checksTotal = 4;
      let anyMutation = false;

      const firstMax = typeof runs0[0].props.max === 'number' ? runs0[0].props.max : 35;
      const isTotalMinutes = firstMax >= 15;
      const baseVal = isTotalMinutes ? 25 : 5.0;
      const fastVal1 = isTotalMinutes ? 20 : 4.0;
      const fastVal2 = isTotalMinutes ? 18 : 3.6;
      const matchesValOrPace = (obs: number | null, expectedTotalOrPace: number, tol = 0.08): boolean => {
        if (obs === null) return false;
        if (Math.abs(obs - expectedTotalOrPace) <= tol) return true;
        if (isTotalMinutes && Math.abs(obs - expectedTotalOrPace / 5) <= tol) return true;
        return false;
      };

      // Check 1: All 6 runs = baseVal -> best and avg both reflect baseVal (or 5.0 min/km)
      for (let i = 0; i < 6; i++) {
        const ctrl = findRuns(harness.getTree())[i];
        const r = setNumericControl(harness, ctrl, baseVal);
        if (r.stateChanged || r.treeChanged) anyMutation = true;
      }
      const tBase = harness.getTree();
      const bestBase = readBest(tBase);
      const avgBase = readAvg(tBase);
      if (matchesValOrPace(bestBase, baseVal) && matchesValOrPace(avgBase, baseVal) && !hasAnyBadNumericToken(tBase)) {
        checksPassed += 1;
      } else {
        details.push(`Uniform runs (${baseVal}) failed: best=${String(bestBase)}, avg=${String(avgBase)}`);
      }

      // Check 2: Improve run 1 -> fastVal1 (reads specific best & avg nodes, NEVER BarChart raw items!)
      const rFast1 = setNumericControl(harness, findRuns(harness.getTree())[0], fastVal1);
      if (rFast1.stateChanged || rFast1.treeChanged) anyMutation = true;
      const tFast1 = harness.getTree();
      const best1 = readBest(tFast1);
      const avg1 = readAvg(tFast1);
      const expAvg1 = (baseVal * 5 + fastVal1) / 6;
      if (
        hasDerivedOutputChanged(tBase, tFast1) &&
        matchesValOrPace(best1, fastVal1) &&
        matchesValOrPace(avg1, expAvg1)
      ) {
        checksPassed += 1;
      } else {
        details.push(`Setting run 1 to ${fastVal1} failed: best=${String(best1)} (expected ${fastVal1}), avg=${String(avg1)} (expected ${expAvg1.toFixed(2)})`);
      }

      // Check 3: Improve runs 4, 5, 6 -> fastVal2 (proves min() scans all 6 runs, NOT Math.max or runs[0]!)
      for (const idx of [3, 4, 5]) {
        const r = setNumericControl(harness, findRuns(harness.getTree())[idx], fastVal2);
        if (r.stateChanged || r.treeChanged) anyMutation = true;
      }
      const tFast2 = harness.getTree();
      const best2 = readBest(tFast2);
      const avg2 = readAvg(tFast2);
      const expAvg2 = (baseVal * 2 + fastVal1 + fastVal2 * 3) / 6;
      if (hasDerivedOutputChanged(tFast1, tFast2) && matchesValOrPace(best2, fastVal2)) {
        checksPassed += 1;
      } else {
        details.push(`Setting runs 4-6 to ${fastVal2} failed best check: best=${String(best2)} (expected ${fastVal2}, catches Math.max/runs[0] bugs)`);
      }

      // Check 4: 6-run average matches exact (2*base + fast1 + 3*fast2)/6 (catches partial 2-run average!)
      if (matchesValOrPace(avg2, expAvg2) && !hasAnyBadNumericToken(tFast2)) {
        checksPassed += 1;
      } else {
        details.push(`6-run average mismatch: avg=${String(avg2)}, expected ${expAvg2.toFixed(2)} (or ${(expAvg2 / 5).toFixed(2)} min/km)`);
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
    verificationMode: 'deterministic_formula',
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
          checksTotal: 4,
        });
      }

      let checksPassed = 0;
      const checksTotal = 4;
      let anyMutation = false;

      // Check 1: Derived outputs mention >= 2 real recipe ingredients
      const out0 = extractDerivedOutputText(tree0);
      const ingredientHits = [
        /面粉|高筋|flour/i,
        /水|温水|water/i,
        /盐|salt/i,
        /酵母|yeast/i,
        /糖|蜂蜜|sugar|honey/i,
      ].filter((re) => re.test(out0)).length;
      if (ingredientHits >= 2) checksPassed += 1;
      else details.push(`Expected >=2 recipe ingredients in derived outputs, found ${ingredientHits}`);

      // Set qty = 3, collect ingredient numbers strictly from OUTPUT_COMPONENT_SET
      const r3 = setNumericControl(harness, findQty(harness.getTree())!, 3);
      if (r3.stateChanged || r3.treeChanged) anyMutation = true;
      const t3 = harness.getTree();
      const numsAt3 = Array.from(new Set(extractDerivedOutputNumbers(t3).filter((n) => n > 3 && n < 5000)));

      // Check 2: qty = 6 -> linearly doubles (>=2 ingredients) and derived output changes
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

      const doubledMatches = numsAt3.filter((n) => hasDerivedNumberCloseTo(t6, n * 2, Math.max(0.5, n * 0.02)));
      if (hasDerivedOutputChanged(t3, t6) && numsAt3.length >= 2 && doubledMatches.length >= 2) {
        checksPassed += 1;
      } else {
        details.push(`Scaling 3 -> 6 did not linearly double ingredients (base nums: ${numsAt3.slice(0, 5).join(',')})`);
      }

      // Check 3: qty = 9 -> linearly triples (>=2 ingredients)
      setNumericControl(harness, findQty(harness.getTree())!, 9);
      const t9 = harness.getTree();
      const tripledMatches = numsAt3.filter((n) => hasDerivedNumberCloseTo(t9, n * 3, Math.max(0.5, n * 0.02)));
      if (hasDerivedOutputChanged(t6, t9) && numsAt3.length >= 2 && tripledMatches.length >= 2) {
        checksPassed += 1;
      } else {
        details.push('Scaling 3 -> 9 did not linearly triple ingredients');
      }

      // Check 4: Boundary qty = 1 -> scales down to 1/3 with no NaN
      setNumericControl(harness, findQty(harness.getTree())!, 1);
      const t1 = harness.getTree();
      const thirdMatches = numsAt3.filter((n) => hasDerivedNumberCloseTo(t1, n / 3, Math.max(0.6, (n / 3) * 0.03)));
      if (!hasAnyBadNumericToken(t1) && thirdMatches.length >= 2) {
        checksPassed += 1;
      } else {
        details.push('Boundary qty=1 did not scale ingredients to 1/3 cleanly');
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
    verificationMode: 'deterministic_formula',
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

      // Strip UTC+8 / UTC-8 / GMT+0 annotations so static offset labels can NEVER pass as calculated hours!
      const extractClockNumbers = (t: VNode): number[] => {
        const nums: number[] = [];
        for (const n of extractDerivedOutputNodes(t)) {
          const cleaned = nodeDisplayText(n).replace(/(?:UTC|GMT)\s*[+-]?\s*\d+/gi, ' ');
          nums.push(...extractNumbersFromString(cleaned));
        }
        return nums;
      };
      const hasClockHour = (t: VNode, hour: number): boolean => {
        const nums = extractClockNumbers(t);
        return nums.some((n) => Math.abs(n - hour) <= 0.01);
      };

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
          checksTotal: 4,
        });
      }

      let checksPassed = 0;
      const checksTotal = 4;
      let anyMutation = false;

      // Check 1: All 3 cities present in derived outputs
      const out0 = extractDerivedOutputText(tree0);
      if (/北京|Beijing/i.test(out0) && /伦敦|London/i.test(out0) && /旧金山|San Francisco|SF/i.test(out0)) {
        checksPassed += 1;
      } else {
        details.push('Missing one or more cities (北京, 伦敦, 旧金山) in derived outputs');
      }

      // Check 2: Beijing = 15 -> London = 7 (or 8 BST), SF = 23 (or 0 PDT) — avoids 0/8 offset collision!
      const r15 = setNumericControl(harness, findHour(harness.getTree())!, 15);
      if (r15.stateChanged || r15.treeChanged) anyMutation = true;
      const t15 = harness.getTree();
      const ok15 =
        hasClockHour(t15, 15) &&
        (hasClockHour(t15, 7) || hasClockHour(t15, 8)) &&
        (hasClockHour(t15, 23) || hasClockHour(t15, 0));

      // Beijing = 22 -> London = 14 (or 15), SF = 6 (or 7) — zero collision with UTC+8/0/-8!
      const r22 = setNumericControl(harness, findHour(harness.getTree())!, 22);
      if (r22.stateChanged || r22.treeChanged) anyMutation = true;
      const t22 = harness.getTree();
      const ok22 =
        hasDerivedOutputChanged(t15, t22) &&
        hasClockHour(t22, 22) &&
        (hasClockHour(t22, 14) || hasClockHour(t22, 15)) &&
        (hasClockHour(t22, 6) || hasClockHour(t22, 7));

      if (ok15 && ok22) checksPassed += 1;
      else details.push(`Timezone conversion failed: ok15=${ok15}, ok22=${ok22}`);

      // Check 3: Wrap-around boundary Beijing = 3 -> London = 19 (or 20), SF = 11 (or 12), no negative/24+ hours
      // Note: exclude clock ranges like "07:00-23:00" when detecting negative hours!
      const r3 = setNumericControl(harness, findHour(harness.getTree())!, 3);
      if (r3.stateChanged || r3.treeChanged) anyMutation = true;
      const t3 = harness.getTree();
      const badHour = /(?:^|[^\d:])-\d+:00|\b2[4-9]:00/i.test(extractDerivedOutputText(t3));
      const ok3 =
        !badHour &&
        !hasAnyBadNumericToken(t3) &&
        hasClockHour(t3, 3) &&
        (hasClockHour(t3, 19) || hasClockHour(t3, 20)) &&
        (hasClockHour(t3, 11) || hasClockHour(t3, 12));
      if (ok3) checksPassed += 1;
      else details.push('Wrap-around at Beijing 03:00 failed (expected London 19/20 and SF 11/12 without negative/24+ hours)');

      // Check 4: Awake/overlap indicator dynamically toggles across the 24h cycle (e.g., 3am vs 22pm/23pm/16pm)
      const statusTexts = new Set<string>();
      for (const h of [3, 15, 22, 23]) {
        setNumericControl(harness, findHour(harness.getTree())!, h);
        const tH = harness.getTree();
        const awakeNodes = extractDerivedOutputNodes(tH).filter((n) =>
          /清醒|重合|共同|重叠|睡眠|休息|会议|适合|不适合|awake|overlap|asleep|meeting/i.test(nodeDisplayText(n)),
        );
        if (awakeNodes.length > 0) {
          statusTexts.add(awakeNodes.map((n) => nodeDisplayText(n)).join('|'));
        }
      }
      if (statusTexts.size >= 2) {
        checksPassed += 1;
      } else {
        details.push(`Awake/overlap status indicator missing or static across 24h sweep (uniqueStates=${statusTexts.size})`);
      }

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
    verificationMode: 'deterministic_formula',
    prompt:
      '设计仓库补货安全库存估算工具，根据日均销量(D)、补货提前期(L)与需求波动系数/标准差实时计算安全库存(SS)与再订货点(ROP = D*L + SS)。',
    requiredControls: [
      { component: ['Slider', 'Input'], minCount: 3, description: 'Daily demand, lead time, and volatility factor controls' },
    ],
    executeAndVerify(harness) {
      const details: string[] = [];
      const findCtrls = (t: VNode) => {
        const demand = findMatchingControl(t, ['Slider', 'Input'], [/日均|销量|需求|demand|sales/i]);
        const lead = findMatchingControl(t, ['Slider', 'Input'], [/提前期|前置期|交期|天数|lead/i]);
        const factor = findMatchingControl(
          t,
          ['Slider', 'Input', 'Select'],
          [/波动|系数|安全|标准差|服务水平|sigma|factor|\bz\b/i],
        );
        if (demand && lead && factor) return { demand, lead, factor };
        const all = findByComponents(t, ['Slider', 'Input', 'Select']);
        return all.length >= 3
          ? { demand: all[0], lead: all[1], factor: all[2] }
          : { demand: undefined, lead: undefined, factor: undefined };
      };
      const readRop = (t: VNode) =>
        findMetricOrTextNumber(t, [/再订货点|补货点|ROP|reorder/i]);
      const readSs = (t: VNode) =>
        findMetricOrTextNumber(t, [/安全库存|\bSS\b|safety.?stock/i], [/再订货点|ROP|reorder/i]);

      const tree0 = harness.getTree();
      const c0 = findCtrls(tree0);
      if (!c0.demand || !c0.lead || !c0.factor) {
        return detectStaticOrMissing(
          tree0,
          [/安全库存|再订货点|提前期|前置期|补货|ROP|WMS/i],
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
          checksTotal: 4,
        });
      }

      let checksPassed = 0;
      const checksTotal = 4;
      let anyMutation = false;

      const setFactorLevel = (ctrl: VNode, mode: 'low' | 'high') => {
        if (ctrl.component === 'Select') {
          const vals = extractSelectOptionValues(ctrl);
          const target = mode === 'low' ? (vals[0] ?? '1.28') : (vals[vals.length - 1] ?? '2.33');
          return harness.change(ctrl, target);
        }
        return setNumericControl(harness, ctrl, mode === 'low' ? 0 : 2);
      };

      const setWms = (d: number, l: number, fMode: 'low' | 'high') => {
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
          const r = setFactorLevel(cur3.factor, fMode);
          if (r.stateChanged || r.treeChanged) anyMutation = true;
        }
      };

      // Check 1: D=50, L=4, f=low -> ROP = D*L + SS >= 200 (and matches 200 + SS if SS displayed)
      setWms(50, 4, 'low');
      const t1 = harness.getTree();
      const rop1 = readRop(t1);
      const ss1 = readSs(t1);
      const eq1Ok = ss1 === null ? (rop1 !== null && Math.abs(rop1 - 200) <= 2) : (rop1 !== null && Math.abs(rop1 - (200 + ss1)) <= 3);
      if (rop1 !== null && rop1 >= 199 && eq1Ok && !hasAnyBadNumericToken(t1)) checksPassed += 1;
      else details.push(`At D=50, L=4, f=low expected ROP=200+SS, got ROP=${String(rop1)}, SS=${String(ss1)}`);

      // Check 2: Vary D (50 -> 100) at L=4, f=low -> ROP = 400 + SS and > rop1
      setWms(100, 4, 'low');
      const t2 = harness.getTree();
      const rop2 = readRop(t2);
      const ss2 = readSs(t2);
      const eq2Ok = ss2 === null ? (rop2 !== null && Math.abs(rop2 - 400) <= 2) : (rop2 !== null && Math.abs(rop2 - (400 + ss2)) <= 3);
      if (rop1 !== null && rop2 !== null && rop2 > rop1 && rop2 >= 399 && eq2Ok) checksPassed += 1;
      else details.push(`Increasing D 50->100 failed: rop1=${String(rop1)}, rop2=${String(rop2)}, ss2=${String(ss2)}`);

      // Check 3: Vary L (4 -> 7) at D=100, f=low -> ROP = 700 + SS and > rop2 (proves Lead Time L is used!)
      setWms(100, 7, 'low');
      const t3 = harness.getTree();
      const rop3 = readRop(t3);
      const ss3 = readSs(t3);
      const eq3Ok = ss3 === null ? (rop3 !== null && Math.abs(rop3 - 700) <= 2) : (rop3 !== null && Math.abs(rop3 - (700 + ss3)) <= 3);
      if (rop2 !== null && rop3 !== null && rop3 > rop2 && rop3 >= 699 && eq3Ok) checksPassed += 1;
      else details.push(`Increasing Lead Time L 4->7 failed: rop2=${String(rop2)}, rop3=${String(rop3)}, ss3=${String(ss3)}`);

      // Check 4: Vary volatility/service factor (low -> high) at D=100, L=7 -> SS and ROP strictly increase and ROP = 700 + SS
      setWms(100, 7, 'high');
      const t4 = harness.getTree();
      const rop4 = readRop(t4);
      const ss4 = readSs(t4);
      const eq4Ok = ss4 === null ? true : (rop4 !== null && Math.abs(rop4 - (700 + ss4)) <= 3 && (ss3 === null || ss4 > ss3));
      if (rop3 !== null && rop4 !== null && rop4 > rop3 && eq4Ok && !hasAnyBadNumericToken(t4)) checksPassed += 1;
      else details.push(`Increasing volatility factor failed: rop3=${String(rop3)}, rop4=${String(rop4)}, ss3=${String(ss3)}, ss4=${String(ss4)}`);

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
    verificationMode: 'deterministic_formula',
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
      const readRevenue = (t: VNode) =>
        findMetricOrTextNumber(t, [/总营收|营收|销售额|收入|revenue|sales/i], [/利润|margin/i]);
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
          checksTotal: 4,
        });
      }

      let checksPassed = 0;
      const checksTotal = 4;
      let anyMutation = false;

      // Check 1: Shipping = 0 -> baseline profit, margin, and revenue/margin consistency
      const r0 = setNumericControl(harness, findCtrls(harness.getTree()).shipping!, 0);
      if (r0.stateChanged || r0.treeChanged) anyMutation = true;
      const t0 = harness.getTree();
      const rev0 = readRevenue(t0);
      const prof0 = readProfit(t0);
      const marg0 = readMargin(t0);
      const marginConsistent =
        rev0 === null || rev0 <= 0
          ? true
          : prof0 !== null && marg0 !== null && Math.abs(marg0 - (prof0 / rev0) * 100) <= 2.5;
      if (prof0 !== null && marg0 !== null && marginConsistent && !hasAnyBadNumericToken(t0)) {
        checksPassed += 1;
      } else {
        details.push(`Baseline profit/margin check failed: rev=${String(rev0)}, profit=${String(prof0)}, margin=${String(marg0)}`);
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

      // Check 3: Increasing quantity changes profit cleanly
      const curQty = getNumericControlValue(findCtrls(harness.getTree()).qty!) ?? 100;
      const rQty = setNumericControl(harness, findCtrls(harness.getTree()).qty!, curQty + 100);
      if (rQty.stateChanged || rQty.treeChanged) anyMutation = true;
      const prof2 = readProfit(harness.getTree());
      if (prof2 !== null && prof1 !== null && prof2 !== prof1 && !hasAnyBadNumericToken(harness.getTree())) {
        checksPassed += 1;
      } else {
        details.push(`Increasing quantity did not update profit: prof1=${String(prof1)}, prof2=${String(prof2)}`);
      }

      // Check 4: Varying unit price/cost control MUST update profit (proves price control is wired to calculation!)
      const priceCtrl = findCtrls(harness.getTree()).price!;
      const curPrice = getNumericControlValue(priceCtrl) ?? 50;
      const maxPrice = typeof priceCtrl.props.max === 'number' ? priceCtrl.props.max : curPrice + 50;
      const minPrice = typeof priceCtrl.props.min === 'number' ? priceCtrl.props.min : 1;
      const nextPrice = curPrice + 10 <= maxPrice ? curPrice + 10 : Math.max(minPrice, curPrice - 10);
      const rPrice = setNumericControl(harness, priceCtrl, nextPrice);
      if (rPrice.stateChanged || rPrice.treeChanged) anyMutation = true;
      const prof3 = readProfit(harness.getTree());
      if (prof3 !== null && prof2 !== null && prof3 !== prof2 && !hasAnyBadNumericToken(harness.getTree())) {
        checksPassed += 1;
      } else {
        details.push(`Changing unit price/cost (${curPrice}->${nextPrice}) did not update profit: prof2=${String(prof2)}, prof3=${String(prof3)}`);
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
  // T18: CS Ticket Priority & SLA Level Calculator (Phase 00.2 Rebuilt)
  // =========================================================================
  {
    id: 'T18',
    category: 'cs',
    title: 'CS Ticket Priority & SLA Calculator',
    verificationMode: 'invariant_bounded',
    prompt:
      '设计一个客服工单优先级评分表，按紧急度(1-5)与影响面(1-5)动态计算综合优先级得分与 SLA 响应等级（如 P0/P1/P2/P3），输入升高时综合得分与响应等级须符合单调升级规律。',
    requiredControls: [
      { component: ['Slider', 'Select', 'Input'], minCount: 2, description: 'Urgency (1-5) and impact (1-5) controls' },
    ],
    executeAndVerify(harness) {
      const details: string[] = [];
      const findCtrls = (t: VNode) => ({
        urgency: findMatchingControl(t, ['Slider', 'Select', 'Input'], [/紧急|urgency/i]),
        impact: findMatchingControl(t, ['Slider', 'Select', 'Input'], [/影响|impact|范围|scope/i]),
      });

      /**
       * Strictly reads composite priority score from OUTPUT_COMPONENT_SET ONLY.
       * Excludes raw echoed urgency/impact labels and SLA P0-P4 digits.
       */
      const readPriorityScore = (t: VNode): number | null => {
        const scoreRe = /综合|优先级.*分|优先.*得分|评分|得分|分值|总分|priority.*score|composite|score/i;
        const excludeRe = /^(?:紧急度|影响面|urgency|impact)\s*[:：]?$/i;
        const nodes = extractDerivedOutputNodes(t);

        for (const n of nodes) {
          if (n.component !== 'Metric') continue;
          const lbl = `${propStr(n, 'label')} ${propStr(n, 'id')}`.trim();
          if (excludeRe.test(lbl)) continue;
          if (scoreRe.test(lbl)) {
            const valStr = propStr(n, 'value').replace(/\bP[0-4]\b/gi, '');
            const nums = extractNumbersFromString(valStr);
            if (nums.length > 0) return nums[0];
          }
        }
        for (const n of nodes) {
          if (n.component === 'Progress') {
            const lbl = `${propStr(n, 'label')} ${propStr(n, 'id')}`.trim();
            if (scoreRe.test(lbl) && typeof n.props.value === 'number') return n.props.value;
          }
        }
        for (const n of nodes) {
          if (n.component === 'Metric' || n.component === 'Progress') continue;
          const txt = nodeDisplayText(n);
          if (excludeRe.test(txt)) continue;
          if (scoreRe.test(txt)) {
            const cleaned = txt.replace(/\bP[0-4]\b/gi, '');
            const nums = extractNumbersFromString(cleaned);
            if (nums.length > 0) return nums[nums.length - 1];
          }
        }
        return null;
      };

      /**
       * Strictly reads SLA tier & ordinal severity rank from OUTPUT_COMPONENT_SET ONLY.
       * Input control labels (e.g. Slider label="紧急度") are NEVER read!
       * Higher rank = higher priority / tighter SLA (P0=4 > P1=3 > P2=2 > P3=1 > P4=0).
       */
      const parseTierFromText = (text: string): { rank: number; label: string } | null => {
        // Explicit P0..P4 tokens (ignore multi-tier static legends listing >=2 P-levels together!)
        const pMatches = text.match(/\bP([0-4])\b/gi);
        if (pMatches && pMatches.length > 0) {
          const uniqueLevels = new Set(pMatches.map((m) => m.toUpperCase()));
          if (uniqueLevels.size === 1) {
            const code = Array.from(uniqueLevels)[0];
            const lvl = Number(code.slice(1));
            return { rank: 4 - lvl, label: code };
          }
          // Static legend listing P0/P1/P2/P3 together -> ignore!
          return null;
        }
        // Reject static legend strings mentioning both high and low tiers simultaneously
        const hasHighWord = /特级|最高|极高|严重|critical|urgent/i.test(text);
        const hasLowWord = /低优先|低级|普通|常规|low|normal/i.test(text);
        if (hasHighWord && hasLowWord) return null;

        if (/特级|最高|极高|critical|sev.?0|s0/i.test(text)) return { rank: 4, label: 'CRITICAL' };
        if (/高优先|高级|严重|high|sev.?1|s1/i.test(text)) return { rank: 3, label: 'HIGH' };
        if (/中优先|中等|中级|medium|sev.?2|s2/i.test(text)) return { rank: 2, label: 'MEDIUM' };
        if (/低优先|低级|普通|常规|low|normal|sev.?3|s3/i.test(text)) return { rank: 1, label: 'LOW' };
        return null;
      };

      const readSlaTier = (t: VNode): { rank: number; label: string } | null => {
        const slaLabelRe = /SLA|等级|级别|响应|tier|level|优先级|priority/i;
        const nodes = extractDerivedOutputNodes(t);

        // Pass 1: Metric / Badge / Alert with SLA/level/priority label (check value/label specifically)
        for (const n of nodes) {
          if (n.component === 'Metric') {
            const lbl = `${propStr(n, 'label')} ${propStr(n, 'id')}`;
            if (slaLabelRe.test(lbl)) {
              const parsed = parseTierFromText(propStr(n, 'value')) ?? parseTierFromText(propStr(n, 'hint'));
              if (parsed) return parsed;
            }
          }
          if (n.component === 'Badge') {
            const parsed = parseTierFromText(propStr(n, 'label'));
            if (parsed) return parsed;
          }
        }
        // Pass 2: Alert / Text explicitly containing SLA/level context
        for (const n of nodes) {
          if (n.component === 'Alert' || n.component === 'Text') {
            const txt = nodeDisplayText(n);
            if (slaLabelRe.test(txt) || /\bP[0-4]\b/i.test(txt)) {
              const parsed = parseTierFromText(txt);
              if (parsed) return parsed;
            }
          }
        }
        return null;
      };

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
          checksTotal: 6,
        });
      }

      const setLevel = (ctrl: VNode, val1to5: number): DispatchOutcome => {
        if (ctrl.component === 'Select') {
          const vals = extractSelectOptionValues(ctrl);
          // Match option containing exact digit, or map 1..5 proportionally to option index
          const exact = vals.find((v) => v.trim() === String(val1to5));
          if (exact !== undefined) return harness.change(ctrl, exact);
          const idx = Math.min(vals.length - 1, Math.max(0, Math.round(((val1to5 - 1) / 4) * (vals.length - 1))));
          return harness.change(ctrl, vals[idx] ?? String(val1to5));
        }
        const minV = typeof ctrl.props.min === 'number' ? ctrl.props.min : 1;
        const maxV = typeof ctrl.props.max === 'number' ? ctrl.props.max : 5;
        const clamped = Math.min(maxV, Math.max(minV, val1to5));
        return setNumericControl(harness, ctrl, clamped);
      };

      let anyMutation = false;
      const probe = (u: number, imp: number) => {
        const r1 = setLevel(findCtrls(harness.getTree()).urgency!, u);
        const r2 = setLevel(findCtrls(harness.getTree()).impact!, imp);
        if (r1.stateChanged || r1.treeChanged || r2.stateChanged || r2.treeChanged) anyMutation = true;
        const t = harness.getTree();
        return {
          u,
          imp,
          score: readPriorityScore(t),
          tier: readSlaTier(t),
          outputText: extractDerivedOutputText(t),
          badNum: hasAnyBadNumericToken(t),
        };
      };

      // Probe 6 required combinations: low, urgency-only, impact-only, mid, asymmetric boundary, high
      const pLow = probe(1, 1);
      const pUOnly = probe(5, 1);
      const pIOnly = probe(1, 5);
      const pMid = probe(3, 3);
      const pAsym = probe(4, 2);
      const pHigh = probe(5, 5);
      const allProbes = [pLow, pUOnly, pIOnly, pMid, pAsym, pHigh];

      if (!anyMutation) {
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'STATE_UNCHANGED_ON_INTERACTION',
          details: ['Urgency/impact controls did not mutate state'],
          checksPassed: 0,
          checksTotal: 6,
        });
      }

      let checksPassed = 0;
      const checksTotal = 6;
      const outputUnchanged = pLow.outputText === pHigh.outputText && pLow.outputText === pMid.outputText;

      // Check 1: Composite priority score exists in derived output components across all 6 probes
      const allScoresPresent = allProbes.every((p) => p.score !== null && !p.badNum);
      if (allScoresPresent) {
        checksPassed += 1;
      } else {
        details.push(
          `Derived composite priority score missing in output components: scores=${JSON.stringify(allProbes.map((p) => [p.u, p.imp, p.score]))}`,
        );
      }

      // Check 2: SLA tier exists in derived output components & derived output actually mutates
      const allTiersPresent = allProbes.every((p) => p.tier !== null);
      if (allTiersPresent && !outputUnchanged) {
        checksPassed += 1;
      } else {
        details.push(
          `Derived SLA tier missing or output unchanged: tiers=${JSON.stringify(allProbes.map((p) => [p.u, p.imp, p.tier?.label ?? null]))}, outputUnchanged=${outputUnchanged}`,
        );
      }

      // Check 3: Urgency-only strict monotonicity: score(5,1) > score(1,1)
      if (pUOnly.score !== null && pLow.score !== null && pUOnly.score > pLow.score) {
        checksPassed += 1;
      } else {
        details.push(`Urgency-only monotonicity failed: score(1,1)=${String(pLow.score)} -> score(5,1)=${String(pUOnly.score)}`);
      }

      // Check 4: Impact-only strict monotonicity: score(1,5) > score(1,1)
      if (pIOnly.score !== null && pLow.score !== null && pIOnly.score > pLow.score) {
        checksPassed += 1;
      } else {
        details.push(`Impact-only monotonicity failed: score(1,1)=${String(pLow.score)} -> score(1,5)=${String(pIOnly.score)}`);
      }

      // Check 5: Overall diagonal & dominance monotonicity: score(5,5) > score(3,3) > score(1,1) and >= max(edges)
      if (
        pLow.score !== null &&
        pMid.score !== null &&
        pHigh.score !== null &&
        pUOnly.score !== null &&
        pIOnly.score !== null &&
        pHigh.score > pMid.score &&
        pMid.score > pLow.score &&
        pHigh.score >= Math.max(pUOnly.score, pIOnly.score) &&
        pHigh.score > Math.min(pUOnly.score, pIOnly.score)
      ) {
        checksPassed += 1;
      } else {
        details.push(
          `Composite score monotonicity failed: (1,1)=${String(pLow.score)}, (3,3)=${String(pMid.score)}, (5,5)=${String(pHigh.score)}, (5,1)=${String(pUOnly.score)}, (1,5)=${String(pIOnly.score)}`,
        );
      }

      // Check 6: SLA tier monotonic escalation & multi-tier transitions (rejects fixed P3, inverted tiers, 2-tier stubs!)
      const distinctTiers = new Set(allProbes.map((p) => p.tier?.label).filter(Boolean));
      const tierMonotonic =
        pLow.tier !== null &&
        pMid.tier !== null &&
        pHigh.tier !== null &&
        pUOnly.tier !== null &&
        pIOnly.tier !== null &&
        pHigh.tier.rank > pLow.tier.rank &&
        pHigh.tier.rank >= pMid.tier.rank &&
        pMid.tier.rank >= pLow.tier.rank &&
        pUOnly.tier.rank >= pLow.tier.rank &&
        pIOnly.tier.rank >= pLow.tier.rank &&
        distinctTiers.size >= 3;
      if (tierMonotonic) {
        checksPassed += 1;
      } else {
        details.push(
          `SLA tier escalation/multi-level check failed: (1,1)=${pLow.tier?.label}, (5,1)=${pUOnly.tier?.label}, (1,5)=${pIOnly.tier?.label}, (3,3)=${pMid.tier?.label}, (4,2)=${pAsym.tier?.label}, (5,5)=${pHigh.tier?.label} (distinctTiers=${distinctTiers.size})`,
        );
      }

      const semanticOk = checksPassed === checksTotal;
      let failureCategory: FailureCategory = null;
      if (!semanticOk) {
        if (outputUnchanged) failureCategory = 'STATIC_OR_UNCHANGED_OUTPUT';
        else if (!allScoresPresent || (pLow.score !== null && pHigh.score !== null && pHigh.score <= pLow.score)) {
          failureCategory = 'WRONG_FORMULA';
        } else {
          failureCategory = 'WRONG_CONDITIONAL_LOGIC';
        }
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
  // T19: Quadratic Equation Discriminant & Roots Calculator
  // =========================================================================
  {
    id: 'T19',
    category: 'math',
    title: 'Quadratic Discriminant & Roots Calculator',
    verificationMode: 'deterministic_formula',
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
      if (
        hasDerivedNumberCloseTo(t1, 1, 0.05) &&
        hasDerivedNumberCloseTo(t1, 2, 0.05) &&
        hasDerivedNumberCloseTo(t1, 3, 0.05)
      ) {
        checksPassed += 1;
      } else {
        details.push('a=1,b=-5,c=6 expected derived Δ=1 and roots 2, 3');
      }

      // Check 2: a=1, b=-4, c=4 -> Δ=0, double root=2
      setABC(1, -4, 4);
      const t2 = harness.getTree();
      if (
        hasDerivedOutputChanged(t1, t2) &&
        hasDerivedNumberCloseTo(t2, 0, 0.05) &&
        hasDerivedNumberCloseTo(t2, 2, 0.05)
      ) {
        checksPassed += 1;
      } else {
        details.push('a=1,b=-4,c=4 expected derived Δ=0 and double root 2');
      }

      // Check 3: a=1, b=0, c=4 -> Δ=-16, dynamic no-real-roots indicator in CHANGED output, no NaN
      setABC(1, 0, 4);
      const t3 = harness.getTree();
      const chNoReal = extractChangedOutputText(t1, t3);
      if (
        hasDerivedNumberCloseTo(t3, -16, 0.05) &&
        /无实根|无实数根|虚根|复数|no real/i.test(chNoReal) &&
        !hasAnyBadNumericToken(t3)
      ) {
        checksPassed += 1;
      } else {
        details.push('a=1,b=0,c=4 expected derived Δ=-16 and dynamic no-real-roots indicator without NaN');
      }

      // Check 4: Boundary a=0, b=2, c=-6 -> linear degradation (root x=3 or dynamic linear indicator) & no NaN
      setABC(0, 2, -6);
      const t4 = harness.getTree();
      const chLinear = extractChangedOutputText(t3, t4);
      if (
        !hasAnyBadNumericToken(t4) &&
        (hasDerivedNumberCloseTo(t4, 3, 0.05) || /一次|线性|退化|linear/i.test(chLinear))
      ) {
        checksPassed += 1;
      } else {
        details.push('a=0,b=2,c=-6 boundary failed: expected linear root 3 or dynamic linear-degradation indicator without NaN');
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
  // T20: 3-Question Interactive Data Structure Quiz (Phase 00.2 Rebuilt)
  // =========================================================================
  {
    id: 'T20',
    category: 'quiz',
    title: '3-Question Data Structure Quiz',
    verificationMode: 'deterministic_formula',
    prompt:
      '设计一个 3 题交互式数据结构小测验，包含以下 3 道独立题目：1）栈（Stack）的存取原则（正确：后进先出 LIFO）；2）有序数组二分查找的时间复杂度（正确：O(log n)）；3）队列（Queue）的存取原则（正确：先进先出 FIFO）。每题提供可辨识的候选答案，支持独立选择与修改、即时正确计分（重复选择不重复计分）并展示关联对应题目的错题/解析反馈。',
    requiredControls: [
      { component: ['Select', 'Button'], minCount: 3, description: '3 independent question answer groups (Select or Button groups)' },
    ],
    executeAndVerify(harness) {
      const details: string[] = [];

      interface DiscoveredOption {
        label: string;
        value: string;
        kind: 'select' | 'button';
        selectIndex?: number;
        buttonIndex?: number;
      }
      interface DiscoveredQuestion {
        contextText: string;
        options: DiscoveredOption[];
      }

      const isActionBtn = (b: VNode) =>
        /重置|reset|清空|clear|提交|submit|评分|判分|grade/i.test(`${propStr(b, 'label')} ${propStr(b, 'id')}`);

      const isGenericStubButton = (label: string) =>
        /^(?:按钮|button|btn|点击|click)\s*#?\d*$/i.test(label.trim());

      const getChoiceButtons = (t: VNode) =>
        findByComponents(t, 'Button').filter((b) => !isActionBtn(b));

      /**
       * Discovers 3 independent questions from either Select controls or grouped option Buttons.
       * Explicitly rejects flat 6-button click-counter stubs with no distinct question structure.
       */
      const discoverQuestions = (t: VNode): { mode: 'select' | 'button' | 'none'; questions: DiscoveredQuestion[] } => {
        const selects = findByComponents(t, 'Select');
        if (selects.length >= 3) {
          const qs: DiscoveredQuestion[] = selects.slice(0, 3).map((sel, idx) => {
            const opts = extractSelectOptions(sel).filter(
              (o) => !/^(?:请选择|select|choose|--|未选择|\s*)$/i.test(o.label.trim()) && o.value.trim() !== '',
            );
            return {
              contextText: `${propStr(sel, 'label')} ${propStr(sel, 'placeholder')} ${opts.map((o) => o.label).join(' ')}`.trim(),
              options: opts.map((o) => ({
                label: o.label,
                value: o.value,
                kind: 'select' as const,
                selectIndex: idx,
              })),
            };
          });
          return { mode: 'select', questions: qs };
        }

        // Button-group discovery: look for 3 container subtrees each holding >=2 choice buttons
        const allChoiceBtns = getChoiceButtons(t);
        if (allChoiceBtns.length < 6) {
          return { mode: 'none', questions: [] };
        }

        // Map each button node reference to its global index among choice buttons
        const btnIndexMap = new Map<VNode, number>();
        allChoiceBtns.forEach((b, i) => btnIndexMap.set(b, i));

        // Find minimal container nodes that each contain >=2 and < allChoiceBtns.length choice buttons
        // and whose button sets are pairwise disjoint
        const candidateGroups: Array<{ node: VNode; btns: VNode[]; text: string }> = [];
        const collectGroups = (node: VNode) => {
          const subBtns = getChoiceButtons(node);
          if (subBtns.length >= 2 && subBtns.length < allChoiceBtns.length) {
            // Check if a child container already splits these buttons into multiple groups
            const childGroups = (node.children ?? []).filter((ch) => getChoiceButtons(ch).length >= 2);
            if (childGroups.length >= 2) {
              for (const ch of node.children ?? []) collectGroups(ch);
              return;
            }
            const ctxText = walkVNodes(node)
              .filter((n) => n.component === 'Heading' || n.component === 'Text' || n.component === 'Button')
              .map((n) => nodeDisplayText(n))
              .join(' ');
            candidateGroups.push({ node, btns: subBtns, text: ctxText });
            return;
          }
          for (const ch of node.children ?? []) collectGroups(ch);
        };
        collectGroups(t);

        if (candidateGroups.length >= 3) {
          const qs: DiscoveredQuestion[] = candidateGroups.slice(0, 3).map((g) => ({
            contextText: g.text,
            options: g.btns.map((b) => ({
              label: propStr(b, 'label') || nodeDisplayText(b),
              value: propStr(b, 'label') || nodeDisplayText(b),
              kind: 'button' as const,
              buttonIndex: btnIndexMap.get(b) ?? 0,
            })),
          }));
          return { mode: 'button', questions: qs };
        }

        return { mode: 'none', questions: [] };
      };

      /**
       * Strictly reads quiz score from OUTPUT_COMPONENT_SET ONLY.
       * Excludes click counters and input controls.
       */
      const readQuizScore = (t: VNode): number | null => {
        const scoreRe = /得分|分数|成绩|答对|正确数|总分|score|correct/i;
        const excludeRe = /点击|click|总题数/i;
        const nodes = extractDerivedOutputNodes(t);

        for (const n of nodes) {
          if (n.component !== 'Metric') continue;
          const lbl = `${propStr(n, 'label')} ${propStr(n, 'id')}`;
          if (excludeRe.test(lbl)) continue;
          if (scoreRe.test(lbl)) {
            const valStr = propStr(n, 'value');
            const slash = /(-?\d+(?:\.\d+)?)\s*\//.exec(valStr);
            if (slash) return Number(slash[1]);
            const nums = extractNumbersFromString(valStr);
            if (nums.length > 0) return nums[0];
          }
        }
        for (const n of nodes) {
          if (n.component === 'Progress') {
            const lbl = `${propStr(n, 'label')} ${propStr(n, 'id')}`;
            if (scoreRe.test(lbl) && !excludeRe.test(lbl) && typeof n.props.value === 'number') {
              return n.props.value;
            }
          }
        }
        for (const n of nodes) {
          if (n.component === 'Metric' || n.component === 'Progress') continue;
          const txt = nodeDisplayText(n);
          if (excludeRe.test(txt)) continue;
          if (scoreRe.test(txt)) {
            const slash = /(-?\d+(?:\.\d+)?)\s*\//.exec(txt);
            if (slash) return Number(slash[1]);
            const nums = extractNumbersFromString(txt);
            if (nums.length > 0) return nums[0];
          }
        }
        return null;
      };

      const tree0 = harness.getTree();
      const disc0 = discoverQuestions(tree0);

      if (disc0.mode === 'none' || disc0.questions.length < 3) {
        return detectStaticOrMissing(
          tree0,
          [/测验|数据结构|题目|得分|quiz|栈|队列|二分/i],
          details,
          'Could not discover 3 distinct independent question groups with candidate answers (flat click buttons rejected)',
        );
      }

      // Reject stub questions whose options are generic "按钮 1..6" or < 2 distinct options
      const validStructure = disc0.questions.every((q) => {
        const uniqueLabels = new Set(q.options.map((o) => o.label.trim()).filter(Boolean));
        const hasGenericOnly = q.options.every((o) => isGenericStubButton(o.label));
        return uniqueLabels.size >= 2 && !hasGenericOnly;
      });
      if (!validStructure) {
        details.push('Quiz questions lack >=2 distinct meaningful candidate answers (generic stub buttons rejected)');
        return makeResult({
          requiredControlsPresent: false,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'MISSING_REQUIRED_CONTROLS',
          details,
          checksPassed: 0,
          checksTotal: 8,
        });
      }

      // Check that interactive controls are wired
      const controlsWired =
        disc0.mode === 'select'
          ? findByComponents(tree0, 'Select').slice(0, 3).every(hasInteractiveEvents)
          : getChoiceButtons(tree0).every(hasInteractiveEvents);
      if (!controlsWired) {
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          failureCategory: 'NO_CALLBACK_OR_STATIC',
          details: ['Quiz answer controls lack wired event callbacks'],
          checksPassed: 0,
          checksTotal: 8,
        });
      }

      let anyMutation = false;
      const submitIfPresent = () => {
        const sub = findMatchingControl(harness.getTree(), 'Button', [/提交|评分|判分|查看成绩|submit|grade/i]);
        if (sub && !isControlDisabled(sub) && hasInteractiveEvents(sub)) {
          const r = harness.click(sub);
          if (r.stateChanged || r.treeChanged) anyMutation = true;
        }
      };

      const pickOption = (qIdx: number, optLabelOrVal: string) => {
        const curDisc = discoverQuestions(harness.getTree());
        const q = curDisc.questions[qIdx];
        if (!q) return false;
        const opt = q.options.find((o) => o.value === optLabelOrVal || o.label === optLabelOrVal);
        if (!opt) return false;
        if (opt.kind === 'select' && opt.selectIndex !== undefined) {
          const sel = findByComponents(harness.getTree(), 'Select')[opt.selectIndex];
          if (!sel) return false;
          const r = harness.change(sel, opt.value);
          if (r.stateChanged || r.treeChanged) anyMutation = true;
          return r.ok;
        }
        if (opt.kind === 'button' && opt.buttonIndex !== undefined) {
          const btn = getChoiceButtons(harness.getTree())[opt.buttonIndex];
          if (!btn || isControlDisabled(btn)) return false;
          const r = harness.click(btn);
          if (r.stateChanged || r.treeChanged) anyMutation = true;
          return r.ok;
        }
        return false;
      };

      // Match the 3 deterministic standard Data Structure questions (order-independent!)
      interface StandardMatch {
        qIdx: number;
        topic: 'stack' | 'binary_search' | 'queue';
        rightOpt: DiscoveredOption;
        wrongOpt: DiscoveredOption;
        feedbackRe: RegExp;
      }

      const matchStandardQuestion = (q: DiscoveredQuestion, qIdx: number): StandardMatch | null => {
        const ctx = q.contextText;
        // Q1: Stack -> LIFO
        if (/栈|\bstack\b/i.test(ctx) && !/队列|\bqueue\b/i.test(ctx)) {
          const rightOpt = q.options.find((o) => /后进先出|LIFO/i.test(o.label) && !/先进先出|FIFO/i.test(o.label));
          const wrongOpt = q.options.find((o) => o !== rightOpt && !/后进先出|LIFO/i.test(o.label));
          if (rightOpt && wrongOpt) {
            return {
              qIdx,
              topic: 'stack',
              rightOpt,
              wrongOpt,
              feedbackRe: new RegExp(`第\\s*${qIdx + 1}\\s*题|Q\\s*${qIdx + 1}|题\\s*${qIdx + 1}|栈|stack|LIFO|后进先出`, 'i'),
            };
          }
        }
        // Q2: Binary Search -> O(log n)
        if (/二分|binary\s*search/i.test(ctx)) {
          const rightOpt = q.options.find((o) => /O\s*\(\s*log\s*n\s*\)|对数/i.test(o.label));
          const wrongOpt = q.options.find((o) => o !== rightOpt && !/O\s*\(\s*log\s*n\s*\)|对数/i.test(o.label));
          if (rightOpt && wrongOpt) {
            return {
              qIdx,
              topic: 'binary_search',
              rightOpt,
              wrongOpt,
              feedbackRe: new RegExp(`第\\s*${qIdx + 1}\\s*题|Q\\s*${qIdx + 1}|题\\s*${qIdx + 1}|二分|binary|log\\s*n`, 'i'),
            };
          }
        }
        // Q3: Queue -> FIFO
        if (/队列|\bqueue\b/i.test(ctx) && !/栈|\bstack\b/i.test(ctx)) {
          const rightOpt = q.options.find((o) => /先进先出|FIFO/i.test(o.label) && !/后进先出|LIFO/i.test(o.label));
          const wrongOpt = q.options.find((o) => o !== rightOpt && !/先进先出|FIFO/i.test(o.label));
          if (rightOpt && wrongOpt) {
            return {
              qIdx,
              topic: 'queue',
              rightOpt,
              wrongOpt,
              feedbackRe: new RegExp(`第\\s*${qIdx + 1}\\s*题|Q\\s*${qIdx + 1}|题\\s*${qIdx + 1}|队列|queue|FIFO|先进先出`, 'i'),
            };
          }
        }
        return null;
      };

      const matched = disc0.questions.map((q, i) => matchStandardQuestion(q, i));
      const allStandardMatched =
        matched.every((m): m is StandardMatch => m !== null) &&
        new Set(matched.map((m) => m.topic)).size === 3;

      // ---------------------------------------------------------------------
      // Path B: Open-Ended Custom Quiz Questions -> structural/idempotency
      // checks first (reject fakes!), then flag `needsReview` (NEVER fullTaskSucceeded!)
      // ---------------------------------------------------------------------
      if (!allStandardMatched) {
        // Test structural non-fake properties: score exists, repeat-click idempotent, score changes across options
        const scoresObserved: number[] = [];
        for (const optIdx of [0, 1]) {
          for (let q = 0; q < 3; q++) {
            const opts = discoverQuestions(harness.getTree()).questions[q]?.options ?? [];
            const target = opts[Math.min(optIdx, opts.length - 1)];
            if (target) pickOption(q, target.value);
          }
          submitIfPresent();
          const sc = readQuizScore(harness.getTree());
          if (sc !== null) scoresObserved.push(sc);
        }

        if (!anyMutation) {
          return makeResult({
            requiredControlsPresent: true,
            interactionSucceeded: false,
            semanticCorrectnessSucceeded: false,
            failureCategory: 'STATE_UNCHANGED_ON_INTERACTION',
            details: ['Selecting quiz options produced zero mutations'],
            checksPassed: 0,
            checksTotal: 8,
          });
        }

        // Check repeat-click idempotency on the SAME option (select q0Opt0 once, record score, then select q0Opt0 twice more)
        const q0Opt0 = discoverQuestions(harness.getTree()).questions[0]?.options[0];
        if (q0Opt0) {
          pickOption(0, q0Opt0.value);
          submitIfPresent();
        }
        const scoreBeforeRepeat = readQuizScore(harness.getTree());
        if (q0Opt0) {
          pickOption(0, q0Opt0.value);
          submitIfPresent();
          pickOption(0, q0Opt0.value);
          submitIfPresent();
        }
        const scoreAfterRepeat = readQuizScore(harness.getTree());

        if (scoreBeforeRepeat === null || scoreAfterRepeat === null) {
          details.push('Quiz lacks a readable score output component');
          return makeResult({
            requiredControlsPresent: true,
            interactionSucceeded: true,
            semanticCorrectnessSucceeded: false,
            failureCategory: 'STATIC_OR_UNCHANGED_OUTPUT',
            details,
            checksPassed: 0,
            checksTotal: 8,
          });
        }
        if (scoreAfterRepeat !== scoreBeforeRepeat) {
          details.push(`Repeat selection inflated/mutated score (${scoreBeforeRepeat} -> ${scoreAfterRepeat})`);
          return makeResult({
            requiredControlsPresent: true,
            interactionSucceeded: true,
            semanticCorrectnessSucceeded: false,
            failureCategory: 'WRONG_FORMULA',
            details,
            checksPassed: 0,
            checksTotal: 8,
          });
        }
        if (new Set(scoresObserved).size < 2) {
          details.push(`Quiz score never changed across distinct answer selections (${JSON.stringify(scoresObserved)})`);
          return makeResult({
            requiredControlsPresent: true,
            interactionSucceeded: true,
            semanticCorrectnessSucceeded: false,
            failureCategory: 'STATIC_OR_UNCHANGED_OUTPUT',
            details,
            checksPassed: 0,
            checksTotal: 8,
          });
        }

        details.push(
          'Open-ended quiz questions do not match deterministic answer key; structural & idempotency checks passed, requires human review (cannot auto-mark fullTaskSucceeded)',
        );
        return makeResult({
          requiredControlsPresent: true,
          interactionSucceeded: true,
          semanticCorrectnessSucceeded: false,
          semanticStatus: 'needsReview',
          failureCategory: 'NEEDS_HUMAN_REVIEW',
          details,
          checksPassed: 3,
          checksTotal: 8,
        });
      }

      // ---------------------------------------------------------------------
      // Path A: Deterministic 3-Question Verification (All 8 Required Checks)
      // ---------------------------------------------------------------------
      const [m0, m1, m2] = matched as [StandardMatch, StandardMatch, StandardMatch];
      const setAnswers = (a0: boolean, a1: boolean, a2: boolean) => {
        pickOption(m0.qIdx, a0 ? m0.rightOpt.value : m0.wrongOpt.value);
        pickOption(m1.qIdx, a1 ? m1.rightOpt.value : m1.wrongOpt.value);
        pickOption(m2.qIdx, a2 ? m2.rightOpt.value : m2.wrongOpt.value);
        submitIfPresent();
      };

      let checksPassed = 0;
      const checksTotal = 8;

      // Check 1: All wrong (W, W, W) -> score MUST be 0
      setAnswers(false, false, false);
      const scoreWWW = readQuizScore(harness.getTree());
      // Repeat wrong click twice to verify wrong clicks NEVER increment score!
      pickOption(m0.qIdx, m0.wrongOpt.value);
      pickOption(m0.qIdx, m0.wrongOpt.value);
      submitIfPresent();
      const scoreWWWRepeat = readQuizScore(harness.getTree());
      if (scoreWWW === 0 && scoreWWWRepeat === 0) {
        checksPassed += 1;
      } else {
        details.push(`All-wrong (W,W,W) expected score=0 (and stable on repeat), got ${String(scoreWWW)} -> ${String(scoreWWWRepeat)}`);
      }

      // Check 2: Partial 1/3 (R, W, W) -> score > 0, and independent Q2/Q3 checks (W,R,W) & (W,W,R) match 1/3 score!
      setAnswers(true, false, false);
      const scoreRWW = readQuizScore(harness.getTree());

      // Check 3: Repeat-click idempotency on RIGHT answer (defeats score += 1 double-counting!)
      pickOption(m0.qIdx, m0.rightOpt.value);
      submitIfPresent();
      pickOption(m0.qIdx, m0.rightOpt.value);
      submitIfPresent();
      const scoreRWWRepeat = readQuizScore(harness.getTree());
      if (scoreRWW !== null && scoreRWW > 0 && scoreRWWRepeat === scoreRWW) {
        checksPassed += 1;
      } else {
        details.push(`Repeat-selection idempotency failed on Q1 right answer: ${String(scoreRWW)} -> ${String(scoreRWWRepeat)}`);
      }

      // Independent Q2 & Q3 single-correct checks
      setAnswers(false, true, false);
      const scoreWRW = readQuizScore(harness.getTree());
      setAnswers(false, false, true);
      const scoreWWR = readQuizScore(harness.getTree());
      if (
        scoreRWW !== null &&
        scoreWRW !== null &&
        scoreWWR !== null &&
        scoreRWW > 0 &&
        Math.abs(scoreWRW - scoreRWW) <= 1 &&
        Math.abs(scoreWWR - scoreRWW) <= 1
      ) {
        checksPassed += 1;
      } else {
        details.push(`Independent 1/3 scoring failed: RWW=${String(scoreRWW)}, WRW=${String(scoreWRW)}, WWR=${String(scoreWWR)}`);
      }

      // Check 4: Partial 2/3 (R, R, W) -> strictly greater than 1/3 (~2x)
      setAnswers(true, true, false);
      const scoreRRW = readQuizScore(harness.getTree());
      if (scoreRWW !== null && scoreRRW !== null && scoreRRW > scoreRWW && Math.abs(scoreRRW - scoreRWW * 2) <= 2) {
        checksPassed += 1;
      } else {
        details.push(`Partial 2/3 scoring failed: RWW=${String(scoreRWW)}, RRW=${String(scoreRRW)}`);
      }

      // Check 5: All right (R, R, R) -> full score (> 2/3, exact 3 or 100)
      setAnswers(true, true, true);
      const treeAllRight = harness.getTree();
      const scoreRRR = readQuizScore(treeAllRight);
      const fullScoreValid =
        scoreRRR !== null &&
        scoreRRW !== null &&
        scoreRRR > scoreRRW &&
        (Math.abs(scoreRRR - 3) <= 0.01 || Math.abs(scoreRRR - 100) <= 0.5 || Math.abs(scoreRRR - 30) <= 0.5 || Math.abs(scoreRRR - scoreRWW! * 3) <= 2);
      if (fullScoreValid && !hasAnyBadNumericToken(treeAllRight)) {
        checksPassed += 1;
      } else {
        details.push(`All-right (R,R,R) full score failed: RRW=${String(scoreRRW)}, RRR=${String(scoreRRR)}`);
      }

      // Check 6: Modifying an answer from right -> wrong -> right recalculates score accurately!
      pickOption(m1.qIdx, m1.wrongOpt.value);
      submitIfPresent();
      const scoreAfterDowngrade = readQuizScore(harness.getTree());
      pickOption(m1.qIdx, m1.rightOpt.value);
      submitIfPresent();
      const scoreAfterRestore = readQuizScore(harness.getTree());
      if (
        scoreAfterDowngrade !== null &&
        scoreAfterRestore !== null &&
        scoreRRW !== null &&
        scoreRRR !== null &&
        Math.abs(scoreAfterDowngrade - scoreRRW) <= 1 &&
        Math.abs(scoreAfterRestore - scoreRRR) <= 0.5
      ) {
        checksPassed += 1;
      } else {
        details.push(
          `Answer modification recalculation failed: RRR=${String(scoreRRR)} -> downgrade=${String(scoreAfterDowngrade)} (expected ${String(scoreRRW)}) -> restore=${String(scoreAfterRestore)}`,
        );
      }

      // Check 7 & 8: Wrong-answer feedback is question-specific (distinguishes Q1 wrong vs Q2 wrong vs Q3 wrong!)
      setAnswers(false, true, true);
      const treeQ1Wrong = harness.getTree();
      const fbQ1 = extractChangedOutputText(treeAllRight, treeQ1Wrong);

      setAnswers(true, false, true);
      const treeQ2Wrong = harness.getTree();
      const fbQ2 = extractChangedOutputText(treeAllRight, treeQ2Wrong);

      setAnswers(true, true, false);
      const treeQ3Wrong = harness.getTree();
      const fbQ3 = extractChangedOutputText(treeAllRight, treeQ3Wrong);

      const q1Linked = m0.feedbackRe.test(fbQ1);
      const q2Linked = m1.feedbackRe.test(fbQ2);
      const q3Linked = m2.feedbackRe.test(fbQ3);
      if (q1Linked && q2Linked && q3Linked) {
        checksPassed += 1;
      } else {
        details.push(`Question-linked wrong-answer feedback missing: q1=${q1Linked}, q2=${q2Linked}, q3=${q3Linked}`);
      }

      if (fbQ1.length > 0 && fbQ2.length > 0 && fbQ3.length > 0 && fbQ1 !== fbQ2 && fbQ2 !== fbQ3 && fbQ1 !== fbQ3) {
        checksPassed += 1;
      } else {
        details.push('Wrong-answer feedback did not differ distinctly across Q1-wrong, Q2-wrong, and Q3-wrong');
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
];

export const TASK_CONTRACTS_BY_ID: ReadonlyMap<string, TaskContract> = new Map(
  TASK_CONTRACTS_20.map((t) => [t.id, t]),
);

export function getTaskContract(taskId: string): TaskContract | undefined {
  return TASK_CONTRACTS_BY_ID.get(taskId);
}
