<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import {
  createStateIdentity,
  type RuntimeError,
  type StateIdentity,
} from '../protocol/index.ts';
import type { SandboxWorkerClient } from '../runtime/scheduler.ts';
import type {
  GenerationErrorCode,
  GenerationSessionStatus,
  GenerationSessionSummary,
  GenerationStartRequest,
  ProviderIdentity,
  RepairRecord,
  TokenUsage,
} from '../generation/sessionProtocol.ts';
import { GenerationClient, type GenerationPublicConfig } from '../server/generationClient.ts';
import GenUiHost, { type HostReconcileTelemetry } from '../reference/renderer/GenUiHost.vue';

const props = defineProps<{
  client: SandboxWorkerClient;
}>();

interface ChatTurn {
  key: string;
  prompt: string;
  identity: StateIdentity;
  sessionId: string | null;
  status: GenerationSessionStatus;
  provider: ProviderIdentity | null;
  rawSource: string;
  reasoning: string;
  sourceRevision: number;
  programVersion: number;
  transportSeq: number;
  reconnects: number;
  droppedDuplicates: number;
  repairs: RepairRecord[];
  tokenUsage: TokenUsage;
  timings: {
    modelFirstTokenMs: number | null;
    firstVisibleTextMs: number | null;
    firstUiComponentMs: number | null;
    firstCompileMs: number | null;
    totalMs: number | null;
  };
  errorCode: GenerationErrorCode | null;
  errorMessage: string | null;
  reconcile: HostReconcileTelemetry | null;
  eventLog: string[];
  genClient: GenerationClient;
}

const QUICK_PROMPTS = [
  { label: 'A 宿舍预算', scenario: 'dorm_budget', text: '帮我做一个宿舍开学采购预算计算器，预算可以调整，并实时显示剩余金额。' },
  { label: 'C 复利图表', scenario: 'compound_interest', text: '帮我制作一个复利计算器，调整本金、年利率和投资时间后实时更新图表。' },
  { label: 'G 双计算器+图', scenario: 'mixed_dual_calc', text: '同一回答同时包含文本说明、两个独立计算器和一个联动图表。' },
  { label: 'H 普通问答', scenario: 'plain_qa', text: '解释为什么增量编译能提升流式渲染性能？' },
];

const FAULT_OPTIONS: Array<{ value: NonNullable<GenerationStartRequest['mockFault']>; label: string }> = [
  { value: 'none', label: 'Normal Stream' },
  { value: 'slow', label: 'Slow Stream' },
  { value: 'burst', label: 'Burst Tokens' },
  { value: 'mid_disconnect', label: 'Mid Disconnect + Resume' },
  { value: 'duplicate_events', label: 'Duplicate SSE Events' },
  { value: 'missing_delta', label: 'Missing Delta Gap' },
  { value: 'bad_syntax_then_repair', label: 'Syntax Error + Auto Repair' },
  { value: 'forbidden_code', label: 'Security Reject (No Bypass)' },
  { value: 'timeout', label: 'Provider Timeout' },
  { value: 'rate_limit', label: 'HTTP 429 Rate Limit' },
  { value: 'empty', label: 'Empty Response' },
  { value: 'truncated', label: 'Token Truncated' },
];

const serverConfig = ref<GenerationPublicConfig | null>(null);
const providerMode = ref<'auto' | 'mock'>('auto');
const selectedFault = ref<NonNullable<GenerationStartRequest['mockFault']>>('none');
const selectedMockScenario = ref<string>('dorm_budget');
const promptInput = ref('');
const showDebug = ref(true);
const turns = ref<ChatTurn[]>([]);
const selectedTurnKey = ref<string | null>(null);
const messagesEl = ref<HTMLElement | null>(null);
const hostRefs = new Map<string, InstanceType<typeof GenUiHost>>();
const globalError = ref<string | null>(null);

function scrollToLatest() {
  void nextTick(() => {
    if (messagesEl.value) {
      messagesEl.value.scrollTop = messagesEl.value.scrollHeight;
    }
  });
}

let turnSeq = 0;

const activeDebugTurn = computed(() => {
  if (!selectedTurnKey.value) return turns.value[turns.value.length - 1] ?? null;
  return turns.value.find((t) => t.key === selectedTurnKey.value) ?? turns.value[turns.value.length - 1] ?? null;
});

function setHostRef(key: string, el: unknown) {
  if (el) hostRefs.set(key, el as InstanceType<typeof GenUiHost>);
  else hostRefs.delete(key);
}

function pushTurnLog(turn: ChatTurn, msg: string) {
  turn.eventLog = [`${new Date().toLocaleTimeString()} ${msg}`, ...turn.eventLog.slice(0, 29)];
}

function syncSummary(turn: ChatTurn, summary: GenerationSessionSummary) {
  turn.sessionId = summary.sessionId;
  turn.status = summary.status;
  turn.provider = summary.provider;
  turn.tokenUsage = { ...summary.metrics.tokenUsage };
  turn.timings = { ...summary.metrics.timings };
  turn.repairs = [...summary.repairs];
  turn.reconnects = Math.max(turn.reconnects, summary.metrics.reconnects);
  if (summary.errorCode) turn.errorCode = summary.errorCode;
  if (summary.errorMessage) turn.errorMessage = summary.errorMessage;
}

function buildStreamCallbacks(turn: ChatTurn, key: string) {
  let applyChain = Promise.resolve();
  let recoveryRenderFailed = false;
  return {
    onSession(info: { sessionId: string; status: GenerationSessionStatus; provider: ProviderIdentity }) {
      turn.sessionId = info.sessionId;
      turn.status = info.status;
      turn.provider = info.provider;
      pushTurnLog(turn, `session ${info.sessionId.slice(0, 8)} (${info.provider.kind}:${info.provider.model})`);
    },
    onState(status: GenerationSessionStatus, seq: number) {
      turn.status = status;
      turn.transportSeq = Math.max(turn.transportSeq, seq);
      pushTurnLog(turn, `state=${status} seq=${seq}`);
    },
    onReasoning(chunk: string, seq: number) {
      turn.reasoning += chunk;
      turn.transportSeq = Math.max(turn.transportSeq, seq);
    },
    onSourceChunk(chunk: string, rev: number, seq: number) {
      turn.rawSource += chunk;
      turn.sourceRevision = rev;
      turn.transportSeq = Math.max(turn.transportSeq, seq);
    },
    onSourceSync(source: string, rev: number, reasoning: string, seq: number) {
      turn.rawSource = source;
      turn.reasoning = reasoning;
      turn.sourceRevision = rev;
      turn.transportSeq = Math.max(turn.transportSeq, seq);
    },
    onProgram(program: import('../protocol/index.ts').ProgramUpdate, meta: { programVersion: number; transportSeq: number; resynced?: boolean }) {
      turn.programVersion = Math.max(turn.programVersion, meta.programVersion);
      turn.transportSeq = Math.max(turn.transportSeq, meta.transportSeq);
      if (meta.resynced) pushTurnLog(turn, `resync_snapshot v${meta.programVersion}`);
      applyChain = applyChain.then(async () => {
        let host = hostRefs.get(key);
        if (!host) {
          await nextTick();
          host = hostRefs.get(key);
        }
        if (!host) return;
        try {
          await host.applyProgramUpdate(program, { lane: 'streaming' });
        } catch (err) {
          const rtErr = err as RuntimeError;
          const errCode = rtErr.errorCode ?? 'RENDER_ERROR';
          const errMsg = rtErr.message ?? String(err);
          turn.errorCode = errCode;
          turn.errorMessage = meta.resynced
            ? `Recovery snapshot render failed: ${errMsg}`
            : errMsg;
          if (meta.resynced) {
            recoveryRenderFailed = true;
            turn.status = 'FAILED';
          }
          pushTurnLog(turn, `sandbox err: ${errCode} (${errMsg})`);
        }
      });
    },
    onDiagnostic(payload: { transportSeq: number; errorCode: GenerationErrorCode; preservedLastValid: boolean }) {
      turn.transportSeq = Math.max(turn.transportSeq, payload.transportSeq);
      pushTurnLog(turn, `diagnostic ${payload.errorCode} (preserved=${payload.preservedLastValid})`);
    },
    onRepairAttempt(rec: RepairRecord & { maxAttempts: number }, seq: number) {
      turn.repairs = [...turn.repairs, rec];
      turn.rawSource = '';
      turn.transportSeq = Math.max(turn.transportSeq, seq);
      pushTurnLog(turn, `repair_attempt #${rec.attempt}/${rec.maxAttempts}: ${rec.errorCode}`);
    },
    onUsage(usage: TokenUsage, seq: number) {
      turn.tokenUsage = { ...usage };
      turn.transportSeq = Math.max(turn.transportSeq, seq);
    },
    onDuplicateDropped(seq: number) {
      turn.droppedDuplicates += 1;
      pushTurnLog(turn, `dropped duplicate transportSeq=${seq}`);
    },
    onReconnect(attempt: number, afterSeq: number) {
      turn.reconnects += 1;
      pushTurnLog(turn, `reconnecting #${attempt} afterSeq=${afterSeq}`);
    },
    onDone(summary: GenerationSessionSummary) {
      syncSummary(turn, summary);
      if (recoveryRenderFailed) {
        turn.status = 'FAILED';
      }
      pushTurnLog(turn, `${turn.status} in ${summary.metrics.timings.totalMs ?? '—'}ms`);
      scrollToLatest();
    },
    onCancelled(summary: GenerationSessionSummary | null) {
      if (summary) syncSummary(turn, summary);
      else turn.status = 'CANCELLED';
      pushTurnLog(turn, 'CANCELLED by user');
    },
    onError(errorCode: GenerationErrorCode, message: string, summary?: GenerationSessionSummary) {
      if (summary) syncSummary(turn, summary);
      turn.status = 'FAILED';
      turn.errorCode = errorCode;
      turn.errorMessage = message;
      pushTurnLog(turn, `FAILED ${errorCode}: ${message}`);
    },
  };
}

async function sendPrompt(overrideText?: string, overrideScenario?: string) {
  const text = (overrideText ?? promptInput.value).trim();
  if (!text) return;
  globalError.value = null;
  if (!overrideText) promptInput.value = '';

  const history = turns.value
    .filter((t) => t.status === 'COMPLETED' && t.rawSource)
    .slice(-6)
    .flatMap((t) => [
      { role: 'user' as const, content: t.prompt },
      { role: 'assistant' as const, content: t.rawSource },
    ]);

  const key = `turn-${++turnSeq}`;
  const identity = createStateIdentity({
    conversationId: 'p05-chat',
    messageId: key,
    instanceId: `inst-${turnSeq}`,
    stateNamespace: `ns-${key}`,
  });

  const genClient = new GenerationClient('');
  const turn = reactive<ChatTurn>({
    key,
    prompt: text,
    identity,
    sessionId: null,
    status: 'CREATED',
    provider: null,
    rawSource: '',
    reasoning: '',
    sourceRevision: 0,
    programVersion: 0,
    transportSeq: 0,
    reconnects: 0,
    droppedDuplicates: 0,
    repairs: [],
    tokenUsage: { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, totalTokens: 0 },
    timings: {
      modelFirstTokenMs: null,
      firstVisibleTextMs: null,
      firstUiComponentMs: null,
      firstCompileMs: null,
      totalMs: null,
    },
    errorCode: null,
    errorMessage: null,
    reconcile: null,
    eventLog: [],
    genClient,
  });

  turns.value = [...turns.value, turn];
  selectedTurnKey.value = key;
  scrollToLatest();
  await nextTick();

  const req: GenerationStartRequest = {
    identity,
    prompt: text,
    history,
    providerMode: providerMode.value,
    mockScenario: overrideScenario ?? selectedMockScenario.value,
    mockFault: providerMode.value === 'mock' ? selectedFault.value : 'none',
    coalesceMs: 35,
    maxRepairAttempts: 1,
  };

  void genClient.runGeneration(req, buildStreamCallbacks(turn, key));
}

async function resumeSessionFromQuery() {
  const params = new URLSearchParams(window.location.search);
  const sid = params.get('resumeSession');
  if (!sid) return;
  const afterSeq = Math.max(0, Number(params.get('afterSeq') ?? '0') || 0);
  const resp = await fetch(`/api/generate/session/${encodeURIComponent(sid)}`);
  if (!resp.ok) {
    globalError.value = `Failed to load session ${sid}: HTTP ${resp.status}`;
    return;
  }
  const data = (await resp.json()) as { summary: GenerationSessionSummary };
  const key = `turn-${++turnSeq}`;
  const genClient = new GenerationClient('');
  const turn = reactive<ChatTurn>({
    key,
    prompt: `Resume ${sid.slice(0, 8)} (afterSeq=${afterSeq})`,
    identity: data.summary.identity,
    sessionId: sid,
    status: 'CREATED',
    provider: data.summary.provider,
    rawSource: '',
    reasoning: '',
    sourceRevision: 0,
    programVersion: 0,
    transportSeq: afterSeq,
    reconnects: 0,
    droppedDuplicates: 0,
    repairs: [],
    tokenUsage: { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, totalTokens: 0 },
    timings: {
      modelFirstTokenMs: null,
      firstVisibleTextMs: null,
      firstUiComponentMs: null,
      firstCompileMs: null,
      totalMs: null,
    },
    errorCode: null,
    errorMessage: null,
    reconcile: null,
    eventLog: [],
    genClient,
  });
  turns.value = [...turns.value, turn];
  selectedTurnKey.value = key;
  await nextTick();
  void genClient.streamSession(sid, data.summary.identity, buildStreamCallbacks(turn, key), {
    startAfterSeq: afterSeq,
  });
}

async function stopTurn(turn: ChatTurn) {
  await turn.genClient.cancel(turn.sessionId ?? undefined);
  pushTurnLog(turn, 'cancel requested');
}

function regenerateTurn(turn: ChatTurn) {
  void sendPrompt(turn.prompt, selectedMockScenario.value);
}

function onTurnReconciled(turn: ChatTurn, stats: HostReconcileTelemetry) {
  turn.reconcile = stats;
}

function onTurnError(turn: ChatTurn, err: RuntimeError) {
  turn.errorCode = err.errorCode;
  turn.errorMessage = err.message;
  if (turn.reconnects > 0 || turn.eventLog.some((l) => l.includes('resync_snapshot'))) {
    turn.status = 'FAILED';
  }
  pushTurnLog(turn, `host error: ${err.errorCode} (${err.message})`);
}

async function loadConfig() {
  try {
    const client = new GenerationClient('');
    serverConfig.value = await client.fetchConfig();
  } catch (err) {
    globalError.value = err instanceof Error ? err.message : String(err);
  }
}

onMounted(() => {
  void loadConfig();
  void resumeSessionFromQuery();
});

onBeforeUnmount(() => {
  for (const t of turns.value) {
    void t.genClient.cancel(t.sessionId ?? undefined);
  }
});
</script>

<template>
  <div class="cw-root" data-testid="chat-workbench">
    <div class="cw-topbar">
      <div class="cw-status-group">
        <span
          class="cw-pill"
          :class="providerMode === 'mock' ? 'is-mock' : serverConfig?.liveConfigured ? 'is-live' : 'is-warn'"
          data-testid="provider-badge"
        >
          <template v-if="providerMode === 'mock'">MOCK TEST (NOT LIVE LLM)</template>
          <template v-else-if="serverConfig?.liveConfigured">
            LIVE: {{ serverConfig.providerName }} / {{ serverConfig.model }}
          </template>
          <template v-else>UNCONFIGURED (No live API key)</template>
        </span>
        <select v-model="providerMode" class="iui-select cw-sel" data-testid="provider-mode-select">
          <option value="auto">Live LLM (auto, no silent fallback)</option>
          <option value="mock">Mock Fault Test (explicit)</option>
        </select>
        <select
          v-if="providerMode === 'mock'"
          v-model="selectedFault"
          class="iui-select cw-sel"
          data-testid="mock-fault-select"
        >
          <option v-for="opt in FAULT_OPTIONS" :key="opt.value" :value="opt.value">
            {{ opt.label }}
          </option>
        </select>
      </div>
      <button class="iui-btn iui-btn--sm iui-btn--ghost" data-testid="toggle-debug-btn" @click="showDebug = !showDebug">
        {{ showDebug ? 'Hide Debug Panel' : 'Show Debug Panel' }}
      </button>
    </div>

    <div v-if="globalError" class="iui-alert iui-alert--error">{{ globalError }}</div>

    <div class="cw-layout" :class="{ 'has-debug': showDebug }">
      <!-- User-facing conversational surface -->
      <div class="cw-main">
        <div class="cw-quick">
          <button
            v-for="qp in QUICK_PROMPTS"
            :key="qp.label"
            class="iui-btn iui-btn--sm iui-btn--ghost"
            :data-testid="`quick-${qp.scenario}`"
            @click="selectedMockScenario = qp.scenario; sendPrompt(qp.text, qp.scenario)"
          >
            {{ qp.label }}
          </button>
        </div>

        <div ref="messagesEl" class="cw-messages" data-testid="chat-messages">
          <div v-if="turns.length === 0" class="cw-empty">
            输入任意自然语言问题开始生成式 UI 对话。<br />
            <small>未配置真实 LLM Key 时选择 Live 模式会明确报 <code>PROVIDER_UNCONFIGURED</code>，绝不静默伪造回答；如需确定性网络故障测试请显式切换 <code>Mock Fault Test</code>。</small>
          </div>
          <article
            v-for="turn in turns"
            :key="turn.key"
            class="cw-turn"
            :class="{ 'is-selected': activeDebugTurn?.key === turn.key }"
            :data-testid="`chat-turn-${turn.key}`"
            @click="selectedTurnKey = turn.key"
          >
            <div class="cw-user-bubble">{{ turn.prompt }}</div>
            <div class="cw-assistant-card">
              <div class="cw-turn-head">
                <span class="cw-state-tag" :class="`is-${turn.status.toLowerCase()}`" data-testid="turn-status">
                  {{ turn.status }}
                </span>
                <span v-if="turn.provider" class="cw-meta-text">
                  {{ turn.provider.kind === 'mock-test' ? 'MOCK' : 'LIVE' }} · {{ turn.provider.model }}
                </span>
                <span v-if="turn.reconnects > 0" class="cw-meta-tag" data-testid="turn-reconnects">
                  Resumed ×{{ turn.reconnects }}
                </span>
                <span v-if="turn.repairs.length > 0" class="cw-meta-tag" data-testid="turn-repairs">
                  Repairs: {{ turn.repairs.length }}
                </span>
                <div class="cw-turn-actions">
                  <button
                    v-if="turn.status === 'CREATED' || turn.status === 'GENERATING' || turn.status === 'STREAMING'"
                    class="iui-btn iui-btn--sm iui-btn--danger"
                    data-testid="btn-stop-generation"
                    @click.stop="stopTurn(turn)"
                  >
                    Stop
                  </button>
                  <button
                    v-else
                    class="iui-btn iui-btn--sm iui-btn--ghost"
                    data-testid="btn-regenerate"
                    @click.stop="regenerateTurn(turn)"
                  >
                    Regenerate
                  </button>
                </div>
              </div>

              <div v-if="turn.errorMessage" class="iui-alert iui-alert--error" data-testid="turn-error">
                <div class="iui-alert__text">
                  <strong v-if="turn.errorCode">{{ turn.errorCode }}: </strong>{{ turn.errorMessage }}
                </div>
              </div>

              <GenUiHost
                :ref="(el) => setHostRef(turn.key, el)"
                :identity="turn.identity"
                :client="props.client"
                lane="streaming"
                delivery-mode="patch"
                @reconciled="(s) => onTurnReconciled(turn, s)"
                @error="(e) => onTurnError(turn, e)"
              />
            </div>
          </article>
        </div>

        <form class="cw-composer" @submit.prevent="sendPrompt()">
          <input
            v-model="promptInput"
            class="iui-input cw-composer-input"
            data-testid="chat-input"
            placeholder="输入任意自然语言需求（例如：做一个宿舍预算计算器 / 解释二叉树）…"
          />
          <button type="submit" class="iui-btn iui-btn--primary" data-testid="btn-send-chat">
            Send
          </button>
        </form>
      </div>

      <!-- Developer debug drawer (strictly separated from user UI) -->
      <aside v-if="showDebug" class="cw-debug" data-testid="debug-panel">
        <div class="cw-debug-title">Developer Debug Panel</div>
        <template v-if="activeDebugTurn">
          <div class="cw-debug-kv">
            <span><strong>Provider:</strong> {{ activeDebugTurn.provider?.name ?? serverConfig?.providerName ?? 'n/a' }} ({{ activeDebugTurn.provider?.kind ?? providerMode }})</span>
            <span><strong>Model:</strong> {{ activeDebugTurn.provider?.model ?? serverConfig?.model ?? 'none' }}</span>
            <span v-if="activeDebugTurn.provider?.degradedReason"><strong>Degraded:</strong> {{ activeDebugTurn.provider.degradedReason }}</span>
            <span><strong>Session:</strong> {{ activeDebugTurn.sessionId ?? 'none' }}</span>
            <span><strong>Message:</strong> {{ activeDebugTurn.identity.messageId }}</span>
            <span><strong>Versions:</strong> src={{ activeDebugTurn.sourceRevision }} · prog={{ activeDebugTurn.programVersion }} · render={{ activeDebugTurn.reconcile?.renderSequence ?? 0 }} · sse={{ activeDebugTurn.transportSeq }}</span>
            <span><strong>Tokens:</strong> P={{ activeDebugTurn.tokenUsage.promptTokens }} / C={{ activeDebugTurn.tokenUsage.completionTokens }} / R={{ activeDebugTurn.tokenUsage.reasoningTokens }} / T={{ activeDebugTurn.tokenUsage.totalTokens }}</span>
            <span><strong>Net:</strong> reconnects={{ activeDebugTurn.reconnects }} · dupDropped={{ activeDebugTurn.droppedDuplicates }}</span>
            <span><strong>Timings (ms):</strong> firstTok={{ activeDebugTurn.timings.modelFirstTokenMs ?? '—' }} · firstText={{ activeDebugTurn.timings.firstVisibleTextMs ?? '—' }} · firstUI={{ activeDebugTurn.timings.firstUiComponentMs ?? '—' }} · total={{ activeDebugTurn.timings.totalMs ?? '—' }}</span>
            <span v-if="activeDebugTurn.reconcile"><strong>Patch:</strong> kind={{ activeDebugTurn.reconcile.lastKind }} · ops={{ activeDebugTurn.reconcile.appliedOps }} · wire={{ activeDebugTurn.reconcile.lastWireBytes }}B · m/u/d={{ activeDebugTurn.reconcile.mountedNodes }}/{{ activeDebugTurn.reconcile.updatedNodes }}/{{ activeDebugTurn.reconcile.unmountedNodes }}</span>
          </div>
          <div v-if="activeDebugTurn.reasoning" class="cw-debug-section">
            <div class="cw-debug-sub">Reasoning Stream (isolated from compiler)</div>
            <pre class="cw-pre">{{ activeDebugTurn.reasoning }}</pre>
          </div>
          <div class="cw-debug-section">
            <div class="cw-debug-sub">Raw genui-mdx/1.0 Source</div>
            <pre class="cw-pre">{{ activeDebugTurn.rawSource || '(empty)' }}</pre>
          </div>
          <div class="cw-debug-section">
            <div class="cw-debug-sub">Event &amp; Recovery Log</div>
            <div v-for="(line, idx) in activeDebugTurn.eventLog" :key="idx" class="cw-log">{{ line }}</div>
          </div>
        </template>
        <div v-else class="cw-meta-text">Select or send a message to inspect live generation telemetry.</div>
      </aside>
    </div>
  </div>
</template>

<style scoped>
.cw-root {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 0 20px 20px;
}
.cw-topbar {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  background: #ffffff;
  border: 1px solid #cbd5e1;
  border-radius: 8px;
}
.cw-status-group {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.cw-pill {
  font-size: 11px;
  font-weight: 700;
  padding: 3px 8px;
  border-radius: 999px;
}
.cw-pill.is-live { background: #dcfce7; color: #166534; }
.cw-pill.is-mock { background: #fef3c7; color: #92400e; }
.cw-pill.is-warn { background: #fee2e2; color: #991b1b; }
.cw-sel { width: auto; padding: 4px 8px; font-size: 12px; }
.cw-layout {
  display: grid;
  grid-template-columns: 1fr;
  gap: 12px;
}
.cw-layout.has-debug {
  grid-template-columns: minmax(0, 1.6fr) minmax(300px, 0.9fr);
}
.cw-main {
  display: flex;
  flex-direction: column;
  gap: 10px;
  background: #ffffff;
  border: 1px solid #cbd5e1;
  border-radius: 10px;
  padding: 12px;
  min-height: 540px;
}
.cw-quick { display: flex; flex-wrap: wrap; gap: 6px; }
.cw-messages {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 12px;
  overflow-y: auto;
  max-height: 560px;
  padding: 4px 2px;
}
.cw-empty {
  color: #64748b;
  font-size: 13px;
  text-align: center;
  padding: 48px 16px;
}
.cw-turn { display: flex; flex-direction: column; gap: 6px; }
.cw-turn.is-selected .cw-assistant-card { border-color: #0284c7; }
.cw-user-bubble {
  align-self: flex-end;
  max-width: 80%;
  background: #0f172a;
  color: #f8fafc;
  padding: 8px 12px;
  border-radius: 10px 10px 2px 10px;
  font-size: 13px;
}
.cw-assistant-card {
  border: 1px solid #e2e8f0;
  border-radius: 10px;
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  background: #f8fafc;
}
.cw-turn-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.cw-turn-actions { margin-left: auto; display: flex; gap: 6px; }
.cw-state-tag {
  font-size: 10px;
  font-weight: 700;
  padding: 2px 6px;
  border-radius: 4px;
  background: #e2e8f0;
  color: #334155;
}
.cw-state-tag.is-streaming, .cw-state-tag.is-generating { background: #fef3c7; color: #92400e; }
.cw-state-tag.is-completed { background: #dcfce7; color: #166534; }
.cw-state-tag.is-failed { background: #fee2e2; color: #991b1b; }
.cw-state-tag.is-cancelled { background: #e2e8f0; color: #475569; }
.cw-meta-text { font-size: 11px; color: #64748b; }
.cw-meta-tag { font-size: 10px; background: #e0f2fe; color: #0369a1; padding: 1px 6px; border-radius: 4px; }
.cw-composer { display: flex; gap: 8px; }
.cw-composer-input { flex: 1; }
.cw-debug {
  background: #0f172a;
  color: #e2e8f0;
  border-radius: 10px;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  font-size: 11px;
  max-height: 680px;
  overflow: auto;
}
.cw-debug-title { font-size: 13px; font-weight: 700; color: #38bdf8; }
.cw-debug-kv { display: flex; flex-direction: column; gap: 4px; line-height: 1.4; }
.cw-debug-section { border-top: 1px solid #334155; padding-top: 8px; }
.cw-debug-sub { font-weight: 700; color: #94a3b8; margin-bottom: 4px; }
.cw-pre {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
  background: #1e293b;
  padding: 6px;
  border-radius: 6px;
  max-height: 180px;
  overflow: auto;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10px;
}
.cw-log {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10px;
  color: #cbd5e1;
  padding: 1px 0;
}
</style>
