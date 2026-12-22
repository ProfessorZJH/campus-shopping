<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import {
  createRuntimeError,
  createStateIdentity,
  CURRENT_PROTOCOL_VERSION,
  RESPONSE_FORMAT_VERSION,
  type EventDispatch,
  type ProgramUpdate,
  type RenderInstruction,
  type ResponseSource,
  type RuntimeError,
  type StateIdentity,
} from '../protocol/index.ts';
import { compileResponseSource } from '../reference/compiler/index.ts';
import { SandboxWorkerClient } from '../reference/runtime/workerClient.ts';
import GenUiHost from '../reference/renderer/GenUiHost.vue';
import { GENUI_EXAMPLES, type GenUiExample } from '../examples/index.ts';

interface LogEntry {
  seq: number;
  kind: 'source' | 'program' | 'instruction' | 'event' | 'error';
  summary: string;
  ts: string;
}

const client = new SandboxWorkerClient();
const hostRef = ref<InstanceType<typeof GenUiHost> | null>(null);

const selectedExampleId = ref<string>(GENUI_EXAMPLES[0].id);
const editorSource = ref<string>(GENUI_EXAMPLES[0].source);
const activeTab = ref<'render' | 'source' | 'protocol'>('render');
const inspectorView = ref<'instruction' | 'program' | 'source' | 'error'>('instruction');

let instanceCounter = 0;
let logSeq = 0;
const currentIdentity = ref<StateIdentity>(
  createStateIdentity({
    conversationId: 'demo-conv',
    messageId: `msg-${GENUI_EXAMPLES[0].id}`,
    instanceId: `inst-${++instanceCounter}`,
  }),
);

const lastSource = ref<ResponseSource | null>(null);
const lastProgram = ref<ProgramUpdate | null>(null);
const lastInstruction = ref<RenderInstruction | null>(null);
const lastError = ref<RuntimeError | null>(null);
const eventLog = ref<LogEntry[]>([]);
const compileErrorText = ref<string | null>(null);
const isCompiling = ref(false);

const selectedExample = computed<GenUiExample>(
  () => GENUI_EXAMPLES.find((x) => x.id === selectedExampleId.value) ?? GENUI_EXAMPLES[0],
);

function addLog(kind: LogEntry['kind'], summary: string) {
  eventLog.value = [
    { seq: ++logSeq, kind, summary, ts: new Date().toLocaleTimeString('zh-CN', { hour12: false }) },
    ...eventLog.value.slice(0, 39),
  ];
}

async function compileAndRun(sourceText: string, messageIdBase: string, origin: 'example' | 'user_editor' = 'example') {
  isCompiling.value = true;
  compileErrorText.value = null;
  lastError.value = null;
  const oldIdentity = currentIdentity.value;
  await client.dispose(oldIdentity);

  const identity = createStateIdentity({
    conversationId: 'demo-conv',
    messageId: messageIdBase,
    instanceId: `inst-${++instanceCounter}`,
  });
  currentIdentity.value = identity;

  const source: ResponseSource = {
    protocolVersion: CURRENT_PROTOCOL_VERSION.tag as ResponseSource['protocolVersion'],
    identity,
    sourceId: `src-${instanceCounter}`,
    revision: 1,
    format: RESPONSE_FORMAT_VERSION,
    content: sourceText,
    completed: true,
    metadata: { origin, generatedAt: new Date().toISOString() },
  };
  lastSource.value = source;
  addLog('source', `ResponseSource rev=1 (${sourceText.length} chars, ${RESPONSE_FORMAT_VERSION})`);

  try {
    const program = compileResponseSource(source);
    lastProgram.value = program;
    addLog(
      'program',
      `ProgramUpdate v${program.programVersion} (compile=${program.stats.compileMs}ms, blocks=${program.stats.compiledBlocks}, localComp=${program.stats.localComponents.length})`,
    );
    await new Promise((r) => setTimeout(r, 0));
    await hostRef.value?.applyProgramUpdate(program);
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const code = rawMsg.startsWith('COMPILER_SECURITY_REJECT')
      ? 'COMPILER_SECURITY_REJECT'
      : rawMsg.startsWith('OVERSIZED_MESSAGE')
        ? 'OVERSIZED_MESSAGE'
        : 'COMPILE_ERROR';
    const message = rawMsg.startsWith(`${code}: `) ? rawMsg.slice(code.length + 2) : rawMsg;
    const rtErr = createRuntimeError({
      identity,
      errorCode: code,
      message,
    });
    compileErrorText.value = `${code}: ${message}`;
    lastError.value = rtErr;
    lastInstruction.value = null;
    inspectorView.value = 'error';
    addLog('error', `${code}: ${message}`);
  } finally {
    isCompiling.value = false;
  }
}

async function selectExample(example: GenUiExample) {
  selectedExampleId.value = example.id;
  editorSource.value = example.source;
  await compileAndRun(example.source, `msg-${example.id}`, 'example');
}

async function runEditorSource() {
  await compileAndRun(editorSource.value, `msg-custom`, 'user_editor');
}

function loadIllegalProbe() {
  selectedExampleId.value = '';
  editorSource.value = `## Security Probe\n\n:::js\nconst evil = eval("1+1");\n:::\n\n<Text>{evil}</Text>`;
  runEditorSource();
}

function onInstruction(inst: RenderInstruction) {
  lastInstruction.value = inst;
  addLog(
    'instruction',
    `RenderInstruction v${inst.programVersion}#${inst.renderSequence} (exec=${inst.executionMs}ms, patches=${inst.patches.length}, reused=${inst.reconcileStats.reusedNodes})`,
  );
}

function onEvent(evt: EventDispatch) {
  addLog('event', `EventDispatch #${evt.eventSequence} ${evt.eventId} payload=${JSON.stringify(evt.payload ?? null)}`);
}

function onError(err: RuntimeError) {
  lastError.value = err;
  addLog('error', `${err.errorCode}: ${err.message}`);
}

const inspectorJson = computed(() => {
  const target =
    inspectorView.value === 'source'
      ? lastSource.value
      : inspectorView.value === 'program'
        ? lastProgram.value
        : inspectorView.value === 'error'
          ? lastError.value
          : lastInstruction.value;
  return JSON.stringify(target ?? { empty: true }, null, 2);
});

onMounted(() => {
  compileAndRun(GENUI_EXAMPLES[0].source, `msg-${GENUI_EXAMPLES[0].id}`, 'example');
});

onBeforeUnmount(() => {
  client.terminate();
});
</script>

<template>
  <div class="wb-shell">
    <header class="wb-header">
      <div class="wb-brand">
        <span class="wb-badge">Phase 01</span>
        <div>
          <h1>GenUI Ω Rebuild · Protocol &amp; Reference Workbench</h1>
          <p class="wb-sub">
            <code>{{ CURRENT_PROTOCOL_VERSION.tag }}</code> · Format <code>{{ RESPONSE_FORMAT_VERSION }}</code> ·
            QuickJS-NG WASM Worker Sandbox · Zero Host <code>eval</code> / <code>v-html</code>
          </p>
        </div>
      </div>
      <div class="wb-header-actions">
        <button class="iui-btn iui-btn--sm" data-testid="btn-illegal-probe" @click="loadIllegalProbe">
          Test Illegal Input
        </button>
        <button class="iui-btn iui-btn--sm iui-btn--primary" data-testid="btn-run-editor" :disabled="isCompiling" @click="runEditorSource">
          Compile &amp; Run Source
        </button>
      </div>
    </header>

    <div class="wb-layout">
      <aside class="wb-sidebar">
        <div class="wb-section-title">ResponseSource Examples (Zero Custom Vue Cards)</div>
        <button
          v-for="ex in GENUI_EXAMPLES"
          :key="ex.id"
          type="button"
          class="wb-ex-btn"
          :class="{ 'is-active': selectedExampleId === ex.id }"
          :data-testid="`scenario-${ex.id}`"
          @click="selectExample(ex)"
        >
          <span class="wb-ex-title">{{ ex.title }}</span>
          <span class="wb-ex-prompt">{{ ex.prompt }}</span>
          <span class="wb-ex-tags">
            <span v-for="tag in ex.highlights.slice(0, 3)" :key="tag" class="wb-tag">{{ tag }}</span>
          </span>
        </button>
      </aside>

      <main class="wb-main">
        <div class="wb-tabs">
          <button
            type="button"
            class="wb-tab"
            :class="{ 'is-active': activeTab === 'render' }"
            data-testid="tab-render"
            @click="activeTab = 'render'"
          >
            Live Rendered Output
          </button>
          <button
            type="button"
            class="wb-tab"
            :class="{ 'is-active': activeTab === 'source' }"
            data-testid="tab-source"
            @click="activeTab = 'source'"
          >
            Editable ResponseSource
          </button>
          <button
            type="button"
            class="wb-tab"
            :class="{ 'is-active': activeTab === 'protocol' }"
            data-testid="tab-protocol"
            @click="activeTab = 'protocol'"
          >
            Protocol Inspector
          </button>
        </div>

        <section v-show="activeTab === 'render'" class="wb-pane" data-testid="render-surface">
          <div class="wb-meta-strip">
            <span><strong>Identity:</strong> <code>{{ currentIdentity.messageId }} / {{ currentIdentity.instanceId }}</code></span>
            <span v-if="lastProgram"><strong>Compile:</strong> {{ lastProgram.stats.compileMs }}ms</span>
            <span v-if="lastInstruction"><strong>Exec:</strong> {{ lastInstruction.executionMs }}ms</span>
            <span v-if="lastInstruction"><strong>Events:</strong> {{ lastInstruction.activeEventIds.length }}</span>
            <span v-if="lastInstruction"><strong>State Keys:</strong> {{ lastInstruction.stateKeys.length }}</span>
          </div>
          <div v-if="compileErrorText" class="iui-alert iui-alert--error" data-testid="compile-error-banner">
            <div class="iui-alert__title">Compiler Security / Syntax Reject</div>
            <div class="iui-alert__text">{{ compileErrorText }}</div>
          </div>
          <div class="wb-canvas">
            <GenUiHost
              ref="hostRef"
              :identity="currentIdentity"
              :client="client"
              @instruction="onInstruction"
              @event="onEvent"
              @error="onError"
            />
          </div>
        </section>

        <section v-show="activeTab === 'source'" class="wb-pane">
          <div class="wb-editor-bar">
            <span>Editing: <strong>{{ selectedExample.title }}</strong> (pure Markdown + <code>:::js:::</code> + JSX)</span>
            <button class="iui-btn iui-btn--sm iui-btn--primary" @click="runEditorSource">Run in Sandbox</button>
          </div>
          <textarea
            v-model="editorSource"
            class="wb-textarea"
            spellcheck="false"
            data-testid="source-editor"
          />
        </section>

        <section v-show="activeTab === 'protocol'" class="wb-pane">
          <div class="wb-inspector-nav">
            <button
              v-for="v in (['instruction', 'program', 'source', 'error'] as const)"
              :key="v"
              class="iui-btn iui-btn--sm"
              :class="{ 'iui-btn--primary': inspectorView === v }"
              @click="inspectorView = v"
            >
              {{ v }}
            </button>
          </div>
          <pre class="wb-pre" data-testid="protocol-inspector">{{ inspectorJson }}</pre>
        </section>

        <section class="wb-log-box" data-testid="event-log">
          <div class="wb-section-title">Lifecycle &amp; Protocol Trace (latest first)</div>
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
  padding: 14px 20px;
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
  font-size: 16px;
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
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  overflow-y: auto;
}
.wb-section-title {
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--g-subtle);
  margin-bottom: 4px;
}
.wb-ex-btn {
  text-align: left;
  border: 1px solid var(--g-border);
  background: #ffffff;
  border-radius: var(--g-radius-sm);
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  cursor: pointer;
  font: inherit;
  transition: border-color 0.15s ease, background 0.15s ease;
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
  font-size: 13px;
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
.wb-ex-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 2px;
}
.wb-tag {
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--g-surface-soft);
  color: var(--g-muted);
}
.wb-main {
  padding: 16px 20px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  overflow-y: auto;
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
  padding: 8px 12px;
  font: inherit;
  font-weight: 500;
  color: var(--g-muted);
  cursor: pointer;
}
.wb-tab.is-active {
  color: var(--g-accent);
  border-bottom-color: var(--g-accent);
}
.wb-pane {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.wb-meta-strip {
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
.wb-canvas {
  width: 100%;
  background: #ffffff;
  border: 1px solid var(--g-border);
  border-radius: var(--g-radius);
  padding: 18px;
  box-shadow: var(--g-shadow);
}
.wb-editor-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 12.5px;
  color: var(--g-muted);
}
.wb-textarea {
  width: 100%;
  min-height: 420px;
  font-family: var(--g-mono);
  font-size: 12.5px;
  line-height: 1.5;
  padding: 12px;
  border: 1px solid var(--g-border-strong);
  border-radius: var(--g-radius-sm);
  background: #0f172a;
  color: #e2e8f0;
}
.wb-inspector-nav {
  display: flex;
  gap: 6px;
}
.wb-pre {
  margin: 0;
  max-height: 440px;
  overflow: auto;
  font-family: var(--g-mono);
  font-size: 12px;
  padding: 12px;
  border-radius: var(--g-radius-sm);
  background: #0f172a;
  color: #e2e8f0;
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
  grid-template-columns: 70px 84px 1fr;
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
.wb-log-row.is-event {
  color: var(--g-info);
}
.wb-log-row.is-instruction {
  color: var(--g-accent);
}
</style>
