<script setup lang="ts">
import { computed, provide, ref, watch } from 'vue';
import type { GenUiBlock } from '../../components/genui/types';
import { parseOpenUiOmega } from '../protocol/openuiParser';
import {
  createOmegaMessageStore,
  type OmegaAuthoritativeItem,
  type OmegaAuthorityPayload,
} from '../store/omegaMessageStore';
import { OMEGA_HIGHLIGHT_KEY } from '../components/omegaUiHelpers';
import OmegaNodeRenderer from './OmegaNodeRenderer.vue';

const props = withDefaults(
  defineProps<{
    block: GenUiBlock;
    streaming?: boolean;
    activeOwner?: boolean;
    knownItems?: any[];
    knownCitations?: any[];
    budgetMaxCent?: number | null;
    proposalStatus?: string;
    activeProposalId?: string | null;
    expiresAt?: string | null;
    confirming?: boolean;
    thinking?: boolean;
  }>(),
  {
    streaming: false,
    activeOwner: false,
    knownItems: () => [],
    knownCitations: () => [],
    budgetMaxCent: null,
    proposalStatus: 'PENDING',
    activeProposalId: null,
    expiresAt: null,
    confirming: false,
    thinking: false,
  },
);

const emit = defineEmits<{
  confirm: [
    payload?: {
      selectedSkuIds: string[];
      itemQuantities: Record<string, number>;
      proposalId?: string | null;
      proposalRevision?: string | null;
      totalCent?: number;
    },
  ];
  reject: [];
  prompt: [query: string];
  detail: [item: any];
  'swap-item': [item: any];
  'open-canvas': [tab: 'proposal' | 'compare' | 'bag'];
  'inspect-sku': [skuId: string, label: string];
  'inspect-cite': [citeId: string, label: string];
}>();

function buildAuthorityPayload(): Partial<OmegaAuthorityPayload> {
  const blockAuthority =
    props.block.props?.authority && typeof props.block.props.authority === 'object'
      ? props.block.props.authority
      : {};
  const itemsBySku: Record<string, OmegaAuthoritativeItem> = {};

  if (blockAuthority.itemsBySku && typeof blockAuthority.itemsBySku === 'object') {
    Object.assign(itemsBySku, blockAuthority.itemsBySku);
  }
  for (const raw of props.knownItems || []) {
    if (!raw || !raw.skuId || itemsBySku[raw.skuId]) continue;
    itemsBySku[raw.skuId] = {
      skuId: String(raw.skuId),
      productId: String(raw.productId || ''),
      merchantId: String(raw.merchantId || ''),
      merchantName: String(raw.merchantName || raw.storeName || '校内严选店'),
      storeName: String(raw.storeName || raw.merchantName || '校内严选店'),
      title: String(raw.title || ''),
      specKey: String(raw.specKey || ''),
      categoryCode: String(raw.categoryCode || ''),
      categoryName: String(raw.categoryName || ''),
      imageUrl: String(raw.imageUrl || ''),
      priceCent: Number(raw.priceCent) || 0,
      available: Number(raw.available) || 0,
      quoteVersion: Number(raw.quoteVersion) || 0,
      tradable: (Number(raw.priceCent) || 0) > 0 && (Number(raw.available) || 0) > 0,
      attributes: raw.attributes && typeof raw.attributes === 'object' ? raw.attributes : {},
    };
  }

  const citationsByDocId: Record<string, { documentId: string; title: string; snippet: string }> =
    {};
  if (blockAuthority.citationsByDocId && typeof blockAuthority.citationsByDocId === 'object') {
    Object.assign(citationsByDocId, blockAuthority.citationsByDocId);
  }
  for (const c of props.knownCitations || []) {
    if (!c || !c.documentId || citationsByDocId[c.documentId]) continue;
    citationsByDocId[c.documentId] = {
      documentId: String(c.documentId),
      title: String(c.title || '商城规则'),
      snippet: String(c.snippet || ''),
    };
  }

  const proposalId = blockAuthority.proposalId ?? props.activeProposalId ?? null;
  const commitReady =
    Boolean(blockAuthority.commitReady || props.block.commitReady) &&
    !props.streaming &&
    !props.block.props?.streaming;

  return {
    itemsBySku,
    citationsByDocId,
    defaultSkuIds: Array.isArray(blockAuthority.defaultSkuIds) ? blockAuthority.defaultSkuIds : [],
    proposalQuantities:
      blockAuthority.proposalQuantities && typeof blockAuthority.proposalQuantities === 'object'
        ? blockAuthority.proposalQuantities
        : {},
    budgetMaxCent: blockAuthority.budgetMaxCent ?? props.budgetMaxCent ?? null,
    headcount:
      typeof blockAuthority.headcount === 'number' && blockAuthority.headcount >= 1
        ? blockAuthority.headcount
        : null,
    proposalId,
    proposalRevision:
      typeof blockAuthority.proposalRevision === 'string'
        ? blockAuthority.proposalRevision
        : proposalId
          ? `${proposalId}:v1`
          : null,
    proposalStatus: blockAuthority.proposalStatus || props.proposalStatus || 'PENDING',
    expiresAt: blockAuthority.expiresAt ?? props.expiresAt ?? null,
    commitReady,
    verificationStage: blockAuthority.verificationStage || (commitReady ? 'COMMITTED' : 'SNAPSHOT'),
    sameStoreUnavailable: Boolean(blockAuthority.sameStoreUnavailable),
  };
}

const store = createOmegaMessageStore(props.block.id, buildAuthorityPayload(), {
  onConfirmProposal: (selection) => emit('confirm', selection),
  onRequoteSelection: (requote) => emit('prompt', requote.prompt),
  onRejectProposal: () => emit('reject'),
  onFollowupPrompt: (q) => emit('prompt', q),
  onOpenDetail: (item) => emit('detail', item),
  onReplaceItem: (item) => emit('swap-item', item),
  onOpenCanvas: (tab) => emit('open-canvas', tab),
  onInspectSku: (id, label) => emit('inspect-sku', id, label),
  onInspectCite: (id, label) => emit('inspect-cite', id, label),
});

const isStreamingNow = computed(() =>
  Boolean(props.streaming || props.block.props?.streaming || props.block.status === 'streaming'),
);

const hoveredSlotId = ref<string | null>(null);
const pinnedSlotId = ref<string | null>(null);
provide(OMEGA_HIGHLIGHT_KEY, {
  hoveredSlotId,
  pinnedSlotId,
  setHovered: (slotId: string | null) => {
    hoveredSlotId.value = slotId;
  },
  togglePinned: (slotId: string) => {
    pinnedSlotId.value = pinnedSlotId.value === slotId ? null : slotId;
  },
  clearPinned: () => {
    pinnedSlotId.value = null;
  },
});

const parsed = computed(() => {
  const source =
    typeof props.block.props?.openuiSource === 'string' ? props.block.props.openuiSource : '';
  return parseOpenUiOmega(source, !isStreamingNow.value);
});

watch(
  [
    parsed,
    () => props.block.props?.authority,
    isStreamingNow,
    () => props.proposalStatus,
    () => props.activeProposalId,
  ],
  () => {
    const rev =
      typeof props.block.props?.revision === 'number' ? props.block.props.revision : undefined;
    store.syncFromPayload({
      authority: buildAuthorityPayload(),
      slotSeeds: parsed.value.slotSeeds,
      declaredBudgetCent: parsed.value.declaredBudgetCent,
      declaredHeadcount: parsed.value.declaredHeadcount,
      streaming: isStreamingNow.value,
      revision: rev,
    });
  },
  { immediate: true, deep: false },
);
</script>

<template>
  <div class="omega-root" data-testid="genui-omega-root">
    <OmegaNodeRenderer
      v-if="parsed.root"
      :node="parsed.root"
      :store="store"
      :confirming="confirming"
      :active-owner="activeOwner"
      :disabled="thinking"
    />
    <div
      v-else-if="isStreamingNow"
      class="omega-streaming-placeholder"
      role="status"
      aria-live="polite"
    >
      正在为您编排商品对比与搭配方案...
    </div>
    <div v-else class="omega-notice tone-info" role="status">
      <strong>导购视图已简化展示</strong>
      <p>当前方案暂未生成可交互卡片，您可以直接发送补充需求继续筛选。</p>
    </div>
  </div>
</template>
