<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue';
import {
  parseRichBlocks,
  resolveEditorialCategoryTheme,
  type RichBlock,
} from '../../services/guide-helpers';
import { shopName } from '../../services/store.js';
import GenUiRichSegments from './GenUiRichSegments.vue';
import type { GenUiBlock } from './types';

interface KnownSkuItem {
  skuId?: string;
  title?: string;
  priceCent?: number;
  merchantId?: string;
  merchantName?: string;
  available?: number | null;
  stockText?: string;
  badge?: string;
  imageUrl?: string;
  product?: { imageUrl?: string };
  categoryCode?: string;
  categoryName?: string;
  specKey?: string;
}

interface SkuHoverPopoverState {
  skuId: string;
  label: string;
  item: KnownSkuItem;
  top: number;
  left: number;
  placement: 'above' | 'below';
}

const props = withDefaults(
  defineProps<{
    block: GenUiBlock;
    streaming?: boolean;
    knownItems?: KnownSkuItem[];
    knownCitations?: Array<{ documentId?: string; title?: string; snippet?: string }>;
  }>(),
  {
    streaming: false,
    knownItems: () => [],
    knownCitations: () => [],
  },
);

const emit = defineEmits<{
  'inspect-sku': [skuId: string, label: string];
  'inspect-cite': [citeId: string, label: string];
}>();

const lines = computed<RichBlock[]>(() => parseRichBlocks(String(props.block.text || '')));
const showCursor = computed(() => Boolean(props.streaming || props.block.status === 'streaming'));

const itemBySku = computed(() => {
  const map = new Map<string, KnownSkuItem>();
  for (const item of props.knownItems || []) {
    if (item?.skuId) map.set(String(item.skuId), item);
  }
  return map;
});

function formatMoney(cent?: number | null): string {
  const n = Number(cent || 0);
  if (!Number.isFinite(n) || n <= 0) return '';
  return `¥${(n / 100).toFixed(2)}`;
}

function skuPriceLabel(skuId?: string): string {
  if (!skuId) return '';
  const hit = itemBySku.value.get(skuId);
  return hit ? formatMoney(hit.priceCent) : '';
}

function skuHintTitle(skuId?: string, label?: string): string {
  if (!skuId) return label || '查看商品';
  const hit = itemBySku.value.get(skuId);
  if (!hit) return `${label || '商品'} · 点击在右侧画布查看`;
  const price = formatMoney(hit.priceCent);
  const storePart = hit.merchantName ? ` · ${hit.merchantName}` : '';
  return `${hit.title || label}${price ? ` ${price}` : ''}${storePart} · 点击查看`;
}

function citeIndexLabel(citeId?: string): string {
  if (!citeId) return '1';
  const idx = (props.knownCitations || []).findIndex(
    (c) => String(c?.documentId || '') === String(citeId),
  );
  return idx >= 0 ? String(idx + 1) : '引';
}

function isTrailingInlineBlock(block: RichBlock | undefined): boolean {
  if (!block) return false;
  return (
    block.kind === 'paragraph' ||
    block.kind === 'bullet' ||
    block.kind === 'knowledge' ||
    block.kind === 'heading' ||
    block.kind === 'blockquote'
  );
}

const showDetachedCursor = computed(() => {
  if (!showCursor.value) return false;
  if (!lines.value.length) return true;
  return !isTrailingInlineBlock(lines.value[lines.value.length - 1]);
});

// 悬停/聚焦 [[sku:...]] 预览浮卡（纯安全模板，自动视口边界钳位，支持 Esc 与移出关闭）
const hoveredSku = ref<SkuHoverPopoverState | null>(null);
const brokenThumbSrc = ref('');
let hideTimerId: ReturnType<typeof setTimeout> | null = null;
let escListenerBound = false;

function clearHideTimer() {
  if (hideTimerId !== null) {
    clearTimeout(hideTimerId);
    hideTimerId = null;
  }
}

function onPopoverEscape(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    closeHoverCard();
  }
}

function bindEscapeListener() {
  if (escListenerBound || typeof window === 'undefined') return;
  window.addEventListener('keydown', onPopoverEscape);
  escListenerBound = true;
}

function unbindEscapeListener() {
  if (!escListenerBound || typeof window === 'undefined') return;
  window.removeEventListener('keydown', onPopoverEscape);
  escListenerBound = false;
}

function closeHoverCard() {
  clearHideTimer();
  hoveredSku.value = null;
  unbindEscapeListener();
}

function scheduleHideHoverCard() {
  clearHideTimer();
  hideTimerId = setTimeout(() => {
    closeHoverCard();
  }, 140);
}

function onHoverSku(payload: { skuId: string; label: string; event: Event }) {
  clearHideTimer();
  if (!payload.skuId || typeof window === 'undefined') return;
  if (window.innerWidth <= 768) return;
  const hit = itemBySku.value.get(payload.skuId);
  if (!hit) return;
  const target = payload.event?.currentTarget as HTMLElement | null;
  if (!target || typeof target.getBoundingClientRect !== 'function') return;
  const rect = target.getBoundingClientRect();
  const cardWidth = 272;
  const cardHeight = 136;
  const vw = window.innerWidth || 1280;
  const placement: 'above' | 'below' = rect.top >= cardHeight + 18 ? 'above' : 'below';
  const top = placement === 'above' ? Math.max(12, rect.top - 8) : rect.bottom + 8;
  const centeredLeft = rect.left + rect.width / 2 - cardWidth / 2;
  const left = Math.max(12, Math.min(vw - cardWidth - 12, centeredLeft));
  brokenThumbSrc.value = '';
  hoveredSku.value = {
    skuId: payload.skuId,
    label: payload.label,
    item: hit,
    top,
    left,
    placement,
  };
  bindEscapeListener();
}

function onInspectFromChip(skuId: string, label: string) {
  closeHoverCard();
  emit('inspect-sku', skuId, label);
}

function hoverThumbUrl(item: KnownSkuItem): string {
  const url = String(item.imageUrl || item.product?.imageUrl || '').trim();
  if (!url || url === brokenThumbSrc.value) return '';
  return url;
}

function hoverTheme(item: KnownSkuItem) {
  return resolveEditorialCategoryTheme(item.categoryCode || item.categoryName, item.title);
}

function hoverStockLabel(item: KnownSkuItem): string {
  if (item.stockText && String(item.stockText).trim()) return String(item.stockText).trim();
  if (typeof item.available === 'number' && Number.isFinite(item.available)) {
    if (item.available <= 0) return '暂时缺货';
    if (item.available <= 9) return `仅剩 ${item.available} 件`;
    return `现货 ${item.available} 件`;
  }
  return '校内现货';
}

function hoverStoreLabel(item: KnownSkuItem): string {
  return item.merchantName || (item.merchantId ? shopName(item.merchantId) : '校内自提点');
}

onUnmounted(() => {
  closeHoverCard();
});
</script>

<template>
  <div
    v-if="lines.length || showCursor"
    class="chat-bubble chat-prose chat-rich-lines genui-markdown-block"
    :class="{ 'chat-streaming-bubble': showCursor }"
  >
    <template v-for="(line, li) in lines" :key="li">
      <!-- Markdown 表格 -->
      <div v-if="line.kind === 'table' && line.headers?.length" class="ai-md-table-wrap">
        <table class="ai-md-table">
          <thead>
            <tr>
              <th
                v-for="(headerSegs, hi) in line.headers"
                :key="hi"
                scope="col"
                :style="{ textAlign: line.alignments?.[hi] || 'left' }"
              >
                <GenUiRichSegments
                  :segments="headerSegs"
                  :sku-price-label="skuPriceLabel"
                  :sku-hint-title="skuHintTitle"
                  :cite-index-label="citeIndexLabel"
                  @inspect-sku="onInspectFromChip"
                  @inspect-cite="(id, lbl) => $emit('inspect-cite', id, lbl)"
                  @hover-sku="onHoverSku"
                  @leave-sku="scheduleHideHoverCard"
                />
              </th>
            </tr>
          </thead>
          <tbody v-if="line.rows?.length">
            <tr v-for="(row, ri) in line.rows" :key="ri">
              <td
                v-for="(cellSegs, ci) in row"
                :key="ci"
                :style="{ textAlign: line.alignments?.[ci] || 'left' }"
              >
                <GenUiRichSegments
                  :segments="cellSegs"
                  :sku-price-label="skuPriceLabel"
                  :sku-hint-title="skuHintTitle"
                  :cite-index-label="citeIndexLabel"
                  @inspect-sku="onInspectFromChip"
                  @inspect-cite="(id, lbl) => $emit('inspect-cite', id, lbl)"
                  @hover-sku="onHoverSku"
                  @leave-sku="scheduleHideHoverCard"
                />
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- 标题（## -> h3，###/#### -> h4） -->
      <component
        :is="line.level === 2 ? 'h3' : 'h4'"
        v-else-if="line.kind === 'heading'"
        class="ai-md-heading"
        :class="'is-h' + (line.level || 3)"
      >
        <GenUiRichSegments
          :segments="line.segments"
          :sku-price-label="skuPriceLabel"
          :sku-hint-title="skuHintTitle"
          :cite-index-label="citeIndexLabel"
          @inspect-sku="onInspectFromChip"
          @inspect-cite="(id, lbl) => $emit('inspect-cite', id, lbl)"
          @hover-sku="onHoverSku"
          @leave-sku="scheduleHideHoverCard"
        />
        <span
          v-if="showCursor && li === lines.length - 1"
          class="stream-cursor"
          aria-hidden="true"
        ></span>
      </component>

      <!-- 引用块 -->
      <blockquote v-else-if="line.kind === 'blockquote'" class="ai-md-blockquote">
        <p v-for="(qSegs, qi) in line.lines || [line.segments]" :key="qi" class="ai-md-quote-line">
          <GenUiRichSegments
            :segments="qSegs"
            :sku-price-label="skuPriceLabel"
            :sku-hint-title="skuHintTitle"
            :cite-index-label="citeIndexLabel"
            @inspect-sku="onInspectFromChip"
            @inspect-cite="(id, lbl) => $emit('inspect-cite', id, lbl)"
            @hover-sku="onHoverSku"
            @leave-sku="scheduleHideHoverCard"
          />
          <span
            v-if="
              showCursor &&
              li === lines.length - 1 &&
              qi === (line.lines || [line.segments]).length - 1
            "
            class="stream-cursor"
            aria-hidden="true"
          ></span>
        </p>
      </blockquote>

      <!-- 分割线 -->
      <hr v-else-if="line.kind === 'hr'" class="ai-md-hr" />

      <!-- 围栏代码块（纯文本安全绑定，零 HTML） -->
      <div v-else-if="line.kind === 'code'" class="ai-md-code-wrap">
        <div v-if="line.language" class="ai-md-code-lang">{{ line.language }}</div>
        <pre class="ai-md-codeblock"><code>{{ line.code }}</code></pre>
      </div>

      <!-- 段落 / 有序列表 / 无序列表 / 知识来源行 -->
      <p
        v-else
        class="chat-rich-line"
        :class="{
          'chat-rich-knowledge': line.kind === 'knowledge',
          'chat-bullet-line': line.kind === 'bullet',
          'is-ordered': line.kind === 'bullet' && line.ordered,
        }"
      >
        <span v-if="line.kind === 'knowledge'" class="knowledge-source-badge" aria-hidden="true">
          <Icon name="book" :size="13" />
        </span>
        <span v-else-if="line.kind === 'bullet'" class="chat-bullet-marker" aria-hidden="true">
          {{ line.marker }}
        </span>
        <span :class="line.kind === 'knowledge' ? 'knowledge-source-text' : 'chat-line-body'">
          <GenUiRichSegments
            :segments="line.segments"
            :sku-price-label="skuPriceLabel"
            :sku-hint-title="skuHintTitle"
            :cite-index-label="citeIndexLabel"
            @inspect-sku="onInspectFromChip"
            @inspect-cite="(id, lbl) => $emit('inspect-cite', id, lbl)"
            @hover-sku="onHoverSku"
            @leave-sku="scheduleHideHoverCard"
          />
          <span
            v-if="showCursor && li === lines.length - 1"
            class="stream-cursor"
            aria-hidden="true"
          ></span>
        </span>
      </p>
    </template>

    <div v-if="showDetachedCursor" class="stream-waiting-dot-row" aria-hidden="true">
      <span class="stream-cursor is-waiting"></span>
    </div>

    <!-- 悬停/聚焦 SKU 胶囊时展示的 ChatGPT 风格浮动商品预览卡 -->
    <div
      v-if="hoveredSku"
      class="ai-sku-hover-card"
      :class="'is-' + hoveredSku.placement"
      role="tooltip"
      :style="{ top: hoveredSku.top + 'px', left: hoveredSku.left + 'px' }"
      @mouseenter="clearHideTimer"
      @mouseleave="scheduleHideHoverCard"
      @click="onInspectFromChip(hoveredSku.skuId, hoveredSku.label)"
    >
      <div class="ai-sku-hover-main">
        <div
          class="ai-sku-hover-media"
          :class="'is-tone-' + hoverTheme(hoveredSku.item).tone"
          aria-hidden="true"
        >
          <img
            v-if="hoverThumbUrl(hoveredSku.item)"
            :src="hoverThumbUrl(hoveredSku.item)"
            :alt="hoveredSku.item.title || hoveredSku.label"
            @error="brokenThumbSrc = hoverThumbUrl(hoveredSku.item)"
          />
          <span v-else class="ai-sku-hover-mono">{{ hoverTheme(hoveredSku.item).monogram }}</span>
        </div>
        <div class="ai-sku-hover-copy">
          <span v-if="hoveredSku.item.badge" class="ai-sku-hover-badge">
            {{ hoveredSku.item.badge }}
          </span>
          <strong class="ai-sku-hover-title">
            {{ hoveredSku.item.title || hoveredSku.label }}
          </strong>
          <div class="ai-sku-hover-price-row">
            <span v-if="formatMoney(hoveredSku.item.priceCent)" class="ai-sku-hover-price">
              {{ formatMoney(hoveredSku.item.priceCent) }}
            </span>
            <span class="ai-sku-hover-stock">{{ hoverStockLabel(hoveredSku.item) }}</span>
          </div>
        </div>
      </div>
      <div class="ai-sku-hover-foot">
        <span class="ai-sku-hover-store">
          <Icon name="store" :size="11" />
          <span>{{ hoverStoreLabel(hoveredSku.item) }}</span>
        </span>
        <span class="ai-sku-hover-cta">查看详情 ↗</span>
      </div>
    </div>
  </div>
</template>
