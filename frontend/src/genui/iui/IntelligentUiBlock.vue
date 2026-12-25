<script setup lang="ts">
import { computed, provide, ref, shallowRef, watch } from 'vue';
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
} from './protocol/index.ts';
import { getSharedSandboxClient } from './runtime/sharedClient.ts';
import GenUiNodeRenderer from './renderer/GenUiNodeRenderer.vue';
import { IUI_AUTHORITY_KEY } from './renderer/context.ts';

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

const client = getSharedSandboxClient();
const rootTree = shallowRef<VNode | null>(null);
const runtimeError = ref<string | null>(null);
const draftItems = ref<ProposalDraftItem[] | null>(null);
const lastLoadedVersion = ref(0);
const lastLoadedHash = ref('');
const lastAuthoritySig = ref('');

let reconciler: HostReconciler | null = null;
let reconcilerKey = '';
let eventSeq = 0;
let syncInFlight = false;
let syncQueued = false;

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

// Build immutable authoritative catalog snapshot from Java hydration + live props
const effectiveAuthority = computed<AuthoritySnapshot>(() => {
  const bp = (props.block.props || {}) as Record<string, any>;
  const rawAuth = (bp.authority || {}) as Partial<AuthoritySnapshot>;
  const itemsBySku: Record<string, any> = { ...(rawAuth.itemsBySku || {}) };
  if (Object.keys(itemsBySku).length === 0 && Array.isArray(props.knownItems)) {
    for (const it of props.knownItems) {
      if (!it || !it.skuId) continue;
      itemsBySku[it.skuId] = {
        skuId: it.skuId,
        productId: it.productId || '',
        merchantId: it.merchantId || '',
        merchantName: it.merchantName || it.storeName || '校内严选店',
        storeName: it.storeName || it.merchantName || '校内严选店',
        title: it.title || it.skuId,
        specKey: it.specKey || '',
        imageUrl: it.imageUrl || '',
        priceCent: Number(it.priceCent || 0),
        available: Number(it.available || 0),
        quoteVersion: Number(it.quoteVersion || 1),
        tradable: Number(it.priceCent || 0) > 0 && Number(it.available || 0) > 0,
        attributes: it.attributes || {},
      };
    }
  }
  const items = Object.values(itemsBySku);
  const selectableSkuIds =
    Array.isArray(rawAuth.selectableSkuIds) && rawAuth.selectableSkuIds.length
      ? rawAuth.selectableSkuIds
      : Object.keys(itemsBySku);
  return {
    itemsBySku,
    items,
    citationsByDocId: rawAuth.citationsByDocId || {},
    defaultSkuIds: Array.isArray(rawAuth.defaultSkuIds) ? rawAuth.defaultSkuIds : [],
    selectableSkuIds,
    proposalQuantities: rawAuth.proposalQuantities || {},
    budgetMaxCent: rawAuth.budgetMaxCent ?? props.budgetMaxCent ?? null,
    headcount: rawAuth.headcount ?? null,
    proposalId: rawAuth.proposalId ?? props.activeProposalId ?? null,
    proposalRevision: rawAuth.proposalRevision ?? null,
    proposalStatus: rawAuth.proposalStatus || props.proposalStatus || 'PENDING',
    expiresAt: rawAuth.expiresAt ?? props.expiresAt ?? null,
    commitReady: Boolean(rawAuth.commitReady ?? bp.commitReady),
    sameStoreUnavailable: Boolean(rawAuth.sameStoreUnavailable),
  };
});

provide(IUI_AUTHORITY_KEY, effectiveAuthority);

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
  const rec = ensureReconciler(resolvedIdentity.value);
  const applied = rec.applyInstruction(inst);
  if (applied.ok) {
    rootTree.value = applied.tree;
    runtimeError.value = null;
  } else {
    rootTree.value = inst.tree;
  }
  if (inst.proposalDraft !== undefined && inst.proposalDraft !== null) {
    syncDraftToHost(inst.proposalDraft);
  }
}

function toPlainJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

async function syncProgramAndAuthority() {
  if (syncInFlight) {
    syncQueued = true;
    return;
  }
  syncInFlight = true;
  try {
    do {
      syncQueued = false;
      await runSyncProgramOnce();
    } while (syncQueued);
  } finally {
    syncInFlight = false;
  }
}

async function runSyncProgramOnce() {
  const bp = (props.block.props || {}) as Record<string, any>;
  const rawProgram = bp.program as ProgramUpdate | undefined;
  if (!rawProgram || typeof rawProgram.code !== 'string' || !rawProgram.code.trim()) {
    return;
  }
  const identity = toPlainJson(resolvedIdentity.value);
  const plainAuthority = toPlainJson(effectiveAuthority.value);
  const normalizedProgram: ProgramUpdate = toPlainJson({
    ...rawProgram,
    identity,
    authority: plainAuthority,
  });
  const authSig = JSON.stringify({
    p: plainAuthority.proposalId,
    s: plainAuthority.proposalStatus,
    r: plainAuthority.proposalRevision,
    n: Object.keys(plainAuthority.itemsBySku || {}).length,
    b: plainAuthority.budgetMaxCent,
  });

  const version = Number(normalizedProgram.programVersion || 1);
  const hash = String(normalizedProgram.codeHash || '');
  const isStreamingFrame = Boolean(bp.streaming || !normalizedProgram.completed);

  if (version === lastLoadedVersion.value && hash === lastLoadedHash.value) {
    if (authSig !== lastAuthoritySig.value) {
      lastAuthoritySig.value = authSig;
      try {
        const updated = await client.setAuthority(
          identity,
          plainAuthority as unknown as Record<string, unknown>,
        );
        if (updated && 'tree' in updated) {
          applyInstruction(updated as RenderInstruction);
        }
      } catch {
        // Keep current rendered tree on transient authority sync failure
      }
    }
    return;
  }
  // 流式帧允许版本乱序跳过，但已完成终态帧只要 codeHash 不同就必须重新加载，避免中途失败锁死版本
  if (version < lastLoadedVersion.value && isStreamingFrame) return;

  try {
    const inst = await client.loadProgram(normalizedProgram, undefined, {
      lane: normalizedProgram.completed ? 'interactive' : 'streaming',
    });
    lastLoadedVersion.value = Math.max(lastLoadedVersion.value, version);
    lastLoadedHash.value = hash;
    lastAuthoritySig.value = authSig;
    applyInstruction(inst);
  } catch (err) {
    // 流式中间态失败时不展示降级错误，保留上一帧有效界面或 shimmer 等待终态帧
    if (!isStreamingFrame && !rootTree.value) {
      runtimeError.value = extractErrorMessage(err, '交互模块渲染失败');
    }
  }
}

async function handleDispatch(eventId: string, payload?: SafePropValue) {
  if (!eventId) return;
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
    applyInstruction(inst);
  } catch (err) {
    if (!rootTree.value) {
      runtimeError.value = extractErrorMessage(err, '交互更新失败');
    }
  }
}

function handleConfirmClick() {
  if (!effectiveAuthority.value.commitReady || props.confirming) return;
  const qtyMap: Record<string, number> = {};
  const ids: string[] = [];
  for (const it of activeDraftSelection.value) {
    ids.push(it.skuId);
    qtyMap[it.skuId] = it.quantity;
  }
  emit('confirm', { selectedSkuIds: ids, itemQuantities: qtyMap });
}

watch(
  () => [
    props.block.props,
    effectiveAuthority.value.proposalStatus,
    effectiveAuthority.value.proposalId,
  ],
  () => {
    void syncProgramAndAuthority();
  },
  { immediate: true, deep: false },
);
</script>

<template>
  <div class="iui-root" data-testid="intelligent-ui-block">
    <div v-if="rootTree" class="iui-canvas-flow">
      <GenUiNodeRenderer :node="rootTree" @dispatch="handleDispatch" />
    </div>

    <div v-else-if="runtimeError" class="iui-alert iui-alert-warning" role="note">
      <span class="iui-alert-title">交互界面已降级</span>
      <span class="iui-alert-text">{{ runtimeError }}</span>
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
          <span class="iui-action-total">¥{{ formatYuan(authoritativeTotalCent) }}</span>
          <span class="iui-action-meta">
            已选 {{ activeDraftSelection.length }} 款 · {{ totalQty }} 件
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
            class="iui-btn iui-btn-primary iui-btn-sm"
            data-testid="iui-confirm-cart-btn"
            :disabled="confirming || activeDraftSelection.length === 0"
            @click="handleConfirmClick"
          >
            {{ confirming ? '加购中...' : '确认加入购物车' }}
          </button>
        </div>
      </template>
    </div>
  </div>
</template>
