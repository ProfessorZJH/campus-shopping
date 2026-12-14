<script setup lang="ts">
import type { Citation, ProposalItem } from '../services/api-types';
import { formatDisplayCitationTitle } from '../services/guide-helpers';

defineProps<{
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
</script>

<template>
  <section
    v-if="thinking && citations.length"
    class="guide-preview-strip"
    aria-label="实时知识引用预览"
  >
    <div class="guide-preview-citations">
      <span v-for="(c, idx) in citations" :key="c.documentId || idx" class="guide-preview-cite">
        <Icon name="book" :size="12" />
        <span>{{ formatDisplayCitationTitle(c.title) || '门店规则参考' }}</span>
      </span>
    </div>
  </section>
</template>
