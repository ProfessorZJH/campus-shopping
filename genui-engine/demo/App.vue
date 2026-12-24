<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import {
  createStateIdentity,
  CURRENT_PROTOCOL_VERSION,
  RESPONSE_FORMAT_VERSION,
  type EventDispatch,
  type PatchDeliveryMode,
  type ProgramUpdate,
  type RenderInstruction,
  type RuntimeError,
  type StateIdentity,
} from '../protocol/index.ts';
import { StreamCompileClient } from '../server/client.ts';
import { SandboxWorkerClient, type RuntimeTelemetry, type WorkerLane } from '../runtime/scheduler.ts';
import GenUiHost, { type HostReconcileTelemetry } from '../reference/renderer/GenUiHost.vue';
import ChatWorkbench from './ChatWorkbench.vue';
import { PHASE03_MESSAGES, type RuntimeMessageTemplate } from '../examples/runtimeScenarios.ts';
import { PHASE04_SCENARIOS } from '../examples/reconcilerScenarios.ts';

interface MessageCard {
  key: string;
  title: string;
  lane: WorkerLane;
  deliveryMode: PatchDeliveryMode;
  identity: StateIdentity;
  lastError: string | null;
  status: 'loading' | 'ready' | 'error' | 'streaming';
  reconcile: HostReconcileTelemetry | null;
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
  lastFailedRestoreCount: 0,
  maxActiveIsolatesPerWorker: 16,
  recycledWorkers: 0,
  ipcStats: {
    snapshotsReceived: 0,
    patchesReceived: 0,
    snapshotBytes: 0,
    patchBytes: 0,
    lastPayloadBytes: 0,
    lastDeliveryKind: null,
  },
});
const logs = ref<LogRow[]>([]);
const stressSummary = ref<string>('');
const customSource = ref<string>(PHASE03_MESSAGES.unknownConverter.source);
const activeView = ref<'lab' | 'chat'>(
  typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('view') === 'chat'
    ? 'chat'
    : 'lab',
);
const isEmbedded = ref(
  typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('embedded') === '1',
);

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

async function mountCompiledMessage(
  template: RuntimeMessageTemplate,
  opts?: { charsPerChunk?: number; delayMs?: number; sourceOverride?: string; deliveryMode?: PatchDeliveryMode },
) {
  const key = `${template.id}-${++instSeq}`;
  const identity = createStateIdentity({
    conversationId: 'p04-workbench',
    messageId: key,
    instanceId: `inst-${instSeq}`,
    stateNamespace: `ns-${key}`,
  });

  const card: MessageCard = {
    key,
    title: template.title,
    lane: template.lane,
    deliveryMode: opts?.deliveryMode ?? 'patch',
    identity,
    lastError: null,
    status: 'streaming',
    reconcile: null,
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
    pushLog('event', `[${_card.title}] ${inst.patchMode ?? 'snapshot'} seq=${inst.renderSequence} in ${inst.executionMs}ms`);
  }
}

function onReconciled(card: MessageCard, stats: HostReconcileTelemetry) {
  const target = cards.value.find((c) => c.key === card.key);
  if (target) target.reconcile = stats;
  refreshTelemetry();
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
  // Expose lightweight host-handle lookup for Playwright dead-event / gap recovery assertions
  (window as unknown as Record<string, unknown>).__genuiHosts = hostRefs;
  (window as unknown as Record<string, unknown>).__genuiClient = runtimeClient;
  telemetryTimer = setInterval(refreshTelemetry, 500);
  if (activeView.value === 'lab') {
    await mountCompiledMessage(PHASE03_MESSAGES.alpha);
    await mountCompiledMessage(PHASE03_MESSAGES.beta);
  }
});

onBeforeUnmount(() => {
  if (telemetryTimer) clearInterval(telemetryTimer);
  runtimeClient.terminate();
});
</script>

<template>
  <div class="p3-shell" :class="{ 'is-chat': activeView === 'chat', 'is-embedded': isEmbedded }">
    <header v-if="!isEmbedded" class="p3-header">
      <div class="p3-brand">
        <span class="p3-badge">GenUI Ω</span>
        <h1>Intelligent UI Streaming Workbench</h1>
        <p v-if="activeView === 'lab'" class="p3-sub">
          <code>{{ CURRENT_PROTOCOL_VERSION.tag }}</code> · <code>{{ RESPONSE_FORMAT_VERSION }}</code> ·
          QuickJS Worker · Copy-on-Write Reconciler
        </p>
      </div>
      <div class="p3-header-right">
        <div class="p3-view-switch" role="tablist">
          <button
            class="p3-view-btn"
            :class="{ 'is-active': activeView === 'chat' }"
            data-testid="tab-chat-workbench"
            @click="activeView = 'chat'"
          >
            Chat
          </button>
          <button
            class="p3-view-btn"
            :class="{ 'is-active': activeView === 'lab' }"
            data-testid="tab-runtime-lab"
            @click="activeView = 'lab'"
          >
            Runtime Lab
          </button>
        </div>
      </div>
      <div v-if="activeView === 'lab'" class="p3-actions">
        <!-- Phase 03 preserved regression buttons -->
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
        <!-- Phase 04 Reconciler & State Continuity scenarios -->
        <button class="iui-btn iui-btn--sm" data-testid="btn-p4-budget-confirm" @click="mountCompiledMessage(PHASE04_SCENARIOS.budgetConfirm)">
          P04-A Budget Confirm
        </button>
        <button class="iui-btn iui-btn--sm" data-testid="btn-p4-products-100" @click="mountCompiledMessage(PHASE04_SCENARIOS.products100, { deliveryMode: 'patch' })">
          P04-B 100 Items (Patch)
        </button>
        <button class="iui-btn iui-btn--sm" data-testid="btn-p4-products-100-snap" @click="mountCompiledMessage(PHASE04_SCENARIOS.products100, { deliveryMode: 'snapshot' })">
          P04-B 100 Items (Snap)
        </button>
        <button class="iui-btn iui-btn--sm" data-testid="btn-p4-reorder" @click="mountCompiledMessage(PHASE04_SCENARIOS.productReorder)">
          P04-C Reorder
        </button>
        <button class="iui-btn iui-btn--sm" data-testid="btn-p4-ime-form" @click="mountCompiledMessage(PHASE04_SCENARIOS.imeFormStream, { charsPerChunk: 45, delayMs: 25 })">
          P04-D IME Stream
        </button>
        <button class="iui-btn iui-btn--sm" data-testid="btn-p4-budget-partial" @click="mountCompiledMessage(PHASE04_SCENARIOS.budgetPartial)">
          P04-E Scoped Budget
        </button>
        <button class="iui-btn iui-btn--sm" data-testid="btn-p4-dynamic-form" @click="mountCompiledMessage(PHASE04_SCENARIOS.dynamicForm)">
          P04-F Dynamic Form
        </button>
        <button class="iui-btn iui-btn--sm" data-testid="btn-p4-long-stream" @click="mountCompiledMessage(PHASE04_SCENARIOS.longStreamConcurrent, { charsPerChunk: 45, delayMs: 25 })">
          P04-H Long Stream
        </button>
        <button class="iui-btn iui-btn--sm" data-testid="btn-p4-item-cards" @click="mountCompiledMessage(PHASE04_SCENARIOS.localItemCards)">
          P04-J ItemCard A/B
        </button>
        <button class="iui-btn iui-btn--sm" data-testid="btn-p4-item-cards-100" @click="mountCompiledMessage(PHASE04_SCENARIOS.localItemCards100)">
          P04-K 100 ItemCards
        </button>
        <button class="iui-btn iui-btn--sm" data-testid="btn-p4-same-key-parents" @click="mountCompiledMessage(PHASE04_SCENARIOS.sameKeyDifferentParents)">
          P04-L Same Key Parents
        </button>
      </div>
    </header>

    <ChatWorkbench v-if="activeView === 'chat'" :client="runtimeClient" />

    <template v-else>
    <div class="p3-telemetry" data-testid="telemetry-bar">
      <span><strong>Workers:</strong> {{ telemetry.activeWorkers }}/2</span>
      <span><strong>Gen (I/S):</strong> {{ telemetry.workerGenerations.interactive }}/{{ telemetry.workerGenerations.streaming }}</span>
      <span><strong>Active Isolates:</strong> {{ telemetry.activeIsolates }}</span>
      <span><strong>Hibernated:</strong> {{ telemetry.hibernatedIsolates }}</span>
      <span><strong>Tombstones:</strong> {{ telemetry.disposedTombstones }}</span>
      <span><strong>Recoveries:</strong> {{ telemetry.crashRecoveries }} ({{ telemetry.lastRecoveryMs }}ms, {{ telemetry.lastRestoredCount }} restored)</span>
      <span><strong>Coalesced:</strong> {{ telemetry.coalescedUpdates }}</span>
      <span><strong>IPC:</strong> {{ telemetry.ipcStats.snapshotsReceived }} snap ({{ telemetry.ipcStats.snapshotBytes }}B) / {{ telemetry.ipcStats.patchesReceived }} patch ({{ telemetry.ipcStats.patchBytes }}B)</span>
    </div>

    <div v-if="stressSummary" class="iui-alert iui-alert--success" style="margin: 0 20px" data-testid="stress-summary">
      <div class="iui-alert__text">{{ stressSummary }}</div>
    </div>

    <main class="p3-grid" data-testid="messages-grid">
      <section v-for="card in cards" :key="card.key" class="p3-card" :data-card-key="card.key" :data-testid="`card-${card.identity.messageId.split('-').slice(0, 2).join('-')}`" :data-lane="card.lane">
        <div class="p3-card__head">
          <div>
            <strong>{{ card.title }}</strong>
            <span class="p3-lane">{{ card.lane }}</span>
            <span class="p3-lane">{{ card.deliveryMode }}</span>
            <span class="p3-status" :class="`is-${card.status}`">{{ card.status }}</span>
          </div>
          <button class="iui-btn iui-btn--sm iui-btn--ghost" @click="removeCard(card)">Dispose</button>
        </div>
        <div v-if="card.reconcile" class="p4-stats" data-testid="card-reconcile-stats">
          seq={{ card.reconcile.renderSequence }} · kind={{ card.reconcile.lastKind }} · ops={{ card.reconcile.appliedOps }} ·
          wire={{ card.reconcile.lastWireBytes }}B · apply={{ card.reconcile.patchApplyMs }}ms ·
          m/u/d={{ card.reconcile.mountedNodes }}/{{ card.reconcile.updatedNodes }}/{{ card.reconcile.unmountedNodes }} ·
          deadBlocked={{ card.reconcile.rejectedDeadEvents }} · recover={{ card.reconcile.snapshotRecoveries }}
        </div>
        <div v-if="card.lastError" class="iui-alert iui-alert--error" style="margin-bottom: 10px" data-testid="card-error">
          <div class="iui-alert__text">{{ card.lastError }}</div>
        </div>
        <GenUiHost
          :ref="(el) => setHostRef(card.key, el)"
          :identity="card.identity"
          :client="runtimeClient"
          :delivery-mode="card.deliveryMode"
          @instruction="(i) => onInstruction(card, i)"
          @reconciled="(r) => onReconciled(card, r)"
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
    </template>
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
.p3-shell.is-chat {
  height: 100dvh;
  overflow: hidden;
  gap: 0;
  padding-bottom: 0;
}
.p3-header {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  padding: 10px 22px;
  flex: none;
  background: rgba(255, 255, 255, 0.88);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
  border-bottom: 1px solid rgba(15, 23, 42, 0.07);
}
.p3-brand {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 10px;
}
.p3-view-switch {
  display: inline-flex;
  padding: 3px;
  border-radius: 10px;
  background: #f0f2f5;
  gap: 2px;
}
.p3-view-btn {
  border: none;
  background: transparent;
  padding: 5px 12px;
  border-radius: 7px;
  font-size: 12.5px;
  font-weight: 500;
  color: #525866;
  cursor: pointer;
  transition: all 0.18s cubic-bezier(0.22, 1, 0.36, 1);
}
.p3-view-btn.is-active {
  background: #ffffff;
  color: #0d0d0d;
  font-weight: 600;
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.1);
}
.p3-badge {
  display: inline-block;
  font-size: 10.5px;
  font-weight: 700;
  color: #047857;
  background: rgba(16, 163, 127, 0.1);
  padding: 2px 8px;
  border-radius: 999px;
  margin-right: 8px;
  vertical-align: middle;
}
.p3-header h1 {
  display: inline;
  margin: 0;
  font-size: 15.5px;
  font-weight: 700;
  letter-spacing: -0.015em;
  color: #0d0d0d;
  vertical-align: middle;
}
.p3-sub {
  margin: 3px 0 0;
  font-size: 11.5px;
  color: #868c98;
}
.p3-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.p3-telemetry {
  margin: 0 20px;
  padding: 8px 12px;
  border-radius: 8px;
  background: #0f172a;
  color: #e2e8f0;
  font-size: 12px;
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
}
.p3-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(380px, 1fr));
  gap: 14px;
  padding: 0 20px;
}
.p3-card {
  background: #ffffff;
  border: 1px solid #cbd5e1;
  border-radius: 10px;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 620px;
  overflow: auto;
}
.p3-card__head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}
.p3-lane {
  display: inline-block;
  margin-left: 6px;
  padding: 1px 6px;
  font-size: 11px;
  border-radius: 4px;
  background: #f1f5f9;
  color: #334155;
}
.p3-status {
  display: inline-block;
  margin-left: 6px;
  padding: 1px 6px;
  font-size: 11px;
  border-radius: 4px;
  background: #e2e8f0;
}
.p3-status.is-ready {
  background: #dcfce7;
  color: #166534;
}
.p3-status.is-streaming {
  background: #fef3c7;
  color: #92400e;
}
.p3-status.is-error {
  background: #fee2e2;
  color: #991b1b;
}
.p4-stats {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  color: #334155;
  background: #f8fafc;
  border: 1px solid #e2e8f0;
  border-radius: 6px;
  padding: 4px 8px;
}
.p3-logs {
  margin: 0 20px;
  padding: 12px;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  background: #ffffff;
}
.p3-section-title {
  font-size: 12px;
  font-weight: 700;
  color: #334155;
  margin-bottom: 6px;
}
.p3-log-row {
  display: flex;
  gap: 8px;
  font-size: 12px;
  padding: 3px 0;
  border-bottom: 1px solid #f1f5f9;
}
.p3-log-kind {
  font-weight: 700;
  text-transform: uppercase;
  font-size: 10px;
  min-width: 60px;
  color: #64748b;
}
.p3-log-row.is-fault .p3-log-kind {
  color: #dc2626;
}
.p3-log-row.is-recovery .p3-log-kind {
  color: #0284c7;
}
.p3-log-row.is-event .p3-log-kind {
  color: #16a34a;
}
</style>
