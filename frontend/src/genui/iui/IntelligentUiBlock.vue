<script setup lang="ts">
import {
  computed,
  defineAsyncComponent,
  onBeforeUnmount,
  provide,
  ref,
  shallowRef,
  watch,
} from 'vue';
import type { GenUiBlock } from '../../components/genui/types';
import {
  createStateIdentity,
  HostReconciler,
  isolateKeyOf,
  type AuthoritySnapshot,
  type ProgramUpdate,
  type ProposalDraftItem,
  type RenderInstruction,
  type SafePropValue,
  type StateIdentity,
  type VNode,
} from '@iui/protocol/index.ts';
import {
  acquireSharedSandboxClient,
  cancelScheduledIsolateDispose,
  releaseSharedSandboxClient,
  scheduleIsolateDispose,
} from './sharedClient.ts';
import GenUiNodeRenderer from './renderer/GenUiNodeRenderer.vue';
import { IUI_AUTHORITY_KEY } from './renderer/context.ts';
import './intelligent-ui.css';

const OpenUiHost = defineAsyncComponent(() => import('../openui/OpenUiHost.vue'));

const props = withDefaults(
  defineProps<{
    block: GenUiBlock;
    streaming?: boolean;
    activeOwner?: boolean;
    activeProposalId?: string | null;
    displayItems?: any[];
    selectedIds?: string[];
    itemQuantities?: Record<string, number>;
    knownItems?: any[];
    knownCitations?: any[];
    total?: number;
    proposalStatus?: string;
    budgetMaxCent?: number | null;
    expiresAt?: string | null;
    confirming?: boolean;
    rejecting?: boolean;
    thinking?: boolean;
    liveStream?: boolean;
    isMobile?: boolean;
  }>(),
  {
    streaming: false,
    activeOwner: false,
    activeProposalId: null,
    displayItems: () => [],
    selectedIds: () => [],
    itemQuantities: () => ({}),
    knownItems: () => [],
    knownCitations: () => [],
    total: 0,
    proposalStatus: 'PENDING',
    budgetMaxCent: null,
    expiresAt: null,
    confirming: false,
    rejecting: false,
    thinking: false,
    liveStream: false,
    isMobile: false,
  },
);

const emit = defineEmits<{
  toggle: [skuId: string];
  detail: [item: any];
  confirm: [payload?: { selectedSkuIds: string[]; itemQuantities: Record<string, number> }];
  reject: [];
  cart: [];
  'sync-draft': [payload: { selectedSkuIds: string[]; itemQuantities: Record<string, number> }];
  'inspect-sku': [skuId: string, label: string];
}>();

const client = acquireSharedSandboxClient();
const rootTree = shallowRef<VNode | null>(null);
const runtimeError = ref<string | null>(null);
const draftItems = ref<ProposalDraftItem[] | null>(null);
const reportedBudgetCent = ref<number | null>(null);
const overBudgetArmed = ref(false);
const lastLoadedVersion = ref(0);
const lastLoadedHash = ref('');
const lastAuthoritySig = ref('');

let reconciler: HostReconciler | null = null;
let reconcilerKey = '';
let eventSeq = 0;
let syncInFlight = false;
let syncQueued = false;
let isUnmounted = false;
let activeTrackedIdentity: StateIdentity | null = null;

function extractErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    if (typeof rec.message === 'string' && rec.message.trim()) return rec.message.trim();
    if (typeof rec.errorCode === 'string' && rec.errorCode.trim()) return rec.errorCode.trim();
  }
  return fallback;
}

function normalizeSafeId(raw: unknown, fallback: string): string {
  const s = String(raw || '').trim();
  const cleaned = s.replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, 100);
  if (!cleaned || !/^[A-Za-z0-9]/.test(cleaned)) return fallback;
  return cleaned;
}

const resolvedIdentity = computed<StateIdentity>(() => {
  const p = (props.block.props || {}) as Record<string, any>;
  const incoming = p.program?.identity;
  if (incoming && typeof incoming === 'object' && incoming.messageId) {
    return createStateIdentity({
      conversationId: normalizeSafeId(incoming.conversationId, 'guide'),
      messageId: normalizeSafeId(incoming.messageId, normalizeSafeId(props.block.id, 'iui-msg')),
      instanceId: 'iui-1',
    });
  }
  const msgKey = normalizeSafeId(p.messageId || props.block.id, 'iui-msg');
  return createStateIdentity({
    conversationId: normalizeSafeId(p.conversationId, 'guide'),
    messageId: msgKey,
    instanceId: 'iui-1',
  });
});

// Build immutable authoritative catalog snapshot by merging Java hydration + LIVE price/inventory updates
const effectiveAuthority = computed<AuthoritySnapshot & { planTitle?: string }>(() => {
  const bp = (props.block.props || {}) as Record<string, any>;
  const rawAuth = (bp.authority || {}) as Partial<AuthoritySnapshot> & { planTitle?: string };
  const itemsBySku: Record<string, any> = {};
  for (const [k, v] of Object.entries(rawAuth.itemsBySku || {})) {
    if (v && typeof v === 'object') {
      const pc = Number((v as any).priceCent || 0);
      itemsBySku[k] = {
        ...v,
        priceLabel: (v as any).priceLabel || `¥${(pc / 100).toFixed(2)}`,
      };
    }
  }
  const seedAuthItems = Array.isArray(rawAuth.items)
    ? rawAuth.items
    : Array.isArray(bp.lockedDraft?.items)
      ? bp.lockedDraft.items
      : Array.isArray(bp.items)
        ? bp.items
        : [];
  if (Object.keys(itemsBySku).length === 0 && seedAuthItems.length > 0) {
    for (const it of seedAuthItems) {
      if (!it || !it.skuId) continue;
      const skuId = String(it.skuId);
      const priceCent =
        typeof it.priceCent === 'number' && Number.isFinite(it.priceCent)
          ? Math.trunc(it.priceCent)
          : 0;
      const available =
        typeof it.available === 'number' && Number.isFinite(it.available)
          ? Math.max(0, Math.trunc(it.available))
          : 0;
      itemsBySku[skuId] = {
        ...it,
        skuId,
        productId: it.productId || '',
        merchantId: it.merchantId || '',
        categoryCode: it.categoryCode || '',
        merchantName: it.merchantName || it.storeName || '校内严选店',
        storeName: it.storeName || it.merchantName || '校内严选店',
        title: it.title || skuId,
        specKey: it.specKey || '',
        imageUrl: it.imageUrl || '',
        priceCent,
        priceLabel: it.priceLabel || `¥${(priceCent / 100).toFixed(2)}`,
        available,
        quoteVersion: typeof it.quoteVersion === 'number' ? Math.trunc(it.quoteVersion) : 1,
        tradable: it.tradable ?? (priceCent > 0 && available > 0),
        attributes: it.attributes || {},
      };
    }
  }
  // Overlay live truth from active displayItems / knownItems so price/inventory changes never drift in canvas
  const liveSources = [
    ...(Array.isArray(props.knownItems) ? props.knownItems : []),
    ...(Array.isArray(props.displayItems) ? props.displayItems : []),
  ];
  for (const it of liveSources) {
    if (!it || !it.skuId) continue;
    const skuId = String(it.skuId);
    const existing = itemsBySku[skuId];
    const priceCent =
      typeof it.priceCent === 'number' && Number.isFinite(it.priceCent)
        ? Math.trunc(it.priceCent)
        : Number(existing?.priceCent || 0);
    const available =
      typeof it.available === 'number' && Number.isFinite(it.available) && it.available > 0
        ? Math.trunc(it.available)
        : existing && typeof existing.available === 'number' && existing.available > 0
          ? Math.trunc(existing.available)
          : typeof it.available === 'number' && Number.isFinite(it.available)
            ? Math.max(0, Math.trunc(it.available))
            : 0;
    const quoteVersion =
      typeof it.quoteVersion === 'number' && Number.isFinite(it.quoteVersion)
        ? Math.trunc(it.quoteVersion)
        : Number(existing?.quoteVersion || 1);
    const isAlreadyConfirmed =
      String(rawAuth.proposalStatus || props.proposalStatus || '').toUpperCase() === 'CONFIRMED';
    const tradable = isAlreadyConfirmed
      ? existing?.tradable !== false
      : priceCent > 0 && available > 0;
    if (existing) {
      itemsBySku[skuId] = {
        ...existing,
        priceCent,
        priceLabel: `¥${(priceCent / 100).toFixed(2)}`,
        available,
        quoteVersion,
        tradable,
        imageUrl: it.imageUrl || existing.imageUrl || '',
        merchantId: it.merchantId || existing.merchantId || '',
        merchantName:
          it.merchantName ||
          it.storeName ||
          existing.merchantName ||
          existing.storeName ||
          '校内严选店',
        storeName:
          it.storeName ||
          it.merchantName ||
          existing.storeName ||
          existing.merchantName ||
          '校内严选店',
      };
    } else if (Object.keys(rawAuth.itemsBySku || {}).length === 0) {
      itemsBySku[skuId] = {
        skuId,
        productId: it.productId || '',
        merchantId: it.merchantId || '',
        categoryCode: it.categoryCode || '',
        merchantName: it.merchantName || it.storeName || '校内严选店',
        storeName: it.storeName || it.merchantName || '校内严选店',
        title: it.title || skuId,
        specKey: it.specKey || '',
        imageUrl: it.imageUrl || '',
        priceCent,
        priceLabel: `¥${(priceCent / 100).toFixed(2)}`,
        available,
        quoteVersion,
        tradable,
        attributes: it.attributes || {},
      };
    }
  }
  const items = Object.values(itemsBySku);
  const baseSelectable =
    Array.isArray(rawAuth.selectableSkuIds) && rawAuth.selectableSkuIds.length
      ? rawAuth.selectableSkuIds
      : Object.keys(itemsBySku);
  // Keep selectableSkuIds synchronized with live tradable truth
  const selectableSkuIds = baseSelectable.filter((id) => itemsBySku[id]?.tradable !== false);
  const resolvedPlanTitle = String(
    rawAuth.planTitle ?? bp.planTitle ?? bp.lockedDraft?.planTitle ?? '',
  ).trim();
  return {
    itemsBySku,
    items,
    ...(resolvedPlanTitle ? { planTitle: resolvedPlanTitle } : {}),
    citationsByDocId: rawAuth.citationsByDocId || {},
    defaultSkuIds: Array.isArray(rawAuth.defaultSkuIds)
      ? rawAuth.defaultSkuIds
      : Array.isArray(bp.lockedDraft?.defaultSkuIds)
        ? bp.lockedDraft.defaultSkuIds
        : [],
    selectableSkuIds,
    proposalQuantities: rawAuth.proposalQuantities || bp.lockedDraft?.proposalQuantities || {},
    budgetMaxCent:
      rawAuth.budgetMaxCent ?? bp.lockedDraft?.budgetMaxCent ?? props.budgetMaxCent ?? null,
    headcount: rawAuth.headcount ?? bp.lockedDraft?.headcount ?? null,
    proposalId: rawAuth.proposalId ?? bp.lockedDraft?.proposalId ?? props.activeProposalId ?? null,
    proposalRevision: rawAuth.proposalRevision ?? null,
    proposalStatus: rawAuth.proposalStatus || props.proposalStatus || 'PENDING',
    expiresAt: rawAuth.expiresAt ?? props.expiresAt ?? null,
    commitReady: Boolean(rawAuth.commitReady ?? bp.commitReady ?? props.activeProposalId),
    sameStoreUnavailable: Boolean(rawAuth.sameStoreUnavailable),
  };
});

provide(IUI_AUTHORITY_KEY, effectiveAuthority);

const skeletonPreviewItems = computed<Array<Record<string, any>>>(() =>
  ((effectiveAuthority.value.items || []) as Array<Record<string, any>>).slice(0, 5),
);

const openuiCode = computed(() => {
  const bp = (props.block.props || {}) as Record<string, any>;
  return typeof bp.openui === 'string' && bp.openui.trim() ? bp.openui : '';
});

const isOpenUiMode = computed(() => Boolean(openuiCode.value));

const isStreamingProgram = computed(() => {
  const bp = (props.block.props || {}) as Record<string, any>;
  if (isOpenUiMode.value) {
    return Boolean(props.streaming || bp.streaming);
  }
  return Boolean(props.streaming || bp.streaming || (bp.program && bp.program.completed === false));
});

const authoritySignature = computed(() => {
  const auth = effectiveAuthority.value;
  const itemSigs = Object.keys(auth.itemsBySku || {})
    .sort()
    .map((id) => {
      const it = auth.itemsBySku[id];
      return `${id}:${it.priceCent}:${it.available}:${it.tradable ? 1 : 0}:${it.quoteVersion ?? 0}`;
    });
  // Do NOT include proposalStatus in authoritySignature: confirming/rejecting a proposal
  // only updates the host action bar and must NEVER trigger a QuickJS rerender that wipes
  // charts or resets user-adjusted interactive state.
  return JSON.stringify({
    p: auth.proposalId,
    r: auth.proposalRevision,
    b: auth.budgetMaxCent,
    items: itemSigs,
  });
});

const statusLabel = computed(() => {
  const st = String(effectiveAuthority.value.proposalStatus || 'PENDING').toUpperCase();
  if (st === 'CONFIRMED') return '已加入购物车';
  if (st === 'REJECTED') return '已放弃';
  if (st === 'EXPIRED') return '已过期';
  return '';
});

const showActionBar = computed(() => {
  const auth = effectiveAuthority.value;
  if (!auth.commitReady || !auth.proposalId) return false;
  if (statusLabel.value) return true;
  return Boolean(
    props.activeOwner &&
    (draftItems.value?.length || (auth.defaultSkuIds && auth.defaultSkuIds.length)),
  );
});

const activeDraftSelection = computed(() => {
  const auth = effectiveAuthority.value;
  const selectable = new Set(auth.selectableSkuIds || Object.keys(auth.itemsBySku || {}));
  const raw = draftItems.value
    ? draftItems.value
    : props.activeOwner && props.selectedIds?.length
      ? props.selectedIds.map((skuId) => ({
          skuId,
          quantity: Number(props.itemQuantities?.[skuId] ?? auth.proposalQuantities?.[skuId] ?? 1),
        }))
      : (auth.defaultSkuIds || []).map((skuId) => ({
          skuId,
          quantity: Number(auth.proposalQuantities?.[skuId] ?? 1),
        }));
  return raw.filter((it) => selectable.has(it.skuId) && auth.itemsBySku?.[it.skuId]);
});

const authoritativeTotalCent = computed(() => {
  const map = effectiveAuthority.value.itemsBySku || {};
  return activeDraftSelection.value.reduce((sum, it) => {
    const row = map[it.skuId];
    return sum + (row ? Number(row.priceCent || 0) * Math.max(1, it.quantity) : 0);
  }, 0);
});

const totalQty = computed(() =>
  activeDraftSelection.value.reduce((sum, it) => sum + Math.max(1, it.quantity), 0),
);

const activeBudgetCent = computed<number | null>(
  () => reportedBudgetCent.value ?? effectiveAuthority.value.budgetMaxCent ?? null,
);

const overBudgetCent = computed<number>(() => {
  const ceiling = activeBudgetCent.value;
  if (ceiling && ceiling > 0 && authoritativeTotalCent.value > ceiling) {
    return authoritativeTotalCent.value - ceiling;
  }
  return 0;
});

const draftSelectionSignature = computed(() =>
  activeDraftSelection.value.map((it) => `${it.skuId}:${it.quantity}`).join(','),
);

watch([authoritativeTotalCent, activeBudgetCent, draftSelectionSignature], () => {
  overBudgetArmed.value = false;
});

function formatYuan(cent: number): string {
  return (cent / 100).toFixed(2);
}

function syncDraftToHost(nextDraft: ProposalDraftItem[] | null | undefined) {
  if (!nextDraft) return;
  const auth = effectiveAuthority.value;
  const selectable = new Set(auth.selectableSkuIds || Object.keys(auth.itemsBySku || {}));
  const filtered = nextDraft.filter(
    (it) => selectable.has(it.skuId) && auth.itemsBySku?.[it.skuId],
  );
  draftItems.value = filtered;
  if (props.activeOwner) {
    const qtyMap: Record<string, number> = {};
    for (const it of filtered) {
      qtyMap[it.skuId] = it.quantity;
    }
    emit('sync-draft', {
      selectedSkuIds: filtered.map((it) => it.skuId),
      itemQuantities: qtyMap,
    });
  }
}

function ensureReconciler(identity: StateIdentity): HostReconciler {
  const key = isolateKeyOf(identity);
  if (!reconciler || reconcilerKey !== key) {
    reconciler = new HostReconciler(identity);
    reconcilerKey = key;
  }
  return reconciler;
}

function applyInstruction(inst: RenderInstruction) {
  if (isUnmounted) return;
  const rec = ensureReconciler(resolvedIdentity.value);
  const applied = rec.applyInstruction(inst);
  if (applied.ok) {
    rootTree.value = applied.tree;
    runtimeError.value = null;
  } else {
    rootTree.value = inst.tree;
  }
  if (
    typeof inst.proposalBudgetCent === 'number' &&
    Number.isFinite(inst.proposalBudgetCent) &&
    Number.isInteger(inst.proposalBudgetCent) &&
    inst.proposalBudgetCent > 0
  ) {
    reportedBudgetCent.value = inst.proposalBudgetCent;
  } else if (inst.proposalBudgetCent === null) {
    reportedBudgetCent.value = null;
  }
  if (inst.proposalDraft !== undefined && inst.proposalDraft !== null) {
    syncDraftToHost(inst.proposalDraft);
  }
}

function toPlainJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

async function syncProgramAndAuthority() {
  if (isUnmounted) return;
  if (syncInFlight) {
    syncQueued = true;
    return;
  }
  syncInFlight = true;
  try {
    do {
      syncQueued = false;
      if (isUnmounted) return;
      await runSyncProgramOnce();
    } while (syncQueued && !isUnmounted);
  } finally {
    syncInFlight = false;
  }
}

function handleOpenUiDraftChange(payload: {
  items: Array<{ skuId: string; quantity: number }>;
  budgetCent?: number;
}) {
  if (isUnmounted) return;
  if (
    typeof payload.budgetCent === 'number' &&
    Number.isFinite(payload.budgetCent) &&
    payload.budgetCent > 0
  ) {
    reportedBudgetCent.value = payload.budgetCent;
  }
  if (Array.isArray(payload.items)) {
    syncDraftToHost(payload.items);
  }
}

async function runSyncProgramOnce() {
  if (isUnmounted || isOpenUiMode.value) return;
  const bp = (props.block.props || {}) as Record<string, any>;
  const rawProgram = bp.program as ProgramUpdate | undefined;
  if (!rawProgram || typeof rawProgram.code !== 'string' || !rawProgram.code.trim()) {
    return;
  }
  const identity = toPlainJson(resolvedIdentity.value);
  cancelScheduledIsolateDispose(identity);
  const plainAuthority = toPlainJson(effectiveAuthority.value);
  const normalizedProgram: ProgramUpdate = toPlainJson({
    ...rawProgram,
    identity,
    authority: plainAuthority,
  });
  const authSig = authoritySignature.value;

  const rawVersion = Number(normalizedProgram.programVersion || 1);
  const hash = String(normalizedProgram.codeHash || '');
  const isStreamingFrame = Boolean(bp.streaming || !normalizedProgram.completed);

  if (rawVersion === lastLoadedVersion.value && hash === lastLoadedHash.value) {
    if (authSig !== lastAuthoritySig.value) {
      lastAuthoritySig.value = authSig;
      try {
        const updated = await client.setAuthority(
          identity,
          plainAuthority as unknown as Record<string, unknown>,
        );
        if (isUnmounted) return;
        if (updated && 'tree' in updated) {
          applyInstruction(updated as RenderInstruction);
        }
      } catch {
        // Keep current rendered tree on transient authority sync failure
      }
    }
    return;
  }
  // 流式帧允许版本乱序跳过；已完成终态帧（含自修第二轮新编译会话）若 codeHash 变更则保证版本号严格单调递增，避免沙箱 VERSION_REGRESSION / VERSION_CONTENT_CONFLICT
  if (rawVersion < lastLoadedVersion.value && isStreamingFrame) return;
  const effectiveVersion =
    !isStreamingFrame && rawVersion <= lastLoadedVersion.value && hash !== lastLoadedHash.value
      ? lastLoadedVersion.value + 1
      : rawVersion;
  const loadableProgram: ProgramUpdate =
    effectiveVersion !== normalizedProgram.programVersion
      ? { ...normalizedProgram, programVersion: effectiveVersion }
      : normalizedProgram;

  try {
    const inst = await client.loadProgram(loadableProgram, undefined, {
      lane: loadableProgram.completed ? 'interactive' : 'streaming',
    });
    if (isUnmounted) return;
    lastLoadedVersion.value = Math.max(lastLoadedVersion.value, effectiveVersion);
    lastLoadedHash.value = hash;
    lastAuthoritySig.value = authSig;
    applyInstruction(inst);
  } catch (err) {
    if (isUnmounted) return;
    // 流式中间态失败时不展示降级错误，保留上一帧有效界面或 shimmer 等待终态帧
    if (!isStreamingFrame && !rootTree.value) {
      runtimeError.value = extractErrorMessage(err, '交互模块渲染失败');
    }
  }
}

async function handleDispatch(eventId: string, payload?: SafePropValue) {
  if (isUnmounted || !eventId) return;
  const identity = toPlainJson(resolvedIdentity.value);
  eventSeq += 1;
  try {
    const inst = await client.dispatchEvent({
      protocolVersion: 'genui-proto/1.0.0',
      identity,
      programVersion: lastLoadedVersion.value || 1,
      eventId,
      eventSequence: eventSeq,
      dispatchedAt: Date.now(),
      ...(payload !== undefined ? { payload: toPlainJson(payload) } : {}),
    });
    if (isUnmounted) return;
    applyInstruction(inst);
  } catch (err) {
    if (isUnmounted) return;
    if (!rootTree.value) {
      runtimeError.value = extractErrorMessage(err, '交互更新失败');
    }
  }
}

function handleConfirmClick() {
  if (
    isUnmounted ||
    !effectiveAuthority.value.commitReady ||
    props.confirming ||
    activeDraftSelection.value.length === 0
  ) {
    return;
  }
  if (overBudgetCent.value > 0 && !overBudgetArmed.value) {
    overBudgetArmed.value = true;
    return;
  }
  overBudgetArmed.value = false;
  const qtyMap: Record<string, number> = {};
  const ids: string[] = [];
  for (const it of activeDraftSelection.value) {
    ids.push(it.skuId);
    qtyMap[it.skuId] = it.quantity;
  }
  emit('confirm', { selectedSkuIds: ids, itemQuantities: qtyMap });
}

watch(
  resolvedIdentity,
  (nextIdentity) => {
    if (isUnmounted) return;
    const plainNext = toPlainJson(nextIdentity);
    const nextKey = isolateKeyOf(plainNext);
    cancelScheduledIsolateDispose(nextKey);
    if (activeTrackedIdentity) {
      const prevKey = isolateKeyOf(activeTrackedIdentity);
      if (prevKey !== nextKey) {
        scheduleIsolateDispose(activeTrackedIdentity);
        reportedBudgetCent.value = null;
        overBudgetArmed.value = false;
        lastLoadedVersion.value = 0;
        lastLoadedHash.value = '';
        lastAuthoritySig.value = '';
        eventSeq = 0;
      }
    }
    activeTrackedIdentity = plainNext;
  },
  { immediate: true },
);

watch(
  () => [props.block.props, authoritySignature.value],
  () => {
    void syncProgramAndAuthority();
  },
  { immediate: true, deep: false },
);

onBeforeUnmount(() => {
  isUnmounted = true;
  overBudgetArmed.value = false;
  if (activeTrackedIdentity) {
    scheduleIsolateDispose(activeTrackedIdentity);
    activeTrackedIdentity = null;
  }
  releaseSharedSandboxClient();
});
</script>

<template>
  <div class="iui-root" data-testid="intelligent-ui-block">
    <div v-if="isOpenUiMode" class="iui-canvas-flow">
      <div v-if="isStreamingProgram" class="iui-streaming-pill" aria-live="polite">
        <span class="iui-streaming-dot" />
        <span>实时构建交互界面</span>
      </div>
      <OpenUiHost
        :code="openuiCode"
        :streaming="isStreamingProgram"
        @draft-change="handleOpenUiDraftChange"
      />
    </div>

    <div v-else-if="rootTree" class="iui-canvas-flow">
      <div v-if="isStreamingProgram" class="iui-streaming-pill" aria-live="polite">
        <span class="iui-streaming-dot" />
        <span>实时构建交互界面</span>
      </div>
      <GenUiNodeRenderer :node="rootTree" @dispatch="handleDispatch" />
    </div>

    <div
      v-else-if="runtimeError && effectiveAuthority.items?.length"
      class="iui-fallback-card"
      data-testid="iui-truth-fallback"
    >
      <div class="iui-fallback-head">
        <span class="iui-fallback-title">校内实时核验方案</span>
        <span class="iui-fallback-tag">实时报价</span>
      </div>
      <div class="iui-fallback-list">
        <div v-for="item in effectiveAuthority.items" :key="item.skuId" class="iui-fallback-row">
          <div class="iui-fallback-meta">
            <span class="iui-fallback-name">{{ item.title }}</span>
            <span class="iui-fallback-sub">
              {{ item.storeName || '校内门店' }}
              <template v-if="item.specKey"> · {{ item.specKey }}</template>
              · {{ item.available > 0 ? `库存 ${item.available}` : '已售罄' }}
            </span>
          </div>
          <span class="iui-fallback-price">¥{{ formatYuan(Number(item.priceCent || 0)) }}</span>
        </div>
      </div>
    </div>

    <div v-else-if="runtimeError" class="iui-alert iui-alert-warning" role="note">
      <span class="iui-alert-title">交互界面已回退</span>
      <span class="iui-alert-text">{{ runtimeError }}</span>
    </div>

    <div
      v-else-if="skeletonPreviewItems.length > 0"
      class="iui-truth-skeleton"
      data-testid="iui-locked-skeleton"
      aria-live="polite"
      aria-busy="true"
    >
      <div class="iui-truth-skeleton__head">
        <div class="iui-truth-skeleton__title-group">
          <span class="iui-truth-skeleton__title">
            {{ effectiveAuthority.planTitle || '校内实时核验方案' }}
          </span>
          <span v-if="activeBudgetCent && activeBudgetCent > 0" class="iui-truth-skeleton__budget">
            预算 ¥{{ formatYuan(activeBudgetCent) }}
          </span>
        </div>
        <span class="iui-truth-skeleton__badge">
          <span class="iui-streaming-dot" />
          <span>正在构建交互控件…</span>
        </span>
      </div>

      <div class="iui-truth-skeleton__workbench" aria-hidden="true">
        <div class="iui-truth-skeleton__bar is-wide" />
        <div class="iui-truth-skeleton__bar is-mid" />
      </div>
    </div>

    <div v-else class="iui-loading-shimmer" aria-label="正在生成交互界面">
      <div class="iui-shimmer-line is-wide" />
      <div class="iui-shimmer-line is-mid" />
    </div>

    <div v-if="showActionBar" class="iui-action-bar" data-testid="iui-action-bar">
      <template v-if="statusLabel">
        <span
          class="iui-status-pill"
          :class="{
            'is-confirmed': effectiveAuthority.proposalStatus === 'CONFIRMED',
            'is-muted': effectiveAuthority.proposalStatus !== 'CONFIRMED',
          }"
        >
          {{ statusLabel }}
        </span>
        <button
          v-if="effectiveAuthority.proposalStatus === 'CONFIRMED'"
          type="button"
          class="iui-action-link"
          @click="$emit('cart')"
        >
          查看购物车
        </button>
      </template>

      <template v-else>
        <div class="iui-action-summary">
          <div class="iui-action-price-row">
            <span class="iui-action-total" :class="{ 'is-over-budget': overBudgetCent > 0 }">
              ¥{{ formatYuan(authoritativeTotalCent) }}
            </span>
            <span class="iui-action-meta">
              已选 {{ activeDraftSelection.length }} 款 · {{ totalQty }} 件
            </span>
            <span
              v-if="overBudgetCent > 0"
              class="iui-over-budget-badge"
              data-testid="iui-over-budget-badge"
            >
              超预算 ¥{{ formatYuan(overBudgetCent) }}
            </span>
          </div>
          <span
            v-if="overBudgetCent > 0 && overBudgetArmed"
            class="iui-over-budget-note"
            data-testid="iui-over-budget-note"
          >
            当前超出预算 ¥{{ formatYuan(overBudgetCent) }}，请再次点击右侧按钮确认加购
          </span>
        </div>
        <div class="iui-action-btns">
          <button
            type="button"
            class="iui-btn iui-btn-ghost iui-btn-sm"
            :disabled="rejecting || confirming"
            @click="$emit('reject')"
          >
            放弃
          </button>
          <button
            type="button"
            class="iui-btn iui-btn-sm"
            :class="
              overBudgetCent > 0
                ? overBudgetArmed
                  ? 'iui-btn-danger is-armed'
                  : 'iui-btn-danger'
                : 'iui-btn-primary'
            "
            data-testid="iui-confirm-cart-btn"
            :disabled="confirming || activeDraftSelection.length === 0"
            @click="handleConfirmClick"
          >
            {{
              confirming
                ? '加购中...'
                : overBudgetCent > 0
                  ? overBudgetArmed
                    ? '再次点击确认超预算加购'
                    : '超预算加购'
                  : '确认加入购物车'
            }}
          </button>
        </div>
      </template>
    </div>
  </div>
</template>
