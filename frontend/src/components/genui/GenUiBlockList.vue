<script setup lang="ts">
import { computed } from 'vue';
import {
  shouldUseCompactCompareStrip,
  summarizeCompareMatrixStrip,
  type CompareMatrixStripSummary,
} from '../../services/guide-helpers';
import { blockComponentKey, resolveGenUiComponent } from './registry';
import type { GenUiBlock } from './types';
import type { GenUiOrderSummary } from '../GenUiOrderCard.vue';

const props = withDefaults(
  defineProps<{
    blocks: GenUiBlock[];
    streaming?: boolean;
    activeOwner?: boolean;
    activeProposalId?: string | null;
    displayItems?: any[];
    selectedIds?: string[];
    itemQuantities?: Record<string, number>;
    highlightedSkuId?: string;
    highlightedCiteId?: string;
    knownItems?: any[];
    knownCitations?: any[];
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
    fallbackOrderCard?: { loading: boolean; orders: GenUiOrderSummary[] } | null;
    isMobile?: boolean;
    historicalCollapsed?: boolean;
  }>(),
  {
    streaming: false,
    activeOwner: false,
    activeProposalId: null,
    displayItems: () => [],
    selectedIds: () => [],
    itemQuantities: () => ({}),
    highlightedSkuId: '',
    highlightedCiteId: '',
    knownItems: () => [],
    knownCitations: () => [],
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
    fallbackOrderCard: null,
    isMobile: false,
    historicalCollapsed: false,
  },
);

defineEmits<{
  toggle: [skuId: string];
  detail: [item: any];
  'swap-item': [item: any];
  'like-item': [item: any];
  prompt: [query: string];
  reject: [];
  confirm: [payload?: { selectedSkuIds: string[]; itemQuantities: Record<string, number> }];
  cart: [];
  'open-orders': [];
  'open-order': [orderId: string];
  'open-canvas': [tab: 'proposal' | 'compare' | 'bag'];
  'inspect-sku': [skuId: string, label: string];
  'inspect-cite': [citeId: string, label: string];
  'sync-draft': [payload: { selectedSkuIds: string[]; itemQuantities: Record<string, number> }];
  'assistant-action': [payload: { prompt: string; variables?: Record<string, unknown> }];
}>();

const hasProposalCardsBlock = computed(() =>
  props.blocks.some(
    (b) =>
      b &&
      b.kind === 'ui' &&
      (b.component === 'proposal_cards' || b.component === 'intelligent_ui') &&
      b.status !== 'dropped',
  ),
);

const hasCompareMatrixBlock = computed(() =>
  props.blocks.some(
    (b) => b && b.kind === 'ui' && b.component === 'compare_matrix' && b.status !== 'dropped',
  ),
);

/**
 * 当本条消息已包含 proposal_cards 时，预算条已统一收敛进底部 52px 动作栏，
 * 自动抑制独立的 budget_meter 重复卡片堆叠，保证单回合高度克制。
 */
const visibleBlocks = computed(() =>
  props.blocks.filter((b) => {
    if (!b || b.status === 'dropped') return false;
    if (hasProposalCardsBlock.value && b.kind === 'ui' && b.component === 'budget_meter') {
      return false;
    }
    return true;
  }),
);

const compactCompareEnabled = computed(() => shouldUseCompactCompareStrip(visibleBlocks.value));

function compactCompareSummary(block: GenUiBlock): CompareMatrixStripSummary | null {
  if (!compactCompareEnabled.value) return null;
  if (block.kind !== 'ui' || block.component !== 'compare_matrix' || block.status === 'skeleton') {
    return null;
  }
  return summarizeCompareMatrixStrip(block);
}

function isBlockStreaming(block: GenUiBlock, index: number): boolean {
  if (block.kind !== 'markdown') return false;
  if (block.status === 'streaming') return true;
  return Boolean(props.streaming && index === visibleBlocks.value.length - 1);
}

function isWideBreakoutBlock(block: GenUiBlock): boolean {
  if (compactCompareSummary(block)) return false;
  return (
    block.kind === 'ui' &&
    (block.component === 'proposal_cards' ||
      block.component === 'compare_matrix' ||
      block.component === 'intelligent_ui')
  );
}

function isHydratedUiBlock(block: GenUiBlock): boolean {
  return block.kind === 'ui' && block.status !== 'skeleton';
}
</script>

<template>
  <div class="genui-block-stream">
    <template v-for="(block, idx) in visibleBlocks" :key="block.id">
      <div v-if="compactCompareSummary(block)" class="genui-block-slot is-ui-hydrated">
        <div class="genui-compare-strip" role="region" aria-label="参数对比摘要">
          <div class="genui-compare-strip-copy">
            <span class="genui-widget-badge is-live">参数对比</span>
            <span class="genui-compare-strip-text">{{
              compactCompareSummary(block)?.summaryText
            }}</span>
          </div>
          <button
            type="button"
            class="genui-compare-strip-btn"
            @click="$emit('open-canvas', 'compare')"
          >
            {{ isMobile ? '展开画布对比 ↗' : '在画布展开对比 ↗' }}
          </button>
        </div>
      </div>

      <div
        v-else-if="resolveGenUiComponent(block)"
        class="genui-block-slot"
        :class="{
          'is-breakout-wide': isWideBreakoutBlock(block),
          'is-ui-hydrated': isHydratedUiBlock(block),
        }"
      >
        <component
          :is="resolveGenUiComponent(block)"
          :key="blockComponentKey(block)"
          :block="block"
          :streaming="isBlockStreaming(block, idx)"
          :active-owner="activeOwner"
          :active-proposal-id="activeProposalId"
          :display-items="displayItems"
          :selected-ids="selectedIds"
          :item-quantities="itemQuantities"
          :highlighted-sku-id="highlightedSkuId"
          :highlighted-cite-id="highlightedCiteId"
          :known-items="knownItems"
          :known-citations="knownCitations"
          :total="total"
          :live-total-cent="total"
          :live-budget-max-cent="budgetMaxCent"
          :feedback="feedback"
          :preview="preview"
          :thinking="thinking"
          :live-stream="liveStream"
          :disabled="thinking"
          :confirming="confirming"
          :rejecting="rejecting"
          :proposal-status="proposalStatus"
          :budget-max-cent="budgetMaxCent"
          :expires-at="expiresAt"
          :fallback-order-card="fallbackOrderCard"
          :hide-budget-bar="false"
          :hide-compare-toggle="hasCompareMatrixBlock"
          :is-mobile="isMobile"
          :historical-collapsed="historicalCollapsed"
          @toggle="$emit('toggle', $event)"
          @detail="$emit('detail', $event)"
          @swap-item="$emit('swap-item', $event)"
          @like-item="$emit('like-item', $event)"
          @prompt="$emit('prompt', $event)"
          @reject="$emit('reject')"
          @confirm="$emit('confirm', $event)"
          @cart="$emit('cart')"
          @open-orders="$emit('open-orders')"
          @open-order="$emit('open-order', $event)"
          @open-canvas="$emit('open-canvas', $event)"
          @inspect-sku="(id: string, lbl: string) => $emit('inspect-sku', id, lbl)"
          @inspect-cite="(id: string, lbl: string) => $emit('inspect-cite', id, lbl)"
          @sync-draft="
            (payload: { selectedSkuIds: string[]; itemQuantities: Record<string, number> }) =>
              $emit('sync-draft', payload)
          "
          @assistant-action="$emit('assistant-action', $event)"
        />
      </div>
    </template>
  </div>
</template>
