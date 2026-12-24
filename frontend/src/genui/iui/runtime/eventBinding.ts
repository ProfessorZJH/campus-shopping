/**
 * Semantic event classification, handler-signature fingerprinting, and safe
 * version-upgrade binding helpers.
 *
 * Strictly separates:
 * - Coalescible continuous input events (`Slider`/`Input`/`Select`/`Checkbox` `onChange`/`onInput`)
 *   whose payload represents the latest desired value (idempotent state setter semantics).
 * - Non-repeatable discrete action events (`Button:onClick`, `BarChart:onSelect`, etc.)
 *   which MUST NOT be coalesced or blindly replayed.
 *
 * Safety invariants:
 * - `resolveSemanticRebindEventId` (continuous inputs): requires identical
 *   `nodeId`, `component`, `label`, and `eventName`.
 * - `resolveSafeDiscreteBindEventId` (discrete clicks waiting on an in-flight
 *   program upgrade BEFORE ever being sent to QuickJS): requires identical
 *   `nodeId`, `component`, `label`, `eventName`, AND identical compiled code
 *   fingerprint of the owning block(s) and all lexically preceding `js` blocks.
 */

import { computeContentHash, type AllowedComponentName, type VNode } from '../protocol/index.ts';

const CONTINUOUS_INPUT_EVENTS: Readonly<
  Partial<Record<AllowedComponentName, ReadonlySet<string>>>
> = {
  Slider: new Set(['onChange']),
  Input: new Set(['onChange', 'onInput']),
  Select: new Set(['onChange']),
  Checkbox: new Set(['onChange']),
};

export interface ParsedEventId {
  readonly version: number;
  readonly nodeId: string;
  readonly eventName: string;
}

export interface EventSourceDescriptor {
  readonly nodeId: string;
  readonly component: AllowedComponentName;
  readonly eventName: string;
  readonly label: string;
}

export interface ProgramBlockFingerprint {
  readonly order: number;
  readonly kind: string;
  readonly hash: string;
  readonly body: string;
}

export function isContinuousInputEvent(
  component: AllowedComponentName,
  eventName: string,
): boolean {
  return Boolean(CONTINUOUS_INPUT_EVENTS[component]?.has(eventName));
}

export function parseEventId(eventId: string): ParsedEventId | null {
  const firstColon = eventId.indexOf(':');
  const lastColon = eventId.lastIndexOf(':');
  if (firstColon <= 1 || lastColon <= firstColon || !eventId.startsWith('v')) return null;
  const version = Number(eventId.slice(1, firstColon));
  if (!Number.isInteger(version) || version < 1) return null;
  const nodeId = eventId.slice(firstColon + 1, lastColon);
  const eventName = eventId.slice(lastColon + 1);
  if (!nodeId || !eventName) return null;
  return { version, nodeId, eventName };
}

/**
 * Extracts per-block compiled code hashes from an assembled `ProgramUpdate.code`.
 * Matches markers emitted verbatim by `wrapAssembledProgram`: `// blk-N (js|jsx|markdown)`.
 */
export function extractProgramBlockFingerprints(
  programCode: string,
): Map<string, ProgramBlockFingerprint> {
  const map = new Map<string, ProgramBlockFingerprint>();
  const markerRe = /^\/\/ (blk-\d+) \((js|jsx|markdown)\)$/gm;
  const matches: Array<{ blockId: string; kind: string; start: number; bodyStart: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = markerRe.exec(programCode)) !== null) {
    matches.push({
      blockId: m[1],
      kind: m[2],
      start: m.index,
      bodyStart: m.index + m[0].length,
    });
  }
  const footerIdx = programCode.indexOf('  return __h("Stack",');
  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i];
    const bodyEnd =
      i + 1 < matches.length
        ? matches[i + 1].start
        : footerIdx > cur.bodyStart
          ? footerIdx
          : programCode.length;
    const body = programCode.slice(cur.bodyStart, bodyEnd).trim();
    map.set(cur.blockId, {
      order: i,
      kind: cur.kind,
      hash: computeContentHash(body),
      body,
    });
  }
  return map;
}

/**
 * Scans forward from an opening delimiter (`(`) returning the index immediately after
 * the matching closing `)`, while skipping JS strings, template literals, and comments.
 */
function scanBalancedParenEnd(src: string, openParenIdx: number): number {
  let depth = 0;
  let i = openParenIdx;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      i += 1;
      while (i < src.length) {
        if (src[i] === '\\') {
          i += 2;
          continue;
        }
        if (src[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i + 2);
      if (nl === -1) return -1;
      i = nl + 1;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end === -1) return -1;
      i = end + 2;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return -1;
}

/**
 * Attempts to isolate the exact compiled `__h(comp, __key(blockId, comp, null, path), ...)`
 * call for a static leaf/node so that unrelated SIBLING nodes arriving later inside the
 * same streaming container block (e.g. `Reset A` arriving after `Sell A` inside `<Stack>`)
 * do not invalidate the button's signature, while ANY edit to the button's own props, label,
 * or handler body changes the hash immediately.
 *
 * Returns `null` if the node cannot be matched uniquely (dynamic keys, nested helpers, etc.),
 * forcing callers to fall back strictly to the owning whole-block hash.
 */
function extractNodeCallSlice(
  blockBody: string,
  blockId: string,
  comp: string,
  fallbackPath: string,
): string | null {
  const keyNeedle = `__key(${JSON.stringify(blockId)}, ${JSON.stringify(comp)}, null, ${JSON.stringify(fallbackPath)})`;
  const hPrefix = `__h(${JSON.stringify(comp)}, ${keyNeedle}`;
  const firstIdx = blockBody.indexOf(hPrefix);
  if (firstIdx === -1) return null;
  // Require strict uniqueness within the block
  if (blockBody.indexOf(hPrefix, firstIdx + 1) !== -1) return null;
  const openIdx = firstIdx + 3; // index of '(' in '__h('
  if (blockBody[openIdx] !== '(') return null;
  const endIdx = scanBalancedParenEnd(blockBody, openIdx);
  if (endIdx === -1) return null;
  return blockBody.slice(firstIdx, endIdx);
}

/**
 * Computes a deterministic signature covering:
 * 1. The node's exact compiled `__h(...)` call slice (when uniquely addressable by static
 *    `__key(blockId, comp, null, path)`), OR the full owning block hash otherwise; and
 * 2. Every lexically preceding `js` logic block.
 *
 * Appending unrelated content AFTER the node (even sibling elements inside the same
 * still-open container block) leaves the signature unchanged; modifying the node's props,
 * label, handler body, or any in-scope preceding `js` block changes the signature immediately.
 */
export function computeHandlerSignature(
  fingerprints: ReadonlyMap<string, ProgramBlockFingerprint>,
  nodeId: string,
): string | null {
  const blockIds = Array.from(new Set(nodeId.match(/blk-\d+/g) ?? []));
  if (blockIds.length === 0) return null;

  const leafMatch = /(blk-\d+):([A-Za-z0-9_]+):([^/]+)$/.exec(nodeId);
  let maxOrder = -1;
  const parts: string[] = [];

  for (const bid of blockIds) {
    const fp = fingerprints.get(bid);
    if (!fp) return null;
    if (fp.order > maxOrder) maxOrder = fp.order;
    if (leafMatch && leafMatch[1] === bid) {
      const nodeSlice = extractNodeCallSlice(fp.body, bid, leafMatch[2], leafMatch[3]);
      if (nodeSlice !== null) {
        parts.push(`${bid}:node:${leafMatch[2]}:${leafMatch[3]}:${computeContentHash(nodeSlice)}`);
        continue;
      }
    }
    parts.push(`${bid}:${fp.kind}:${fp.hash}`);
  }

  for (const [bid, fp] of fingerprints.entries()) {
    if (fp.kind === 'js' && fp.order < maxOrder && !blockIds.includes(bid)) {
      parts.push(`${bid}:js:${fp.hash}`);
    }
  }
  parts.sort();
  return computeContentHash(parts.join('|'));
}

export function findEventDescriptor(tree: VNode, eventId: string): EventSourceDescriptor | null {
  let found: EventSourceDescriptor | null = null;
  const visit = (node: VNode) => {
    if (found) return;
    if (node.events) {
      for (const [evtName, id] of Object.entries(node.events)) {
        if (id === eventId) {
          found = {
            nodeId: node.id,
            component: node.component,
            eventName: evtName,
            label: typeof node.props.label === 'string' ? node.props.label : '',
          };
          return;
        }
      }
    }
    if (node.children) {
      for (const child of node.children) visit(child);
    }
  };
  visit(tree);
  return found;
}

function findMatchingNodeEventId(newTree: VNode, source: EventSourceDescriptor): string | null {
  let matched: string | null = null;
  const visit = (node: VNode) => {
    if (matched) return;
    if (node.id === source.nodeId) {
      const nextLabel = typeof node.props.label === 'string' ? node.props.label : '';
      const nextEventId = node.events?.[source.eventName];
      if (
        node.component === source.component &&
        nextLabel === source.label &&
        typeof nextEventId === 'string' &&
        nextEventId.length > 0
      ) {
        matched = nextEventId;
      }
      return;
    }
    if (node.children) {
      for (const child of node.children) visit(child);
    }
  };
  visit(newTree);
  return matched;
}

export function resolveSemanticRebindEventId(
  newTree: VNode,
  source: EventSourceDescriptor,
): string | null {
  if (!isContinuousInputEvent(source.component, source.eventName)) {
    return null;
  }
  return findMatchingNodeEventId(newTree, source);
}

/**
 * Safe version-upgrade binding for a queued discrete action (e.g. `Button:onClick`)
 * that has NOT been executed yet because a streaming `loadProgram` was already in-flight.
 * Requires BOTH identical semantic identity AND identical compiled handler/JS signature.
 */
export function resolveSafeDiscreteBindEventId(
  newTree: VNode,
  source: EventSourceDescriptor,
  originSignature: string | null,
  newFingerprints: ReadonlyMap<string, ProgramBlockFingerprint>,
): string | null {
  if (!originSignature) return null;
  const nextEventId = findMatchingNodeEventId(newTree, source);
  if (!nextEventId) return null;
  const nextSignature = computeHandlerSignature(newFingerprints, source.nodeId);
  if (!nextSignature || nextSignature !== originSignature) return null;
  return nextEventId;
}
