<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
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
import { StreamCompileClient } from '../server/client.ts';
import { SandboxWorkerClient, type RuntimeTelemetry, type WorkerLane } from '../runtime/scheduler.ts';
import GenUiHost from '../reference/renderer/GenUiHost.vue';
import { PHASE03_MESSAGES, type RuntimeMessageTemplate } from '../examples/runtimeScenarios.ts';

interface MessageCard {
  key: string;
  title: string;
  lane: WorkerLane;
  identity: StateIdentity;
  lastError: string | null;
  status: 'loading' | 'ready' | 'error' | 'streaming';
}

interface LogRow {
  seq: number;
  kind: 'info' | 'event' | 'fault' | 'recovery';
  text: string;
}

const runtimeClient = new SandboxWorkerClient({
  maxWorkers: 2,
  maxActiveIsolatesPerWorker: 16,
  maxCumulativeIsolatesBeforeRecycle: 40,
  idleRecycleMs: 60_000,
  maxRecoveryRetries: 2,
});

const cards = ref<MessageCard[]>([]);
const hostRefs = new Map<string, InstanceType<typeof GenUiHost>>();
const telemetry = reactive<RuntimeTelemetry>({
  activeWorkers: 0,
  workerGenerations: { interactive: 0, streaming: 0 },
  activeIsolates: 0,
  hibernatedIsolates: 0,
  disposedTombstones: 0,
  coalescedUpdates: 0,
  crashRecoveries: 0,
  lastRecoveryMs: 0,
  lastRestoredCount: 0,
  maxActiveIsolatesPerWorker: 16,
  recycledWorkers: 0,
});
const logs = ref<LogRow[]>([]);
const stressSummary = ref<string>('');
const customSource = ref<string>(PHASE03_MESSAGES.unknownConverter.source);

let instSeq = 0;
let logSeq = 0;
let telemetryTimer: ReturnType<typeof setInterval> | null = null;

function pushLog(kind: LogRow['kind'], text: string) {
  logs.value = [{ seq: ++logSeq, kind, text }, ...logs.value.slice(0, 39)];
}

function refreshTelemetry() {
  Object.assign(telemetry, runtimeClient.getTelemetry());
}

function setHostRef(key: string, el: unknown) {
  if (el) hostRefs.set(key, el as InstanceType<typeof GenUiHost>);
  else hostRefs.delete(key);
}

async function mountCompiledMessage(template: RuntimeMessageTemplate, opts?: { charsPerChunk?: number; delayMs?: number; sourceOverride?: string }) {
  const key = `${template.id}-${++instSeq}`;
  const identity = createStateIdentity({
    conversationId: 'p03-workbench',
    messageId: key,
    instanceId: `inst-${instSeq}`,
    stateNamespace: `ns-${key}`,
  });

  const card: MessageCard = {
    key,
    title: template.title,
    lane: template.lane,
    identity,
    lastError: null,
    status: 'streaming',
  };
  cards.value = [...cards.value, card];

  const streamClient = new StreamCompileClient('');
  let applyChain = Promise.resolve();

  await streamClient.streamCompile(
    {
      identity,
      source: opts?.sourceOverride ?? template.source,
      chunkMode: 'model',
      charsPerChunk: opts?.charsPerChunk ?? 48,
      delayMs: opts?.delayMs ?? 0,
      transport: 'delta',
    },
    {
      onProgram(program: ProgramUpdate) {
        applyChain = applyChain.then(async () => {
          const cur = cards.value.find((c) => c.key === card.key);
          if (!cur || cur.status === 'error') return;
          // Ensure GenUiHost component ref is mounted before single authoritative commit
          let host = hostRefs.get(card.key);
          if (!host) {
            await nextTick();
            host = hostRefs.get(card.key);
          }
          if (!host) return;
          try {
            const res = await host.applyProgramUpdate(program, { lane: card.lane });
            const target = cards.value.find((c) => c.key === card.key);
            if (target && res?.programVersion) {
              target.status = 'ready';
              target.lastError = null;
            }
            refreshTelemetry();
          } catch (err) {
            const rtErr = err as RuntimeError;
            const target = cards.value.find((c) => c.key === card.key);
            if (target && target.status !== 'error') {
              target.status = 'error';
              target.lastError = `${rtErr.errorCode ?? 'RUNTIME_ERROR'}: ${rtErr.message ?? String(err)}`;
            }
            refreshTelemetry();
          }
        });
      },
      onDone() {
        applyChain.then(() => {
          const target = cards.value.find((c) => c.key === card.key);
          if (target && target.status === 'streaming') target.status = 'ready';
          refreshTelemetry();
        });
      },
      onError(msg) {
        const target = cards.value.find((c) => c.key === card.key);
        if (target) {
          target.status = 'error';
          target.lastError = msg;
        }
        pushLog('fault', `[${card.title}] SSE error: ${msg}`);
      },
    },
  );
}

async function removeCard(card: MessageCard) {
  await runtimeClient.dispose(card.identity);
  cards.value = cards.value.filter((c) => c.key !== card.key);
  refreshTelemetry();
  pushLog('info', `Disposed ${card.title}`);
}

async function triggerWorkerCrashRecovery() {
  pushLog('fault', 'Terminating interactive Worker to test crash detection & state recovery...');
  const res = await runtimeClient.simulateWorkerCrash('interactive');
  refreshTelemetry();
  pushLog(
    res.failedMessages > 0 ? 'fault' : 'recovery',
    `Recovered Worker gen=${res.newGeneration} in ${res.recoveryMs}ms (restored ${res.restoredMessages}, failed ${res.failedMessages})`,
  );
}

async function runStress30Messages() {
  stressSummary.value = 'Running 30-message lifecycle stress...';
  const ids: StateIdentity[] = [];
  const t0 = performance.now();
  const sampleRes = await fetch('/api/compile/once', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source: PHASE03_MESSAGES.alpha.source }),
  });
  const sampleJson = (await sampleRes.json()) as { program: ProgramUpdate };
  for (let i = 0; i < 30; i++) {
    const id = createStateIdentity({
      conversationId: 'stress',
      messageId: `stress-${Date.now()}-${i}`,
      instanceId: `s-${i}`,
      stateNamespace: `ns-s-${i}`,
    });
    ids.push(id);
    await runtimeClient.loadProgram(
      { ...sampleJson.program, identity: id },
      undefined,
      { lane: 'interactive', captureCheckpoint: false },
    );
  }
  const midTelemetry = runtimeClient.getTelemetry();
  for (const id of ids) {
    await runtimeClient.dispose(id);
  }
  const recycled = runtimeClient.recycleIdleWorkers(false);
  refreshTelemetry();
  const elapsed = (performance.now() - t0).toFixed(1);
  stressSummary.value = `30 created/disposed in ${elapsed}ms · peakWorkers=${midTelemetry.activeWorkers} · hibernatedPeak=${midTelemetry.hibernatedIsolates} · recycled=${recycled}`;
  pushLog('recovery', stressSummary.value);
}

function onInstruction(_card: MessageCard, inst: RenderInstruction) {
  refreshTelemetry();
  if (inst.executionStats?.mode === 'cached_event_rerender') {
    pushLog('event', `[${_card.title}] event rerender in ${inst.executionMs}ms (reusedCompiledProgram=true)`);
  }
}

function onError(card: MessageCard, err: RuntimeError) {
  const target = cards.value.find((c) => c.key === card.key);
  if (target) target.lastError = `${err.errorCode}: ${err.message} (preservedLastValid=${err.preservedLastValid})`;
  pushLog('fault', `[${card.title}] ${err.errorCode}: ${err.message} (preserved=${err.preservedLastValid})`);
}

function onEvent(_card: MessageCard, _evt: EventDispatch) {
  refreshTelemetry();
}

onMounted(async () => {
  await mountCompiledMessage(PHASE03_MESSAGES.alpha);
  await mountCompiledMessage(PHASE03_MESSAGES.beta);
  telemetryTimer = setInterval(refreshTelemetry, 500);
});

onBeforeUnmount(() => {
  if (telemetryTimer) clearInterval(telemetryTimer);
  runtimeClient.terminate();
});
</script>

<template>
  <div class="p3-shell">
    <header class="p3-header">
      <div>
        <span class="p3-badge">Phase 03</span>
        <h1>GenUI Ω Rebuild · Isolated Client Runtime Workbench</h1>
        <p class="p3-sub">
          <code>{{ CURRENT_PROTOCOL_VERSION.tag }}</code> · <code>{{ RESPONSE_FORMAT_VERSION }}</code> ·
          2-Lane Bounded Worker Pool (QuickJS-NG WASM) · Priority Scheduler · Crash Recovery
        </p>
      </div>
      <div class="p3-actions">
        <button class="iui-btn iui-btn--sm" data-testid="btn-add-timeout" @click="mountCompiledMessage(PHASE03_MESSAGES.timeoutBomb)">
          Inject CPU Timeout (B)
        </button>
        <button class="iui-btn iui-btn--sm" data-testid="btn-add-oom" @click="mountCompiledMessage(PHASE03_MESSAGES.memoryBomb)">
          Inject Memory Bomb (C)
        </button>
        <button class="iui-btn iui-btn--sm iui-btn--danger" data-testid="btn-kill-worker" @click="triggerWorkerCrashRecovery">
          Kill Worker (D)
        </button>
        <button class="iui-btn iui-btn--sm" data-testid="btn-add-stream" @click="mountCompiledMessage(PHASE03_MESSAGES.streamingFeed, { charsPerChunk: 24, delayMs: 25 })">
          Start Concurrent Stream (E)
        </button>
        <button class="iui-btn iui-btn--sm" data-testid="btn-stress-30" @click="runStress30Messages">
          Stress 30 Msgs (F)
        </button>
        <button class="iui-btn iui-btn--sm" data-testid="btn-add-error" @click="mountCompiledMessage(PHASE03_MESSAGES.runtimeError)">
          Runtime Error Card (G)
        </button>
        <button class="iui-btn iui-btn--sm iui-btn--primary" data-testid="btn-add-unknown" @click="mountCompiledMessage(PHASE03_MESSAGES.unknownConverter, { sourceOverride: customSource })">
          Add Custom Card (H)
        </button>
      </div>
    </header>

    <div class="p3-telemetry" data-testid="telemetry-bar">
      <span><strong>Workers:</strong> {{ telemetry.activeWorkers }}/2</span>
      <span><strong>Gen (I/S):</strong> {{ telemetry.workerGenerations.interactive }}/{{ telemetry.workerGenerations.streaming }}</span>
      <span><strong>Active Isolates:</strong> {{ telemetry.activeIsolates }}</span>
      <span><strong>Hibernated:</strong> {{ telemetry.hibernatedIsolates }}</span>
      <span><strong>Tombstones:</strong> {{ telemetry.disposedTombstones }}</span>
      <span><strong>Recoveries:</strong> {{ telemetry.crashRecoveries }} ({{ telemetry.lastRecoveryMs }}ms, {{ telemetry.lastRestoredCount }} restored)</span>
      <span><strong>Coalesced:</strong> {{ telemetry.coalescedUpdates }}</span>
    </div>

    <div v-if="stressSummary" class="iui-alert iui-alert--success" style="margin: 0 20px" data-testid="stress-summary">
      <div class="iui-alert__text">{{ stressSummary }}</div>
    </div>

    <main class="p3-grid" data-testid="messages-grid">
      <section v-for="card in cards" :key="card.key" class="p3-card" :data-testid="`card-${card.identity.messageId.split('-').slice(0, 2).join('-')}`" :data-lane="card.lane">
        <div class="p3-card__head">
          <div>
            <strong>{{ card.title }}</strong>
            <span class="p3-lane">{{ card.lane }}</span>
            <span class="p3-status" :class="`is-${card.status}`">{{ card.status }}</span>
          </div>
          <button class="iui-btn iui-btn--sm iui-btn--ghost" @click="removeCard(card)">Dispose</button>
        </div>
        <div v-if="card.lastError" class="iui-alert iui-alert--error" style="margin-bottom: 10px" data-testid="card-error">
          <div class="iui-alert__text">{{ card.lastError }}</div>
        </div>
        <GenUiHost
          :ref="(el) => setHostRef(card.key, el)"
          :identity="card.identity"
          :client="runtimeClient"
          @instruction="(i) => onInstruction(card, i)"
          @event="(e) => onEvent(card, e)"
          @error="(e) => onError(card, e)"
        />
      </section>
    </main>

    <section class="p3-logs" data-testid="runtime-logs">
      <div class="p3-section-title">Runtime &amp; Recovery Log</div>
      <div v-for="row in logs.slice(0, 12)" :key="row.seq" class="p3-log-row" :class="`is-${row.kind}`">
        <span class="p3-log-kind">{{ row.kind }}</span>
        <span>{{ row.text }}</span>
      </div>
    </section>
  </div>
</template>

<style scoped>
.p3-shell {
  min-height: 100vh;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding-bottom: 20px;
}
.p3-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  flex-wrap: wrap;
  gap: 12px;
  padding: 14px 20px;
  background: #fff;
  border-bottom: 1px solid var(--g-border);
}
.p3-header h1 {
  display: inline;
  margin: 0 0 0 8px;
  font-size: 16px;
}
.p3-badge {
  background: var(--g-accent-soft);
  color: var(--g-accent);
  font-size: 11px;
  font-weight: 700;
  padding: 3px 8px;
  border-radius: 999px;
}
.p3-sub {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--g-subtle);
}
.p3-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.p3-telemetry {
  margin: 0 20px;
  display: flex;
  flex-wrap: wrap;
  gap: 16px;
  font-size: 12px;
  background: #fff;
  border: 1px solid var(--g-border);
  border-radius: var(--g-radius-sm);
  padding: 8px 14px;
  color: var(--g-muted);
}
.p3-grid {
  margin: 0 20px;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(380px, 1fr));
  gap: 14px;
}
.p3-card {
  background: #fff;
  border: 1px solid var(--g-border);
  border-radius: var(--g-radius);
  padding: 14px;
  box-shadow: var(--g-shadow);
}
.p3-card__head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 10px;
  gap: 8px;
}
.p3-lane {
  margin-left: 6px;
  font-size: 10.5px;
  padding: 2px 6px;
  border-radius: 999px;
  background: var(--g-surface-soft);
  color: var(--g-muted);
}
.p3-status {
  margin-left: 6px;
  font-size: 10.5px;
  font-weight: 600;
  text-transform: uppercase;
  color: var(--g-accent);
}
.p3-status.is-error {
  color: var(--g-danger);
}
.p3-logs {
  margin: 0 20px;
  background: #fff;
  border: 1px solid var(--g-border);
  border-radius: var(--g-radius-sm);
  padding: 10px 14px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.p3-section-title {
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  color: var(--g-subtle);
}
.p3-log-row {
  display: grid;
  grid-template-columns: 78px 1fr;
  gap: 8px;
  font-family: var(--g-mono);
  font-size: 11.5px;
  color: var(--g-muted);
}
.p3-log-kind {
  font-weight: 700;
  text-transform: uppercase;
}
.p3-log-row.is-fault {
  color: var(--g-danger);
}
.p3-log-row.is-recovery {
  color: var(--g-accent);
}
.p3-log-row.is-event {
  color: var(--g-info);
}
</style>
