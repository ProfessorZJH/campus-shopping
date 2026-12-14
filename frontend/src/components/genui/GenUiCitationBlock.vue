<script setup lang="ts">
import { computed } from 'vue';
import { formatDisplayCitationTitle } from '../../services/guide-helpers';
import type { GenUiBlock } from './types';

const props = defineProps<{
  block: GenUiBlock;
  highlightedCiteId?: string;
}>();

const citations = computed(() => {
  const raw = props.block.props?.citations;
  return Array.isArray(raw) ? raw.filter((c) => c && typeof c === 'object') : [];
});
</script>

<template>
  <div v-if="citations.length" class="citation-chips genui-citation-block">
    <details
      v-for="(citation, ci) in citations"
      :key="citation.documentId || ci"
      class="citation-chip"
      :class="{
        'is-highlighted':
          Boolean(highlightedCiteId) && String(citation.documentId || '') === highlightedCiteId,
      }"
      :open="
        Boolean(highlightedCiteId) && String(citation.documentId || '') === highlightedCiteId
          ? true
          : undefined
      "
    >
      <summary>
        <span class="citation-book-badge" aria-hidden="true">
          <Icon name="book" :size="12" />
        </span>
        <span class="citation-title-text">{{
          formatDisplayCitationTitle(citation.title) || '参考说明'
        }}</span>
        <span class="citation-chevron" aria-hidden="true">
          <Icon name="chevronDown" :size="12" />
        </span>
      </summary>
      <p v-if="citation.snippet">{{ citation.snippet }}</p>
    </details>
  </div>
</template>
