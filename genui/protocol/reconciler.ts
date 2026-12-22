import type { PatchOp, ReconcileStats, VNode } from './messages.ts';

function shallowEqualRecord(
  a: Record<string, unknown> | undefined,
  b: Record<string, unknown> | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    const va = a[k];
    const vb = b[k];
    if (va === vb) continue;
    if (typeof va === 'object' && typeof vb === 'object' && va !== null && vb !== null) {
      if (JSON.stringify(va) !== JSON.stringify(vb)) return false;
    } else {
      return false;
    }
  }
  return true;
}

function countNodes(node: VNode): number {
  let n = 1;
  if (node.children) {
    for (const c of node.children) n += countNodes(c);
  }
  return n;
}

/**
 * Pure VNode reconciler computing minimal `PatchOp[]` and `ReconcileStats`
 * between consecutive `RenderInstruction` trees.
 */
export function diffTrees(
  prev: VNode | null,
  next: VNode,
): { patches: PatchOp[]; stats: ReconcileStats } {
  const patches: PatchOp[] = [];
  const stats: ReconcileStats = {
    totalNodes: countNodes(next),
    reusedNodes: 0,
    patchedNodes: 0,
    insertedNodes: 0,
    removedNodes: 0,
  };

  if (!prev || prev.id !== next.id || prev.component !== next.component) {
    patches.push({ op: 'REPLACE_ROOT', node: next });
    stats.insertedNodes = stats.totalNodes;
    if (prev) stats.removedNodes = countNodes(prev);
    return { patches, stats };
  }

  function diffNode(oldNode: VNode, newNode: VNode): void {
    const propsChanged = !shallowEqualRecord(oldNode.props, newNode.props);
    const eventsChanged = !shallowEqualRecord(oldNode.events, newNode.events);
    if (propsChanged || eventsChanged) {
      patches.push({
        op: 'UPDATE_PROPS',
        nodeId: newNode.id,
        props: newNode.props,
        events: newNode.events,
      });
      stats.patchedNodes += 1;
    } else {
      stats.reusedNodes += 1;
    }

    const oldChildren = oldNode.children ?? [];
    const newChildren = newNode.children ?? [];
    const oldById = new Map<string, VNode>();
    for (const c of oldChildren) oldById.set(c.id, c);
    const newIds = new Set<string>(newChildren.map((c) => c.id));

    for (const oc of oldChildren) {
      if (!newIds.has(oc.id)) {
        patches.push({ op: 'REMOVE_CHILD', parentId: newNode.id, nodeId: oc.id });
        stats.removedNodes += countNodes(oc);
      }
    }

    let orderChanged = false;
    const survivingOldOrder = oldChildren.filter((c) => newIds.has(c.id)).map((c) => c.id);
    const survivingNewOrder: string[] = [];

    for (let i = 0; i < newChildren.length; i++) {
      const nc = newChildren[i];
      const match = oldById.get(nc.id);
      if (!match) {
        patches.push({ op: 'INSERT_CHILD', parentId: newNode.id, index: i, node: nc });
        stats.insertedNodes += countNodes(nc);
      } else if (match.component !== nc.component) {
        patches.push({ op: 'REPLACE_NODE', parentId: newNode.id, index: i, node: nc });
        stats.insertedNodes += countNodes(nc);
        stats.removedNodes += countNodes(match);
      } else {
        survivingNewOrder.push(nc.id);
        diffNode(match, nc);
      }
    }

    if (survivingOldOrder.length === survivingNewOrder.length) {
      for (let i = 0; i < survivingOldOrder.length; i++) {
        if (survivingOldOrder[i] !== survivingNewOrder[i]) {
          orderChanged = true;
          break;
        }
      }
    }
    if (orderChanged) {
      patches.push({
        op: 'REORDER_CHILDREN',
        parentId: newNode.id,
        order: newChildren.map((c) => c.id),
      });
    }
  }

  diffNode(prev, next);
  return { patches, stats };
}
