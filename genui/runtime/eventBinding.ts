/**
 * Semantic event classification & safe version-upgrade rebinding helpers.
 *
 * Strictly separates:
 * - Coalescible continuous input events (`Slider`/`Input`/`Select`/`Checkbox` `onChange`/`onInput`)
 *   whose payload represents the latest desired value (idempotent state setter semantics).
 * - Non-repeatable discrete action events (`Button:onClick`, `BarChart:onSelect`, etc.)
 *   which MUST NOT be coalesced or blindly replayed across program versions.
 *
 * Safety invariant: `resolveSemanticRebindEventId` returns a rebound `eventId` ONLY when
 * the target node still exists in the new tree with identical `id`, `component`, `label`,
 * and event handler key. Deleted, replaced, or semantically changed nodes return `null`.
 */

import type { AllowedComponentName, VNode } from '../protocol/index.ts';

const CONTINUOUS_INPUT_EVENTS: Readonly<Partial<Record<AllowedComponentName, ReadonlySet<string>>>> = {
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

export function isContinuousInputEvent(component: AllowedComponentName, eventName: string): boolean {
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

export function resolveSemanticRebindEventId(newTree: VNode, source: EventSourceDescriptor): string | null {
  if (!isContinuousInputEvent(source.component, source.eventName)) {
    return null;
  }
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
