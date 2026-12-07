import type { ShallowRef } from 'vue';
import {
  MAX_DEPTH,
  MAX_NODES,
  MAX_PROPS,
  MAX_STRING_LEN,
  isAllowedComponent,
  isForbiddenKey,
  isValidNodeId,
  sanitizeProps,
  sanitizeValue,
} from './security';
import type {
  ApplyPatchResult,
  GenUiSecurityLimits,
  GenUiStoreStats,
  GenUiSurfaceStore,
  GenUiTelemetry,
  LegacyGuideMessage,
  LegacyGuideProposal,
  UiNode,
  UiPatchEnvelope,
  UiPatchOp,
  UiSurfaceSnapshot,
} from './types';

interface TickEntry {
  ref: ShallowRef<number>;
  count: number;
}

const EMPTY_CHILDREN: readonly string[] = Object.freeze([]);

function createTickRef(initial: number): ShallowRef<number> {
  const runtimeVue = (
    globalThis as {
      Vue?: { shallowRef?: <T>(v: T) => ShallowRef<T>; ref?: <T>(v: T) => ShallowRef<T> };
    }
  ).Vue;
  if (typeof runtimeVue?.shallowRef === 'function') {
    return runtimeVue.shallowRef(initial);
  }
  if (typeof runtimeVue?.ref === 'function') {
    return runtimeVue.ref(initial);
  }
  return { value: initial } as ShallowRef<number>;
}

function nowUs(): number {
  return typeof performance !== 'undefined' ? performance.now() * 1000 : Date.now() * 1000;
}

export function createGenUiSurfaceStore(options?: {
  surfaceId?: string;
  limits?: GenUiSecurityLimits;
}): GenUiSurfaceStore {
  const limits: Required<GenUiSecurityLimits> = {
    maxNodes: options?.limits?.maxNodes ?? MAX_NODES,
    maxDepth: options?.limits?.maxDepth ?? MAX_DEPTH,
    maxProps: options?.limits?.maxProps ?? MAX_PROPS,
    maxStringLen: options?.limits?.maxStringLen ?? MAX_STRING_LEN,
  };

  let surfaceId = options?.surfaceId ?? 'default';
  let rootId: string | null = null;
  let revision = 0;
  let lastSeq = 0;

  const nodes = new Map<string, UiNode>();
  const childrenMap = new Map<string, string[]>();
  const parentOf = new Map<string, string>();
  const data = new Map<string, unknown>();

  const nodeTicks = new Map<string, TickEntry>();
  const dataTicks = new Map<string, TickEntry>();
  let rootTick: TickEntry | null = null;

  const telemetry: GenUiTelemetry = {
    envelopesApplied: 0,
    envelopesDropped: 0,
    opsApplied: 0,
    opsDropped: 0,
    resets: 0,
    securityDrops: 0,
    danglingRefsSkipped: 0,
    lastPatchDurationUs: 0,
  };

  function bumpRoot(): void {
    if (rootTick) rootTick.ref.value += 1;
  }

  function bumpNode(id: string): void {
    const entry = nodeTicks.get(id);
    if (entry) entry.ref.value += 1;
  }

  function bumpData(key: string): void {
    const entry = dataTicks.get(key);
    if (entry) entry.ref.value += 1;
  }

  function bumpAllMounted(): void {
    bumpRoot();
    for (const entry of nodeTicks.values()) entry.ref.value += 1;
    for (const entry of dataTicks.values()) entry.ref.value += 1;
  }

  function clearGraph(): void {
    nodes.clear();
    childrenMap.clear();
    parentOf.clear();
    data.clear();
    rootId = null;
    bumpAllMounted();
  }

  function resetSession(): void {
    revision = 0;
    lastSeq = 0;
    clearGraph();
  }

  function measureSubtreeHeight(
    id: string,
    memo: Map<string, number>,
    visiting: Set<string>,
  ): number {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return limits.maxDepth + 1;
    visiting.add(id);
    let height = 1;
    const kids = childrenMap.get(id);
    if (kids && kids.length > 0) {
      for (let i = 0; i < kids.length; i += 1) {
        const sub = 1 + measureSubtreeHeight(kids[i], memo, visiting);
        if (sub > height) height = sub;
        if (height > limits.maxDepth) break;
      }
    }
    visiting.delete(id);
    memo.set(id, height);
    return height;
  }

  function sanitizeValidatedChildren(parentId: string, rawChildren: unknown): string[] {
    const nextChildren: string[] = [];
    if (!Array.isArray(rawChildren)) return nextChildren;
    const seen = new Set<string>();
    const parentDepth = computeDepth(parentId);
    const heightMemo = new Map<string, number>();
    for (const cid of rawChildren) {
      if (
        typeof cid !== 'string' ||
        !isValidNodeId(cid) ||
        seen.has(cid) ||
        createsCycle(parentId, cid)
      ) {
        telemetry.securityDrops += 1;
        continue;
      }
      // 严格单父树不变量：拒绝已被其他父节点持有的节点，彻底杜绝菱形 DAG 指数级 DOM 爆炸。
      const existingParent = parentOf.get(cid);
      if (existingParent !== undefined && existingParent !== parentId) {
        telemetry.securityDrops += 1;
        continue;
      }
      const childHeight = measureSubtreeHeight(cid, heightMemo, new Set<string>());
      if (parentDepth + childHeight > limits.maxDepth) {
        telemetry.securityDrops += 1;
        continue;
      }
      seen.add(cid);
      nextChildren.push(cid);
    }
    return nextChildren;
  }

  function computeDepth(id: string): number {
    let depth = 0;
    let cursor = parentOf.get(id);
    const seen = new Set<string>([id]);
    while (cursor !== undefined) {
      if (seen.has(cursor)) return limits.maxDepth + 1;
      seen.add(cursor);
      depth += 1;
      if (depth > limits.maxDepth) return depth;
      cursor = parentOf.get(cursor);
    }
    return depth;
  }

  function createsCycle(parentId: string, childId: string): boolean {
    if (parentId === childId) return true;
    let cursor: string | undefined = parentId;
    let steps = 0;
    while (cursor !== undefined && steps <= limits.maxDepth + 2) {
      if (cursor === childId) return true;
      cursor = parentOf.get(cursor);
      steps += 1;
    }
    return false;
  }

  function applyOp(op: UiPatchOp): boolean {
    if (!op || typeof op !== 'object') {
      telemetry.opsDropped += 1;
      return false;
    }
    switch (op.op) {
      case 'set_root': {
        if (!isValidNodeId(op.rootId)) {
          telemetry.securityDrops += 1;
          telemetry.opsDropped += 1;
          return false;
        }
        rootId = op.rootId;
        bumpRoot();
        return true;
      }
      case 'upsert_node': {
        if (!isValidNodeId(op.id) || !isAllowedComponent(op.type)) {
          telemetry.securityDrops += 1;
          telemetry.opsDropped += 1;
          return false;
        }
        const existing = nodes.get(op.id);
        if (!existing && nodes.size >= limits.maxNodes) {
          telemetry.securityDrops += 1;
          telemetry.opsDropped += 1;
          return false;
        }
        if (computeDepth(op.id) > limits.maxDepth) {
          telemetry.securityDrops += 1;
          telemetry.opsDropped += 1;
          return false;
        }
        const { props, dropped } = sanitizeProps(op.props, limits);
        telemetry.securityDrops += dropped;

        const nextChildren = sanitizeValidatedChildren(op.id, op.children);

        const prevChildren = childrenMap.get(op.id);
        if (prevChildren) {
          for (const oldChild of prevChildren) {
            if (parentOf.get(oldChild) === op.id) parentOf.delete(oldChild);
          }
        }
        for (const cid of nextChildren) {
          parentOf.set(cid, op.id);
        }

        const node: UiNode = { id: op.id, type: op.type, props, children: nextChildren };
        nodes.set(op.id, node);
        childrenMap.set(op.id, nextChildren);
        if (op.id === 'root' && rootId === null) {
          rootId = 'root';
          bumpRoot();
        }
        bumpNode(op.id);
        return true;
      }
      case 'patch_props': {
        if (!isValidNodeId(op.id)) {
          telemetry.securityDrops += 1;
          telemetry.opsDropped += 1;
          return false;
        }
        const existing = nodes.get(op.id);
        if (!existing) {
          telemetry.danglingRefsSkipped += 1;
          telemetry.opsDropped += 1;
          return false;
        }
        const { props: patch, dropped } = sanitizeProps(op.props, limits);
        telemetry.securityDrops += dropped;
        const rawPatchChildren =
          op.props &&
          typeof op.props === 'object' &&
          Array.isArray((op.props as Record<string, unknown>).children)
            ? (op.props as Record<string, unknown>).children
            : null;
        if (rawPatchChildren !== null) {
          delete patch.children;
          const nextChildren = sanitizeValidatedChildren(op.id, rawPatchChildren);
          const prevChildren = childrenMap.get(op.id);
          if (prevChildren) {
            for (const oldChild of prevChildren) {
              if (parentOf.get(oldChild) === op.id) parentOf.delete(oldChild);
            }
          }
          for (const cid of nextChildren) {
            parentOf.set(cid, op.id);
          }
          existing.children = nextChildren;
          childrenMap.set(op.id, nextChildren);
        }
        const merged = { ...existing.props };
        let count = Object.keys(merged).length;
        for (const key of Object.keys(patch)) {
          if (!(key in merged)) {
            if (count >= limits.maxProps) {
              telemetry.securityDrops += 1;
              continue;
            }
            count += 1;
          }
          merged[key] = patch[key];
        }
        existing.props = merged;
        bumpNode(op.id);
        return true;
      }
      case 'remove_node': {
        if (!isValidNodeId(op.id)) {
          telemetry.securityDrops += 1;
          telemetry.opsDropped += 1;
          return false;
        }
        if (!nodes.has(op.id)) {
          telemetry.danglingRefsSkipped += 1;
          telemetry.opsDropped += 1;
          return false;
        }
        const oldChildren = childrenMap.get(op.id);
        if (oldChildren) {
          for (const cid of oldChildren) {
            if (parentOf.get(cid) === op.id) parentOf.delete(cid);
          }
        }
        const parentId = parentOf.get(op.id);
        if (parentId !== undefined) {
          const siblings = childrenMap.get(parentId);
          if (siblings) {
            const filtered = siblings.filter((cid) => cid !== op.id);
            childrenMap.set(parentId, filtered);
            const parentNode = nodes.get(parentId);
            if (parentNode) parentNode.children = filtered;
            bumpNode(parentId);
          }
          parentOf.delete(op.id);
        }
        nodes.delete(op.id);
        childrenMap.delete(op.id);
        if (rootId === op.id) {
          rootId = null;
          bumpRoot();
        }
        bumpNode(op.id);
        return true;
      }
      case 'upsert_data': {
        if (typeof op.path !== 'string' || op.path.length === 0 || isForbiddenKey(op.path)) {
          telemetry.securityDrops += 1;
          telemetry.opsDropped += 1;
          return false;
        }
        if (!data.has(op.path) && data.size >= limits.maxNodes) {
          telemetry.securityDrops += 1;
          telemetry.opsDropped += 1;
          return false;
        }
        const { value, dropped } = sanitizeValue(op.value, limits.maxStringLen, 0);
        telemetry.securityDrops += dropped;
        data.set(op.path, value);
        bumpData(op.path);
        return true;
      }
      default:
        telemetry.opsDropped += 1;
        return false;
    }
  }

  function applyPatch(envelope: UiPatchEnvelope): ApplyPatchResult {
    const t0 = nowUs();
    if (!envelope || typeof envelope.revision !== 'number' || !Number.isFinite(envelope.revision)) {
      telemetry.envelopesDropped += 1;
      return { applied: false, opsApplied: 0, reason: 'invalid_revision' };
    }
    if (envelope.surfaceId && typeof envelope.surfaceId === 'string') {
      surfaceId = envelope.surfaceId;
    }
    if (envelope.revision < revision) {
      telemetry.envelopesDropped += 1;
      return { applied: false, opsApplied: 0, reason: 'stale_revision' };
    }

    const isReset = Boolean(envelope.reset || envelope.clearPreview);
    if (isReset) {
      if (
        envelope.revision === revision &&
        typeof envelope.seq === 'number' &&
        envelope.seq <= lastSeq
      ) {
        telemetry.envelopesDropped += 1;
        return { applied: false, opsApplied: 0, reason: 'duplicate_seq' };
      }
      clearGraph();
      revision = envelope.revision;
      lastSeq = typeof envelope.seq === 'number' ? envelope.seq : 0;
      telemetry.resets += 1;
    } else if (envelope.revision > revision) {
      if (envelope.baseRevision !== undefined && envelope.baseRevision !== revision) {
        telemetry.envelopesDropped += 1;
        return { applied: false, opsApplied: 0, reason: 'base_revision_mismatch' };
      }
      revision = envelope.revision;
      lastSeq = typeof envelope.seq === 'number' ? envelope.seq : 0;
    } else if (typeof envelope.seq === 'number') {
      if (envelope.seq <= lastSeq) {
        telemetry.envelopesDropped += 1;
        return { applied: false, opsApplied: 0, reason: 'duplicate_seq' };
      }
      lastSeq = envelope.seq;
    }

    let opsApplied = 0;
    const ops = envelope.ops ?? [];
    const maxOps = Math.max(limits.maxNodes * 2, 2000);
    const opLimit = Math.min(ops.length, maxOps);
    if (ops.length > opLimit) {
      telemetry.securityDrops += ops.length - opLimit;
    }
    for (let i = 0; i < opLimit; i += 1) {
      if (applyOp(ops[i])) {
        opsApplied += 1;
        telemetry.opsApplied += 1;
      }
    }
    telemetry.envelopesApplied += 1;
    telemetry.lastPatchDurationUs = Math.max(0, nowUs() - t0);
    return { applied: true, opsApplied };
  }

  function exportSnapshot(): UiSurfaceSnapshot {
    const exportedNodes: UiNode[] = [];
    for (const node of nodes.values()) {
      exportedNodes.push({
        id: node.id,
        type: node.type,
        props: { ...node.props },
        children: [...node.children],
      });
    }
    const exportedData: Record<string, unknown> = {};
    for (const [key, value] of data.entries()) {
      exportedData[key] = value;
    }
    return {
      schemaVersion: 2,
      surfaceId,
      revision,
      lastSeq,
      rootId,
      nodes: exportedNodes,
      data: exportedData,
    };
  }

  function hydrateSnapshot(snapshot: UiSurfaceSnapshot): boolean {
    if (!snapshot || typeof snapshot.revision !== 'number') return false;
    clearGraph();
    surfaceId = snapshot.surfaceId || surfaceId;
    revision = snapshot.revision;
    lastSeq = snapshot.lastSeq ?? 0;
    const ops: UiPatchOp[] = [];
    for (const [key, value] of Object.entries(snapshot.data ?? {})) {
      ops.push({ op: 'upsert_data', path: key, value });
    }
    for (const node of snapshot.nodes ?? []) {
      ops.push({
        op: 'upsert_node',
        id: node.id,
        type: node.type,
        props: node.props,
        children: node.children,
      });
    }
    if (snapshot.rootId) {
      ops.push({ op: 'set_root', rootId: snapshot.rootId });
    }
    for (const op of ops) applyOp(op);
    return true;
  }

  function subscribeRoot(): ShallowRef<number> {
    if (!rootTick) rootTick = { ref: createTickRef(0), count: 0 };
    rootTick.count += 1;
    return rootTick.ref;
  }

  function unsubscribeRoot(): void {
    if (!rootTick) return;
    rootTick.count -= 1;
    if (rootTick.count <= 0) rootTick = null;
  }

  function subscribeMap(map: Map<string, TickEntry>, key: string): ShallowRef<number> {
    let entry = map.get(key);
    if (!entry) {
      entry = { ref: createTickRef(0), count: 0 };
      map.set(key, entry);
    }
    entry.count += 1;
    return entry.ref;
  }

  function unsubscribeMap(map: Map<string, TickEntry>, key: string): void {
    const entry = map.get(key);
    if (!entry) return;
    entry.count -= 1;
    if (entry.count <= 0) map.delete(key);
  }

  return {
    applyPatch,
    clear: clearGraph,
    resetSession,
    exportSnapshot,
    hydrateSnapshot,
    getRootId: () => rootId,
    getNode: (id: string) => nodes.get(id),
    getChildren: (id: string) => childrenMap.get(id) ?? EMPTY_CHILDREN,
    getData: (key: string) => data.get(key),
    getStats: (): GenUiStoreStats => ({
      surfaceId,
      revision,
      lastSeq,
      rootId,
      nodeCount: nodes.size,
      dataCount: data.size,
      mountedTickCount: nodeTicks.size,
      mountedDataTickCount: dataTicks.size,
      telemetry: { ...telemetry },
    }),
    subscribeRoot,
    unsubscribeRoot,
    subscribeNode: (id: string) => subscribeMap(nodeTicks, id),
    unsubscribeNode: (id: string) => unsubscribeMap(nodeTicks, id),
    subscribeData: (key: string) => subscribeMap(dataTicks, key),
    unsubscribeData: (key: string) => unsubscribeMap(dataTicks, key),
  };
}

export function synthesizeLegacySurface(
  message: LegacyGuideMessage | null | undefined,
  proposal: LegacyGuideProposal | null | undefined,
  revision = 1,
): UiPatchEnvelope {
  const ops: UiPatchOp[] = [];
  const rootChildren: string[] = [];

  if (message?.content) {
    ops.push({
      op: 'upsert_node',
      id: 'legacy_md',
      type: 'Markdown',
      props: { content: message.content },
      children: [],
    });
    rootChildren.push('legacy_md');
  }

  const items = proposal?.items ?? [];
  if (items.length > 0) {
    const cardIds: string[] = [];
    items.forEach((item, idx) => {
      const dataKey = `sku:${item.skuId}`;
      const cardId = `legacy_sku_${idx}`;
      ops.push({ op: 'upsert_data', path: dataKey, value: item });
      ops.push({
        op: 'upsert_node',
        id: cardId,
        type: 'ProductCard',
        props: { skuRef: dataKey, reason: item.reason ?? '' },
        children: [],
      });
      cardIds.push(cardId);
    });
    ops.push({
      op: 'upsert_node',
      id: 'legacy_products',
      type: 'ProductList',
      props: { title: '推荐商品组合' },
      children: cardIds,
    });
    rootChildren.push('legacy_products');
  }

  const citations = message?.citations ?? [];
  if (citations.length > 0) {
    const citKey = 'citation:legacy';
    ops.push({ op: 'upsert_data', path: citKey, value: citations });
    ops.push({
      op: 'upsert_node',
      id: 'legacy_citations',
      type: 'EvidenceCitation',
      props: { citationRef: citKey },
      children: [],
    });
    rootChildren.push('legacy_citations');
  }

  if (proposal && items.length > 0) {
    ops.push({
      op: 'upsert_data',
      path: 'proposal:active',
      value: {
        proposalId: proposal.proposalId ?? '',
        status: proposal.status ?? 'PREVIEW',
        commitReady: Boolean(proposal.commitReady && proposal.status === 'PENDING'),
        totalPriceCent: proposal.totalPriceCent ?? 0,
      },
    });
    ops.push({
      op: 'upsert_node',
      id: 'legacy_confirm',
      type: 'ProposalConfirmation',
      props: { proposalRef: 'proposal:active' },
      children: [],
    });
    rootChildren.push('legacy_confirm');
  }

  ops.push({
    op: 'upsert_node',
    id: 'root',
    type: 'Column',
    props: { gap: 'md' },
    children: rootChildren,
  });
  ops.push({ op: 'set_root', rootId: 'root' });

  return {
    surfaceId: 'legacy-synthesized',
    revision,
    seq: 1,
    reset: true,
    ops,
  };
}
