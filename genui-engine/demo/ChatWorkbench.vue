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
  { label: '宿舍预算', scenario: 'dorm_budget', text: '帮我做一个宿舍开学采购预算计算器，预算可以调整，并实时显示剩余金额。' },
  { label: '复利图表', scenario: 'compound_interest', text: '帮我制作一个复利计算器，调整本金、年利率和投资时间后实时更新图表。' },
  { label: '双计算器+图', scenario: 'mixed_dual_calc', text: '同一回答同时包含文本说明、两个独立计算器和一个联动图表。' },
  { label: '普通问答', scenario: 'plain_qa', text: '解释为什么增量编译能提升流式渲染性能？' },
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
const showDebug = ref(false);
const turns = ref<ChatTurn[]>([]);
const selectedTurnKey = ref<string | null>(null);
const messagesEl = ref<HTMLElement | null>(null);
const hostRefs = new Map<string, InstanceType<typeof GenUiHost>>();
const globalError = ref<string | null>(null);
const catalogContextText = ref('');
const catalogContextCount = ref(0);

function handleParentMessage(ev: MessageEvent) {
  if (!ev.origin || !/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d{2,5})?$/.test(ev.origin)) return;
  const data = ev.data;
  if (!data || typeof data !== 'object') return;
  if (data.type === 'CAMPUS_CATALOG_CONTEXT' && typeof data.summary === 'string') {
    catalogContextText.value = data.summary.slice(0, 6000);
    catalogContextCount.value = Number(data.count) || 0;
  }
}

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
          // Clear transient validation errors once a newer valid program renders cleanly
          if (!recoveryRenderFailed && turn.errorCode) {
            turn.errorCode = null;
            turn.errorMessage = null;
          }
        } catch (err) {
          const rtErr = err as RuntimeError;
          const errCode = rtErr.errorCode ?? 'RENDER_ERROR';
          const errMsg = rtErr.message ?? String(err);
          const isMidStream =
            turn.status === 'CREATED' ||
            turn.status === 'GENERATING' ||
            turn.status === 'STREAMING';
          // Preserve last valid UI silently during transient mid-stream frames; surface fatal or post-finish errors
          if (meta.resynced || !isMidStream) {
            turn.errorCode = errCode;
            turn.errorMessage = meta.resynced
              ? `Recovery snapshot render failed: ${errMsg}`
              : errMsg;
          }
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

  const effectivePrompt =
    catalogContextText.value && /推荐|买|选|对比|预算|吃|喝|零食|茶|水|咖啡|牛奶|酸奶|校园|本校|店|自习|熬夜|宿舍/.test(text)
      ? `${text}\n\n[以下是本校当前真实在售商品只读参考，仅用于展示与对比，不可伪造价格/库存/下单状态]\n${catalogContextText.value}`
      : text;

  const req: GenerationStartRequest = {
    identity,
    prompt: effectivePrompt,
    history,
    providerMode: providerMode.value,
    mockScenario: overrideScenario ?? selectedMockScenario.value,
    mockFault: providerMode.value === 'mock' ? selectedFault.value : 'none',
    coalesceMs: 35,
    maxTokens: 4096,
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
  if (typeof window !== 'undefined') {
    window.addEventListener('message', handleParentMessage);
  }
});

onBeforeUnmount(() => {
  if (typeof window !== 'undefined') {
    window.removeEventListener('message', handleParentMessage);
  }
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

        <div class="cw-messages" ref="messagesEl" data-testid="chat-messages">
          <div v-if="turns.length === 0" class="cw-hero">
            <div class="cw-hero-mark" aria-hidden="true">
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12 3v3" />
                <path d="M12 18v3" />
                <path d="m4.9 4.9 2.1 2.1" />
                <path d="m17 17 2.1 2.1" />
                <path d="M3 12h3" />
                <path d="M18 12h3" />
                <circle cx="12" cy="12" r="4" />
              </svg>
            </div>
            <h2 class="cw-hero-title">今天想一起构建什么？</h2>
            <p class="cw-hero-sub">
              直接用自然语言提问，模型将边生成边在 QuickJS 沙箱中实时编排折线图、环形图、对比表与交互式计算器。
            </p>
            <div class="cw-hero-grid">
              <button
                type="button"
                class="cw-hero-card"
                @click="sendPrompt('帮我算一下每月存 2000 元、年化 3.5%，10 年后能攒多少，用折线图对比本金与复利总额，并附上关键年份明细表')"
              >
                <span class="cw-hero-card-ico is-emerald" aria-hidden="true">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M3 3v18h18" />
                    <path d="m19 9-5 5-4-4-3 3" />
                  </svg>
                </span>
                <strong>复利定投模拟</strong>
                <span>平滑曲线对比本金与收益</span>
              </button>
              <button
                type="button"
                class="cw-hero-card"
                @click="sendPrompt('下周 4 个朋友去露营，帮我做个 AA 分摊计算器，用环形图展示费用构成，并能勾选每人参加哪些项目')"
              >
                <span class="cw-hero-card-ico is-blue" aria-hidden="true">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M21.21 15.89A10 10 0 1 1 8 2.83" />
                    <path d="M22 12A10 10 0 0 0 12 2v10z" />
                  </svg>
                </span>
                <strong>露营 AA 分摊</strong>
                <span>环形占比图 + 多人勾选清单</span>
              </button>
              <button
                type="button"
                class="cw-hero-card"
                @click="sendPrompt('帮我做一个大学生活费月度预算规划器，用标签切换省钱/均衡/舒适模式，配环形图和明细表格')"
              >
                <span class="cw-hero-card-ico is-indigo" aria-hidden="true">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
                    <rect width="18" height="14" x="3" y="5" rx="2" />
                    <path d="M3 10h18" />
                  </svg>
                </span>
                <strong>月度预算规划</strong>
                <span>磁吸切换方案 + 支出结构图</span>
              </button>
              <button
                type="button"
                class="cw-hero-card"
                @click="sendPrompt('给我做一个番茄钟倒计时计划表，可以切换工作时长和休息时长，显示进度')"
              >
                <span class="cw-hero-card-ico is-amber" aria-hidden="true">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
                    <circle cx="12" cy="12" r="9" />
                    <path d="M12 7v5l3 2" />
                  </svg>
                </span>
                <strong>番茄专注工作台</strong>
                <span>真实每秒倒计时环 + 轮次计划表</span>
              </button>
            </div>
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
                    <svg
                      width="13"
                      height="13"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="2"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                      aria-hidden="true"
                    >
                      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
                      <path d="M3 3v5h5" />
                    </svg>
                    <span>Regenerate</span>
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

        <div class="cw-composer-wrap">
          <form class="cw-composer" @submit.prevent="sendPrompt()">
            <input
              v-model="promptInput"
              class="iui-input cw-composer-input"
              data-testid="chat-input"
              placeholder="输入任意自然语言需求（例如：做一个宿舍预算计算器 / 解释二叉树）…"
            />
            <button
              type="submit"
              class="iui-btn iui-btn--primary cw-send-btn"
              data-testid="btn-send-chat"
              aria-label="Send"
              title="Send"
            >
              <svg
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2.4"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <path d="m12 19 0-14" />
                <path d="m5 12 7-7 7 7" />
              </svg>
            </button>
          </form>
        </div>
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
  gap: 8px;
  padding: 10px 20px 0;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}
.cw-topbar {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  max-width: 820px;
  width: 100%;
  margin: 0 auto;
  padding: 4px 2px;
  background: transparent;
  border: none;
  box-shadow: none;
}
.cw-status-group {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.cw-pill {
  font-size: 11.5px;
  font-weight: 650;
  padding: 3px 10px;
  border-radius: 999px;
  letter-spacing: 0.01em;
}
.cw-pill.is-live {
  background: rgba(16, 163, 127, 0.12);
  color: #047857;
}
.cw-pill.is-mock {
  background: #fef3c7;
  color: #92400e;
}
.cw-pill.is-warn {
  background: #fee2e2;
  color: #991b1b;
}
.cw-sel {
  width: auto;
  height: 28px;
  padding: 0 26px 0 10px;
  border-radius: 999px;
  border-color: rgba(15, 23, 42, 0.08);
  background-color: #f4f5f7;
  font-size: 12px;
  font-weight: 500;
  box-shadow: none;
  cursor: pointer;
}
.cw-layout {
  flex: 1;
  display: grid;
  grid-template-columns: 1fr;
  gap: 16px;
  width: 100%;
  max-width: 1120px;
  margin: 0 auto;
  min-height: 0;
  overflow: hidden;
}
.cw-layout.has-debug {
  max-width: 1360px;
  grid-template-columns: minmax(0, 1.55fr) minmax(320px, 0.9fr);
}
.cw-main {
  display: flex;
  flex-direction: column;
  gap: 10px;
  width: 100%;
  max-width: 820px;
  margin: 0 auto;
  padding: 4px 4px 0;
  min-height: 0;
  overflow: hidden;
}
.cw-layout.has-debug .cw-main {
  max-width: none;
}
.cw-quick {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px;
  padding: 6px 0 4px;
  flex: none;
}
.cw-quick .iui-btn {
  border-radius: 999px;
  background: #ffffff;
  border: 1px solid rgba(15, 23, 42, 0.08);
  color: #475569;
  font-size: 12.5px;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.03);
}
.cw-quick .iui-btn:hover {
  background: #f3f4f6;
  color: #0d0d0d;
  border-color: rgba(15, 23, 42, 0.14);
}
.cw-messages {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 24px;
  overflow-y: auto;
  padding: 18px 6px 40px;
  scrollbar-width: thin;
  -webkit-mask-image: linear-gradient(180deg, transparent 0%, #000 18px, #000 calc(100% - 14px), transparent 100%);
  mask-image: linear-gradient(180deg, transparent 0%, #000 18px, #000 calc(100% - 14px), transparent 100%);
}
.cw-empty {
  color: #525866;
  font-size: 15px;
  font-weight: 500;
  text-align: center;
  padding: 88px 24px 64px;
  line-height: 1.7;
}
.cw-empty small {
  display: inline-block;
  margin-top: 8px;
  color: #868c98;
  font-size: 12.5px;
  font-weight: 400;
}
.cw-empty code {
  padding: 1px 6px;
  border-radius: 6px;
  background: rgba(15, 23, 42, 0.055);
  font-family: var(--g-mono);
  font-size: 11.5px;
  color: #334155;
}
.cw-turn {
  display: flex;
  flex-direction: column;
  gap: 10px;
  animation: iuiFadeIn 0.28s cubic-bezier(0.22, 1, 0.36, 1) both;
}
.cw-user-bubble {
  align-self: flex-end;
  max-width: 78%;
  background: #14161a;
  color: #ffffff;
  padding: 10px 16px;
  border-radius: 20px 20px 6px 20px;
  font-size: 14.5px;
  line-height: 1.5;
  box-shadow: 0 2px 10px -4px rgba(15, 23, 42, 0.22);
}
/* 取消多余边框套娃：AI 回复直接舒展铺开在纯净画布上 */
.cw-assistant-card {
  border: none;
  border-radius: 0;
  padding: 2px 0 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
  background: transparent;
}
.cw-turn.is-selected .cw-assistant-card {
  border-color: transparent;
}
.cw-turn-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.cw-turn-actions {
  margin-left: auto;
  display: flex;
  gap: 4px;
  opacity: 0.78;
  transition: opacity 0.16s ease;
}
.cw-turn:hover .cw-turn-actions {
  opacity: 1;
}
.cw-state-tag {
  font-size: 10.5px;
  font-weight: 650;
  padding: 2px 8px;
  border-radius: 999px;
  background: #eceef2;
  color: #475569;
  letter-spacing: 0.02em;
}
.cw-state-tag.is-streaming,
.cw-state-tag.is-generating {
  background: rgba(16, 163, 127, 0.12);
  color: #047857;
}
.cw-state-tag.is-completed {
  background: rgba(16, 163, 127, 0.1);
  color: #047857;
}
.cw-state-tag.is-failed {
  background: #fee2e2;
  color: #b91c1c;
}
.cw-state-tag.is-cancelled {
  background: #eceef2;
  color: #64748b;
}
.cw-meta-text {
  font-size: 11.5px;
  color: #868c98;
}
.cw-meta-tag {
  font-size: 10.5px;
  font-weight: 600;
  background: rgba(2, 132, 199, 0.1);
  color: #0369a1;
  padding: 1.5px 7px;
  border-radius: 999px;
}
.cw-hero {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  padding: 56px 16px 32px;
  gap: 12px;
  animation: iuiFadeIn 0.35s cubic-bezier(0.22, 1, 0.36, 1) both;
}
.cw-hero-mark {
  width: 48px;
  height: 48px;
  border-radius: 16px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: linear-gradient(135deg, #10a37f 0%, #059669 100%);
  color: #ffffff;
  box-shadow: 0 12px 26px -10px rgba(16, 163, 127, 0.45);
}
.cw-hero-title {
  margin: 4px 0 0;
  font-size: 26px;
  font-weight: 700;
  letter-spacing: -0.03em;
  color: #0d0d0d;
}
.cw-hero-sub {
  margin: 0;
  max-width: 480px;
  font-size: 14px;
  line-height: 1.6;
  color: #6b7280;
}
.cw-hero-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  width: 100%;
  max-width: 620px;
  margin-top: 16px;
}
.cw-hero-card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  text-align: left;
  gap: 4px;
  padding: 15px 16px;
  border-radius: 16px;
  border: 1px solid rgba(15, 23, 42, 0.08);
  background: #ffffff;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.03);
  cursor: pointer;
  transition:
    transform 0.18s cubic-bezier(0.22, 1, 0.36, 1),
    border-color 0.18s cubic-bezier(0.22, 1, 0.36, 1),
    box-shadow 0.18s cubic-bezier(0.22, 1, 0.36, 1);
}
.cw-hero-card:hover {
  transform: translateY(-2px);
  border-color: rgba(16, 163, 127, 0.32);
  box-shadow: 0 10px 26px -12px rgba(15, 23, 42, 0.12);
}
.cw-hero-card strong {
  font-size: 14px;
  font-weight: 650;
  color: #0d0d0d;
  margin-top: 4px;
}
.cw-hero-card span:last-child {
  font-size: 12.5px;
  color: #6b7280;
}
.cw-hero-card-ico {
  width: 32px;
  height: 32px;
  border-radius: 10px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.cw-hero-card-ico.is-emerald { background: rgba(16, 163, 127, 0.11); color: #047857; }
.cw-hero-card-ico.is-blue { background: rgba(59, 130, 246, 0.11); color: #1d4ed8; }
.cw-hero-card-ico.is-indigo { background: rgba(99, 102, 241, 0.11); color: #4338ca; }
.cw-hero-card-ico.is-amber { background: rgba(245, 158, 11, 0.13); color: #b45309; }
.cw-composer-wrap {
  flex: none;
  padding: 8px 0 18px;
  background: linear-gradient(180deg, rgba(255, 255, 255, 0) 0%, #ffffff 38%);
}
.cw-composer {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 7px 7px 16px;
  background: #ffffff;
  border: 1px solid rgba(15, 23, 42, 0.11);
  border-radius: 26px;
  box-shadow:
    0 2px 6px rgba(15, 23, 42, 0.04),
    0 14px 32px -16px rgba(15, 23, 42, 0.14);
  transition: border-color 0.18s ease, box-shadow 0.18s ease;
}
.cw-composer:focus-within {
  border-color: rgba(16, 163, 127, 0.45);
  box-shadow:
    0 0 0 4px rgba(16, 163, 127, 0.1),
    0 16px 36px -14px rgba(15, 23, 42, 0.16);
}
.cw-composer-input {
  flex: 1;
  border: none !important;
  box-shadow: none !important;
  background: transparent !important;
  padding: 0 4px !important;
  height: 38px;
  font-size: 14.5px;
}
.cw-send-btn {
  width: 36px;
  height: 36px;
  padding: 0 !important;
  border-radius: 999px !important;
  flex: none;
}
.cw-debug {
  position: sticky;
  top: 12px;
  background: #111318;
  color: #e2e8f0;
  border-radius: 16px;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  font-size: 11.5px;
  max-height: calc(100vh - 140px);
  overflow: auto;
  box-shadow: 0 18px 40px -16px rgba(15, 23, 42, 0.4);
}
.cw-debug-title {
  font-size: 13px;
  font-weight: 700;
  color: #34d399;
}
.cw-debug-kv {
  display: flex;
  flex-direction: column;
  gap: 5px;
  line-height: 1.45;
  color: #cbd5e1;
}
.cw-debug-kv strong {
  color: #f8fafc;
}
.cw-debug-section {
  border-top: 1px solid rgba(255, 255, 255, 0.08);
  padding-top: 10px;
}
.cw-debug-sub {
  font-weight: 650;
  color: #94a3b8;
  margin-bottom: 6px;
}
.cw-pre {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
  background: rgba(255, 255, 255, 0.05);
  padding: 8px 10px;
  border-radius: 10px;
  max-height: 200px;
  overflow: auto;
  font-family: var(--g-mono);
  font-size: 10.5px;
}
.cw-log {
  font-family: var(--g-mono);
  font-size: 10.5px;
  color: #cbd5e1;
  padding: 2px 0;
}
@media (max-width: 900px) {
  .cw-layout.has-debug {
    grid-template-columns: 1fr;
  }
  .cw-root {
    padding: 0 12px 14px;
  }
  .cw-user-bubble {
    max-width: 90%;
  }
}
</style>
