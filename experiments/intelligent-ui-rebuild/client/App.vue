<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { SandboxWorkerClient } from '../runtime/workerClient.ts';
import type { AsyncResourcePatch, ProgramUpdate } from '../shared/protocol.ts';
import IuiMessageHost, { type TimelineEntry } from './components/IuiMessageHost.vue';
import OpenUiRouteBHost from './components/OpenUiRouteBHost.vue';
import { SCENARIOS } from '../scenarios/index.ts';
import { OPENUI_COMPARISON_TASKS } from '../comparison/scenarios-openui.ts';

const workerClient = new SandboxWorkerClient();

const sandboxReady = ref(false);
const sandboxInitMs = ref(0);
const activeScenarioId = ref<string>('counter');
const activeMessageId = ref<string>('msg-main-1');
const streamStatus = ref<'idle' | 'streaming' | 'barrier_waiting' | 'completed' | 'error'>('idle');
const activeStreamId = ref<string | null>(null);
const showSourceEditor = ref(false);
const customSource = ref<string>(SCENARIOS[0].source);

const timeline = ref<TimelineEntry[]>([]);
const lastMetrics = ref({
  programVersion: 0,
  compileMs: 0,
  execMs: 0,
  lastInteractionPaintMs: 0,
  cachedBlocks: 0,
  recompiledBlocks: 0,
  stateKeys: [] as string[],
});

const mainHostRef = ref<InstanceType<typeof IuiMessageHost> | null>(null);
const secondaryHostRef = ref<InstanceType<typeof IuiMessageHost> | null>(null);
const routeBHostRef = ref<InstanceType<typeof OpenUiRouteBHost> | null>(null);
const showIsolationDemo = ref(false);
const showRouteBPanel = ref(false);

let currentEventSource: EventSource | null = null;
const longTaskDurations: number[] = [];

function pushTimeline(entry: TimelineEntry) {
  timeline.value.push(entry);
  if (timeline.value.length > 200) {
    timeline.value.shift();
  }
}

function closeStream() {
  if (currentEventSource) {
    currentEventSource.close();
    currentEventSource = null;
  }
}

async function compileAndLoadSource(source: string, messageId?: string) {
  closeStream();
  streamStatus.value = 'idle';
  activeStreamId.value = null;
  const prevMsgId = activeMessageId.value;
  const targetMsgId = messageId ?? `msg-${Date.now()}`;
  if (prevMsgId && prevMsgId !== targetMsgId) {
    void workerClient.disposeMessage(prevMsgId);
  }
  activeMessageId.value = targetMsgId;
  customSource.value = source;

  const resp = await fetch('/api/compile', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messageId: targetMsgId, source }),
  });
  const data = (await resp.json()) as ProgramUpdate & { error?: string; message?: string };
  if (!resp.ok) {
    pushTimeline({
      ts: performance.now(),
      kind: 'error',
      detail: `Server compile rejected: ${data.message ?? resp.statusText}`,
    });
    return;
  }
  await mainHostRef.value?.applyProgramUpdate(data);
  streamStatus.value = 'completed';
}

async function selectScenario(scenarioId: string) {
  const sc = SCENARIOS.find((s) => s.id === scenarioId);
  if (!sc) return;
  activeScenarioId.value = sc.id;
  timeline.value = [];
  if (sc.hasBarrierAfterBatch !== undefined) {
    await startStreamingScenario(sc.id, true);
  } else {
    await compileAndLoadSource(sc.source, `msg-${sc.id}-${Date.now()}`);
  }
}

async function startStreamingScenario(
  scenarioId: string,
  useBarrier: boolean,
  opts?: { componentDelayMs?: number; completionDelayMs?: number; asyncLatencyMs?: number },
) {
  closeStream();
  timeline.value = [];
  const prevMsgId = activeMessageId.value;
  const streamId = `s-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const messageId = `msg-${streamId}`;
  if (prevMsgId && prevMsgId !== messageId) {
    void workerClient.disposeMessage(prevMsgId);
  }
  activeScenarioId.value = scenarioId;
  activeStreamId.value = streamId;
  activeMessageId.value = messageId;
  streamStatus.value = 'streaming';

  const sc = SCENARIOS.find((s) => s.id === scenarioId);
  if (sc) customSource.value = sc.source;

  const qs = new URLSearchParams({
    scenario: scenarioId,
    streamId,
    messageId,
    barrier: String(useBarrier),
    chunkDelayMs: String(opts?.completionDelayMs ?? 40),
  });
  if (opts?.componentDelayMs !== undefined) qs.set('componentDelayMs', String(opts.componentDelayMs));
  if (opts?.completionDelayMs !== undefined) qs.set('completionDelayMs', String(opts.completionDelayMs));
  if (opts?.asyncLatencyMs !== undefined) qs.set('asyncLatencyMs', String(opts.asyncLatencyMs));
  const es = new EventSource(`/api/stream?${qs.toString()}`);
  currentEventSource = es;

  es.addEventListener('program_update', async (ev: MessageEvent) => {
    if (activeMessageId.value !== messageId) return;
    const update = JSON.parse(ev.data) as ProgramUpdate;
    await mainHostRef.value?.applyProgramUpdate(update);
  });

  es.addEventListener('barrier_waiting', (ev: MessageEvent) => {
    if (activeMessageId.value !== messageId) return;
    const info = JSON.parse(ev.data) as { afterBatch: number; programVersion: number };
    streamStatus.value = 'barrier_waiting';
    pushTimeline({
      ts: performance.now(),
      kind: 'barrier',
      programVersion: info.programVersion,
      detail: `Controllable SSE barrier paused after batch ${info.afterBatch} (v${info.programVersion}). Interact now!`,
    });
  });

  es.addEventListener('barrier_released', () => {
    if (activeMessageId.value !== messageId) return;
    streamStatus.value = 'streaming';
    pushTimeline({
      ts: performance.now(),
      kind: 'barrier',
      detail: 'SSE barrier released by client; receiving subsequent program updates…',
    });
  });

  es.addEventListener('async_resource_patch', async (ev: MessageEvent) => {
    if (activeMessageId.value !== messageId) return;
    const patch = JSON.parse(ev.data) as AsyncResourcePatch;
    await mainHostRef.value?.applyAsyncResource(patch);
  });

  es.addEventListener('completed', () => {
    if (activeMessageId.value !== messageId) return;
    streamStatus.value = 'completed';
    pushTimeline({
      ts: performance.now(),
      kind: 'completed',
      detail: 'SSE stream completed.',
    });
    closeStream();
  });

  es.addEventListener('error', () => {
    if (streamStatus.value !== 'completed') {
      streamStatus.value = 'error';
      pushTimeline({
        ts: performance.now(),
        kind: 'error',
        detail: 'SSE stream closed or errored.',
      });
    }
    closeStream();
  });
}

async function releaseStreamBarrier() {
  if (!activeStreamId.value) return;
  await fetch(`/api/stream/${encodeURIComponent(activeStreamId.value)}/release`, {
    method: 'POST',
  });
}

async function triggerIsolationFaultTest() {
  showIsolationDemo.value = true;
  // Wait for secondary host to mount
  await new Promise((r) => setTimeout(r, 30));
  const infiniteLoopSource = `## 恶意死循环隔离测试\n\n:::js\nwhile (true) {}\n:::\n<Text text="unreachable" />`;
  const resp = await fetch('/api/compile', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messageId: 'msg-fault-b', source: infiniteLoopSource }),
  });
  const update = (await resp.json()) as ProgramUpdate;
  await secondaryHostRef.value?.applyProgramUpdate(update);
}

onMounted(async () => {
  // Record browser main-thread long tasks (>50ms) when supported
  if (typeof PerformanceObserver !== 'undefined') {
    try {
      const obs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          longTaskDurations.push(Number(entry.duration.toFixed(2)));
        }
      });
      obs.observe({ entryTypes: ['longtask'] });
    } catch {
      // ignore unsupported entry type
    }
  }

  sandboxInitMs.value = await workerClient.init();
  sandboxReady.value = true;

  async function loadRouteBTask(taskId: string, overrideSource?: string, isStreaming = false, resetSession = true) {
    showRouteBPanel.value = true;
    await new Promise((r) => setTimeout(r, 20));
    const found = OPENUI_COMPARISON_TASKS.find((t) => t.id === taskId);
    const src = overrideSource ?? found?.source ?? '';
    return routeBHostRef.value?.loadTaskSource(taskId, src, isStreaming, resetSession) ?? null;
  }

  // Expose read-only E2E benchmark & unseen-source hook on host window (NEVER accessible from QuickJS WASM!)
  (window as unknown as Record<string, unknown>).__IUI_WORKBENCH__ = {
    compileAndLoadSource,
    startStreamingScenario,
    releaseStreamBarrier,
    triggerIsolationFaultTest,
    loadRouteBTask,
    getRouteBMetrics: () => routeBHostRef.value?.getMetrics() ?? null,
    simulateWorkerCrash: () => {
      workerClient.simulateWorkerCrashForTest();
      return workerClient.workerGeneration;
    },
    getWorkerGeneration: () => workerClient.workerGeneration,
    getStreamStatus: () => streamStatus.value,
    getActiveMessageId: () => activeMessageId.value,
    getTimeline: () => [...timeline.value],
    getMetrics: () => ({ ...lastMetrics.value, sandboxInitMs: sandboxInitMs.value }),
    getLongTasks: () => [...longTaskDurations],
    getState: (msgId?: string) => workerClient.getState(msgId ?? activeMessageId.value),
    runSecurityProbe: (code: string) => workerClient.evalSecurityProbe(`sec-probe-${Date.now()}`, code),
  };

  await selectScenario('counter');
});

onBeforeUnmount(() => {
  closeStream();
  workerClient.terminate();
});
</script>

<template>
  <div class="wb-shell" :data-sandbox-ready="sandboxReady" :data-stream-status="streamStatus">
    <header class="wb-header">
      <div>
        <h1>Project GenUI Ω Rebuild — Phase 00 Intelligent UI 原型工作台</h1>
        <p>
          增量 MDX-like 服务端编译 → QuickJS-NG WASM Web Worker 隔离运行时 → 结构化指令校验与 Vue 3 原生渲染（零 v-html / 零宿主 eval）
        </p>
      </div>
      <div class="wb-status-pills">
        <span class="wb-pill" :class="sandboxReady ? 'wb-pill--ok' : ''">
          QuickJS-NG WASM: {{ sandboxReady ? `就绪 (${sandboxInitMs}ms)` : '初始化中…' }}
        </span>
        <span
          class="wb-pill"
          :class="{
            'wb-pill--streaming': streamStatus === 'streaming',
            'wb-pill--barrier': streamStatus === 'barrier_waiting',
            'wb-pill--ok': streamStatus === 'completed',
          }"
        >
          流状态: {{ streamStatus }}
        </span>
        <span class="wb-pill">
          v{{ lastMetrics.programVersion }} · 编译 {{ lastMetrics.compileMs }}ms · 沙箱 {{ lastMetrics.execMs }}ms · 交互绘制 {{ lastMetrics.lastInteractionPaintMs }}ms
        </span>
      </div>
    </header>

    <div class="wb-main">
      <aside class="wb-sidebar">
        <div class="wb-sidebar__label">核心验证场景（共用同一引擎）</div>
        <button
          v-for="sc in SCENARIOS"
          :key="sc.id"
          type="button"
          class="wb-scenario-btn"
          :class="{ 'is-active': activeScenarioId === sc.id }"
          :data-scenario-btn="sc.id"
          @click="selectScenario(sc.id)"
        >
          {{ sc.title }}
        </button>

        <div class="wb-sidebar__label" style="margin-top: 12px">工程诊断与隔离测试</div>
        <button type="button" class="wb-scenario-btn" data-testid="toggle-source-btn" @click="showSourceEditor = !showSourceEditor">
          {{ showSourceEditor ? '收起源码编辑器' : '自定义 / 陌生任务源码运行' }}
        </button>
        <button type="button" class="wb-scenario-btn" data-testid="trigger-isolation-fault" @click="triggerIsolationFaultTest">
          测试跨消息异常隔离（死循环中断）
        </button>
      </aside>

      <main class="wb-workspace">
        <div v-if="activeScenarioId === 'streaming-state-preservation'" class="wb-toolbar">
          <button
            type="button"
            class="iui-btn iui-btn--secondary"
            data-testid="btn-restart-stream"
            @click="startStreamingScenario('streaming-state-preservation', true)"
          >
            重新启动可控流式（带屏障）
          </button>
          <button
            type="button"
            class="iui-btn iui-btn--primary"
            data-testid="btn-release-barrier"
            :disabled="streamStatus !== 'barrier_waiting'"
            @click="releaseStreamBarrier"
          >
            放行下一批流（Release Barrier）
          </button>
          <span class="iui-text--muted">
            操作说明：屏障暂停时请先拖动预算滑块至 200，再点击放行查看状态保持。
          </span>
        </div>

        <div v-if="showSourceEditor" class="wb-panel">
          <div class="iui-row" style="justify-content: space-between; margin-bottom: 8px">
            <span class="iui-field-label">Model-compatible Source (iui-mdx-v1)</span>
            <button
              type="button"
              class="iui-btn iui-btn--primary iui-btn--sm"
              data-testid="btn-run-custom-source"
              @click="compileAndLoadSource(customSource)"
            >
              服务端编译并在沙箱运行
            </button>
          </div>
          <textarea v-model="customSource" class="wb-source-editor" data-testid="custom-source-textarea" />
        </div>

        <div class="wb-panel">
          <IuiMessageHost
            ref="mainHostRef"
            :message-id="activeMessageId"
            :client="workerClient"
            title="主消息渲染区（隔离 Isolate A）"
            @timeline="pushTimeline"
            @metrics="lastMetrics = $event"
          />
        </div>

        <div v-if="showIsolationDemo" class="wb-panel" data-testid="isolation-fault-panel">
          <IuiMessageHost
            ref="secondaryHostRef"
            message-id="msg-fault-b"
            :client="workerClient"
            title="独立隔离消息区（Isolate B — 故障注入）"
            @timeline="pushTimeline"
          />
        </div>

        <div v-if="showRouteBPanel" class="wb-panel" data-testid="route-b-panel">
          <OpenUiRouteBHost ref="routeBHostRef" />
        </div>

        <div class="wb-panel">
          <div class="iui-row" style="justify-content: space-between; margin-bottom: 8px">
            <span class="iui-field-label">脱敏运行时间线 & 增量编译指标</span>
            <span class="iui-text--muted" style="font-size: 12px">
              cachedBlocks={{ lastMetrics.cachedBlocks }} / recompiledBlocks={{ lastMetrics.recompiledBlocks }} · states=[{{ lastMetrics.stateKeys.join(', ') }}]
            </span>
          </div>
          <div class="wb-timeline" data-testid="timeline-log">
            <div v-for="(entry, idx) in timeline" :key="idx">
              [{{ entry.ts.toFixed(1) }}ms] [{{ entry.kind }}] {{ entry.detail }}
            </div>
          </div>
        </div>
      </main>
    </div>
  </div>
</template>
