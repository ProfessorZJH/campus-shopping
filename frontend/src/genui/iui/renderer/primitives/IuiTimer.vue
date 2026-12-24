<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { SafePropValue } from '../../protocol/index.ts';

const props = withDefaults(
  defineProps<{
    id?: string;
    label?: string;
    subtitle?: string;
    statusText?: string;
    durationSec?: number;
    mode?: string; // 'focus' | 'break' | 'neutral'
    autoStart?: boolean;
    resetKey?: string | number;
    showControls?: boolean;
    startLabel?: string;
    pauseLabel?: string;
    resetLabel?: string;
    skipLabel?: string;
    size?: number;
    onToggleEventId?: string;
    onResetEventId?: string;
    onSkipEventId?: string;
    onCompleteEventId?: string;
    onTickEventId?: string;
  }>(),
  {
    durationSec: 1500,
    mode: 'focus',
    autoStart: false,
    showControls: true,
    startLabel: '开始计时',
    pauseLabel: '暂停计时',
    resetLabel: '重置',
    skipLabel: '跳过',
    size: 248,
  },
);

const emit = defineEmits<{
  (e: 'dispatch', eventId: string, payload?: SafePropValue): void;
}>();

const totalSec = computed(() => Math.max(1, Math.round(Number(props.durationSec ?? 1500) || 1500)));
const remainingMs = ref(totalSec.value * 1000);
const isRunning = ref(Boolean(props.autoStart));
const completedOnce = ref(false);

let rafId: number | null = null;
let timerId: ReturnType<typeof setInterval> | null = null;
let lastPerf = 0;

function stopClock() {
  if (rafId !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
  if (timerId !== null) {
    clearInterval(timerId);
    timerId = null;
  }
}

function advanceClock() {
  if (!isRunning.value) return;
  const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const dt = Math.max(0, now - lastPerf);
  lastPerf = now;
  const next = Math.max(0, remainingMs.value - dt);
  remainingMs.value = next;
  if (next <= 0) {
    isRunning.value = false;
    stopClock();
    if (!completedOnce.value) {
      completedOnce.value = true;
      if (props.onCompleteEventId) {
        emit('dispatch', props.onCompleteEventId, {
          durationSec: totalSec.value,
          mode: props.mode,
        });
      }
    }
  }
}

function startClock() {
  stopClock();
  if (remainingMs.value <= 0) {
    remainingMs.value = totalSec.value * 1000;
    completedOnce.value = false;
  }
  lastPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
  // Use setInterval(200ms) with performance.now() delta so it ticks reliably even in background tabs
  timerId = setInterval(advanceClock, 200);
}

function resetClock(keepRunning = false) {
  stopClock();
  remainingMs.value = totalSec.value * 1000;
  completedOnce.value = false;
  isRunning.value = keepRunning;
  if (keepRunning) startClock();
}

watch([totalSec, () => props.resetKey, () => props.mode], () => {
  resetClock(Boolean(props.autoStart));
});

watch(
  () => props.autoStart,
  (next) => {
    if (next && !isRunning.value) {
      isRunning.value = true;
      startClock();
    } else if (!next && isRunning.value) {
      isRunning.value = false;
      stopClock();
    }
  },
);

onMounted(() => {
  if (isRunning.value) startClock();
});

onBeforeUnmount(() => {
  stopClock();
});

function handleToggle() {
  if (isRunning.value) {
    advanceClock();
    isRunning.value = false;
    stopClock();
  } else {
    isRunning.value = true;
    startClock();
  }
  if (props.onToggleEventId) {
    emit('dispatch', props.onToggleEventId, {
      running: isRunning.value,
      remainingSec: Math.ceil(remainingMs.value / 1000),
    });
  }
}

function handleReset() {
  resetClock(false);
  if (props.onResetEventId) {
    emit('dispatch', props.onResetEventId, { remainingSec: totalSec.value });
  }
}

function handleSkip() {
  stopClock();
  isRunning.value = false;
  remainingMs.value = 0;
  if (props.onSkipEventId) {
    emit('dispatch', props.onSkipEventId, { skippedFromSec: totalSec.value, mode: props.mode });
  } else if (props.onCompleteEventId) {
    emit('dispatch', props.onCompleteEventId, { skipped: true, mode: props.mode });
  }
}

const remainingSec = computed(() => Math.ceil(remainingMs.value / 1000));
const displayTime = computed(() => {
  const s = remainingSec.value;
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  return hrs > 0 ? `${hrs}:${mm}:${ss}` : `${mm}:${ss}`;
});

const progressFrac = computed(() => {
  const totalMs = totalSec.value * 1000;
  if (totalMs <= 0) return 0;
  return Math.max(0, Math.min(1, 1 - remainingMs.value / totalMs));
});
const progressPct = computed(() => Math.round(progressFrac.value * 100));

// SVG ring geometry
const vb = 260;
const cx = 130;
const cy = 130;
const r = 108;
const circ = 2 * Math.PI * r;
const dashOffset = computed(() => circ * (1 - progressFrac.value));
// Progress knob sits accurately at top (-90deg) + progressFrac * 360deg
const knobPos = computed(() => {
  const angle = -Math.PI / 2 + progressFrac.value * Math.PI * 2;
  return {
    x: cx + r * Math.cos(angle),
    y: cy + r * Math.sin(angle),
  };
});

const accentColor = computed(() => {
  if (props.mode === 'break') return '#10a37f';
  if (props.mode === 'neutral') return '#2563eb';
  return '#dc5b4b'; // OpenAI Pomodoro 经典克制珊瑚朱红
});

const modeLabel = computed(() => {
  if (props.label) return props.label;
  if (props.mode === 'break') return 'BREAK TIME';
  if (props.mode === 'neutral') return 'COUNTDOWN';
  return 'FOCUS TIME';
});

const resolvedStatus = computed(() => {
  if (props.statusText) return props.statusText;
  if (remainingSec.value <= 0) return '已完成本段';
  if (isRunning.value) return props.mode === 'break' ? '放松呼吸' : '保持专注';
  if (progressFrac.value > 0) return '已暂停';
  return '准备开始';
});
</script>

<template>
  <div
    class="iui-timer"
    :class="[`is-${mode || 'focus'}`, { 'is-running': isRunning }]"
    :data-iui-id="id"
    data-iui-component="Timer"
    :data-timer-running="String(isRunning)"
    :data-timer-remaining="remainingSec"
  >
    <div class="iui-timer__ring-wrap" :style="{ width: `${Math.max(180, Math.min(300, size))}px` }">
      <svg
        :viewBox="`0 0 ${vb} ${vb}`"
        class="iui-timer__svg"
        role="img"
        :aria-label="`${modeLabel} ${displayTime}`"
      >
        <!-- 底层淡灰极细轨道 -->
        <circle
          :cx="cx"
          :cy="cy"
          :r="r"
          fill="none"
          stroke="rgba(15,23,42,0.065)"
          stroke-width="10"
        />
        <!-- 动态进度弧线 -->
        <circle
          :cx="cx"
          :cy="cy"
          :r="r"
          fill="none"
          :stroke="accentColor"
          stroke-width="10"
          stroke-linecap="round"
          :stroke-dasharray="circ"
          :stroke-dashoffset="dashOffset"
          :transform="`rotate(-90 ${cx} ${cy})`"
          class="iui-timer__arc"
        />
        <!-- 顶部精确指示圆点（与 OpenAI 番茄钟一致的物理锚点） -->
        <circle :cx="knobPos.x" :cy="knobPos.y" r="6.5" :fill="accentColor" fill-opacity="0.18" />
        <circle :cx="knobPos.x" :cy="knobPos.y" r="4.5" :fill="accentColor" />
      </svg>

      <div class="iui-timer__center">
        <span class="iui-timer__kicker">{{ modeLabel }}</span>
        <strong class="iui-timer__clock" data-testid="timer-clock">{{ displayTime }}</strong>
        <span class="iui-timer__pct">已完成 {{ progressPct }}%</span>
        <span v-if="subtitle || resolvedStatus" class="iui-timer__state">
          {{ subtitle || resolvedStatus }}
        </span>
      </div>
    </div>

    <div v-if="showControls" class="iui-timer__controls">
      <button
        type="button"
        class="iui-btn iui-timer__btn-side"
        data-testid="timer-reset-btn"
        @click="handleReset"
      >
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.9"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
          <path d="M3 3v5h5" />
        </svg>
        <span>{{ resetLabel }}</span>
      </button>

      <button
        type="button"
        class="iui-btn iui-btn--primary iui-timer__btn-main"
        data-testid="timer-toggle-btn"
        @click="handleToggle"
      >
        <svg
          v-if="isRunning"
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="9" />
          <line x1="10" x2="10" y1="9" y2="15" />
          <line x1="14" x2="14" y1="9" y2="15" />
        </svg>
        <svg
          v-else
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="9" />
          <polygon points="10 8.5 16 12 10 15.5 10 8.5" fill="currentColor" stroke="none" />
        </svg>
        <span>{{ isRunning ? pauseLabel : startLabel }}</span>
      </button>

      <button
        type="button"
        class="iui-btn iui-timer__btn-side"
        data-testid="timer-skip-btn"
        @click="handleSkip"
      >
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.9"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <polygon points="5 5 15 12 5 19 5 5" />
          <line x1="19" x2="19" y1="5" y2="19" />
        </svg>
        <span>{{ skipLabel }}</span>
      </button>
    </div>
  </div>
</template>
