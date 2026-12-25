<template>
  <section
    v-if="hasContent"
    class="buyer-thought-trace"
    :class="{ 'is-expanded': expanded, 'is-streaming': streaming }"
    data-testid="buyer-thought-trace"
  >
    <button
      type="button"
      class="btt-header"
      :aria-expanded="expanded"
      data-testid="buyer-thought-toggle"
      @click="toggle"
    >
      <span class="btt-indicator" :class="{ 'is-live': streaming }" aria-hidden="true" />
      <span class="btt-summary">{{ summaryLabel }}</span>
      <span class="btt-chevron" :class="{ 'is-open': expanded }" aria-hidden="true">▾</span>
    </button>

    <div v-if="expanded" class="btt-body" data-testid="buyer-thought-body">
      <div v-if="thoughtText" class="btt-reasoning" data-testid="buyer-thought-reasoning">
        {{ thoughtText }}
      </div>
      <ol v-if="steps.length > 0" class="btt-steps" data-testid="buyer-thought-steps">
        <li
          v-for="(step, idx) in steps"
          :key="step.callId || `${step.tool}-${idx}`"
          class="btt-step"
          :class="`status-${step.status || 'running'}`"
        >
          <span class="btt-step-dot" aria-hidden="true" />
          <div class="btt-step-main">
            <span class="btt-step-label">{{ step.label || step.tool }}</span>
            <span v-if="step.summary" class="btt-step-summary">{{ step.summary }}</span>
          </div>
          <span v-if="typeof step.durationMs === 'number'" class="btt-step-ms">
            {{ step.durationMs }}ms
          </span>
        </li>
      </ol>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';

export interface BuyerToolStep {
  callId?: string;
  tool: string;
  label: string;
  summary?: string;
  durationMs?: number;
  status?: 'running' | 'ok' | 'empty' | 'rejected';
}

const props = withDefaults(
  defineProps<{
    thoughtText?: string;
    steps?: BuyerToolStep[];
    streaming?: boolean;
    answerStarted?: boolean;
    durationMs?: number | null;
  }>(),
  {
    thoughtText: '',
    steps: () => [],
    streaming: false,
    answerStarted: false,
    durationMs: null,
  },
);

const userToggled = ref(false);
const expanded = ref(Boolean(props.streaming && !props.answerStarted));

watch(
  () => [props.streaming, props.answerStarted] as const,
  ([isStreaming, hasAnswer]) => {
    if (userToggled.value) return;
    if (hasAnswer) {
      expanded.value = false;
    } else if (isStreaming) {
      expanded.value = true;
    }
  },
  { immediate: true },
);

const hasContent = computed(() => Boolean(props.thoughtText?.trim() || props.steps.length > 0));

const summaryLabel = computed(() => {
  const count = props.steps.length;
  const sec =
    typeof props.durationMs === 'number' && props.durationMs > 0
      ? `${(props.durationMs / 1000).toFixed(1)}s`
      : null;
  if (props.streaming && !props.answerStarted) {
    const running = [...props.steps].reverse().find((s) => s.status === 'running');
    if (running) return `买手正在执行：${running.label}`;
    return props.thoughtText ? '买手正在思考与比价…' : '买手正在核验校内现货…';
  }
  const parts: string[] = [props.thoughtText ? '买手思考与核验过程' : '买手核验轨迹'];
  if (sec) parts.push(`用时 ${sec}`);
  if (count > 0) parts.push(`核验 ${count} 步`);
  return parts.join(' · ');
});

function toggle() {
  userToggled.value = true;
  expanded.value = !expanded.value;
}
</script>
