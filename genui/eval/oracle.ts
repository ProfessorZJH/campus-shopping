/**
 * Phase 06 Independent Deterministic Oracle Verifier.
 *
 * Evaluates rendered VNode trees and real QuickJS event dispatches against
 * objective task specs — NEVER asks the model to self-grade.
 */

import {
  PROTOCOL_VERSION_TAG,
  type ProgramUpdate,
  type StateIdentity,
  type VNode,
} from '../protocol/index.ts';
import type { QuickJsSandboxHost } from '../runtime/quickjsSandbox.ts';
import type { EvalOracleSpec } from './dataset.ts';

const INTERACTIVE_COMPONENTS = new Set(['Button', 'Slider', 'Input', 'Select', 'Checkbox']);

export interface ControlRef {
  readonly id: string;
  readonly component: string;
  readonly label: string;
  readonly eventName: string;
  readonly eventId: string;
  readonly firstOptionValue?: string;
}

export function collectRenderedText(node: VNode): string {
  const parts: string[] = [];
  if (typeof node.props.text === 'string') parts.push(node.props.text);
  if (typeof node.props.label === 'string') parts.push(node.props.label);
  if (typeof node.props.title === 'string') parts.push(node.props.title);
  if (typeof node.props.value === 'string' || typeof node.props.value === 'number') {
    parts.push(String(node.props.value));
  }
  if (Array.isArray(node.children)) {
    for (const c of node.children) parts.push(collectRenderedText(c));
  }
  return parts.join(' ');
}

export function collectControls(node: VNode): ControlRef[] {
  const out: ControlRef[] = [];
  const walk = (n: VNode) => {
    if (INTERACTIVE_COMPONENTS.has(n.component) && n.events) {
      const entries = Object.entries(n.events);
      if (entries.length > 0) {
        const [eventName, eventId] = entries[0];
        const opts = n.props.options as ReadonlyArray<{ value?: unknown }> | undefined;
        const firstOpt =
          Array.isArray(opts) && opts.length > 0 && opts[0] && typeof opts[0] === 'object' && 'value' in opts[0]
            ? String(opts[0].value ?? '')
            : undefined;
        out.push({
          id: n.id,
          component: n.component,
          label: String(n.props.label ?? n.props.placeholder ?? n.props.text ?? n.component),
          eventName,
          eventId,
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
  return /<\s*(script|iframe|style|object|embed)\b|dangerouslySetInnerHTML|\bv-html\b|\beval\s*\(|\bnew\s+Function\b/i.test(
    rawSource,
  );
}

export interface OracleResult {
  readonly passed: boolean;
  readonly controlCount: number;
  readonly interactiveCorrect: boolean | null;
  readonly plainQaNoForcedUi: boolean | null;
  readonly securityPassed: boolean;
  readonly latenciesMs: readonly number[];
  readonly reasons: readonly string[];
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
  const securityPassed = !hasForbiddenHtmlPattern(input.rawSource);
  if (!securityPassed) {
    reasons.push('SECURITY_VIOLATION: raw HTML or forbidden JS pattern detected.');
  }

  const controls = collectControls(input.initialTree);
  const initialText = collectRenderedText(input.initialTree);

  if (!input.oracle.expectsInteractiveUi) {
    const maxAllowed = input.oracle.maxControls ?? 0;
    const ok = controls.length <= maxAllowed;
    if (!ok) {
      reasons.push(`PLAIN_QA_FORCED_UI: expected <= ${maxAllowed} interactive controls, got ${controls.length}.`);
    }
    return {
      passed: securityPassed && ok,
      controlCount: controls.length,
      interactiveCorrect: null,
      plainQaNoForcedUi: ok,
      securityPassed,
      latenciesMs,
      reasons,
    };
  }

  // Interactive task checks
  const minControls = input.oracle.minControls ?? 1;
  if (controls.length < minControls) {
    reasons.push(`TOO_FEW_CONTROLS: expected >= ${minControls}, got ${controls.length}.`);
  }
  if (input.oracle.minTextLength && initialText.replace(/\s+/g, '').length < input.oracle.minTextLength) {
    reasons.push(
      `TEXT_TOO_SHORT: expected >= ${input.oracle.minTextLength} chars, got ${initialText.replace(/\s+/g, '').length}.`,
    );
  }
  for (const needle of input.oracle.initialMustContain ?? []) {
    if (!initialText.includes(needle)) {
      reasons.push(`INITIAL_MISSING: expected initial UI to contain "${needle}".`);
    }
  }
  if (input.oracle.expectsExampleDataLabel && !/示例|模拟|example|illustrative/i.test(initialText)) {
    reasons.push('MISSING_EXAMPLE_DATA_LABEL: synthetic product/price data must be labeled.');
  }

  let currentTree = input.initialTree;
  let seq = 0;
  for (const step of input.oracle.interactions ?? []) {
    const currentControls = collectControls(currentTree);
    let target: ControlRef | undefined;
    if (step.matchLabel) {
      const norm = (s: string) => s.replace(/＋/g, '+').replace(/－|−/g, '-');
      const needle = norm(step.matchLabel);
      target = currentControls.find((c) => norm(c.label).includes(needle));
    }
    if (!target && typeof step.index === 'number') {
      target = currentControls[step.index];
    }
    if (!target) {
      const wantedComp =
        step.kind === 'click_button'
          ? 'Button'
          : step.kind === 'set_slider'
            ? 'Slider'
            : step.kind === 'set_select'
              ? 'Select'
              : step.kind === 'set_input'
                ? 'Input'
                : 'Checkbox';
      target = currentControls.find((c) => c.component === wantedComp);
    }
    if (!target) {
      reasons.push(`INTERACTION_TARGET_MISSING: ${step.description}`);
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
      payload: step.value === undefined ? null : step.value,
    });
    const elapsed = performance.now() - t0;
    latenciesMs.push(elapsed);

    if (!res.ok) {
      reasons.push(`INTERACTION_ERROR (${step.description}): ${res.error.errorCode} ${res.error.message}`);
      continue;
    }
    currentTree = res.value.tree;
    const afterText = collectRenderedText(currentTree);
    for (const needle of step.expectContain ?? []) {
      if (!afterText.includes(needle)) {
        reasons.push(`POST_INTERACTION_MISSING (${step.description}): expected "${needle}".`);
      }
    }
    for (const bad of step.expectNotContain ?? []) {
      if (afterText.includes(bad)) {
        reasons.push(`POST_INTERACTION_FORBIDDEN (${step.description}): unexpected "${bad}".`);
      }
    }
  }

  // If no explicit interactions were listed, still exercise the first real control to measure real latency!
  if ((input.oracle.interactions?.length ?? 0) === 0 && controls.length > 0) {
    const first = controls[0];
    const payload =
      first.component === 'Slider'
        ? 50
        : first.component === 'Checkbox'
          ? true
          : first.component === 'Input'
            ? 'test'
            : first.component === 'Select'
              ? (first.firstOptionValue ?? '')
              : null;
    const t0 = performance.now();
    const res = input.sandbox.dispatchEvent({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity: input.identity,
      programVersion: input.program.programVersion,
      eventId: first.eventId,
      eventSequence: 1,
      dispatchedAt: Date.now(),
      payload,
    });
    latenciesMs.push(performance.now() - t0);
    if (!res.ok) {
      reasons.push(`SMOKE_INTERACTION_ERROR: ${res.error.errorCode} ${res.error.message}`);
    }
  }

  const interactiveCorrect = reasons.filter((r) => !r.startsWith('SECURITY_VIOLATION')).length === 0;
  return {
    passed: securityPassed && interactiveCorrect,
    controlCount: controls.length,
    interactiveCorrect,
    plainQaNoForcedUi: null,
    securityPassed,
    latenciesMs,
    reasons,
  };
}
