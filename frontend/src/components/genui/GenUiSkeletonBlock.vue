<script setup lang="ts">
import { computed } from 'vue';
import type { GenUiBlock } from './types';

const props = defineProps<{
  block?: GenUiBlock;
  blockType?: string;
}>();

const SKELETON_META: Record<string, { badge: string; hint: string; shape: string }> = {
  budget_meter: {
    badge: '预算实时核验',
    hint: '正在按实时报价核算预算进度…',
    shape: 'bar',
  },
  compare_matrix: {
    badge: '现货横向对比',
    hint: '正在拉取多款现货规格、实时单价与库存…',
    shape: 'matrix',
  },
  proposal_cards: {
    badge: '可加购现货方案',
    hint: '正在从交易库实时复验在售价格与库存…',
    shape: 'cards',
  },
  clarify_selector: {
    badge: '需求偏好选择',
    hint: '正在生成快捷筛选选项…',
    shape: 'chips',
  },
  order_status: {
    badge: '实时订单进度',
    hint: '正在同步您的校内自提订单状态…',
    shape: 'rows',
  },
  citation_cards: {
    badge: '门店规则核验',
    hint: '正在核验已授权门店规则引用…',
    shape: 'chips',
  },
};

const meta = computed(
  () =>
    SKELETON_META[String(props.blockType || props.block?.component || '')] || {
      badge: '智能组件',
      hint: '正在实时核验数据并渲染组件…',
      shape: 'cards',
    },
);
</script>

<template>
  <section
    class="genui-skeleton-card"
    :class="'is-shape-' + meta.shape"
    role="status"
    aria-busy="true"
    :aria-label="meta.hint"
  >
    <header class="genui-skeleton-head">
      <span class="genui-skeleton-dot" aria-hidden="true"></span>
      <span class="genui-widget-badge">{{ meta.badge }}</span>
      <small class="genui-skeleton-hint">{{ meta.hint }}</small>
    </header>

    <div v-if="meta.shape === 'bar'" class="genui-skeleton-bar-wrap" aria-hidden="true">
      <div class="genui-shimmer is-bar"></div>
      <div class="genui-shimmer is-sub"></div>
    </div>

    <div v-else-if="meta.shape === 'matrix'" class="genui-skeleton-matrix" aria-hidden="true">
      <div class="genui-shimmer is-row"></div>
      <div class="genui-shimmer is-row"></div>
      <div class="genui-shimmer is-row is-short"></div>
    </div>

    <div v-else-if="meta.shape === 'chips'" class="genui-skeleton-chips" aria-hidden="true">
      <span class="genui-shimmer is-chip"></span>
      <span class="genui-shimmer is-chip"></span>
      <span class="genui-shimmer is-chip"></span>
    </div>

    <div v-else class="genui-skeleton-grid" aria-hidden="true">
      <div class="genui-skeleton-tile">
        <div class="genui-shimmer is-thumb"></div>
        <div class="genui-shimmer is-line"></div>
        <div class="genui-shimmer is-line is-short"></div>
      </div>
      <div class="genui-skeleton-tile">
        <div class="genui-shimmer is-thumb"></div>
        <div class="genui-shimmer is-line"></div>
        <div class="genui-shimmer is-line is-short"></div>
      </div>
    </div>
  </section>
</template>
