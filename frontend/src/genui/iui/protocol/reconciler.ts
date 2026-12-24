/**
 * Formal Phase 04 Custom VNode Reconciler & Atomic Incremental Patch Engine.
 *
 * Guarantees:
 * 1. Exact equivalence: `applyPatches(prev, diffTrees(prev, next).patches)` is ALWAYS
 *    semantically equivalent to `next` (verified by canonical hash & differential tests).
 * 2. Structural sharing (copy-on-write): untouched subtrees keep exact JS object references
 *    so Vue 3 skips re-rendering unaffected components and preserves DOM nodes, focus, IME,
 *    selections, and scroll positions.
 * 3. Atomic patch application: any invalid op, missing node, duplicate sibling ID, bad
 *    reorder permutation, or post-hash mismatch rejects cleanly with ZERO mutation of the
 *    last valid tree.
 * 4. Strict protocol state machine (`HostReconciler`): enforces 5-field `StateIdentity`,
 *    monotonic `renderSequence`, idempotent duplicate replay, missing-patch detection,
 *    snapshot recovery, and revoked-event guards for removed nodes.
 *
 * NOTE (Attribution): This reconciler implementation is our project's engineering design,
 * aligned with publicly described UI reconciliation principles — NOT claimed to be OpenAI source code.
 */

import { isSameStateIdentity, type StateIdentity } from './identity.ts';
import type {
  PatchOp,
  ReconcileStats,
  RenderInstruction,
  RenderPatchEnvelope,
  SafePropValue,
  VNode,
} from './messages.ts';
import { computeContentHash, validateRenderTree, validateStateIdentity } from './validator.ts';
import {
  checkProtocolCompatibility,
  CURRENT_PROTOCOL_VERSION,
  PROTOCOL_VERSION_TAG,
} from './version.ts';

export type PatchRejectCode =
  | 'INVALID_STATE_IDENTITY'
  | 'MESSAGE_ISOLATION_VIOLATION'
  | 'INVALID_PROTOCOL_VERSION'
  | 'INCOMPATIBLE_PROTOCOL_VERSION'
  | 'INVALID_ENVELOPE'
  | 'MISSING_BASE_SNAPSHOT'
  | 'BASE_SEQUENCE_MISMATCH'
  | 'BASE_TREE_HASH_MISMATCH'
  | 'SEQUENCE_REGRESSION'
  | 'SEQUENCE_CONTENT_CONFLICT'
  | 'INVALID_PATCH_OP'
  | 'MISSING_PARENT_NODE'
  | 'MISSING_TARGET_NODE'
  | 'DUPLICATE_NODE_ID'
  | 'INVALID_CHILD_INDEX'
  | 'INVALID_REORDER_PERMUTATION'
  | 'POST_HASH_MISMATCH'
  | 'TREE_VALIDATION_FAILED';

export interface ApplyPatchesSuccess {
  readonly ok: true;
  readonly tree: VNode;
  readonly appliedOps: number;
  readonly replacedRoot: boolean;
  readonly changedNodeIds: string[];
  readonly insertedNodeIds: string[];
  readonly removedNodeIds: string[];
  readonly reorderedParentIds: string[];
}

export interface ApplyPatchesFailure {
  readonly ok: false;
  readonly code: PatchRejectCode;
  readonly reason: string;
  readonly opIndex: number;
}

export type ApplyPatchesResult = ApplyPatchesSuccess | ApplyPatchesFailure;

export interface ApplyPatchesOptions {
  /** Validate inserted/replaced subtrees and prop/event allowlists (default: true). */
  readonly validateTree?: boolean;
  /** Optional tree size cap override for synthetic benchmark harnesses only. */
  readonly skipSizeLimits?: boolean;
}

export type ReconcileStatus = 'snapshot_applied' | 'patch_applied' | 'idempotent_noop';

export type HostReconcileResult =
  | {
      readonly ok: true;
      readonly status: ReconcileStatus;
      readonly tree: VNode;
      readonly treeHash: string;
      readonly renderSequence: number;
      readonly programVersion: number;
      readonly activeEventIds: string[];
      readonly removedNodeIds: string[];
      readonly changedNodeIds: string[];
      readonly insertedNodeIds: string[];
      readonly reorderedParentIds: string[];
      readonly appliedOps: number;
      readonly patchApplyMs: number;
    }
  | {
      readonly ok: false;
      readonly code: PatchRejectCode;
      readonly reason: string;
      readonly requiresSnapshot: boolean;
      readonly preservedLastValid: boolean;
    };

function nowMs(): number {
  return typeof globalThis.performance?.now === 'function'
    ? globalThis.performance.now()
    : Date.now();
}

function deepEqualValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqualValue(a[i], b[i])) return false;
    }
    return true;
  }
  const recA = a as Record<string, unknown>;
  const recB = b as Record<string, unknown>;
  const keysA = Object.keys(recA).filter((k) => recA[k] !== undefined);
  const keysB = Object.keys(recB).filter((k) => recB[k] !== undefined);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (!Object.prototype.hasOwnProperty.call(recB, k)) return false;
    if (!deepEqualValue(recA[k], recB[k])) return false;
  }
  return true;
}

function deepEqualRecord(
  a: Record<string, unknown> | undefined,
  b: Record<string, unknown> | undefined,
): boolean {
  const keysA = a ? Object.keys(a).filter((k) => a[k] !== undefined) : [];
  const keysB = b ? Object.keys(b).filter((k) => b[k] !== undefined) : [];
  if (keysA.length === 0 && keysB.length === 0) return true;
  if (keysA.length !== keysB.length || !a || !b) return false;
  for (const k of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!deepEqualValue(a[k], b[k])) return false;
  }
  return true;
}

function canonicalizeValue(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeValue(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec)
      .filter((k) => rec[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeValue(rec[k])}`).join(',')}}`;
  }
  return 'null';
}

export function canonicalizeTree(node: VNode): string {
  const propsStr = canonicalizeValue(node.props ?? {});
  const eventsEntries = node.events
    ? Object.keys(node.events)
        .filter((k) => typeof node.events![k] === 'string' && node.events![k].length > 0)
        .sort()
    : [];
  const eventsStr =
    eventsEntries.length > 0
      ? `,e:{${eventsEntries.map((k) => `${JSON.stringify(k)}:${JSON.stringify(node.events![k])}`).join(',')}}`
      : '';
  const children = node.children ?? [];
  const childrenStr =
    children.length > 0 ? `,c:[${children.map((c) => canonicalizeTree(c)).join(',')}]` : '';
  return `{i:${JSON.stringify(node.id)},t:${JSON.stringify(node.component)},p:${propsStr}${eventsStr}${childrenStr}}`;
}

/** Deterministic canonical content hash of a VNode tree (key-order independent). */
export function computeTreeHash(node: VNode): string {
  return computeContentHash(canonicalizeTree(node));
}

export function treesSemanticallyEqual(a: VNode | null, b: VNode | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return canonicalizeTree(a) === canonicalizeTree(b);
}

function countNodes(node: VNode): number {
  let n = 1;
  if (node.children) {
    for (const c of node.children) n += countNodes(c);
  }
  return n;
}

function collectSubtreeIds(node: VNode, out: string[]): void {
  out.push(node.id);
  if (node.children) {
    for (const c of node.children) collectSubtreeIds(c, out);
  }
}

function hasDuplicateIdsInList(children: readonly VNode[]): boolean {
  const seen = new Set<string>();
  for (const c of children) {
    if (seen.has(c.id)) return true;
    seen.add(c.id);
  }
  return false;
}

function hasDuplicateNodeIdsInTree(root: VNode): boolean {
  const seen = new Set<string>();
  const stack: VNode[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (seen.has(cur.id)) return true;
    seen.add(cur.id);
    if (cur.children) {
      for (const c of cur.children) stack.push(c);
    }
  }
  return false;
}

function cloneProps(raw: Record<string, SafePropValue>): Record<string, SafePropValue> {
  const out: Record<string, SafePropValue> = {};
  for (const k of Object.keys(raw)) {
    if (raw[k] !== undefined) out[k] = raw[k];
  }
  return out;
}

function cloneEvents(raw: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!raw) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const k of Object.keys(raw)) {
    if (typeof raw[k] === 'string' && raw[k].length > 0) {
      out[k] = raw[k];
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

function cloneVNodeSubtree(node: VNode): VNode {
  const out: VNode = {
    id: node.id,
    component: node.component,
    props: cloneProps(node.props ?? {}),
  };
  const events = cloneEvents(node.events);
  if (events) out.events = events;
  if (node.children && node.children.length > 0) {
    out.children = node.children.map(cloneVNodeSubtree);
  }
  return out;
}

/**
 * Pure VNode reconciler computing minimal `PatchOp[]` and `ReconcileStats`
 * between consecutive `RenderInstruction` trees.
 *
 * Emits patches in a two-pass causally safe order:
 * - Pass 1: all `REMOVE_CHILD` ops (safe for cross-parent reparenting & removals).
 * - Pass 2: `UPDATE_PROPS`, `REPLACE_NODE` (exact post-removal index!), `INSERT_CHILD`,
 *   and `REORDER_CHILDREN`.
 *
 * Falls back cleanly to `REPLACE_ROOT` / `REPLACE_NODE` when duplicate IDs make
 * key-based reconciliation ambiguous, preserving 100% patch-application equivalence.
 */
export function diffTrees(
  prev: VNode | null,
  next: VNode,
): { patches: PatchOp[]; stats: ReconcileStats } {
  const removePatches: PatchOp[] = [];
  const mutatePatches: PatchOp[] = [];
  const stats: ReconcileStats = {
    totalNodes: countNodes(next),
    reusedNodes: 0,
    patchedNodes: 0,
    insertedNodes: 0,
    removedNodes: 0,
  };

  if (
    !prev ||
    prev.id !== next.id ||
    prev.component !== next.component ||
    hasDuplicateNodeIdsInTree(prev) ||
    hasDuplicateNodeIdsInTree(next)
  ) {
    return {
      patches: [{ op: 'REPLACE_ROOT', node: cloneVNodeSubtree(next) }],
      stats: {
        totalNodes: stats.totalNodes,
        reusedNodes: 0,
        patchedNodes: 0,
        insertedNodes: stats.totalNodes,
        removedNodes: prev ? countNodes(prev) : 0,
      },
    };
  }

  function diffNode(oldNode: VNode, newNode: VNode): void {
    const propsChanged = !deepEqualRecord(oldNode.props, newNode.props);
    const eventsChanged = !deepEqualRecord(oldNode.events, newNode.events);
    if (propsChanged || eventsChanged) {
      const nextEvents = cloneEvents(newNode.events);
      mutatePatches.push(
        nextEvents
          ? {
              op: 'UPDATE_PROPS',
              nodeId: newNode.id,
              props: cloneProps(newNode.props ?? {}),
              events: nextEvents,
            }
          : {
              op: 'UPDATE_PROPS',
              nodeId: newNode.id,
              props: cloneProps(newNode.props ?? {}),
            },
      );
      stats.patchedNodes += 1;
    } else {
      stats.reusedNodes += 1;
    }

    const oldChildren = oldNode.children ?? [];
    const newChildren = newNode.children ?? [];
    if (oldChildren.length === 0 && newChildren.length === 0) return;

    const oldById = new Map<string, VNode>();
    for (const c of oldChildren) oldById.set(c.id, c);
    const newIds = new Set<string>(newChildren.map((c) => c.id));

    // Step 1: track exact working child order as REMOVE_CHILD runs in Pass 1
    const workingIds: string[] = [];
    for (const oc of oldChildren) {
      if (!newIds.has(oc.id)) {
        removePatches.push({ op: 'REMOVE_CHILD', parentId: newNode.id, nodeId: oc.id });
        stats.removedNodes += countNodes(oc);
      } else {
        workingIds.push(oc.id);
      }
    }

    // Step 2: REPLACE_NODE at exact post-removal index + recursive diff for surviving same-type nodes
    for (const nc of newChildren) {
      const match = oldById.get(nc.id);
      if (!match) continue;
      if (match.component !== nc.component) {
        const idx = workingIds.indexOf(nc.id);
        mutatePatches.push({
          op: 'REPLACE_NODE',
          parentId: newNode.id,
          index: idx,
          node: cloneVNodeSubtree(nc),
        });
        stats.insertedNodes += countNodes(nc);
        stats.removedNodes += countNodes(match);
      } else {
        diffNode(match, nc);
      }
    }

    // Step 3: INSERT_CHILD for newly added children, keeping workingIds synchronized
    for (let i = 0; i < newChildren.length; i++) {
      const nc = newChildren[i];
      if (!oldById.has(nc.id)) {
        const insertAt = Math.min(i, workingIds.length);
        mutatePatches.push({
          op: 'INSERT_CHILD',
          parentId: newNode.id,
          index: insertAt,
          node: cloneVNodeSubtree(nc),
        });
        workingIds.splice(insertAt, 0, nc.id);
        stats.insertedNodes += countNodes(nc);
      }
    }

    // Step 4: REORDER_CHILDREN iff workingIds differs from target order
    let orderChanged = workingIds.length !== newChildren.length;
    if (!orderChanged) {
      for (let i = 0; i < workingIds.length; i++) {
        if (workingIds[i] !== newChildren[i].id) {
          orderChanged = true;
          break;
        }
      }
    }
    if (orderChanged) {
      mutatePatches.push({
        op: 'REORDER_CHILDREN',
        parentId: newNode.id,
        order: newChildren.map((c) => c.id),
      });
    }
  }

  diffNode(prev, next);
  return { patches: [...removePatches, ...mutatePatches], stats };
}

/**
 * Finds the ancestor path `[root, ..., target]` for a nodeId inside `root`.
 * Zero heap allocation for sibling traversal outside the matching path.
 */
function findNodePath(root: VNode, targetId: string): VNode[] | null {
  const path: VNode[] = [];
  function dfs(node: VNode): boolean {
    path.push(node);
    if (node.id === targetId) return true;
    if (node.children) {
      for (let i = 0; i < node.children.length; i++) {
        if (dfs(node.children[i])) return true;
      }
    }
    path.pop();
    return false;
  }
  return dfs(root) ? path : null;
}

function shallowCloneNode(node: VNode): VNode {
  const next: VNode = {
    id: node.id,
    component: node.component,
    props: node.props,
  };
  if (node.events) next.events = node.events;
  if (node.children) next.children = node.children;
  return next;
}

/**
 * Atomically applies `PatchOp[]` onto `baseTree` using copy-on-write structural sharing.
 *
 * - NEVER mutates `baseTree` or any object reachable from it.
 * - Untouched sibling subtrees keep identical JS object references (`prev === next`).
 * - Returns `{ ok: false, ... }` immediately if ANY op is malformed or violates invariants.
 */
export function applyPatches(
  baseTree: VNode | null,
  patches: readonly PatchOp[],
  options: ApplyPatchesOptions = {},
): ApplyPatchesResult {
  const shouldValidate = options.validateTree !== false && !options.skipSizeLimits;
  if (!Array.isArray(patches)) {
    return { ok: false, code: 'INVALID_PATCH_OP', reason: 'patches must be an array', opIndex: -1 };
  }

  if (patches.length === 0) {
    if (!baseTree) {
      return {
        ok: false,
        code: 'MISSING_BASE_SNAPSHOT',
        reason: 'Cannot apply empty patch without base tree',
        opIndex: -1,
      };
    }
    return {
      ok: true,
      tree: baseTree,
      appliedOps: 0,
      replacedRoot: false,
      changedNodeIds: [],
      insertedNodeIds: [],
      removedNodeIds: [],
      reorderedParentIds: [],
    };
  }

  const clonedNodes = new WeakSet<VNode>();
  const clonedChildren = new WeakSet<VNode[]>();
  let root: VNode | null = baseTree;
  let replacedRoot = false;

  const changedNodeIds: string[] = [];
  const insertedNodeIds: string[] = [];
  const removedNodeIds: string[] = [];
  const reorderedParentIds: string[] = [];

  const ensureClonedPath = (path: VNode[]): VNode => {
    for (let i = 0; i < path.length; i++) {
      const orig = path[i];
      if (!clonedNodes.has(orig)) {
        const copy = shallowCloneNode(orig);
        clonedNodes.add(copy);
        if (i === 0) {
          root = copy;
        } else {
          const parent = path[i - 1];
          const pChildren = parent.children!;
          if (!clonedChildren.has(pChildren)) {
            const arrCopy = pChildren.slice();
            clonedChildren.add(arrCopy);
            parent.children = arrCopy;
          }
          const slot = parent.children!.indexOf(orig);
          parent.children![slot] = copy;
        }
        path[i] = copy;
      }
    }
    return path[path.length - 1];
  };

  const ensureMutableChildren = (node: VNode): VNode[] => {
    if (!node.children) {
      const arr: VNode[] = [];
      clonedChildren.add(arr);
      node.children = arr;
      return arr;
    }
    if (!clonedChildren.has(node.children)) {
      const arrCopy = node.children.slice();
      clonedChildren.add(arrCopy);
      node.children = arrCopy;
    }
    return node.children;
  };

  const validateCandidateNode = (
    node: unknown,
    opIndex: number,
  ): { ok: true; value: VNode } | ApplyPatchesFailure => {
    if (shouldValidate) {
      const res = validateRenderTree(node);
      if (!res.ok) {
        return { ok: false, code: 'TREE_VALIDATION_FAILED', reason: res.reason, opIndex };
      }
      return { ok: true, value: res.value };
    }
    if (!node || typeof node !== 'object' || Array.isArray(node)) {
      return {
        ok: false,
        code: 'INVALID_PATCH_OP',
        reason: 'Patch node must be an object',
        opIndex,
      };
    }
    const rec = node as VNode;
    if (typeof rec.id !== 'string' || rec.id.length === 0 || typeof rec.component !== 'string') {
      return {
        ok: false,
        code: 'INVALID_PATCH_OP',
        reason: 'Patch node missing id or component',
        opIndex,
      };
    }
    return { ok: true, value: cloneVNodeSubtree(rec) };
  };

  for (let i = 0; i < patches.length; i++) {
    const patch = patches[i];
    if (!patch || typeof patch !== 'object' || typeof patch.op !== 'string') {
      return {
        ok: false,
        code: 'INVALID_PATCH_OP',
        reason: `Malformed patch op at index ${i}`,
        opIndex: i,
      };
    }

    switch (patch.op) {
      case 'REPLACE_ROOT': {
        const checked = validateCandidateNode(patch.node, i);
        if (!checked.ok) return checked;
        if (root) {
          collectSubtreeIds(root, removedNodeIds);
        }
        collectSubtreeIds(checked.value, insertedNodeIds);
        root = checked.value;
        clonedNodes.add(root);
        replacedRoot = true;
        break;
      }

      case 'UPDATE_PROPS': {
        if (!root) {
          return {
            ok: false,
            code: 'MISSING_BASE_SNAPSHOT',
            reason: 'No base tree for UPDATE_PROPS',
            opIndex: i,
          };
        }
        if (
          typeof patch.nodeId !== 'string' ||
          !patch.props ||
          typeof patch.props !== 'object' ||
          Array.isArray(patch.props)
        ) {
          return {
            ok: false,
            code: 'INVALID_PATCH_OP',
            reason: `Invalid UPDATE_PROPS payload at index ${i}`,
            opIndex: i,
          };
        }
        const path = findNodePath(root, patch.nodeId);
        if (!path) {
          return {
            ok: false,
            code: 'MISSING_TARGET_NODE',
            reason: `UPDATE_PROPS target "${patch.nodeId}" not found`,
            opIndex: i,
          };
        }
        if (shouldValidate) {
          const singleRes = validateRenderTree({
            id: path[path.length - 1].id,
            component: path[path.length - 1].component,
            props: patch.props,
            ...(patch.events ? { events: patch.events } : {}),
          });
          if (!singleRes.ok) {
            return {
              ok: false,
              code: 'TREE_VALIDATION_FAILED',
              reason: singleRes.reason,
              opIndex: i,
            };
          }
          const target = ensureClonedPath(path);
          target.props = singleRes.value.props;
          if (singleRes.value.events && Object.keys(singleRes.value.events).length > 0) {
            target.events = singleRes.value.events;
          } else {
            delete target.events;
          }
        } else {
          const target = ensureClonedPath(path);
          target.props = cloneProps(patch.props);
          const nextEvents = cloneEvents(patch.events);
          if (nextEvents) target.events = nextEvents;
          else delete target.events;
        }
        changedNodeIds.push(patch.nodeId);
        break;
      }

      case 'REMOVE_CHILD': {
        if (!root) {
          return {
            ok: false,
            code: 'MISSING_BASE_SNAPSHOT',
            reason: 'No base tree for REMOVE_CHILD',
            opIndex: i,
          };
        }
        const path = findNodePath(root, patch.parentId);
        if (!path) {
          return {
            ok: false,
            code: 'MISSING_PARENT_NODE',
            reason: `REMOVE_CHILD parent "${patch.parentId}" not found`,
            opIndex: i,
          };
        }
        const curParent = path[path.length - 1];
        const idx = curParent.children
          ? curParent.children.findIndex((c) => c.id === patch.nodeId)
          : -1;
        if (idx === -1) {
          return {
            ok: false,
            code: 'MISSING_TARGET_NODE',
            reason: `REMOVE_CHILD child "${patch.nodeId}" not found under "${patch.parentId}"`,
            opIndex: i,
          };
        }
        const parent = ensureClonedPath(path);
        const children = ensureMutableChildren(parent);
        const [removed] = children.splice(idx, 1);
        if (children.length === 0) delete parent.children;
        collectSubtreeIds(removed, removedNodeIds);
        break;
      }

      case 'REPLACE_NODE': {
        if (!root) {
          return {
            ok: false,
            code: 'MISSING_BASE_SNAPSHOT',
            reason: 'No base tree for REPLACE_NODE',
            opIndex: i,
          };
        }
        const path = findNodePath(root, patch.parentId);
        if (!path) {
          return {
            ok: false,
            code: 'MISSING_PARENT_NODE',
            reason: `REPLACE_NODE parent "${patch.parentId}" not found`,
            opIndex: i,
          };
        }
        const curChildren = path[path.length - 1].children ?? [];
        if (
          !Number.isInteger(patch.index) ||
          patch.index < 0 ||
          patch.index >= curChildren.length
        ) {
          return {
            ok: false,
            code: 'INVALID_CHILD_INDEX',
            reason: `REPLACE_NODE index ${patch.index} out of bounds (length ${curChildren.length})`,
            opIndex: i,
          };
        }
        const checked = validateCandidateNode(patch.node, i);
        if (!checked.ok) return checked;
        if (curChildren.some((c, idx) => idx !== patch.index && c.id === checked.value.id)) {
          return {
            ok: false,
            code: 'DUPLICATE_NODE_ID',
            reason: `REPLACE_NODE introduces duplicate sibling id "${checked.value.id}" under "${patch.parentId}"`,
            opIndex: i,
          };
        }
        const parent = ensureClonedPath(path);
        const children = ensureMutableChildren(parent);
        const old = children[patch.index];
        children[patch.index] = checked.value;
        collectSubtreeIds(old, removedNodeIds);
        collectSubtreeIds(checked.value, insertedNodeIds);
        break;
      }

      case 'INSERT_CHILD': {
        if (!root) {
          return {
            ok: false,
            code: 'MISSING_BASE_SNAPSHOT',
            reason: 'No base tree for INSERT_CHILD',
            opIndex: i,
          };
        }
        const path = findNodePath(root, patch.parentId);
        if (!path) {
          return {
            ok: false,
            code: 'MISSING_PARENT_NODE',
            reason: `INSERT_CHILD parent "${patch.parentId}" not found`,
            opIndex: i,
          };
        }
        const curChildren = path[path.length - 1].children ?? [];
        if (!Number.isInteger(patch.index) || patch.index < 0 || patch.index > curChildren.length) {
          return {
            ok: false,
            code: 'INVALID_CHILD_INDEX',
            reason: `INSERT_CHILD index ${patch.index} out of bounds (length ${curChildren.length})`,
            opIndex: i,
          };
        }
        const checked = validateCandidateNode(patch.node, i);
        if (!checked.ok) return checked;
        if (curChildren.some((c) => c.id === checked.value.id)) {
          return {
            ok: false,
            code: 'DUPLICATE_NODE_ID',
            reason: `INSERT_CHILD duplicate sibling id "${checked.value.id}" under "${patch.parentId}"`,
            opIndex: i,
          };
        }
        const parent = ensureClonedPath(path);
        const children = ensureMutableChildren(parent);
        children.splice(patch.index, 0, checked.value);
        collectSubtreeIds(checked.value, insertedNodeIds);
        break;
      }

      case 'REORDER_CHILDREN': {
        if (!root) {
          return {
            ok: false,
            code: 'MISSING_BASE_SNAPSHOT',
            reason: 'No base tree for REORDER_CHILDREN',
            opIndex: i,
          };
        }
        if (!Array.isArray(patch.order)) {
          return {
            ok: false,
            code: 'INVALID_REORDER_PERMUTATION',
            reason: 'REORDER_CHILDREN order must be an array',
            opIndex: i,
          };
        }
        const path = findNodePath(root, patch.parentId);
        if (!path) {
          return {
            ok: false,
            code: 'MISSING_PARENT_NODE',
            reason: `REORDER_CHILDREN parent "${patch.parentId}" not found`,
            opIndex: i,
          };
        }
        const curChildren = path[path.length - 1].children ?? [];
        if (patch.order.length !== curChildren.length) {
          return {
            ok: false,
            code: 'INVALID_REORDER_PERMUTATION',
            reason: `REORDER_CHILDREN length ${patch.order.length} != current children ${curChildren.length}`,
            opIndex: i,
          };
        }
        const byId = new Map<string, VNode>();
        for (const c of curChildren) byId.set(c.id, c);
        if (hasDuplicateIdsInList(curChildren)) {
          return {
            ok: false,
            code: 'DUPLICATE_NODE_ID',
            reason: `REORDER_CHILDREN cannot reorder duplicate sibling ids under "${patch.parentId}"`,
            opIndex: i,
          };
        }
        const seenOrder = new Set<string>();
        const reordered: VNode[] = [];
        for (const id of patch.order) {
          if (typeof id !== 'string' || seenOrder.has(id) || !byId.has(id)) {
            return {
              ok: false,
              code: 'INVALID_REORDER_PERMUTATION',
              reason: `REORDER_CHILDREN order is not an exact permutation under "${patch.parentId}"`,
              opIndex: i,
            };
          }
          seenOrder.add(id);
          reordered.push(byId.get(id)!);
        }
        const parent = ensureClonedPath(path);
        clonedChildren.add(reordered);
        parent.children = reordered;
        reorderedParentIds.push(patch.parentId);
        break;
      }

      default: {
        return {
          ok: false,
          code: 'INVALID_PATCH_OP',
          reason: `Unsupported patch op "${String((patch as { op?: unknown }).op)}" at index ${i}`,
          opIndex: i,
        };
      }
    }
  }

  if (!root) {
    return {
      ok: false,
      code: 'MISSING_BASE_SNAPSHOT',
      reason: 'Resulting tree is null',
      opIndex: -1,
    };
  }

  if (shouldValidate) {
    const finalCheck = validateRenderTree(root);
    if (!finalCheck.ok) {
      return {
        ok: false,
        code: 'TREE_VALIDATION_FAILED',
        reason: `Post-patch tree failed validation: ${finalCheck.reason}`,
        opIndex: -1,
      };
    }
  }

  return {
    ok: true,
    tree: root,
    appliedOps: patches.length,
    replacedRoot,
    changedNodeIds,
    insertedNodeIds,
    removedNodeIds,
    reorderedParentIds,
  };
}

/** Builds a compact wire `RenderPatchEnvelope` from a validated `RenderInstruction`. */
export function buildPatchEnvelope(
  instruction: RenderInstruction,
  options?: { forceSnapshot?: boolean },
): RenderPatchEnvelope {
  const treeHash = instruction.treeHash ?? computeTreeHash(instruction.tree);
  const baseRenderSequence = instruction.baseRenderSequence ?? 0;
  const forceSnapshot =
    options?.forceSnapshot === true ||
    baseRenderSequence === 0 ||
    instruction.patchMode === 'snapshot';
  const kind = forceSnapshot ? 'snapshot' : 'patch';

  const envelope: RenderPatchEnvelope = {
    protocolVersion: instruction.protocolVersion ?? PROTOCOL_VERSION_TAG,
    identity: instruction.identity,
    kind,
    programVersion: instruction.programVersion,
    baseRenderSequence: kind === 'snapshot' ? 0 : baseRenderSequence,
    renderSequence: instruction.renderSequence,
    baseTreeHash: kind === 'snapshot' ? null : (instruction.baseTreeHash ?? null),
    treeHash,
    ...(instruction.idempotentReplay ? { idempotentReplay: true } : {}),
    ...(instruction.skippedVersions && instruction.skippedVersions.length > 0
      ? { skippedVersions: instruction.skippedVersions }
      : {}),
    ...(kind === 'snapshot' ? { tree: instruction.tree } : {}),
    patches:
      kind === 'snapshot' ? [{ op: 'REPLACE_ROOT', node: instruction.tree }] : instruction.patches,
    activeEventIds: instruction.activeEventIds,
    reconcileStats: instruction.reconcileStats,
    executionMs: instruction.executionMs,
    ...(instruction.executionStats ? { executionStats: instruction.executionStats } : {}),
    stateKeys: instruction.stateKeys,
    warnings: instruction.warnings,
  };
  return envelope;
}

/**
 * Host-side incremental reconciliation state machine enforcing:
 * - Strict 5-field `StateIdentity` isolation
 * - Monotonic `renderSequence`
 * - Idempotent duplicate replay
 * - Missing-patch & baseline-hash mismatch detection (signaling `requiresSnapshot: true`)
 * - Atomic patch commit with full rollback to last valid tree on failure
 * - Immediate dead-event revocation when nodes are removed
 */
export class HostReconciler {
  private identity: StateIdentity;
  private programVersion = 0;
  private renderSequence = 0;
  private tree: VNode | null = null;
  private treeHash: string | null = null;
  private activeEventIds = new Set<string>();
  private revokedEventIds = new Set<string>();
  private static readonly MAX_REVOKED_HISTORY = 512;

  constructor(identity: StateIdentity) {
    this.identity = Object.freeze({ ...identity });
  }

  get currentTree(): VNode | null {
    return this.tree;
  }

  get currentTreeHash(): string | null {
    return this.treeHash;
  }

  get currentSequence(): number {
    return this.renderSequence;
  }

  get currentProgramVersion(): number {
    return this.programVersion;
  }

  get liveEventIds(): string[] {
    return Array.from(this.activeEventIds);
  }

  isEventLive(eventId: string): boolean {
    if (!eventId || this.revokedEventIds.has(eventId)) return false;
    return this.activeEventIds.has(eventId);
  }

  reset(nextIdentity?: StateIdentity): void {
    if (nextIdentity) this.identity = Object.freeze({ ...nextIdentity });
    this.programVersion = 0;
    this.renderSequence = 0;
    this.tree = null;
    this.treeHash = null;
    this.activeEventIds.clear();
    this.revokedEventIds.clear();
  }

  private rememberRevokedEvents(nextActive: ReadonlySet<string>): void {
    for (const oldEvt of this.activeEventIds) {
      if (!nextActive.has(oldEvt)) {
        this.revokedEventIds.add(oldEvt);
      }
    }
    if (this.revokedEventIds.size > HostReconciler.MAX_REVOKED_HISTORY) {
      const dropCount = this.revokedEventIds.size - HostReconciler.MAX_REVOKED_HISTORY;
      let dropped = 0;
      for (const id of this.revokedEventIds) {
        this.revokedEventIds.delete(id);
        if (++dropped >= dropCount) break;
      }
    }
  }

  applyEnvelope(envelope: RenderPatchEnvelope): HostReconcileResult {
    const t0 = nowMs();
    if (!envelope || typeof envelope !== 'object') {
      return {
        ok: false,
        code: 'INVALID_ENVELOPE',
        reason: 'RenderPatchEnvelope must be an object',
        requiresSnapshot: false,
        preservedLastValid: this.tree !== null,
      };
    }

    const compat = checkProtocolCompatibility(envelope.protocolVersion, CURRENT_PROTOCOL_VERSION);
    if (!compat.compatible) {
      return {
        ok: false,
        code:
          compat.level === 'invalid' ? 'INVALID_PROTOCOL_VERSION' : 'INCOMPATIBLE_PROTOCOL_VERSION',
        reason: compat.reason,
        requiresSnapshot: false,
        preservedLastValid: this.tree !== null,
      };
    }

    const idRes = validateStateIdentity(envelope.identity);
    if (!idRes.ok) {
      return {
        ok: false,
        code: 'INVALID_STATE_IDENTITY',
        reason: idRes.reason,
        requiresSnapshot: false,
        preservedLastValid: this.tree !== null,
      };
    }
    if (!isSameStateIdentity(idRes.value, this.identity)) {
      return {
        ok: false,
        code: 'MESSAGE_ISOLATION_VIOLATION',
        reason: 'Rejected RenderPatchEnvelope belonging to a different StateIdentity.',
        requiresSnapshot: false,
        preservedLastValid: this.tree !== null,
      };
    }

    if (
      !Number.isInteger(envelope.renderSequence) ||
      envelope.renderSequence < 1 ||
      !Number.isInteger(envelope.programVersion) ||
      envelope.programVersion < 1 ||
      typeof envelope.treeHash !== 'string' ||
      envelope.treeHash.length === 0
    ) {
      return {
        ok: false,
        code: 'INVALID_ENVELOPE',
        reason: 'Envelope missing valid renderSequence, programVersion, or treeHash.',
        requiresSnapshot: false,
        preservedLastValid: this.tree !== null,
      };
    }

    // Strict renderSequence monotonicity + idempotent duplicate handling
    if (this.renderSequence > 0) {
      if (envelope.renderSequence === this.renderSequence) {
        if (envelope.treeHash === this.treeHash && this.tree) {
          return {
            ok: true,
            status: 'idempotent_noop',
            tree: this.tree,
            treeHash: this.treeHash,
            renderSequence: this.renderSequence,
            programVersion: this.programVersion,
            activeEventIds: Array.from(this.activeEventIds),
            removedNodeIds: [],
            changedNodeIds: [],
            insertedNodeIds: [],
            reorderedParentIds: [],
            appliedOps: 0,
            patchApplyMs: Number((nowMs() - t0).toFixed(3)),
          };
        }
        return {
          ok: false,
          code: 'SEQUENCE_CONTENT_CONFLICT',
          reason: `renderSequence ${envelope.renderSequence} conflicts with active treeHash.`,
          requiresSnapshot: true,
          preservedLastValid: this.tree !== null,
        };
      }
      if (envelope.renderSequence < this.renderSequence) {
        return {
          ok: false,
          code: 'SEQUENCE_REGRESSION',
          reason: `Rejected stale renderSequence ${envelope.renderSequence} < active ${this.renderSequence}.`,
          requiresSnapshot: false,
          preservedLastValid: this.tree !== null,
        };
      }
    }

    if (envelope.kind === 'snapshot') {
      if (!envelope.tree) {
        return {
          ok: false,
          code: 'INVALID_ENVELOPE',
          reason: 'Snapshot envelope missing tree payload.',
          requiresSnapshot: true,
          preservedLastValid: this.tree !== null,
        };
      }
      const treeRes = validateRenderTree(envelope.tree);
      if (!treeRes.ok) {
        return {
          ok: false,
          code: 'TREE_VALIDATION_FAILED',
          reason: treeRes.reason,
          requiresSnapshot: false,
          preservedLastValid: this.tree !== null,
        };
      }
      const computedHash = computeTreeHash(treeRes.value);
      if (computedHash !== envelope.treeHash) {
        return {
          ok: false,
          code: 'POST_HASH_MISMATCH',
          reason: `Snapshot treeHash mismatch: expected ${envelope.treeHash}, got ${computedHash}.`,
          requiresSnapshot: true,
          preservedLastValid: this.tree !== null,
        };
      }

      const nextActive = new Set<string>(
        Array.isArray(envelope.activeEventIds) ? envelope.activeEventIds : [],
      );
      this.rememberRevokedEvents(nextActive);
      // Newly restored snapshot events are authoritative again (e.g. Worker crash recovery baseline)
      for (const evt of nextActive) this.revokedEventIds.delete(evt);
      this.tree = treeRes.value;
      this.treeHash = computedHash;
      this.renderSequence = envelope.renderSequence;
      this.programVersion = envelope.programVersion;
      this.activeEventIds = nextActive;

      return {
        ok: true,
        status: 'snapshot_applied',
        tree: treeRes.value,
        treeHash: computedHash,
        renderSequence: envelope.renderSequence,
        programVersion: envelope.programVersion,
        activeEventIds: Array.from(nextActive),
        removedNodeIds: [],
        changedNodeIds: [],
        insertedNodeIds: [],
        reorderedParentIds: [],
        appliedOps: 1,
        patchApplyMs: Number((nowMs() - t0).toFixed(3)),
      };
    }

    if (envelope.kind !== 'patch') {
      return {
        ok: false,
        code: 'INVALID_ENVELOPE',
        reason: `Unknown envelope kind "${String((envelope as { kind?: unknown }).kind)}".`,
        requiresSnapshot: true,
        preservedLastValid: this.tree !== null,
      };
    }

    // Incremental patch strict baseline checks
    if (!this.tree || !this.treeHash) {
      return {
        ok: false,
        code: 'MISSING_BASE_SNAPSHOT',
        reason: `Received patch for renderSequence ${envelope.renderSequence} before baseline snapshot.`,
        requiresSnapshot: true,
        preservedLastValid: false,
      };
    }
    if (envelope.baseRenderSequence !== this.renderSequence) {
      return {
        ok: false,
        code: 'BASE_SEQUENCE_MISMATCH',
        reason: `Patch gap detected: expected baseRenderSequence ${this.renderSequence}, got ${envelope.baseRenderSequence}.`,
        requiresSnapshot: true,
        preservedLastValid: true,
      };
    }
    if (envelope.baseTreeHash !== this.treeHash) {
      return {
        ok: false,
        code: 'BASE_TREE_HASH_MISMATCH',
        reason: `Baseline treeHash mismatch: active ${this.treeHash}, patch expects ${String(envelope.baseTreeHash)}.`,
        requiresSnapshot: true,
        preservedLastValid: true,
      };
    }

    const applied = applyPatches(this.tree, envelope.patches, { validateTree: true });
    if (!applied.ok) {
      return {
        ok: false,
        code: applied.code,
        reason: applied.reason,
        requiresSnapshot: true,
        preservedLastValid: true,
      };
    }

    const postHash = computeTreeHash(applied.tree);
    if (postHash !== envelope.treeHash) {
      return {
        ok: false,
        code: 'POST_HASH_MISMATCH',
        reason: `Post-patch treeHash mismatch: expected ${envelope.treeHash}, got ${postHash}.`,
        requiresSnapshot: true,
        preservedLastValid: true,
      };
    }

    const nextActive = new Set<string>(
      Array.isArray(envelope.activeEventIds) ? envelope.activeEventIds : [],
    );
    this.rememberRevokedEvents(nextActive);
    for (const evt of nextActive) this.revokedEventIds.delete(evt);

    this.tree = applied.tree;
    this.treeHash = postHash;
    this.renderSequence = envelope.renderSequence;
    this.programVersion = envelope.programVersion;
    this.activeEventIds = nextActive;

    return {
      ok: true,
      status: 'patch_applied',
      tree: applied.tree,
      treeHash: postHash,
      renderSequence: envelope.renderSequence,
      programVersion: envelope.programVersion,
      activeEventIds: Array.from(nextActive),
      removedNodeIds: applied.removedNodeIds,
      changedNodeIds: applied.changedNodeIds,
      insertedNodeIds: applied.insertedNodeIds,
      reorderedParentIds: applied.reorderedParentIds,
      appliedOps: applied.appliedOps,
      patchApplyMs: Number((nowMs() - t0).toFixed(3)),
    };
  }

  /** Backward-compatible adapter for legacy full `RenderInstruction` callers. */
  applyInstruction(instruction: RenderInstruction): HostReconcileResult {
    const canTryPatch =
      this.tree !== null &&
      instruction.baseRenderSequence === this.renderSequence &&
      instruction.baseTreeHash === this.treeHash &&
      instruction.patchMode === 'patch';
    return this.applyEnvelope(buildPatchEnvelope(instruction, { forceSnapshot: !canTryPatch }));
  }
}
