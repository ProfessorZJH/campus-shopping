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

<style scoped>
.buyer-thought-trace {
  margin-bottom: 10px;
  border: 1px solid rgba(148, 163, 184, 0.28);
  border-radius: 12px;
  background: rgba(248, 250, 252, 0.85);
  overflow: hidden;
}

.btt-header {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border: none;
  background: transparent;
  color: #475569;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  text-align: left;
}

.btt-header:hover {
  background: rgba(226, 232, 240, 0.4);
}

.btt-indicator {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #10b981;
  flex-shrink: 0;
}

.btt-indicator.is-live {
  background: #0ea5e9;
  box-shadow: 0 0 0 3px rgba(14, 165, 233, 0.22);
}

.btt-summary {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.btt-chevron {
  transition: transform 0.18s ease;
  font-size: 11px;
  opacity: 0.7;
}

.btt-chevron.is-open {
  transform: rotate(180deg);
}

.btt-body {
  padding: 0 12px 10px;
  border-top: 1px solid rgba(148, 163, 184, 0.16);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.btt-reasoning {
  margin-top: 8px;
  max-height: 160px;
  overflow-y: auto;
  font-size: 12.5px;
  line-height: 1.55;
  color: #64748b;
  white-space: pre-wrap;
}

.btt-steps {
  list-style: none;
  margin: 6px 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.btt-step {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  font-size: 12px;
  color: #334155;
}

.btt-step-dot {
  width: 6px;
  height: 6px;
  margin-top: 5px;
  border-radius: 50%;
  background: #94a3b8;
  flex-shrink: 0;
}

.btt-step.status-ok .btt-step-dot {
  background: #10b981;
}

.btt-step.status-rejected .btt-step-dot {
  background: #f59e0b;
}

.btt-step.status-running .btt-step-dot {
  background: #0ea5e9;
}

.btt-step-main {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.btt-step-label {
  font-weight: 500;
}

.btt-step-summary {
  color: #64748b;
}

.btt-step-ms {
  font-variant-numeric: tabular-nums;
  color: #94a3b8;
  font-size: 11px;
}
</style>
