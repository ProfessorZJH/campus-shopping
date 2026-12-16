<script setup lang="ts">
import { formatDisplayCitationTitle, type RichInlineSegment } from '../../services/guide-helpers';

defineProps<{
  segments: RichInlineSegment[];
  skuPriceLabel: (skuId?: string) => string;
  skuHintTitle: (skuId?: string, label?: string) => string;
  citeIndexLabel: (citeId?: string) => string;
}>();

defineEmits<{
  'inspect-sku': [skuId: string, label: string];
  'inspect-cite': [citeId: string, label: string];
  'hover-sku': [payload: { skuId: string; label: string; event: Event }];
  'leave-sku': [];
}>();
</script>

<template>
  <template v-for="(seg, si) in segments" :key="si">
    <button
      v-if="seg.kind === 'sku'"
      type="button"
      class="ai-inline-sku-chip"
      :title="skuHintTitle(seg.entityId, seg.text)"
      @click="$emit('inspect-sku', seg.entityId || '', seg.text)"
      @mouseenter="
        $emit('hover-sku', { skuId: seg.entityId || '', label: seg.text, event: $event })
      "
      @focus="$emit('hover-sku', { skuId: seg.entityId || '', label: seg.text, event: $event })"
      @mouseleave="$emit('leave-sku')"
      @blur="$emit('leave-sku')"
    >
      <span>{{ seg.text }}</span>
      <em v-if="skuPriceLabel(seg.entityId)" class="ai-inline-sku-price">
        {{ skuPriceLabel(seg.entityId) }}
      </em>
    </button>
    <button
      v-else-if="seg.kind === 'cite'"
      type="button"
      class="ai-inline-cite-chip"
      :title="formatDisplayCitationTitle(seg.text)"
      @click="
        $emit('inspect-cite', seg.entityId || '', formatDisplayCitationTitle(seg.text) || seg.text)
      "
    >
      [{{ citeIndexLabel(seg.entityId) }}]
    </button>
    <strong v-else-if="seg.kind === 'bold'" class="chat-bold-token">{{ seg.text }}</strong>
    <em v-else-if="seg.kind === 'italic'" class="chat-italic-token">{{ seg.text }}</em>
    <code v-else-if="seg.kind === 'code'" class="chat-inline-code">{{ seg.text }}</code>
    <span v-else-if="seg.kind === 'price'" class="chat-price-token">{{ seg.text }}</span>
    <template v-else>{{ seg.text }}</template>
  </template>
</template>
