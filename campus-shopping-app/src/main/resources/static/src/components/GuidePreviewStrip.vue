<script setup lang="ts">
import ProductImage from './ProductImage.vue';
import { money, shopName } from '../services/store.js';
import type { Citation, ProposalItem } from '../services/api-types';

const props = defineProps<{
  thinking: boolean;
  reconnecting: boolean;
  cancelRequested: boolean;
  stage: string;
  stageLabel: string;
  progress: number;
  items: ProposalItem[];
  citations: Citation[];
}>();

defineEmits<{
  detail: [item: ProposalItem];
}>();

function displayStageText(): string {
  if (props.reconnecting) return '网络波动，正在恢复会话…';
  if (props.cancelRequested) return '正在停止生成…';
  return props.stageLabel || '正在为你挑选商品…';
}
</script>

<template>
  <section
    v-if="thinking || items.length || citations.length"
    class="guide-preview-strip"
    aria-label="实时导购进度与候选预览"
  >
    <div v-if="thinking" class="guide-stage-bar" role="status" aria-live="polite">
      <span class="guide-stage-pill" :class="'stage-' + (stage || 'recall')">
        <i class="guide-stage-dot" aria-hidden="true"></i>
        <strong>{{ displayStageText() }}</strong>
      </span>
      <span v-if="items.length" class="guide-stage-meta">
        <Icon name="shield" :size="12" /> 已核验 {{ items.length }} 款现货
      </span>
      <span v-else-if="progress > 0" class="guide-stage-meta">实时流传输中</span>
    </div>

    <div v-if="items.length" class="guide-preview-cards">
      <div class="guide-preview-head">
        <div>
          <strong>现货候选抢先看</strong>
          <small>价格与库存已实时复验，回答生成完毕后可直接勾选加购</small>
        </div>
        <span class="guide-preview-badge">{{ items.length }} 款</span>
      </div>
      <div class="guide-preview-grid">
        <article v-for="item in items" :key="item.skuId" class="guide-preview-card">
          <div class="guide-preview-thumb">
            <ProductImage :src="item.imageUrl" :alt="item.title" />
          </div>
          <div class="guide-preview-copy">
            <span class="guide-preview-shop">
              {{ item.merchantName || (item.merchantId ? shopName(item.merchantId) : '校内门店') }}
            </span>
            <strong>{{ item.title }}</strong>
            <small>
              {{ item.specKey }}
              <template v-if="(item.quantity || 1) > 1"> × {{ item.quantity }}</template>
            </small>
            <div class="guide-preview-foot">
              <b>{{ money(item.priceCent) }}</b>
              <button
                v-if="item.detailAvailable && item.productId"
                type="button"
                class="rec-detail-link"
                @click="$emit('detail', item)"
              >
                查看详情
              </button>
            </div>
          </div>
        </article>
      </div>
    </div>

    <div v-if="citations.length" class="guide-preview-citations">
      <span v-for="(c, idx) in citations" :key="c.documentId || idx" class="guide-preview-cite">
        <Icon name="book" :size="12" />
        <span>{{ c.title || '门店规则参考' }}</span>
      </span>
    </div>
  </section>
</template>
