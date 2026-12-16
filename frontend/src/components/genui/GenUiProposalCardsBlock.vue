<script lang="ts">
import {
  extractProposalBlockItemMetaBySku,
  mergeProposalItemsMeta,
} from '../../services/guide-helpers';
import type { GenUiBlock } from './types';

export interface ProposalBlockRenderState {
  isInteractive: boolean;
  isStreamingSnapshot: boolean;
  historyBadgeLabel: string;
}

const TERMINAL_PROPOSAL_STATUSES = new Set(['EXPIRED', 'CONFIRMED', 'REJECTED']);

/**
 * 决策 proposal_cards 块的展示形态：
 * - 已终结状态（EXPIRED / CONFIRMED / REJECTED）或已过有效期，一律渲染只读历史方案卡，绝不进入可交互态。
 * - 仅在实时流式思考阶段（thinking=true）进入只读预览态；历史持久化消息绝不滞留在核验预览态。
 * - 活跃拥有者（如重新打开含有效 PENDING 提案的会话）保持完全可交互勾选加购。
 */
export function resolveProposalBlockState(options: {
  activeOwner?: boolean;
  activeProposalId?: string | null;
  blockProposalId?: string | null;
  thinking?: boolean;
  liveStream?: boolean;
  displayItemCount?: number;
  preview?: boolean;
  proposalStatus?: string;
  blockCommitReady?: boolean;
  blockProposalStatus?: string;
  blockTitle?: string;
  expiresAt?: string | null;
  blockExpiresAt?: string | null;
  hasCommittedId?: boolean;
  nowMs?: number;
}): ProposalBlockRenderState {
  const activePid = String(options.activeProposalId || '').trim();
  const blockPid = String(options.blockProposalId || '').trim();
  const supersededByDifferentProposal = Boolean(activePid && blockPid && blockPid !== activePid);
  const isOwner = Boolean(options.activeOwner) && !supersededByDifferentProposal;
  const blockStatus = String(options.blockProposalStatus || '')
    .trim()
    .toUpperCase();
  const propStatus = isOwner
    ? String(options.proposalStatus || '')
        .trim()
        .toUpperCase()
    : '';
  const effectiveExpiresAt = isOwner
    ? options.expiresAt || options.blockExpiresAt || null
    : options.blockExpiresAt || null;
  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const parsedExpiry = effectiveExpiresAt ? Date.parse(effectiveExpiresAt) : Number.NaN;
  const expiredByTime =
    !options.preview &&
    blockStatus !== 'CONFIRMED' &&
    blockStatus !== 'REJECTED' &&
    propStatus !== 'CONFIRMED' &&
    propStatus !== 'REJECTED' &&
    Number.isFinite(parsedExpiry) &&
    parsedExpiry <= nowMs;
  const effectiveStatus = TERMINAL_PROPOSAL_STATUSES.has(blockStatus)
    ? blockStatus
    : TERMINAL_PROPOSAL_STATUSES.has(propStatus)
      ? propStatus
      : expiredByTime
        ? 'EXPIRED'
        : blockStatus || propStatus;
  const isTerminal = TERMINAL_PROPOSAL_STATUSES.has(effectiveStatus);
  const isInteractive =
    !isTerminal &&
    isOwner &&
    !options.thinking &&
    Number(options.displayItemCount || 0) > 0 &&
    (Boolean(options.preview) || propStatus === 'PENDING' || options.blockCommitReady !== false);
  const isStreamingSnapshot =
    !isTerminal &&
    Boolean(options.thinking) &&
    !isInteractive &&
    options.liveStream !== false &&
    options.blockCommitReady === false &&
    !options.hasCommittedId;
  let historyBadgeLabel = options.blockTitle || '本轮方案记录';
  if (effectiveStatus === 'CONFIRMED') historyBadgeLabel = '已确认加购';
  else if (effectiveStatus === 'EXPIRED') historyBadgeLabel = '历史方案（已过期）';
  else if (effectiveStatus === 'REJECTED') historyBadgeLabel = '已收起方案';
  return { isInteractive, isStreamingSnapshot, historyBadgeLabel };
}

/**
 * 解析 proposal_cards 块的最终展示商品列表：
 * 在交互态采用 displayItems 时，仍从块内 items 与 badgeBySku 补回权衡 badge、具体推荐理由、门店与库存文案，
 * 避免 /proposals DTO 缺少展示字段时丢失标签。
 */
export function resolveProposalBlockItems(options: {
  block: GenUiBlock;
  isInteractive: boolean;
  displayItems?: any[];
}): { blockItems: any[]; effectiveItems: any[] } {
  const blockProps = options.block?.props || {};
  const raw = blockProps.items;
  const rawList = Array.isArray(raw) ? raw.filter((i) => i && typeof i === 'object') : [];
  const metaBySku = extractProposalBlockItemMetaBySku([options.block]);
  const blockItems = mergeProposalItemsMeta(rawList, metaBySku);
  const displayItems = Array.isArray(options.displayItems) ? options.displayItems : [];
  const effectiveItems =
    options.isInteractive && displayItems.length
      ? mergeProposalItemsMeta(displayItems, metaBySku)
      : blockItems;
  return { blockItems, effectiveItems };
}
</script>

<script setup lang="ts">
import { computed } from 'vue';
import GuideRecommendations from '../GuideRecommendations.vue';
import { shopName } from '../../services/store.js';

const props = withDefaults(
  defineProps<{
    block: GenUiBlock;
    activeOwner?: boolean;
    activeProposalId?: string | null;
    displayItems?: any[];
    selectedIds?: string[];
    itemQuantities?: Record<string, number>;
    highlightedSkuId?: string;
    total?: number;
    feedback?: string;
    preview?: boolean;
    thinking?: boolean;
    liveStream?: boolean;
    confirming?: boolean;
    rejecting?: boolean;
    proposalStatus?: string;
    budgetMaxCent?: number | null;
    expiresAt?: string | null;
    hideBudgetBar?: boolean;
    hideCompareToggle?: boolean;
    isMobile?: boolean;
  }>(),
  {
    activeOwner: false,
    activeProposalId: null,
    displayItems: () => [],
    selectedIds: () => [],
    itemQuantities: () => ({}),
    highlightedSkuId: '',
    total: 0,
    feedback: '',
    preview: false,
    thinking: false,
    liveStream: false,
    confirming: false,
    rejecting: false,
    proposalStatus: 'PENDING',
    budgetMaxCent: null,
    expiresAt: null,
    hideBudgetBar: false,
    hideCompareToggle: false,
    isMobile: false,
  },
);

defineEmits<{
  toggle: [skuId: string];
  detail: [item: any];
  'swap-item': [item: any];
  'like-item': [item: any];
  prompt: [query: string];
  reject: [];
  confirm: [];
  cart: [];
  'open-canvas': [tab: 'proposal' | 'compare' | 'bag'];
}>();

const blockProps = computed(() => props.block.props || {});

const renderState = computed(() =>
  resolveProposalBlockState({
    activeOwner: props.activeOwner,
    activeProposalId: props.activeProposalId,
    blockProposalId: blockProps.value.proposalId || null,
    thinking: props.thinking,
    liveStream: props.liveStream,
    displayItemCount: props.displayItems.length,
    preview: props.preview,
    proposalStatus: props.activeOwner ? props.proposalStatus : undefined,
    blockCommitReady:
      typeof props.block.commitReady === 'boolean'
        ? props.block.commitReady
        : blockProps.value.commitReady,
    blockProposalStatus: blockProps.value.proposalStatus,
    blockTitle: blockProps.value.title,
    expiresAt: props.activeOwner ? props.expiresAt : null,
    blockExpiresAt: blockProps.value.expiresAt || null,
    hasCommittedId: Boolean(blockProps.value.proposalId),
  }),
);

const isInteractive = computed(() => renderState.value.isInteractive);
const isStreamingSnapshot = computed(() => renderState.value.isStreamingSnapshot);
const historyBadgeLabel = computed(() => renderState.value.historyBadgeLabel);

const resolvedItems = computed(() =>
  resolveProposalBlockItems({
    block: props.block,
    isInteractive: isInteractive.value,
    displayItems: props.displayItems,
  }),
);

const blockItems = computed(() => resolvedItems.value.blockItems);
const effectiveItems = computed(() => resolvedItems.value.effectiveItems);

const effectiveBudgetCent = computed(() => {
  const fromBlock = Number(blockProps.value.budgetMaxCent || 0);
  if (Number.isFinite(fromBlock) && fromBlock > 0) return fromBlock;
  return props.activeOwner || props.liveStream ? (props.budgetMaxCent ?? null) : null;
});

function money(cent?: number | null): string {
  const n = Number(cent || 0);
  return Number.isFinite(n) ? `¥${(n / 100).toFixed(2)}` : '¥0.00';
}

function itemSnapshotQty(item: any): number {
  const parsed = Math.trunc(Number(item?.quantity || 1));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

const isConfirmedSnapshot = computed(() => historyBadgeLabel.value === '已确认加购');

const snapshotItemCount = computed(() => {
  const raw = Number(blockProps.value.itemCount);
  return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : blockItems.value.length;
});

const snapshotTotalQty = computed(() => {
  const raw = Number(blockProps.value.totalQty);
  if (Number.isFinite(raw) && raw > 0) return Math.trunc(raw);
  return blockItems.value.reduce((sum, item) => sum + itemSnapshotQty(item), 0);
});

const snapshotTotalCent = computed(() =>
  blockItems.value.reduce(
    (sum, item) => sum + Number(item.priceCent || 0) * itemSnapshotQty(item),
    0,
  ),
);
</script>

<template>
  <div v-if="effectiveItems.length" class="genui-inline-block guide-inline-proposal-wrap">
    <!-- 活跃轮次或实时核验中：渲染完整交互式推荐卡片（流中为只读 SNAPSHOT，终态平滑激活加购） -->
    <GuideRecommendations
      v-if="isInteractive || isStreamingSnapshot"
      :items="effectiveItems"
      :selected-ids="isInteractive ? selectedIds : effectiveItems.map((i) => String(i.skuId || ''))"
      :item-quantities="isInteractive ? itemQuantities : {}"
      :highlighted-sku-id="highlightedSkuId"
      :total="isInteractive ? total : snapshotTotalCent"
      :feedback="isInteractive ? feedback : ''"
      :preview="preview"
      :preview-stage="!isInteractive"
      :thinking="thinking"
      :confirming="isInteractive ? confirming : false"
      :rejecting="isInteractive ? rejecting : false"
      :proposal-status="isInteractive ? proposalStatus : blockProps.proposalStatus || 'PENDING'"
      :budget-max-cent="effectiveBudgetCent"
      :expires-at="isInteractive ? expiresAt : blockProps.expiresAt || null"
      :default-view="
        !hideCompareToggle && blockProps.defaultView === 'compare' ? 'compare' : 'cards'
      "
      :same-store-unavailable="Boolean(blockProps.sameStoreUnavailable)"
      :hide-budget-bar="hideBudgetBar"
      :hide-compare-toggle="hideCompareToggle"
      :is-mobile="isMobile"
      @toggle="$emit('toggle', $event)"
      @detail="$emit('detail', $event)"
      @swap-item="$emit('swap-item', $event)"
      @like-item="$emit('like-item', $event)"
      @prompt="$emit('prompt', $event)"
      @reject="$emit('reject')"
      @confirm="$emit('confirm')"
      @cart="$emit('cart')"
      @open-canvas="$emit('open-canvas', $event)"
    />

    <!-- 历史轮次或已终结方案：完整还原紧凑只读快照，不丢失上下文 -->
    <div v-else class="genui-history-snapshot">
      <div class="genui-history-head">
        <span class="genui-widget-badge" :class="{ 'is-live': isConfirmedSnapshot }">
          {{ historyBadgeLabel }}
        </span>
        <small>
          <template v-if="isConfirmedSnapshot || snapshotTotalQty > snapshotItemCount">
            {{ snapshotItemCount }} 款 {{ snapshotTotalQty }} 件
          </template>
          <template v-else>{{ snapshotItemCount }} 款商品</template>
          · 合计 {{ money(blockProps.totalCent ?? snapshotTotalCent) }}
        </small>
      </div>
      <div class="genui-history-pills">
        <button
          v-for="item in blockItems"
          :key="item.skuId"
          type="button"
          class="genui-history-item-pill"
          :disabled="!item.detailAvailable || !item.productId"
          @click="$emit('detail', item)"
        >
          <span>
            {{ item.title
            }}<em v-if="isConfirmedSnapshot || itemSnapshotQty(item) > 1" class="genui-history-qty">
              ×{{ itemSnapshotQty(item) }}
            </em>
          </span>
          <small>{{
            item.merchantName || (item.merchantId ? shopName(item.merchantId) : '校内自提点')
          }}</small>
          <b>{{ money(Number(item.priceCent || 0) * itemSnapshotQty(item)) }}</b>
        </button>
      </div>
    </div>
  </div>
</template>
