/**
 * Compile-Time First-Frame Candidate Judge (Resolves Phase 00 `P00-03` False-Positive First-Frame Bug).
 *
 * Strictly distinguishes all 6 stages required by Phase 02 Section 12:
 *   1. FIRST_PARSEABLE_NODE               (COMPILER_PROVEN)
 *   2. FIRST_PREVIEWABLE_STRUCTURE        (COMPILER_PROVEN)
 *   3. FIRST_VISIBLE_CONTENT_CANDIDATE    (COMPILER_PROVEN — contract-driven, zero empty-shell false positives)
 *   4. FIRST_INTERACTIVE_PROGRAM_READY    (COMPILER_PROVEN — closed interactive control + eligible bound state/event)
 *   5. FIRST_BROWSER_PAINT                (REQUIRES_BROWSER_AND_RUNTIME — NEVER forged from AST timestamp)
 *   6. FIRST_SUCCESSFUL_USER_INTERACTION  (REQUIRES_BROWSER_AND_RUNTIME — Phase 03/04/06 scope)
 */

import type { LoadedComponentRegistry } from '../registry/componentRegistry.js';
import type {
  AttributeNode,
  JSXChildNode,
  JSXElementNode,
  JSXFragmentNode,
  StreamTermination,
  TopLevelNode,
} from '../types/ast.js';
import type { FirstFrameMilestones, MilestoneRecord } from '../types/session.js';

const INTRINSICALLY_VISIBLE_ZERO_CHILD_CONTROLS = new Set([
  'Slider',
  'Input',
  'Checkbox',
  'Divider',
]);

const VISIBLE_WHEN_REQUIRED_PROPS_VALID = new Set([
  'Metric',
  'Table',
  'Chart',
  'Select',
  'ResourceView',
  'AuthoritativeItem',
  'CommerceIntentBar',
  'Path',
  'Polyline',
  'Circle',
  'Line',
  'Rect',
]);

const INTERACTIVE_COMPONENT_NAMES = new Set([
  'Button',
  'Slider',
  'Input',
  'Checkbox',
  'Select',
  'Tabs',
  'AuthoritativeItem',
]);

function createInitialMilestone(
  scope: 'COMPILER_PROVEN' | 'REQUIRES_BROWSER_AND_RUNTIME',
): MilestoneRecord {
  return {
    reached: false,
    relMs: null,
    pushIndex: null,
    byteOffset: null,
    triggerNodeId: null,
    verificationScope: scope,
  };
}

export function createInitialFirstFrameMilestones(): FirstFrameMilestones {
  return {
    FIRST_PARSEABLE_NODE: createInitialMilestone('COMPILER_PROVEN'),
    FIRST_PREVIEWABLE_STRUCTURE: createInitialMilestone('COMPILER_PROVEN'),
    FIRST_VISIBLE_CONTENT_CANDIDATE: createInitialMilestone('COMPILER_PROVEN'),
    FIRST_INTERACTIVE_PROGRAM_READY: createInitialMilestone('COMPILER_PROVEN'),
    FIRST_BROWSER_PAINT: createInitialMilestone('REQUIRES_BROWSER_AND_RUNTIME'),
    FIRST_SUCCESSFUL_USER_INTERACTION: createInitialMilestone('REQUIRES_BROWSER_AND_RUNTIME'),
    STREAM_FINISHED: {
      reached: false,
      relMs: null,
      reason: 'STREAMING',
    },
  };
}

function hasValidNonEmptyStringProp(attrs: readonly AttributeNode[], propName: string): boolean {
  for (const a of attrs) {
    if (a.name !== propName) continue;
    if (a.completionStatus !== 'COMMITTED') return false;
    if (a.valueKind === 'string' && typeof a.literalValue === 'string') {
      return a.literalValue.trim().length > 0;
    }
    if (a.valueKind === 'expression' && a.expression?.executionEligibility === 'ELIGIBLE') {
      return true;
    }
  }
  return false;
}

function allRequiredPropsCommittedAndValid(
  el: JSXElementNode,
  requiredProps: readonly string[],
): boolean {
  if (el.completionStatus === 'REJECTED') return false;
  for (const req of requiredProps) {
    const found = el.attributes.find((a) => a.name === req);
    if (!found || found.completionStatus !== 'COMMITTED') return false;
    if (found.executionEligibility === 'BLOCKED_INVALID' || found.executionEligibility === 'DEFERRED_INCOMPLETE') {
      return false;
    }
    if (found.valueKind === 'string' && typeof found.literalValue === 'string' && found.literalValue.trim().length === 0) {
      return false;
    }
  }
  return true;
}

export function findVisibleContentCandidateInJsx(
  node: JSXElementNode | JSXFragmentNode,
  registry: LoadedComponentRegistry,
  openTagClosedLookup?: ReadonlySet<string>,
  visitCounter?: { count: number },
): string | null {
  if (visitCounter) visitCounter.count += 1;
  if (node.completionStatus === 'REJECTED' || node.completionStatus === 'PENDING') {
    return null;
  }

  if (node.type === 'JSXFragment') {
    for (const ch of node.children) {
      const hit = findVisibleInChild(ch, registry, openTagClosedLookup, visitCounter);
      if (hit) return hit;
    }
    return null;
  }

  const contract = registry.byName.get(node.componentName);
  if (!contract || !contract.enabledInV1) {
    return null;
  }

  // An element whose opening tag has NOT even closed yet (`<Card title="预` or `<Slider min={0`)
  // is only a previewable skeleton, NEVER a confirmed visible content candidate unless its children
  // already exist (which requires openTagClosed === true).
  const isOpenTagClosed = openTagClosedLookup
    ? openTagClosedLookup.has(node.identity.nodeId) || !node.syntheticAutoClosed || node.children.length > 0
    : !node.attributes.some((a) => a.completionStatus === 'PENDING');

  if (!isOpenTagClosed) {
    return null;
  }

  // Any element with an error diagnostic on itself is isolated, not a healthy visible candidate
  if (node.executionEligibility === 'BLOCKED_INVALID' && node.children.length === 0) {
    return null;
  }

  // 1. Controls with strong zero-attribute visual defaults (e.g. <Slider />, <Input />, <Checkbox />, <Divider />)
  if (INTRINSICALLY_VISIBLE_ZERO_CHILD_CONTROLS.has(node.componentName)) {
    if (node.executionEligibility !== 'BLOCKED_INVALID') {
      return node.identity.nodeId;
    }
    return null;
  }

  // 2. Data/Resource/Geometry primitives visible once all required props are committed & valid
  if (VISIBLE_WHEN_REQUIRED_PROPS_VALID.has(node.componentName)) {
    if (allRequiredPropsCommittedAndValid(node, contract.requiredProps)) {
      return node.identity.nodeId;
    }
    return null;
  }

  // 3. Card / Alert with non-empty committed title, or Button with non-empty ariaLabel
  if (
    (node.componentName === 'Card' || node.componentName === 'Alert') &&
    hasValidNonEmptyStringProp(node.attributes, 'title')
  ) {
    return node.identity.nodeId;
  }
  if (node.componentName === 'Button' && hasValidNonEmptyStringProp(node.attributes, 'ariaLabel')) {
    return node.identity.nodeId;
  }

  // 4. Tabs with valid required `items` array prop
  if (node.componentName === 'Tabs' && allRequiredPropsCommittedAndValid(node, contract.requiredProps)) {
    return node.identity.nodeId;
  }

  // 5. Typography / Button / Layout containers: require at least one genuinely visible child!
  //    Empty `<Stack></Stack>`, `<Card></Card>`, `<Text>   </Text>`, `<Button></Button>` return null!
  for (const ch of node.children) {
    const hit = findVisibleInChild(ch, registry, openTagClosedLookup, visitCounter);
    if (hit) {
      // If a Button / Text / Heading / Badge has visible text/expr inside it, report the semantic component
      if (['Button', 'Text', 'Heading', 'Badge', 'Alert', 'SvgText'].includes(node.componentName)) {
        return node.identity.nodeId;
      }
      return hit;
    }
  }

  return null;
}

function findVisibleInChild(
  ch: JSXChildNode,
  registry: LoadedComponentRegistry,
  openTagClosedLookup?: ReadonlySet<string>,
  visitCounter?: { count: number },
): string | null {
  if (ch.type === 'Text') {
    if (visitCounter) visitCounter.count += 1;
    return ch.value.trim().length > 0 ? ch.identity.nodeId : null;
  }
  if (ch.type === 'Expression') {
    if (visitCounter) visitCounter.count += 1;
    return ch.completionStatus === 'COMMITTED' && ch.executionEligibility === 'ELIGIBLE'
      ? ch.identity.nodeId
      : null;
  }
  if (ch.type === 'JSXElement' || ch.type === 'JSXFragment') {
    return findVisibleContentCandidateInJsx(ch, registry, openTagClosedLookup, visitCounter);
  }
  if (visitCounter) visitCounter.count += 1;
  return null; // ErrorNode and PendingNode are NEVER visible content candidates!
}

export function findInteractiveProgramCandidateInJsx(
  node: JSXElementNode | JSXFragmentNode,
  registry: LoadedComponentRegistry,
  openTagClosedLookup?: ReadonlySet<string>,
  visitCounter?: { count: number },
): string | null {
  if (visitCounter) visitCounter.count += 1;
  if (node.completionStatus === 'REJECTED' || node.completionStatus === 'PENDING') {
    return null;
  }
  if (node.type === 'JSXFragment') {
    for (const ch of node.children) {
      if (ch.type === 'JSXElement' || ch.type === 'JSXFragment') {
        const hit = findInteractiveProgramCandidateInJsx(ch, registry, openTagClosedLookup, visitCounter);
        if (hit) return hit;
      } else if (ch.type === 'Expression' && ch.executionEligibility === 'ELIGIBLE' && ch.nestedJsxElements) {
        if (visitCounter) visitCounter.count += 1;
        for (const sub of ch.nestedJsxElements) {
          const hit = findInteractiveProgramCandidateInJsx(sub, registry, undefined, visitCounter);
          if (hit) return hit;
        }
      }
    }
    return null;
  }

  const contract = registry.byName.get(node.componentName);
  if (!contract || !contract.enabledInV1) return null;

  const isOpenTagClosed = openTagClosedLookup
    ? openTagClosedLookup.has(node.identity.nodeId) || !node.syntheticAutoClosed || node.children.length > 0
    : !node.attributes.some((a) => a.completionStatus === 'PENDING');

  const isInteractiveControl =
    INTERACTIVE_COMPONENT_NAMES.has(node.componentName) ||
    (node.componentName === 'Table' && node.events.some((e) => e.eventName === 'onSort'));

  if (isInteractiveControl && isOpenTagClosed && node.executionEligibility !== 'BLOCKED_INVALID') {
    const hasEligibleEvent =
      node.events.length > 0 &&
      node.events.every((e) => e.completionStatus === 'COMMITTED' && e.executionEligibility === 'ELIGIBLE');
    const hasEligibleBind = node.attributes.some(
      (a) =>
        a.name === 'bind' &&
        a.completionStatus === 'COMMITTED' &&
        a.executionEligibility === 'ELIGIBLE' &&
        a.staticTypeStatus === 'STATIC_VALID',
    );
    const allAttrsReady = node.attributes.every(
      (a) => a.completionStatus === 'COMMITTED' && a.executionEligibility !== 'BLOCKED_INVALID',
    );
    const disabledStaticTrue = node.attributes.some(
      (a) => a.name === 'disabled' && (a.literalValue === true || a.expression?.raw.trim() === 'true'),
    );
    // For Button, also ensure the button itself has closed (`!syntheticAutoClosed`) or has visible label so an empty `<Button onClick={...}` mid-stream isn't claimed interactive before content/close
    const buttonContentReady =
      node.componentName !== 'Button' ||
      !node.syntheticAutoClosed ||
      findVisibleContentCandidateInJsx(node, registry, openTagClosedLookup, visitCounter) !== null;

    if ((hasEligibleEvent || hasEligibleBind) && allAttrsReady && !disabledStaticTrue && buttonContentReady) {
      return node.identity.nodeId;
    }
  }

  for (const ch of node.children) {
    if (ch.type === 'JSXElement' || ch.type === 'JSXFragment') {
      const hit = findInteractiveProgramCandidateInJsx(ch, registry, openTagClosedLookup, visitCounter);
      if (hit) return hit;
    } else if (ch.type === 'Expression' && ch.executionEligibility === 'ELIGIBLE' && ch.nestedJsxElements) {
      if (visitCounter) visitCounter.count += 1;
      for (const sub of ch.nestedJsxElements) {
        const hit = findInteractiveProgramCandidateInJsx(sub, registry, undefined, visitCounter);
        if (hit) return hit;
      }
    }
  }

  return null;
}

export class FirstFrameTracker {
  private milestones: FirstFrameMilestones = createInitialFirstFrameMilestones();
  milestoneNodesVisited = 0;

  get current(): FirstFrameMilestones {
    return this.milestones;
  }

  get allCompilerMilestonesReached(): boolean {
    return (
      this.milestones.FIRST_PARSEABLE_NODE.reached &&
      this.milestones.FIRST_PREVIEWABLE_STRUCTURE.reached &&
      this.milestones.FIRST_VISIBLE_CONTENT_CANDIDATE.reached &&
      this.milestones.FIRST_INTERACTIVE_PROGRAM_READY.reached
    );
  }

  observeNode(
    node: TopLevelNode,
    registry: LoadedComponentRegistry,
    relMs: number,
    pushIndex: number,
    byteOffset: number,
    openTagClosedLookup?: ReadonlySet<string>,
  ): Partial<FirstFrameMilestones> {
    if (this.allCompilerMilestonesReached) {
      return {};
    }
    const visitBox = { count: 0 };
    const delta: Partial<Record<keyof FirstFrameMilestones, unknown>> = {};

    const mark = (
      key:
        | 'FIRST_PARSEABLE_NODE'
        | 'FIRST_PREVIEWABLE_STRUCTURE'
        | 'FIRST_VISIBLE_CONTENT_CANDIDATE'
        | 'FIRST_INTERACTIVE_PROGRAM_READY',
      triggerNodeId: string,
    ): void => {
      if (this.milestones[key].reached) return;
      const rec: MilestoneRecord = {
        reached: true,
        relMs: Number(relMs.toFixed(4)),
        pushIndex,
        byteOffset,
        triggerNodeId,
        verificationScope: 'COMPILER_PROVEN',
      };
      this.milestones = { ...this.milestones, [key]: rec };
      delta[key] = rec;
    };

    if (!this.milestones.FIRST_PARSEABLE_NODE.reached && node.type !== 'PendingNode' && node.type !== 'ErrorNode') {
      visitBox.count += 1;
      mark('FIRST_PARSEABLE_NODE', node.identity.nodeId);
    }

    if (
      !this.milestones.FIRST_PREVIEWABLE_STRUCTURE.reached &&
      (node.type === 'Markdown' || node.type === 'JSXElement' || node.type === 'JSXFragment') &&
      (node.completionStatus === 'PREVIEWABLE' || node.completionStatus === 'COMMITTED')
    ) {
      visitBox.count += 1;
      mark('FIRST_PREVIEWABLE_STRUCTURE', node.identity.nodeId);
    }

    if (!this.milestones.FIRST_VISIBLE_CONTENT_CANDIDATE.reached) {
      if (node.type === 'Markdown') {
        visitBox.count += 1;
        if (node.raw.trim().length > 0) {
          mark('FIRST_VISIBLE_CONTENT_CANDIDATE', node.identity.nodeId);
        }
      } else if (node.type === 'JSXElement' || node.type === 'JSXFragment') {
        const visId = findVisibleContentCandidateInJsx(node, registry, openTagClosedLookup, visitBox);
        if (visId) {
          mark('FIRST_VISIBLE_CONTENT_CANDIDATE', visId);
        }
      }
    }

    if (
      !this.milestones.FIRST_INTERACTIVE_PROGRAM_READY.reached &&
      (node.type === 'JSXElement' || node.type === 'JSXFragment')
    ) {
      const intId = findInteractiveProgramCandidateInJsx(node, registry, openTagClosedLookup, visitBox);
      if (intId) {
        mark('FIRST_INTERACTIVE_PROGRAM_READY', intId);
      }
    }

    this.milestoneNodesVisited += visitBox.count;
    return delta as Partial<FirstFrameMilestones>;
  }

  markFinished(reason: StreamTermination, relMs: number): Partial<FirstFrameMilestones> {
    const fin = {
      reached: true,
      relMs: Number(relMs.toFixed(4)),
      reason,
    };
    this.milestones = { ...this.milestones, STREAM_FINISHED: fin };
    return { STREAM_FINISHED: fin };
  }
}
