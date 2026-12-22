<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import {
  createStateIdentity,
  CURRENT_PROTOCOL_VERSION,
  RESPONSE_FORMAT_VERSION,
  type EventDispatch,
  type ProgramUpdate,
  type RenderInstruction,
  type RuntimeError,
  type StateIdentity,
} from '../protocol/index.ts';
import type { CompilerDiagnostic } from '../compiler/diagnostics.ts';
import { StreamCompileClient } from '../server/client.ts';
import { SandboxWorkerClient } from '../reference/runtime/workerClient.ts';
import GenUiHost from '../reference/renderer/GenUiHost.vue';
import { PHASE02_STREAMING_EXAMPLES, type StreamingExample } from '../examples/streaming.ts';

interface LogEntry {
  seq: number;
  kind: 'stream' | 'program' | 'instruction' | 'event' | 'diagnostic' | 'error';
  summary: string;
  ts: string;
}

const sandboxClient = new SandboxWorkerClient();
const streamClient = new StreamCompileClient('');
const hostRef = ref<InstanceType<typeof GenUiHost> | null>(null);

const selectedId = ref<string>(PHASE02_STREAMING_EXAMPLES[0].id);
const editorSource = ref<string>(PHASE02_STREAMING_EXAMPLES[0].source);
const chunkMode = ref<'model' | 'semantic' | 'random' | 'char'>('model');
const charsPerChunk = ref<number>(28);
const delayMs = ref<number>(18);
const transport = ref<'delta' | 'full'>('delta');

const isStreaming = ref(false);
const atBarrier = ref(false);
const activeSessionId = ref<string | null>(null);
const streamedSource = ref('');
const diagnostics = ref<CompilerDiagnostic[]>([]);
const preservedNotice = ref(false);

const programVersion = ref(0);
const lastCompileMs = ref(0);
const cacheReuseRate = ref(0);
const reparsedChars = ref(0);
const totalDeltaBytes = ref(0);
const totalFullBytes = ref(0);
const lastInstruction = ref<RenderInstruction | null>(null);
const eventLog = ref<LogEntry[]>([]);
const activeTab = ref<'live' | 'source' | 'diagnostics'>('live');

let instanceSeq = 0;
let logSeq = 0;
let applyChain = Promise.resolve();

const currentIdentity = ref<StateIdentity>(
  createStateIdentity({
    conversationId: 'p02-workbench',
    messageId: `msg-${PHASE02_STREAMING_EXAMPLES[0].id}`,
    instanceId: `inst-${++instanceSeq}`,
    stateNamespace: `ns-${PHASE02_STREAMING_EXAMPLES[0].id}`,
  }),
);

const selectedExample = computed<StreamingExample | undefined>(() =>
  PHASE02_STREAMING_EXAMPLES.find((e) => e.id === selectedId.value),
);

function addLog(kind: LogEntry['kind'], summary: string) {
  eventLog.value = [
    { seq: ++logSeq, kind, summary, ts: new Date().toLocaleTimeString('zh-CN', { hour12: false }) },
    ...eventLog.value.slice(0, 49),
  ];
}

function resetTelemetry() {
  streamedSource.value = '';
  diagnostics.value = [];
  preservedNotice.value = false;
  programVersion.value = 0;
  lastCompileMs.value = 0;
  cacheReuseRate.value = 0;
  reparsedChars.value = 0;
  totalDeltaBytes.value = 0;
  totalFullBytes.value = 0;
  lastInstruction.value = null;
  atBarrier.value = false;
  activeSessionId.value = null;
}

async function startStream(sourceText: string, messageKey: string, barrierMarker?: string) {
  if (isStreaming.value) {
    await streamClient.cancel();
  }
  const prevId = currentIdentity.value;
  await sandboxClient.dispose(prevId);
  resetTelemetry();

  const identity = createStateIdentity({
    conversationId: 'p02-workbench',
    messageId: messageKey,
    instanceId: `inst-${++instanceSeq}`,
    stateNamespace: `ns-${messageKey}`,
  });
  currentIdentity.value = identity;
  isStreaming.value = true;
  applyChain = Promise.resolve();

  addLog('stream', `SSE start (${transport.value}, mode=${chunkMode.value}, chunk=${charsPerChunk.value}, delay=${delayMs.value}ms)`);

  await streamClient.streamCompile(
    {
      identity,
      source: sourceText,
      chunkMode: chunkMode.value,
      charsPerChunk: charsPerChunk.value,
      delayMs: delayMs.value,
      transport: transport.value,
      barrierMarker,
    },
    {
      onSession(info) {
        activeSessionId.value = info.sessionId;
      },
      onSourceChunk(chunk) {
        streamedSource.value += chunk;
      },
      onProgram(program: ProgramUpdate, meta) {
        programVersion.value = program.programVersion;
        lastCompileMs.value = program.stats.compileMs;
        cacheReuseRate.value = Math.round(meta.cacheReuseRate * 100);
        reparsedChars.value += meta.reparsedChars;
        totalDeltaBytes.value += meta.deltaWireBytes;
        totalFullBytes.value += meta.fullProgramBytes;
        applyChain = applyChain.then(async () => {
          await hostRef.value?.applyProgramUpdate(program);
        });
        addLog(
          'program',
          `v${program.programVersion} compile=${program.stats.compileMs}ms cached=${program.stats.cachedBlocks} recompiled=${program.stats.recompiledBlocks} wire=${meta.deltaWireBytes}B`,
        );
      },
      onDiagnostics(diags, preserved) {
        diagnostics.value = [...diags];
        if (preserved) preservedNotice.value = true;
        const top = diags.find((d) => d.severity === 'error') ?? diags[0];
        if (top) {
          addLog(
            top.severity === 'error' ? 'error' : 'diagnostic',
            `${top.code}${top.start ? ` (${top.start.line}:${top.start.column})` : ''}: ${top.message}${preserved ? ' [preserved last valid]' : ''}`,
          );
        }
      },
      onBarrier(sid) {
        activeSessionId.value = sid;
        atBarrier.value = true;
        addLog('stream', `Paused at mid-stream barrier (session=${sid.slice(0, 8)}). Interact now, then click Continue.`);
      },
      onDone(metrics) {
        atBarrier.value = false;
        isStreaming.value = false;
        addLog('stream', `Completed (reparsed=${metrics.totalReparsedChars ?? reparsedChars.value} chars, delta=${metrics.totalDeltaWireBytes ?? totalDeltaBytes.value}B)`);
      },
      onCancelled() {
        atBarrier.value = false;
        isStreaming.value = false;
        addLog('stream', 'Cancelled & server session disposed.');
      },
      onError(message) {
        atBarrier.value = false;
        isStreaming.value = false;
        addLog('error', message);
      },
    },
  );
}

async function selectExample(ex: StreamingExample) {
  selectedId.value = ex.id;
  editorSource.value = ex.source;
  await startStream(ex.source, `msg-${ex.id}`, ex.barrierAfterMarker);
}

async function runCustomSource() {
  const marker = selectedExample.value?.source === editorSource.value
    ? selectedExample.value.barrierAfterMarker
    : undefined;
  await startStream(editorSource.value, marker ? `msg-${selectedId.value}` : 'msg-custom', marker);
}

async function releaseBarrier() {
  if (!activeSessionId.value) return;
  atBarrier.value = false;
  await streamClient.releaseBarrier(activeSessionId.value);
}

async function cancelGeneration() {
  await streamClient.cancel(activeSessionId.value ?? undefined);
  atBarrier.value = false;
  isStreaming.value = false;
}

function onInstruction(inst: RenderInstruction) {
  lastInstruction.value = inst;
  addLog(
    'instruction',
    `RenderInstruction v${inst.programVersion}#${inst.renderSequence} exec=${inst.executionMs}ms reused=${inst.reconcileStats.reusedNodes} patched=${inst.reconcileStats.patchedNodes}`,
  );
}

function onEvent(evt: EventDispatch) {
  addLog('event', `EventDispatch #${evt.eventSequence} ${evt.eventId} payload=${JSON.stringify(evt.payload ?? null)}`);
}

function onError(err: RuntimeError) {
  addLog('error', `${err.errorCode}: ${err.message}`);
}

const wireSavingPct = computed(() => {
  if (totalFullBytes.value <= 0) return 0;
  return Math.max(0, Math.round((1 - totalDeltaBytes.value / totalFullBytes.value) * 100));
});

onMounted(() => {
  selectExample(PHASE02_STREAMING_EXAMPLES[0]);
});

onBeforeUnmount(() => {
  streamClient.cancel();
  sandboxClient.terminate();
});
</script>

<template>
  <div class="wb-shell">
    <header class="wb-header">
      <div class="wb-brand">
        <span class="wb-badge">Phase 02</span>
        <div>
          <h1>GenUI Ω Rebuild · Server-side Incremental Compiler Workbench</h1>
          <p class="wb-sub">
            <code>{{ CURRENT_PROTOCOL_VERSION.tag }}</code> · <code>{{ RESPONSE_FORMAT_VERSION }}</code> ·
            Node.js SSE Server Compiler (<strong>Zero Client Babel</strong>) → QuickJS-NG WASM Worker
          </p>
        </div>
      </div>
      <div class="wb-header-actions">
        <button
          v-if="atBarrier"
          class="iui-btn iui-btn--sm iui-btn--primary"
          data-testid="btn-release-barrier"
          @click="releaseBarrier"
        >
          Continue Stream
        </button>
        <button
          v-if="isStreaming"
          class="iui-btn iui-btn--sm iui-btn--danger"
          data-testid="btn-cancel-stream"
          @click="cancelGeneration"
        >
          Cancel Stream
        </button>
        <button
          class="iui-btn iui-btn--sm iui-btn--primary"
          data-testid="btn-start-stream"
          @click="runCustomSource"
        >
          Stream &amp; Compile
        </button>
      </div>
    </header>

    <div class="wb-layout">
      <aside class="wb-sidebar">
        <div class="wb-section-title">Streaming Controls</div>
        <div class="wb-ctrl-card">
          <label class="wb-ctrl-row">
            <span>Transport</span>
            <select v-model="transport" class="iui-select" data-testid="select-transport">
              <option value="delta">BlockDeltaUpdate (incremental)</option>
              <option value="full">ProgramUpdate (full)</option>
            </select>
          </label>
          <label class="wb-ctrl-row">
            <span>Chunk Mode</span>
            <select v-model="chunkMode" class="iui-select" data-testid="select-chunk-mode">
              <option value="model">model</option>
              <option value="semantic">semantic</option>
              <option value="random">random</option>
              <option value="char">single-char</option>
            </select>
          </label>
          <label class="wb-ctrl-row">
            <span>Chars / Chunk: {{ charsPerChunk }}</span>
            <input v-model.number="charsPerChunk" type="range" min="1" max="120" step="1" data-testid="range-chunk-size" />
          </label>
          <label class="wb-ctrl-row">
            <span>Delay: {{ delayMs }}ms</span>
            <input v-model.number="delayMs" type="range" min="0" max="200" step="5" data-testid="range-delay" />
          </label>
        </div>

        <div class="wb-section-title" style="margin-top: 8px">Phase 02 Cases (Zero Custom Vue Cards)</div>
        <button
          v-for="ex in PHASE02_STREAMING_EXAMPLES"
          :key="ex.id"
          type="button"
          class="wb-ex-btn"
          :class="{ 'is-active': selectedId === ex.id }"
          :data-testid="`scenario-${ex.id}`"
          @click="selectExample(ex)"
        >
          <span class="wb-ex-title">{{ ex.title }}</span>
          <span class="wb-ex-prompt">{{ ex.prompt }}</span>
        </button>
      </aside>

      <main class="wb-main">
        <div class="wb-metrics-bar" data-testid="metrics-bar">
          <span><strong>Status:</strong> {{ atBarrier ? 'PAUSED @ BARRIER' : isStreaming ? 'STREAMING' : 'READY' }}</span>
          <span><strong>Program:</strong> v{{ programVersion }}</span>
          <span><strong>Compile:</strong> {{ lastCompileMs }}ms</span>
          <span><strong>Cache Reuse:</strong> {{ cacheReuseRate }}%</span>
          <span><strong>Reparsed:</strong> {{ reparsedChars }} chars</span>
          <span><strong>Delta Wire:</strong> {{ totalDeltaBytes }}B (vs {{ totalFullBytes }}B, -{{ wireSavingPct }}%)</span>
        </div>

        <div class="wb-tabs">
          <button type="button" class="wb-tab" :class="{ 'is-active': activeTab === 'live' }" data-testid="tab-live" @click="activeTab = 'live'">
            Live Streaming View
          </button>
          <button type="button" class="wb-tab" :class="{ 'is-active': activeTab === 'source' }" data-testid="tab-source" @click="activeTab = 'source'">
            Edit ResponseSource
          </button>
          <button type="button" class="wb-tab" :class="{ 'is-active': activeTab === 'diagnostics' }" data-testid="tab-diagnostics" @click="activeTab = 'diagnostics'">
            Diagnostics ({{ diagnostics.length }})
          </button>
        </div>

        <section v-show="activeTab === 'live'" class="wb-live-grid">
          <div class="wb-canvas" data-testid="render-surface">
            <div
              v-if="diagnostics.some((d) => d.severity === 'error')"
              class="iui-alert iui-alert--error"
              style="margin-bottom: 12px"
              data-testid="diagnostic-error-banner"
            >
              <div class="iui-alert__title">
                Compiler Diagnostic · {{ preservedNotice ? 'Last Valid UI Preserved' : 'Error' }}
              </div>
              <div
                v-for="(d, idx) in diagnostics.filter((x) => x.severity === 'error')"
                :key="idx"
                class="iui-alert__text"
              >
                {{ d.code }}{{ d.start ? ` (${d.start.line}:${d.start.column})` : '' }}: {{ d.message }}
              </div>
            </div>
            <div v-if="atBarrier" class="iui-alert iui-alert--info" style="margin-bottom: 12px" data-testid="barrier-banner">
              <div class="iui-alert__title">Mid-Stream Barrier Active</div>
              <div class="iui-alert__text">
                Interact with the rendered controls above/below now, then click <strong>Continue Stream</strong> to verify state continuity.
              </div>
            </div>
            <GenUiHost
              ref="hostRef"
              :identity="currentIdentity"
              :client="sandboxClient"
              @instruction="onInstruction"
              @event="onEvent"
              @error="onError"
            />
          </div>

          <div class="wb-source-stream">
            <div class="wb-section-title">Live Streamed Source ({{ streamedSource.length }} chars)</div>
            <pre class="wb-pre" data-testid="streamed-source">{{ streamedSource || '(waiting for SSE chunks...)' }}</pre>
          </div>
        </section>

        <section v-show="activeTab === 'source'" class="wb-pane">
          <textarea v-model="editorSource" class="wb-textarea" spellcheck="false" data-testid="source-editor" />
        </section>

        <section v-show="activeTab === 'diagnostics'" class="wb-pane" data-testid="diagnostics-panel">
          <div v-if="diagnostics.length === 0" class="genui-host__empty">No diagnostics reported.</div>
          <div
            v-for="(d, idx) in diagnostics"
            :key="idx"
            class="iui-alert"
            :class="`iui-alert--${d.severity === 'error' ? 'error' : d.severity === 'warning' ? 'warning' : 'info'}`"
          >
            <div class="iui-alert__title">
              {{ d.code }} · {{ d.severity.toUpperCase() }} · {{ d.phase }} ·
              {{ d.recoverable ? 'recoverable' : 'fatal' }}
              <span v-if="d.start"> @ {{ d.start.line }}:{{ d.start.column }}</span>
            </div>
            <div class="iui-alert__text">{{ d.message }}</div>
          </div>
        </section>

        <section class="wb-log-box" data-testid="event-log">
          <div class="wb-section-title">SSE &amp; Runtime Trace (latest first)</div>
          <div v-for="entry in eventLog.slice(0, 12)" :key="entry.seq" class="wb-log-row" :class="`is-${entry.kind}`">
            <span class="wb-log-time">{{ entry.ts }}</span>
            <span class="wb-log-kind">{{ entry.kind }}</span>
            <span class="wb-log-msg">{{ entry.summary }}</span>
          </div>
        </section>
      </main>
    </div>
  </div>
</template>

<style scoped>
.wb-shell {
  min-height: 100vh;
  display: flex;
  flex-direction: column;
}
.wb-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 16px;
  padding: 12px 20px;
  background: #ffffff;
  border-bottom: 1px solid var(--g-border);
}
.wb-brand {
  display: flex;
  align-items: center;
  gap: 12px;
}
.wb-brand h1 {
  margin: 0;
  font-size: 15.5px;
  font-weight: 700;
}
.wb-sub {
  margin: 2px 0 0;
  font-size: 12px;
  color: var(--g-subtle);
}
.wb-badge {
  background: var(--g-accent-soft);
  color: var(--g-accent);
  font-weight: 700;
  font-size: 11px;
  padding: 4px 8px;
  border-radius: 999px;
}
.wb-header-actions {
  display: flex;
  gap: 8px;
}
.wb-layout {
  display: grid;
  grid-template-columns: 300px 1fr;
  flex: 1;
  min-height: 0;
}
.wb-sidebar {
  border-right: 1px solid var(--g-border);
  background: #fbfcfd;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  overflow-y: auto;
}
.wb-ctrl-card {
  background: #ffffff;
  border: 1px solid var(--g-border);
  border-radius: var(--g-radius-sm);
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.wb-ctrl-row {
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 12px;
  color: var(--g-muted);
}
.wb-section-title {
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--g-subtle);
}
.wb-ex-btn {
  text-align: left;
  border: 1px solid var(--g-border);
  background: #ffffff;
  border-radius: var(--g-radius-sm);
  padding: 9px 11px;
  display: flex;
  flex-direction: column;
  gap: 3px;
  cursor: pointer;
  font: inherit;
}
.wb-ex-btn:hover {
  border-color: var(--g-border-strong);
  background: #f8fafc;
}
.wb-ex-btn.is-active {
  border-color: var(--g-accent);
  background: #f0fdfa;
}
.wb-ex-title {
  font-weight: 600;
  font-size: 12.5px;
  color: var(--g-text);
}
.wb-ex-prompt {
  font-size: 11.5px;
  color: var(--g-muted);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.wb-main {
  padding: 14px 18px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  overflow-y: auto;
}
.wb-metrics-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  font-size: 12px;
  color: var(--g-muted);
  background: #ffffff;
  border: 1px solid var(--g-border);
  border-radius: var(--g-radius-sm);
  padding: 8px 12px;
}
.wb-tabs {
  display: flex;
  gap: 6px;
  border-bottom: 1px solid var(--g-border);
}
.wb-tab {
  background: transparent;
  border: none;
  border-bottom: 2px solid transparent;
  padding: 7px 12px;
  font: inherit;
  font-weight: 500;
  color: var(--g-muted);
  cursor: pointer;
}
.wb-tab.is-active {
  color: var(--g-accent);
  border-bottom-color: var(--g-accent);
}
.wb-live-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.35fr) minmax(260px, 0.65fr);
  gap: 12px;
  align-items: start;
}
.wb-canvas {
  width: 100%;
  background: #ffffff;
  border: 1px solid var(--g-border);
  border-radius: var(--g-radius);
  padding: 16px;
  box-shadow: var(--g-shadow);
}
.wb-source-stream {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.wb-pane {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.wb-textarea {
  width: 100%;
  min-height: 400px;
  font-family: var(--g-mono);
  font-size: 12.5px;
  padding: 12px;
  border: 1px solid var(--g-border-strong);
  border-radius: var(--g-radius-sm);
  background: #0f172a;
  color: #e2e8f0;
}
.wb-pre {
  margin: 0;
  max-height: 480px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: var(--g-mono);
  font-size: 11.5px;
  padding: 12px;
  border-radius: var(--g-radius-sm);
  background: #0f172a;
  color: #cbd5e1;
}
.wb-log-box {
  background: #ffffff;
  border: 1px solid var(--g-border);
  border-radius: var(--g-radius-sm);
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.wb-log-row {
  display: grid;
  grid-template-columns: 70px 92px 1fr;
  gap: 8px;
  font-family: var(--g-mono);
  font-size: 11.5px;
  color: var(--g-muted);
}
.wb-log-kind {
  font-weight: 600;
  text-transform: uppercase;
}
.wb-log-row.is-error {
  color: var(--g-danger);
}
.wb-log-row.is-diagnostic {
  color: var(--g-warn);
}
.wb-log-row.is-event {
  color: var(--g-info);
}
.wb-log-row.is-instruction {
  color: var(--g-accent);
}
</style>
