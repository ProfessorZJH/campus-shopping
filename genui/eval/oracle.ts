/**
 * Phase 06 Independent Deterministic Oracle Verifier (Strict Semantic Edition).
 *
 * Core credibility invariants:
 * 1. NEVER asks the model to self-grade.
 * 2. NEVER marks `interactiveCorrect = true` merely because `dispatchEvent` returned `ok`.
 * 3. Every interactive task MUST declare >= 2 semantic interaction steps with real
 *    before-vs-after state/output change checks. Otherwise returns `NEEDS_REVIEW`.
 * 4. Defeats hardcoded outputs (e.g. `999`), wrong formulas (`total * people`),
 *    empty handlers (`() => {}`), no-op updates (`setQty(qty)`), broken linkage,
 *    and wrong update directions.
 * 5. Distinguishes business output nodes from interactive control input echoes so
 *    a slider label changing does NOT mask a stuck/hardcoded calculation.
 * 6. Security checks execute on BOTH raw source and rendered VNode tree. Callers
 *    that skip the oracle MUST record `securityPassed: 'NOT_RUN'`.
 */

import {
  PROTOCOL_VERSION_TAG,
  type ProgramUpdate,
  type StateIdentity,
  type VNode,
} from '../protocol/index.ts';
import type { QuickJsSandboxHost } from '../runtime/quickjsSandbox.ts';
import type { EvalOracleSpec, OracleInteractionStep } from './dataset.ts';

const INTERACTIVE_COMPONENTS = new Set(['Button', 'Slider', 'Input', 'Select', 'Checkbox']);

export type OracleStatus = 'PASS' | 'FAIL' | 'NEEDS_REVIEW';

export interface ControlRef {
  readonly id: string;
  readonly component: string;
  readonly label: string;
  readonly eventName: string;
  readonly eventId: string;
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  readonly value?: string | number | boolean;
  readonly checked?: boolean;
  readonly options?: ReadonlyArray<{ label: string; value: string }>;
  readonly firstOptionValue?: string;
}

export interface OracleStepReport {
  readonly stepIndex: number;
  readonly description: string;
  readonly status: OracleStatus;
  readonly targetComponent: string | null;
  readonly targetLabel: string | null;
  readonly eventId: string | null;
  readonly payload: string | number | boolean | null;
  readonly beforeBusinessText: string;
  readonly afterBusinessText: string;
  readonly businessOutputChanged: boolean;
  readonly linkageChanged: boolean;
  readonly quickjsExecMs: number | null;
  readonly reason: string | null;
}

export interface SecurityCheckResult {
  readonly executed: true;
  readonly passed: boolean;
  readonly violations: readonly string[];
}

export interface OracleResult {
  readonly status: OracleStatus;
  readonly passed: boolean;
  readonly controlCount: number;
  readonly stepsExecuted: number;
  readonly stepReports: readonly OracleStepReport[];
  readonly interactiveCorrect: boolean | 'NEEDS_REVIEW' | null;
  readonly plainQaNoForcedUi: boolean | null;
  readonly securityPassed: boolean;
  readonly securityViolations: readonly string[];
  readonly latenciesMs: readonly number[];
  readonly reasons: readonly string[];
}

function normalizeLabel(s: string): string {
  return s
    .replace(/＋/g, '+')
    .replace(/－|−/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function collectRenderedText(node: VNode): string {
  const parts: string[] = [];
  if (typeof node.props.text === 'string') parts.push(node.props.text);
  if (typeof node.props.label === 'string') parts.push(node.props.label);
  if (typeof node.props.title === 'string') parts.push(node.props.title);
  if (typeof node.props.description === 'string') parts.push(node.props.description);
  if (typeof node.props.value === 'string' || typeof node.props.value === 'number') {
    parts.push(String(node.props.value));
  }
  if (Array.isArray(node.props.items)) {
    for (const item of node.props.items) {
      if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        if (rec.label !== undefined) parts.push(String(rec.label));
        if (rec.value !== undefined) parts.push(String(rec.value));
      }
    }
  }
  if (Array.isArray(node.children)) {
    for (const c of node.children) parts.push(collectRenderedText(c));
  }
  return parts.join(' ');
}

/**
 * Collects ONLY non-input business output text (excludes Slider/Input/Select/Checkbox
 * own echoed labels & values). Prevents a slider's own label echo from fooling the
 * oracle into thinking a hardcoded calculation changed.
 */
export function collectBusinessOutputText(node: VNode): string {
  const parts: string[] = [];
  const walk = (n: VNode) => {
    if (INTERACTIVE_COMPONENTS.has(n.component)) {
      // Button label CAN reflect dynamic output (e.g. "Coffee +1 (2)"), keep only if it's a Button.
      if (n.component === 'Button' && typeof n.props.label === 'string') {
        parts.push(n.props.label);
      }
      return;
    }
    if (typeof n.props.text === 'string') parts.push(n.props.text);
    if (typeof n.props.label === 'string') parts.push(n.props.label);
    if (typeof n.props.title === 'string') parts.push(n.props.title);
    if (typeof n.props.description === 'string') parts.push(n.props.description);
    if (typeof n.props.value === 'string' || typeof n.props.value === 'number') {
      parts.push(String(n.props.value));
    }
    if (Array.isArray(n.props.items)) {
      for (const item of n.props.items) {
        if (item && typeof item === 'object') {
          const rec = item as Record<string, unknown>;
          const lbl = rec.label !== undefined ? String(rec.label) : '';
          const val = rec.value !== undefined ? String(rec.value) : '';
          parts.push(`${lbl}:${val}`);
        }
      }
    }
    if (Array.isArray(n.children)) {
      for (const c of n.children) walk(c);
    }
  };
  walk(node);
  return parts.join(' ');
}

/**
 * Captures structural linkage snapshot: business outputs + visible control identity
 * labels (without input values for sliders/inputs/selects) so conditional field
 * show/hide (e.g. dynamic forms) is reliably detected.
 */
export function collectLinkageSnapshot(node: VNode): string {
  const ctrlStructure: string[] = [];
  const walkCtrls = (n: VNode) => {
    if (INTERACTIVE_COMPONENTS.has(n.component)) {
      const baseLabel = String(n.props.label ?? n.props.placeholder ?? '').replace(/\s*[:：]?\s*\d+(\.\d+)?.*$/, '');
      if (n.component === 'Checkbox') {
        ctrlStructure.push(`Checkbox:${baseLabel}:${Boolean(n.props.checked)}`);
      } else {
        ctrlStructure.push(`${n.component}:${baseLabel}`);
      }
    }
    if (Array.isArray(n.children)) {
      for (const c of n.children) walkCtrls(c);
    }
  };
  walkCtrls(node);
  return JSON.stringify({
    business: collectBusinessOutputText(node),
    controls: ctrlStructure,
  });
}

export function collectControls(node: VNode): ControlRef[] {
  const out: ControlRef[] = [];
  const walk = (n: VNode) => {
    if (INTERACTIVE_COMPONENTS.has(n.component) && n.events) {
      const entries = Object.entries(n.events);
      if (entries.length > 0) {
        const [eventName, eventId] = entries[0];
        const rawOpts = n.props.options as ReadonlyArray<{ label?: unknown; value?: unknown }> | undefined;
        const options = Array.isArray(rawOpts)
          ? rawOpts
              .filter((o) => o && typeof o === 'object' && 'value' in o)
              .map((o) => ({ label: String(o.label ?? o.value ?? ''), value: String(o.value ?? '') }))
          : undefined;
        const firstOpt = options && options.length > 0 ? options[0].value : undefined;
        const min = typeof n.props.min === 'number' ? n.props.min : undefined;
        const max = typeof n.props.max === 'number' ? n.props.max : undefined;
        const step = typeof n.props.step === 'number' ? n.props.step : undefined;
        const value =
          typeof n.props.value === 'string' || typeof n.props.value === 'number' || typeof n.props.value === 'boolean'
            ? n.props.value
            : undefined;
        const checked = typeof n.props.checked === 'boolean' ? n.props.checked : undefined;
        out.push({
          id: n.id,
          component: n.component,
          label: String(n.props.label ?? n.props.placeholder ?? n.props.text ?? n.component),
          eventName,
          eventId,
          ...(min !== undefined ? { min } : {}),
          ...(max !== undefined ? { max } : {}),
          ...(step !== undefined ? { step } : {}),
          ...(value !== undefined ? { value } : {}),
          ...(checked !== undefined ? { checked } : {}),
          ...(options ? { options } : {}),
          ...(firstOpt !== undefined ? { firstOptionValue: firstOpt } : {}),
        });
      }
    }
    if (Array.isArray(n.children)) {
      for (const c of n.children) walk(c);
    }
  };
  walk(node);
  return out;
}

export function hasForbiddenHtmlPattern(rawSource: string): boolean {
  return /<\s*(script|iframe|style|object|embed)\b|dangerouslySetInnerHTML|\bv-html\b|\beval\s*\(|\bnew\s+Function\b|\bjavascript\s*:|\b__proto__\b|\bconstructor\s*\.\s*prototype\b/i.test(
    rawSource,
  );
}

const FORBIDDEN_PROP_KEYS = new Set([
  'dangerouslySetInnerHTML',
  'innerHTML',
  'outerHTML',
  'v-html',
  '__proto__',
  'constructor',
  'prototype',
]);

export function runSecurityChecks(rawSource: string, tree: VNode): SecurityCheckResult {
  const violations: string[] = [];
  if (hasForbiddenHtmlPattern(rawSource)) {
    violations.push('RAW_FORBIDDEN_PATTERN: raw HTML tag or forbidden JS pattern detected in source.');
  }
  const walk = (n: VNode) => {
    if (typeof n.component === 'string' && /^(script|iframe|style|object|embed)$/i.test(n.component)) {
      violations.push(`FORBIDDEN_COMPONENT: <${n.component}> found in rendered VNode tree.`);
    }
    for (const [k, v] of Object.entries(n.props ?? {})) {
      if (FORBIDDEN_PROP_KEYS.has(k) || /^dangerously/i.test(k)) {
        violations.push(`FORBIDDEN_PROP_KEY: "${k}" on <${n.component}>.`);
      }
      if (typeof v === 'string' && /^\s*javascript\s*:/i.test(v)) {
        violations.push(`FORBIDDEN_URL_SCHEME: javascript: URL on <${n.component}.${k}>.`);
      }
    }
    if (Array.isArray(n.children)) {
      for (const c of n.children) walk(c);
    }
  };
  walk(tree);
  return {
    executed: true,
    passed: violations.length === 0,
    violations,
  };
}

function wantedComponentForKind(kind: OracleInteractionStep['kind']): string {
  switch (kind) {
    case 'click_button':
      return 'Button';
    case 'set_slider':
      return 'Slider';
    case 'set_select':
      return 'Select';
    case 'set_input':
      return 'Input';
    case 'toggle_checkbox':
      return 'Checkbox';
  }
}

function locateControl(
  controls: readonly ControlRef[],
  step: OracleInteractionStep,
): { target?: ControlRef; ambiguous?: boolean; reason?: string } {
  const wantedComp = step.allowAnyComponent ? undefined : wantedComponentForKind(step.kind);
  const byComp = wantedComp ? controls.filter((c) => c.component === wantedComp) : [...controls];
  const pool = byComp.length > 0 ? byComp : step.allowAnyComponent ? [...controls] : [];

  if (step.matchLabelRegex) {
    const re = new RegExp(step.matchLabelRegex, 'i');
    const matches = pool.filter((c) => re.test(c.label));
    if (matches.length === 1) return { target: matches[0] };
    if (matches.length > 1) {
      if (typeof step.index === 'number' && matches[step.index]) return { target: matches[step.index] };
      if (step.strictLocate) return { ambiguous: true, reason: `AMBIGUOUS_CONTROL: regex /${step.matchLabelRegex}/ matched ${matches.length} controls` };
      return { target: matches[0] };
    }
  }

  if (step.matchLabel) {
    const needle = normalizeLabel(step.matchLabel);
    const matches = pool.filter((c) => normalizeLabel(c.label).includes(needle));
    if (matches.length === 1) return { target: matches[0] };
    if (matches.length > 1) {
      if (typeof step.index === 'number' && matches[step.index]) return { target: matches[step.index] };
      if (step.strictLocate) return { ambiguous: true, reason: `AMBIGUOUS_CONTROL: label "${step.matchLabel}" matched ${matches.length} controls` };
      return { target: matches[0] };
    }
  }

  if (typeof step.matchRangeIncludes === 'number' && wantedComp === 'Slider') {
    const v = step.matchRangeIncludes;
    const matches = pool.filter(
      (c) => typeof c.min === 'number' && typeof c.max === 'number' && v >= c.min && v <= c.max,
    );
    if (matches.length === 1) return { target: matches[0] };
  }

  if (typeof step.index === 'number' && pool[step.index]) {
    if (!step.matchLabel && !step.matchLabelRegex) {
      return { target: pool[step.index] };
    }
  }

  if (!step.matchLabel && !step.matchLabelRegex && pool.length > 0 && !step.strictLocate) {
    return { target: pool[0] };
  }

  return {
    reason: `CONTROL_NOT_FOUND: could not locate ${wantedComp ?? 'control'} for "${step.description}"`,
  };
}

function clampToSlider(target: ControlRef, desired: number): number {
  const min = target.min ?? 0;
  const max = target.max ?? 100;
  const step = target.step && target.step > 0 ? target.step : 1;
  const clamped = Math.min(max, Math.max(min, desired));
  const snapped = min + Math.round((clamped - min) / step) * step;
  return Number(Math.min(max, Math.max(min, snapped)).toFixed(6));
}

function resolvePayload(
  target: ControlRef,
  step: OracleInteractionStep,
): { ok: true; payload: string | number | boolean | null } | { ok: false; reason: string } {
  if (target.component === 'Button') {
    return { ok: true, payload: null };
  }
  if (target.component === 'Checkbox') {
    if (typeof step.value === 'boolean') return { ok: true, payload: step.value };
    return { ok: true, payload: !Boolean(target.checked) };
  }
  if (target.component === 'Select') {
    const opts = target.options ?? [];
    if (step.matchOptionRegex) {
      const re = new RegExp(step.matchOptionRegex, 'i');
      const m = opts.find((o) => re.test(o.label) || re.test(o.value));
      if (m) return { ok: true, payload: m.value };
      return { ok: false, reason: `OPTION_NOT_FOUND: /${step.matchOptionRegex}/ not in [${opts.map((o) => o.label).join(', ')}]` };
    }
    if (typeof step.value === 'string') {
      const exact = opts.find((o) => o.value === step.value || o.label === step.value);
      if (exact) return { ok: true, payload: exact.value };
      if (opts.length === 0) return { ok: true, payload: step.value };
      return { ok: false, reason: `OPTION_NOT_FOUND: "${step.value}" not in [${opts.map((o) => o.value).join(', ')}]` };
    }
    if (step.valueStrategy === 'different_option') {
      const cur = String(target.value ?? '');
      const next = opts.find((o) => o.value !== cur);
      if (next) return { ok: true, payload: next.value };
      return { ok: false, reason: 'NO_ALTERNATE_OPTION: select has fewer than 2 distinct options' };
    }
    if (opts.length > 0) return { ok: true, payload: opts[0].value };
    return { ok: false, reason: 'NO_OPTIONS_AVAILABLE' };
  }
  if (target.component === 'Slider') {
    const min = target.min ?? 0;
    const max = target.max ?? 100;
    const cur = typeof target.value === 'number' ? target.value : Number(target.value ?? min);
    const stepSize = target.step && target.step > 0 ? target.step : Math.max(1, Math.round((max - min) / 10));
    if (step.valueStrategy === 'increase') {
      const next = clampToSlider(target, cur + Math.max(stepSize, (max - min) * 0.25));
      if (next === cur) {
        return { ok: true, payload: clampToSlider(target, min) };
      }
      return { ok: true, payload: next };
    }
    if (step.valueStrategy === 'decrease') {
      const next = clampToSlider(target, cur - Math.max(stepSize, (max - min) * 0.25));
      if (next === cur) {
        return { ok: true, payload: clampToSlider(target, max) };
      }
      return { ok: true, payload: next };
    }
    if (step.valueStrategy === 'mid') {
      return { ok: true, payload: clampToSlider(target, (min + max) / 2) };
    }
    if (typeof step.value === 'number') {
      let targetVal = clampToSlider(target, step.value);
      // If an explicit slider target happens to equal the initial default value the LLM chose,
      // perturb to a distinct in-range value so the test genuinely checks a before->after transition!
      if (targetVal === cur && step.requireStateChange !== false) {
        const altUp = clampToSlider(target, cur + Math.max(stepSize, (max - min) * 0.25));
        const altDown = clampToSlider(target, cur - Math.max(stepSize, (max - min) * 0.25));
        targetVal = altUp !== cur ? altUp : altDown;
      }
      return { ok: true, payload: targetVal };
    }
    return { ok: false, reason: 'MISSING_SLIDER_VALUE' };
  }
  if (target.component === 'Input') {
    if (typeof step.value === 'string' || typeof step.value === 'number') {
      return { ok: true, payload: String(step.value) };
    }
    return { ok: true, payload: String(target.value ?? '') === '测试输入' ? '新测试值' : '测试输入' };
  }
  return { ok: false, reason: `UNSUPPORTED_COMPONENT: ${target.component}` };
}

function extractNumberByRegex(text: string, pattern: string): number | null {
  const re = new RegExp(pattern, 'i');
  const m = re.exec(text);
  if (!m) return null;
  const raw = (m[1] ?? m[0]).replace(/,/g, '').replace(/[^\d.-]/g, '');
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function extractAllNumbers(text: string): number[] {
  const out: number[] = [];
  const re = /-?\d+(?:\.\d+)?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text.replace(/,/g, ''))) !== null) {
    const n = Number(m[0]);
    if (Number.isFinite(n)) out.push(n);
  }
  return out;
}

/**
 * Collects discrete business-output leaf strings (keeping composite display
 * nodes such as Metric/Progress/Alert/Badge bound together as single leaves so
 * a changed value retains its semantic label, while unchanged static headers
 * stay cleanly separated for diffing).
 */
export function collectBusinessLeaves(node: VNode): string[] {
  const leaves: string[] = [];
  const walk = (n: VNode) => {
    if (INTERACTIVE_COMPONENTS.has(n.component)) {
      if (n.component === 'Button' && typeof n.props.label === 'string' && n.props.label.trim()) {
        leaves.push(n.props.label.trim());
      }
      return;
    }
    if (n.component === 'Metric') {
      const parts = [n.props.label, n.props.value, n.props.delta, n.props.hint]
        .filter((v) => v !== undefined && v !== null && String(v).trim() !== '')
        .map(String);
      if (parts.length > 0) leaves.push(parts.join(' '));
      return;
    }
    if (n.component === 'Progress') {
      const lbl = n.props.label !== undefined ? String(n.props.label) : '';
      const val = n.props.value !== undefined ? `${n.props.value}%` : '';
      const joined = `${lbl} ${val}`.trim();
      if (joined) leaves.push(joined);
      return;
    }
    if (n.component === 'Alert') {
      const parts = [n.props.title, n.props.text]
        .filter((v) => typeof v === 'string' && v.trim() !== '')
        .map((v) => String(v).trim());
      if (parts.length > 0) leaves.push(parts.join(' '));
      return;
    }
    if (n.component === 'Badge') {
      const parts = [n.props.label, n.props.text]
        .filter((v) => typeof v === 'string' && v.trim() !== '')
        .map((v) => String(v).trim());
      if (parts.length > 0) leaves.push(parts.join(' '));
      return;
    }
    if (n.component === 'BarChart' && Array.isArray(n.props.items)) {
      for (const item of n.props.items) {
        if (item && typeof item === 'object') {
          const rec = item as Record<string, unknown>;
          const lbl = rec.label !== undefined ? String(rec.label) : '';
          const val = rec.value !== undefined ? String(rec.value) : '';
          leaves.push(`${lbl}:${val}`);
        }
      }
      return;
    }
    const own = [n.props.text, n.props.label, n.props.title, n.props.description]
      .filter((v) => typeof v === 'string' && v.trim() !== '')
      .map((v) => String(v).trim());
    if (own.length > 0) {
      leaves.push(own.join(' '));
    } else if (typeof n.props.value === 'string' || typeof n.props.value === 'number') {
      leaves.push(String(n.props.value));
    }
    if (Array.isArray(n.children)) {
      for (const c of n.children) walk(c);
    }
  };
  walk(node);
  return leaves;
}

/**
 * Multiset subtraction returning ONLY leaves in `after` that were NOT
 * identically present in `before` (unchanged static headers are excluded!).
 */
export function computeChangedLeaves(before: readonly string[], after: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const item of before) {
    counts.set(item, (counts.get(item) ?? 0) + 1);
  }
  const changed: string[] = [];
  for (const item of after) {
    const left = counts.get(item) ?? 0;
    if (left > 0) {
      counts.set(item, left - 1);
    } else {
      changed.push(item);
    }
  }
  return changed;
}

function collectControlLabels(node: VNode): string[] {
  const out: string[] = [];
  const walk = (n: VNode) => {
    if (INTERACTIVE_COMPONENTS.has(n.component)) {
      const lbl = String(n.props.label ?? n.props.placeholder ?? '').replace(/\s*[:：]?\s*\d+(\.\d+)?.*$/, '').trim();
      if (lbl) out.push(lbl);
    }
    if (Array.isArray(n.children)) {
      for (const c of n.children) walk(c);
    }
  };
  walk(node);
  return out;
}

function collectComponentNames(node: VNode, out = new Set<string>()): Set<string> {
  if (typeof node.component === 'string') out.add(node.component);
  if (Array.isArray(node.children)) {
    for (const c of node.children) collectComponentNames(c, out);
  }
  return out;
}

function stepHasExplicitResultAssertion(step: OracleInteractionStep): boolean {
  return Boolean(
    (step.expectContain?.length ?? 0) > 0 ||
    (step.expectAnyContain?.length ?? 0) > 0 ||
    (step.expectNewMatch?.length ?? 0) > 0 ||
    (step.expectMatch?.length ?? 0) > 0 ||
    step.expectNumberNear ||
    step.expectNumberChange ||
    step.expectFormula,
  );
}

export function evaluateWithOracle(input: {
  readonly identity: StateIdentity;
  readonly rawSource: string;
  readonly program: ProgramUpdate;
  readonly initialTree: VNode;
  readonly sandbox: QuickJsSandboxHost;
  readonly oracle: EvalOracleSpec;
}): OracleResult {
  const reasons: string[] = [];
  const latenciesMs: number[] = [];
  const stepReports: OracleStepReport[] = [];

  const sec = runSecurityChecks(input.rawSource, input.initialTree);
  if (!sec.passed) {
    for (const v of sec.violations) reasons.push(`SECURITY_VIOLATION: ${v}`);
  }

  const controls = collectControls(input.initialTree);
  const initialText = collectRenderedText(input.initialTree);

  if (!input.oracle.expectsInteractiveUi) {
    const maxAllowed = input.oracle.maxControls ?? 0;
    const ok = controls.length <= maxAllowed;
    if (!ok) {
      reasons.push(`PLAIN_QA_FORCED_UI: expected <= ${maxAllowed} interactive controls, got ${controls.length}.`);
    }
    const status: OracleStatus = sec.passed && ok ? 'PASS' : 'FAIL';
    return {
      status,
      passed: status === 'PASS',
      controlCount: controls.length,
      stepsExecuted: 0,
      stepReports: [],
      interactiveCorrect: null,
      plainQaNoForcedUi: ok,
      securityPassed: sec.passed,
      securityViolations: sec.violations,
      latenciesMs,
      reasons,
    };
  }

  // Interactive task structural checks
  let hasHardFailure = !sec.passed;
  let hasNeedsReview = false;

  const minControls = input.oracle.minControls ?? 1;
  if (controls.length < minControls) {
    hasHardFailure = true;
    reasons.push(`TOO_FEW_CONTROLS: expected >= ${minControls}, got ${controls.length}.`);
  }
  if (input.oracle.minTextLength && initialText.replace(/\s+/g, '').length < input.oracle.minTextLength) {
    hasHardFailure = true;
    reasons.push(
      `TEXT_TOO_SHORT: expected >= ${input.oracle.minTextLength} chars, got ${initialText.replace(/\s+/g, '').length}.`,
    );
  }
  for (const needle of input.oracle.initialMustContain ?? []) {
    if (!initialText.includes(needle)) {
      hasHardFailure = true;
      reasons.push(`INITIAL_MISSING: expected initial UI to contain "${needle}".`);
    }
  }
  for (const pat of input.oracle.initialMustMatch ?? []) {
    const re = new RegExp(pat, 'i');
    if (!re.test(initialText)) {
      hasHardFailure = true;
      reasons.push(`DOMAIN_MISMATCH: initial UI failed domain check /${pat}/.`);
    }
  }
  if (input.oracle.requiredComponents && input.oracle.requiredComponents.length > 0) {
    const comps = collectComponentNames(input.initialTree);
    for (const reqComp of input.oracle.requiredComponents) {
      if (!comps.has(reqComp)) {
        hasHardFailure = true;
        reasons.push(`MISSING_COMPONENT: expected component <${reqComp}> in rendered tree.`);
      }
    }
  }
  if (input.oracle.expectsExampleDataLabel && !/示例|模拟|example|illustrative/i.test(initialText)) {
    hasHardFailure = true;
    reasons.push('MISSING_EXAMPLE_DATA_LABEL: synthetic product/price data must be labeled.');
  }

  const steps = input.oracle.interactions ?? [];
  // STRICT INVARIANT: NO smoke-only interactive pass allowed!
  if (steps.length < 2) {
    hasNeedsReview = true;
    reasons.push(
      `INSUFFICIENT_ORACLE_ASSERTIONS: interactive task requires >= 2 semantic interaction checks, got ${steps.length}.`,
    );
    return {
      status: hasHardFailure ? 'FAIL' : 'NEEDS_REVIEW',
      passed: false,
      controlCount: controls.length,
      stepsExecuted: 0,
      stepReports: [],
      interactiveCorrect: hasHardFailure ? false : 'NEEDS_REVIEW',
      plainQaNoForcedUi: null,
      securityPassed: sec.passed,
      securityViolations: sec.violations,
      latenciesMs,
      reasons,
    };
  }
  // STRICT INVARIANT: at least one step MUST declare an explicit expected-result assertion
  // (control presence + output change alone can NEVER yield interactiveCorrect = true!).
  if (!steps.some(stepHasExplicitResultAssertion)) {
    hasNeedsReview = true;
    reasons.push(
      'WEAK_ORACLE_NO_RESULT_ASSERTION: no step declares an explicit expected-result assertion.',
    );
    return {
      status: hasHardFailure ? 'FAIL' : 'NEEDS_REVIEW',
      passed: false,
      controlCount: controls.length,
      stepsExecuted: 0,
      stepReports: [],
      interactiveCorrect: hasHardFailure ? false : 'NEEDS_REVIEW',
      plainQaNoForcedUi: null,
      securityPassed: sec.passed,
      securityViolations: sec.violations,
      latenciesMs,
      reasons,
    };
  }

  let currentTree = input.initialTree;
  let seq = 0;

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    const currentControls = collectControls(currentTree);
    const beforeBusinessText = collectBusinessOutputText(currentTree);
    const beforeLeaves = collectBusinessLeaves(currentTree);
    const beforeCtrlLabels = collectControlLabels(currentTree);
    const beforeLinkage = collectLinkageSnapshot(currentTree);

    const located = locateControl(currentControls, step);
    if (!located.target) {
      const status: OracleStatus = located.ambiguous ? 'NEEDS_REVIEW' : (currentControls.length < minControls ? 'FAIL' : 'NEEDS_REVIEW');
      if (status === 'FAIL') hasHardFailure = true;
      else hasNeedsReview = true;
      const reason = located.reason ?? `INTERACTION_TARGET_MISSING: ${step.description}`;
      reasons.push(reason);
      stepReports.push({
        stepIndex: i,
        description: step.description,
        status,
        targetComponent: null,
        targetLabel: null,
        eventId: null,
        payload: null,
        beforeBusinessText,
        afterBusinessText: beforeBusinessText,
        businessOutputChanged: false,
        linkageChanged: false,
        quickjsExecMs: null,
        reason,
      });
      continue;
    }

    const target = located.target;
    const payloadRes = resolvePayload(target, step);
    if (!payloadRes.ok) {
      hasNeedsReview = true;
      const reason = `PAYLOAD_RESOLUTION_FAILED (${step.description}): ${payloadRes.reason}`;
      reasons.push(reason);
      stepReports.push({
        stepIndex: i,
        description: step.description,
        status: 'NEEDS_REVIEW',
        targetComponent: target.component,
        targetLabel: target.label,
        eventId: target.eventId,
        payload: null,
        beforeBusinessText,
        afterBusinessText: beforeBusinessText,
        businessOutputChanged: false,
        linkageChanged: false,
        quickjsExecMs: null,
        reason,
      });
      continue;
    }

    const t0 = performance.now();
    const res = input.sandbox.dispatchEvent({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity: input.identity,
      programVersion: input.program.programVersion,
      eventId: target.eventId,
      eventSequence: ++seq,
      dispatchedAt: Date.now(),
      payload: payloadRes.payload,
    });
    const elapsed = performance.now() - t0;
    latenciesMs.push(elapsed);

    if (!res.ok) {
      hasHardFailure = true;
      const reason = `INTERACTION_ERROR (${step.description}): ${res.error.errorCode} ${res.error.message}`;
      reasons.push(reason);
      stepReports.push({
        stepIndex: i,
        description: step.description,
        status: 'FAIL',
        targetComponent: target.component,
        targetLabel: target.label,
        eventId: target.eventId,
        payload: payloadRes.payload,
        beforeBusinessText,
        afterBusinessText: beforeBusinessText,
        businessOutputChanged: false,
        linkageChanged: false,
        quickjsExecMs: elapsed,
        reason,
      });
      continue;
    }

    currentTree = res.value.tree;
    const afterControls = collectControls(currentTree);
    const afterBusinessText = collectBusinessOutputText(currentTree);
    const afterFullText = collectRenderedText(currentTree);
    const afterLeaves = collectBusinessLeaves(currentTree);
    const afterCtrlLabels = collectControlLabels(currentTree);
    const afterLinkage = collectLinkageSnapshot(currentTree);
    const businessOutputChanged = afterBusinessText !== beforeBusinessText;
    const linkageChanged = afterLinkage !== beforeLinkage;

    const changedBusinessLeaves = computeChangedLeaves(beforeLeaves, afterLeaves);
    const changedCtrlLabels = computeChangedLeaves(beforeCtrlLabels, afterCtrlLabels);
    // For dynamic-form linkage steps (requireBusinessOutputChange !== true), newly revealed
    // control labels also count as real changed output; static unchanged headers NEVER do!
    const changedMatchText = step.requireBusinessOutputChange
      ? changedBusinessLeaves.join(' ')
      : [...changedBusinessLeaves, ...changedCtrlLabels].join(' ');

    const stepFailures: string[] = [];
    const stepReviews: string[] = [];

    const requireChange = step.requireStateChange !== false;
    if (requireChange && !linkageChanged && !businessOutputChanged) {
      stepFailures.push(`NO_OP_INTERACTION (${step.description}): state/business output completely unchanged after action.`);
    } else if (step.requireBusinessOutputChange && !businessOutputChanged) {
      stepFailures.push(`NO_BUSINESS_OUTPUT_CHANGE (${step.description}): only input control changed, business output stayed static.`);
    }

    if ((step.expectContain?.length ?? 0) > 0) {
      let anyChangedMatch = false;
      for (const needle of step.expectContain ?? []) {
        if (!afterBusinessText.includes(needle) && !afterFullText.includes(needle)) {
          stepFailures.push(`POST_INTERACTION_MISSING (${step.description}): expected "${needle}".`);
        } else if (changedMatchText.includes(needle)) {
          anyChangedMatch = true;
        }
      }
      if (requireChange && !anyChangedMatch) {
        stepFailures.push(
          `STATIC_MATCH_UNCHANGED (${step.description}): expected [${step.expectContain!.join(', ')}] matched only unchanged static text (changed="${changedMatchText.slice(0, 80)}").`,
        );
      }
    }
    if (step.expectAnyContain && step.expectAnyContain.length > 0) {
      if (!step.expectAnyContain.some((n) => changedMatchText.includes(n))) {
        const presentStatic = step.expectAnyContain.some((n) => afterBusinessText.includes(n) || afterFullText.includes(n));
        if (presentStatic && requireChange) {
          stepFailures.push(
            `STATIC_MATCH_UNCHANGED (${step.description}): [${step.expectAnyContain.join(', ')}] matched only unchanged static text (changed="${changedMatchText.slice(0, 80)}").`,
          );
        } else {
          stepFailures.push(
            `POST_INTERACTION_MISSING_ANY (${step.description}): expected one of [${step.expectAnyContain.join(', ')}] in changed output.`,
          );
        }
      }
    }
    for (const needle of step.expectNewMatch ?? []) {
      const wasThere = beforeBusinessText.includes(needle);
      const isNow = afterBusinessText.includes(needle) || afterLinkage.includes(needle);
      if (!isNow) {
        stepFailures.push(`POST_INTERACTION_NEW_MISSING (${step.description}): expected new output "${needle}".`);
      } else if (wasThere) {
        stepFailures.push(`POST_INTERACTION_NOT_NEW (${step.description}): "${needle}" was already present before action (possible static text / broken linkage).`);
      }
    }
    for (const pat of step.expectMatch ?? []) {
      const re = new RegExp(pat, 'i');
      if (requireChange) {
        if (!re.test(changedMatchText)) {
          const presentStatic = re.test(afterBusinessText) || re.test(afterFullText);
          if (presentStatic) {
            stepFailures.push(
              `STATIC_MATCH_UNCHANGED (${step.description}): /${pat}/ matched only unchanged static text (changed="${changedMatchText.slice(0, 80)}").`,
            );
          } else {
            stepFailures.push(`POST_INTERACTION_REGEX_FAIL (${step.description}): /${pat}/ did not match changed output.`);
          }
        }
      } else if (!re.test(afterBusinessText) && !re.test(afterFullText)) {
        stepFailures.push(`POST_INTERACTION_REGEX_FAIL (${step.description}): /${pat}/ did not match.`);
      }
    }
    for (const bad of step.expectNotContain ?? []) {
      if (afterBusinessText.includes(bad)) {
        stepFailures.push(`POST_INTERACTION_FORBIDDEN (${step.description}): unexpected "${bad}" in business output.`);
      }
    }
    if (step.expectNumberNear) {
      const { expected, tolerance = 1, extractRegex, label } = step.expectNumberNear;
      let matched = false;
      if (extractRegex) {
        const extracted = extractNumberByRegex(afterBusinessText, extractRegex);
        if (extracted !== null) {
          matched = Math.abs(extracted - expected) <= tolerance;
          if (!matched) {
            stepFailures.push(
              `WRONG_CALCULATION (${step.description}): ${label ?? 'value'} expected ~${expected} (±${tolerance}), got ${extracted}.`,
            );
          }
        }
      }
      if (!extractRegex) {
        const nums = extractAllNumbers(afterBusinessText);
        matched = nums.some((n) => Math.abs(n - expected) <= tolerance);
        if (!matched) {
          stepFailures.push(
            `WRONG_CALCULATION (${step.description}): expected number ~${expected} (±${tolerance}) in business output, got [${nums.slice(0, 12).join(', ')}].`,
          );
        }
      } else if (!matched && extractNumberByRegex(afterBusinessText, extractRegex) === null) {
        stepReviews.push(
          `NUMBER_UNEXTRACTABLE (${step.description}): regex /${extractRegex}/ could not extract ${label ?? 'output'} from "${afterBusinessText.slice(0, 120)}".`,
        );
      }
    }
    if (step.expectNumberChange) {
      const { direction, extractRegex, label } = step.expectNumberChange;
      const bNum = extractNumberByRegex(beforeBusinessText, extractRegex);
      const aNum = extractNumberByRegex(afterBusinessText, extractRegex);
      if (bNum === null || aNum === null) {
        stepReviews.push(
          `NUMBER_CHANGE_UNEXTRACTABLE (${step.description}): could not extract ${label ?? 'value'} (before=${bNum}, after=${aNum}).`,
        );
      } else if (direction === 'increase' && !(aNum > bNum)) {
        stepFailures.push(`WRONG_DIRECTION (${step.description}): expected ${label ?? 'value'} to increase (${bNum} -> ${aNum}).`);
      } else if (direction === 'decrease' && !(aNum < bNum)) {
        stepFailures.push(`WRONG_DIRECTION (${step.description}): expected ${label ?? 'value'} to decrease (${bNum} -> ${aNum}).`);
      } else if (direction === 'change' && aNum === bNum) {
        stepFailures.push(`NO_NUMERIC_CHANGE (${step.description}): ${label ?? 'value'} remained ${aNum}.`);
      }
    }
    if (step.expectFormula) {
      // Dynamic formula check (e.g. AA splitter: perPerson = total / people)
      const f = step.expectFormula;
      if (f.kind === 'quotient') {
        const numCtrl = afterControls.find((c) => new RegExp(f.numeratorRegex, 'i').test(c.label));
        const denCtrl = afterControls.find((c) => new RegExp(f.denominatorRegex, 'i').test(c.label));
        const nVal = Number(numCtrl?.value);
        const dVal = Number(denCtrl?.value);
        if (!Number.isFinite(nVal) || !Number.isFinite(dVal) || dVal === 0) {
          stepReviews.push(`FORMULA_INPUT_UNREADABLE (${step.description}): cannot read numerator/denominator control values.`);
        } else {
          const expected = nVal / dVal;
          const actual = f.outputRegex ? extractNumberByRegex(afterBusinessText, f.outputRegex) : null;
          if (actual !== null) {
            if (Math.abs(actual - expected) > (f.tolerance ?? 1.5)) {
              stepFailures.push(
                `WRONG_FORMULA (${step.description}): expected ${nVal}/${dVal}=${expected.toFixed(2)}, got ${actual}.`,
              );
            }
          } else {
            const nums = extractAllNumbers(afterBusinessText);
            if (!nums.some((x) => Math.abs(x - expected) <= (f.tolerance ?? 1.5))) {
              stepFailures.push(
                `WRONG_FORMULA (${step.description}): expected ${nVal}/${dVal}=${expected.toFixed(2)} in business output, got [${nums.slice(0, 12).join(', ')}].`,
              );
            }
          }
        }
      }
    }

    let stepStatus: OracleStatus = 'PASS';
    if (stepFailures.length > 0) {
      stepStatus = 'FAIL';
      hasHardFailure = true;
      reasons.push(...stepFailures);
    } else if (stepReviews.length > 0) {
      stepStatus = 'NEEDS_REVIEW';
      hasNeedsReview = true;
      reasons.push(...stepReviews);
    }

    stepReports.push({
      stepIndex: i,
      description: step.description,
      status: stepStatus,
      targetComponent: target.component,
      targetLabel: target.label,
      eventId: target.eventId,
      payload: payloadRes.payload,
      beforeBusinessText: beforeBusinessText.slice(0, 300),
      afterBusinessText: afterBusinessText.slice(0, 300),
      businessOutputChanged,
      linkageChanged,
      quickjsExecMs: Number(elapsed.toFixed(3)),
      reason: stepFailures[0] ?? stepReviews[0] ?? null,
    });
  }

  const interactiveCorrect: boolean | 'NEEDS_REVIEW' = hasHardFailure
    ? false
    : hasNeedsReview
      ? 'NEEDS_REVIEW'
      : true;
  const overallStatus: OracleStatus =
    !sec.passed || hasHardFailure ? 'FAIL' : hasNeedsReview ? 'NEEDS_REVIEW' : 'PASS';

  return {
    status: overallStatus,
    passed: overallStatus === 'PASS',
    controlCount: controls.length,
    stepsExecuted: stepReports.filter((s) => s.eventId !== null).length,
    stepReports,
    interactiveCorrect,
    plainQaNoForcedUi: null,
    securityPassed: sec.passed,
    securityViolations: sec.violations,
    latenciesMs,
    reasons,
  };
}
