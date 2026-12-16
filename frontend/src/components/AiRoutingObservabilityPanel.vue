<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import AiProviderLogo from './AiProviderLogo.vue';
import {
  aiProviderApi,
  type AiDegradedHealthItemResponseDTO,
  type AiProviderResponseDTO,
  type AiRoutingObservabilityResponseDTO,
} from '../services/ai-provider-api';
import {
  buildDemoAiProvidersData,
  formatCapabilityShortLabel,
  formatCooldownCountdown,
  formatErrorCategoryLabel,
  formatKeyMaskDisplay,
  formatLatencyBadge,
} from '../services/ai-provider-helpers';
import { api, query } from '../services/api.js';
import type { AuditLogResponseDTO } from '../services/api-types';
import { dateTime } from '../services/page-utils.js';
import { requestScope } from '../services/request-scope.js';
import { notify } from '../services/store.js';

const AI_AUDIT_ACTION_META: Record<
  string,
  { label: string; toneClass: 'tone-ok' | 'tone-warn' | 'tone-danger' | 'tone-info' }
> = {
  AI_PROVIDER_CREATED: { label: '新增 AI 供应商', toneClass: 'tone-ok' },
  AI_PROVIDER_UPDATED: { label: '更新供应商配置', toneClass: 'tone-info' },
  AI_PROVIDER_DELETED: { label: '删除 AI 供应商', toneClass: 'tone-danger' },
  AI_PROVIDER_MODELS_SYNCED: { label: '拉取上游模型目录', toneClass: 'tone-info' },
  AI_PROVIDER_MODELS_UPDATED: { label: '保存启用模型目录', toneClass: 'tone-ok' },
  AI_PROVIDER_KEY_CREATED: { label: '添加加密密钥', toneClass: 'tone-ok' },
  AI_PROVIDER_KEYS_BATCH_CREATED: { label: '批量导入密钥池', toneClass: 'tone-ok' },
  AI_PROVIDER_KEY_UPDATED: { label: '轮换/更新密钥', toneClass: 'tone-warn' },
  AI_PROVIDER_KEY_DELETED: { label: '移除池内密钥', toneClass: 'tone-danger' },
  AI_ROUTING_POLICY_UPDATED: { label: '保存能力路由策略', toneClass: 'tone-ok' },
  AI_ROUTING_UPDATED: { label: '保存能力路由策略', toneClass: 'tone-ok' },
  AI_ROUTING_SYNCED: { label: '手动热同步快照', toneClass: 'tone-info' },
  AI_HEALTH_RESET: { label: '复位冷却与熔断', toneClass: 'tone-warn' },
};

const DEMO_AI_AUDIT_LOGS: AuditLogResponseDTO[] = [
  {
    id: 'ai-aud-1',
    actorUserId: 'admin-01',
    action: 'AI_ROUTING_POLICY_UPDATED',
    targetId: 'CHAT_MAIN',
    merchantId: null,
    detail: '更新主对话路由策略（优先级故障转移 · 2 路目标 · v6）',
    createdAt: '2026-12-14T06:10:00Z',
  },
  {
    id: 'ai-aud-2',
    actorUserId: 'admin-01',
    action: 'AI_PROVIDER_MODELS_SYNCED',
    targetId: 'demo-qwen-backup',
    merchantId: null,
    detail: '拉取并合并上游模型目录（共 5 个模型）',
    createdAt: '2026-12-14T06:09:00Z',
  },
  {
    id: 'ai-aud-3',
    actorUserId: 'admin-01',
    action: 'AI_PROVIDER_KEYS_BATCH_CREATED',
    targetId: 'demo-deepseek-primary',
    merchantId: null,
    detail: '批量加密导入 2 把密钥（sk-****a1b2, sk-****c9d8）',
    createdAt: '2026-12-14T06:00:00Z',
  },
];

const props = defineProps<{
  providers: readonly AiProviderResponseDTO[];
  preview: boolean;
  busy: boolean;
}>();

const emit = defineEmits<{
  (e: 'reset-key-done'): void;
  (e: 'request-reset-all'): void;
}>();

const scope = requestScope();
const loading = ref(false);
const error = ref('');
const data = ref<AiRoutingObservabilityResponseDTO | null>(null);
const fetchedAtMs = ref<number>(Date.now());
const nowTickMs = ref<number>(Date.now());

const autoRefreshMs = ref<0 | 5000 | 15000>(0);
const eventFilter = ref<'ALL' | 'DEGRADED'>('ALL');
const resettingKeyId = ref('');

const auditExpanded = ref(true);
const auditLoading = ref(false);
const auditLogs = ref<AuditLogResponseDTO[]>([]);
const auditError = ref('');

let pollTimer: ReturnType<typeof setInterval> | null = null;
let tickTimer: ReturnType<typeof setInterval> | null = null;

const providerById = computed(() => {
  const map = new Map<string, AiProviderResponseDTO>();
  for (const p of props.providers || []) {
    map.set(p.providerId, p);
  }
  return map;
});

function presetCodeForProvider(providerId: string, providerName = ''): string {
  const found = providerById.value.get(providerId);
  if (found?.presetCode) return found.presetCode;
  const lower = `${providerId} ${providerName}`.toLowerCase();
  if (lower.includes('deepseek')) return 'deepseek';
  if (lower.includes('qwen') || lower.includes('千问') || lower.includes('百炼')) return 'qwen';
  if (lower.includes('silicon') || lower.includes('硅基')) return 'siliconflow';
  if (lower.includes('openrouter')) return 'openrouter';
  if (lower.includes('gemini')) return 'gemini_openai';
  if (lower.includes('zhipu') || lower.includes('智谱')) return 'zhipu';
  if (lower.includes('openai')) return 'openai';
  return 'custom';
}

const elapsedSeconds = computed(() =>
  Math.max(0, Math.floor((nowTickMs.value - fetchedAtMs.value) / 1000)),
);

function liveRemainingSec(item: AiDegradedHealthItemResponseDTO): number {
  const base = Math.max(0, Math.round(Number(item.cooldownRemainingSec || 0)));
  if (base <= 0) return 0;
  return Math.max(0, base - elapsedSeconds.value);
}

function degradedStateLabel(item: AiDegradedHealthItemResponseDTO): {
  label: string;
  badgeClass: string;
} {
  const s = String(item.state || '').toUpperCase();
  const rem = liveRemainingSec(item);
  if (s === 'EXHAUSTED') {
    const code = item.lastHttpStatus === 401 ? '401 鉴权失效' : '402 额度耗尽';
    return {
      label: rem > 0 ? `${code} · ${formatCooldownCountdown(rem)}` : code,
      badgeClass: 'tone-danger',
    };
  }
  if (s === 'CIRCUIT_OPEN' || String(item.circuitState || '').toUpperCase() === 'OPEN') {
    return {
      label: rem > 0 ? `熔断打开 · ${formatCooldownCountdown(rem)}` : '熔断打开',
      badgeClass: 'tone-danger',
    };
  }
  return {
    label: rem > 0 ? `限流冷却 · ${formatCooldownCountdown(rem)}` : '冷却已到期',
    badgeClass: rem > 0 ? 'tone-warn' : 'tone-info',
  };
}

const errorBuckets = computed(() => {
  const counts = {
    rateLimit: 0,
    authBilling: 0,
    transient: 0,
    param: 0,
  };
  for (const row of data.value?.errorBreakdown || []) {
    const cat = String(row.category || '').toUpperCase();
    const n = Math.max(0, Number(row.count || 0));
    if (cat === 'RATE_LIMIT' || cat === 'HTTP_429') counts.rateLimit += n;
    else if (
      cat === 'AUTH_OR_BILLING' ||
      cat === 'BILLING_EXHAUSTED' ||
      cat === 'AUTH_FAILED' ||
      cat === 'HTTP_401' ||
      cat === 'HTTP_402' ||
      cat === 'HTTP_403'
    ) {
      counts.authBilling += n;
    } else if (
      cat === 'TIMEOUT' ||
      cat === 'TRANSIENT' ||
      cat === 'UPSTREAM_5XX' ||
      cat === 'NETWORK' ||
      cat === 'FIRST_TOKEN_TIMEOUT'
    ) {
      counts.transient += n;
    } else {
      counts.param += n;
    }
  }
  const total = counts.rateLimit + counts.authBilling + counts.transient + counts.param;
  const pct = (v: number) => (total > 0 ? Math.max(3, Math.round((v / total) * 100)) : 0);
  return {
    total,
    items: [
      {
        key: 'rateLimit',
        label: '429 限流',
        count: counts.rateLimit,
        widthPct: counts.rateLimit > 0 ? pct(counts.rateLimit) : 0,
        barClass: 'is-warn',
      },
      {
        key: 'authBilling',
        label: '401·402 鉴权与额度',
        count: counts.authBilling,
        widthPct: counts.authBilling > 0 ? pct(counts.authBilling) : 0,
        barClass: 'is-danger',
      },
      {
        key: 'transient',
        label: '5xx·超时',
        count: counts.transient,
        widthPct: counts.transient > 0 ? pct(counts.transient) : 0,
        barClass: 'is-orange',
      },
      {
        key: 'param',
        label: '参数错误',
        count: counts.param,
        widthPct: counts.param > 0 ? pct(counts.param) : 0,
        barClass: 'is-muted',
      },
    ],
  };
});

const filteredEvents = computed(() => {
  const all = data.value?.recentEvents || [];
  if (eventFilter.value === 'ALL') return all;
  return all.filter((ev) => ev.failoverOccurred || String(ev.outcome || '').toUpperCase() !== 'OK');
});

function formatOutcomeMeta(
  outcome: string,
  failoverOccurred: boolean,
): {
  label: string;
  badgeClass: string;
} {
  const upper = String(outcome || '').toUpperCase();
  if (failoverOccurred || upper === 'FAILOVER_OK') {
    return { label: '容灾恢复', badgeClass: 'tone-warn' };
  }
  if (upper === 'OK' || upper === 'SUCCESS') {
    return { label: '直连成功', badgeClass: 'tone-ok' };
  }
  return { label: '调用失败', badgeClass: 'tone-danger' };
}

function isAiAuditAction(action: string): boolean {
  const upper = String(action || '').toUpperCase();
  return (
    upper.startsWith('AI_PROVIDER_') ||
    upper.startsWith('AI_ROUTING_') ||
    upper === 'AI_HEALTH_RESET'
  );
}

function auditActionMeta(action: string) {
  const upper = String(action || '').toUpperCase();
  return (
    AI_AUDIT_ACTION_META[upper] || {
      label: 'AI 路由控制面变更',
      toneClass: 'tone-info' as const,
    }
  );
}

async function loadAuditLogs(signal?: AbortSignal) {
  if (props.preview) {
    auditLogs.value = [...DEMO_AI_AUDIT_LOGS];
    auditError.value = '';
    return;
  }
  auditLoading.value = true;
  auditError.value = '';
  try {
    const raw = (await api('/admin/audit-logs' + query({ size: 50 }), {
      signal,
    })) as { items?: AuditLogResponseDTO[] } | AuditLogResponseDTO[];
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.items) ? raw.items : [];
    auditLogs.value = list.filter((row) => isAiAuditAction(row.action)).slice(0, 25);
  } catch (err: unknown) {
    const e = err as { name?: string; message?: string };
    if (e?.name === 'AbortError') return;
    auditError.value = e?.message || '读取控制面审计记录失败';
  } finally {
    auditLoading.value = false;
  }
}

async function refreshObservability(silent = false) {
  const req = scope.begin();
  if (!silent) loading.value = true;
  error.value = '';

  if (props.preview) {
    const demo = buildDemoAiProvidersData();
    data.value = demo.observability;
    fetchedAtMs.value = Date.now();
    nowTickMs.value = Date.now();
    await loadAuditLogs();
    loading.value = false;
    return;
  }

  try {
    const [obsRes] = await Promise.all([
      aiProviderApi.getRoutingObservability({ signal: req.signal }),
      silent ? Promise.resolve() : loadAuditLogs(req.signal),
    ]);
    if (!req.current()) return;
    data.value = obsRes;
    fetchedAtMs.value = Date.now();
    nowTickMs.value = Date.now();
  } catch (err: unknown) {
    if (!req.current()) return;
    const e = err as { name?: string; message?: string };
    if (e?.name === 'AbortError') return;
    error.value = e?.message || '获取 AI 路由实时观测指标失败';
  } finally {
    if (req.current()) loading.value = false;
  }
}

async function handleResetSingleKey(item: AiDegradedHealthItemResponseDTO) {
  if (resettingKeyId.value || props.busy) return;
  if (props.preview) {
    if (data.value) {
      data.value = {
        ...data.value,
        degradedItems: data.value.degradedItems.filter((d) => d.keyId !== item.keyId),
      };
    }
    notify(`预览模式已复位密钥「${item.keyLabel || item.keyMask}」`);
    return;
  }

  resettingKeyId.value = item.keyId || item.providerId;
  try {
    await aiProviderApi.resetRoutingHealth('ALL', {
      providerId: item.providerId,
      keyId: item.keyId,
    });
    notify(`已立即复位「${item.providerName} · ${item.keyLabel || item.keyMask}」`);
    emit('reset-key-done');
    await refreshObservability(true);
  } catch (err: unknown) {
    const e = err as { message?: string };
    notify(e?.message || '复位节点失败');
  } finally {
    resettingKeyId.value = '';
  }
}

function stopPollTimer() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

watch(autoRefreshMs, (interval) => {
  stopPollTimer();
  if (interval > 0 && !props.preview) {
    pollTimer = setInterval(() => {
      refreshObservability(true);
    }, interval);
  }
});

onMounted(() => {
  refreshObservability(false);
  tickTimer = setInterval(() => {
    nowTickMs.value = Date.now();
  }, 1000);
});

onBeforeUnmount(() => {
  stopPollTimer();
  if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
});
</script>

<template>
  <div class="ai-obs-stack">
    <!-- 顶部观测工具条：自动刷新分段 + 手动刷新 + 全部复位 -->
    <div class="ops-card ai-obs-toolbar-card">
      <div class="ai-obs-toolbar-left">
        <strong>滚动运行态遥测与容灾事件流</strong>
        <span v-if="data">
          窗口 {{ Math.max(1, Math.round((data.windowSeconds || 3600) / 60)) }} 分钟 · 快照 v{{
            data.revision
          }}
        </span>
      </div>

      <div class="ai-obs-toolbar-actions">
        <div class="ai-obs-refresh-seg" role="group" aria-label="自动刷新频率">
          <span>自动刷新:</span>
          <button type="button" :class="{ active: autoRefreshMs === 0 }" @click="autoRefreshMs = 0">
            关
          </button>
          <button
            type="button"
            :class="{ active: autoRefreshMs === 5000 }"
            @click="autoRefreshMs = 5000"
          >
            5s
          </button>
          <button
            type="button"
            :class="{ active: autoRefreshMs === 15000 }"
            @click="autoRefreshMs = 15000"
          >
            15s
          </button>
        </div>

        <button
          type="button"
          class="outline-button small"
          :disabled="loading"
          @click="refreshObservability(false)"
        >
          <Icon name="refresh" :size="14" />刷新
        </button>

        <button
          type="button"
          class="outline-button small"
          :disabled="busy || loading"
          @click="emit('request-reset-all')"
        >
          <Icon name="zap" :size="14" />全部复位
        </button>
      </div>
    </div>

    <div v-if="error" class="governance-inline-warn" role="alert">
      <Icon name="alert" :size="15" />
      <span>{{ error }}</span>
      <button type="button" class="outline-button small" @click="refreshObservability(false)">
        重试
      </button>
    </div>

    <template v-if="data">
      <!-- 1. 4 卡核心 KPI 矩阵 -->
      <div class="ai-obs-kpi-grid">
        <article class="ops-card ai-obs-kpi-card">
          <span class="ai-obs-kpi-label">请求总量 & 成功率</span>
          <div class="ai-obs-kpi-main">
            <strong>{{ (data.summary.totalRequests || 0).toLocaleString('zh-CN') }}</strong>
            <em
              class="ai-provider-key-health"
              :class="data.summary.successRate >= 95 ? 'tone-ok' : 'tone-warn'"
            >
              {{ Number(data.summary.successRate || 0).toFixed(1) }}%
            </em>
          </div>
          <small>
            成功 {{ data.summary.successRequests || 0 }} · 失败
            {{ data.summary.failedRequests || 0 }}
          </small>
        </article>

        <article class="ops-card ai-obs-kpi-card">
          <span class="ai-obs-kpi-label">自动容灾拦截挽回</span>
          <div class="ai-obs-kpi-main">
            <strong class="is-brand">{{ data.summary.failoverSuccessCount || 0 }}</strong>
            <span class="ai-obs-kpi-unit">次无缝秒切</span>
          </div>
          <small>首包前捕获 402/429/5xx 并自动切换备用线路</small>
        </article>

        <article class="ops-card ai-obs-kpi-card">
          <span class="ai-obs-kpi-label">P50 / P95 首字延迟</span>
          <div class="ai-obs-kpi-main">
            <strong>
              {{ formatLatencyBadge(data.summary.p50TtftMs) }}
              <span class="ai-obs-slash">/</span>
              {{ formatLatencyBadge(data.summary.p95TtftMs) }}
            </strong>
          </div>
          <small>均值 {{ formatLatencyBadge(data.summary.avgTtftMs) }}</small>
        </article>

        <article class="ops-card ai-obs-kpi-card">
          <span class="ai-obs-kpi-label">Token 累计消耗</span>
          <div class="ai-obs-kpi-main">
            <strong>{{ (data.summary.totalTokens || 0).toLocaleString('zh-CN') }}</strong>
          </div>
          <small>
            输入 {{ (data.summary.promptTokens || 0).toLocaleString('zh-CN') }} / 输出
            {{ (data.summary.completionTokens || 0).toLocaleString('zh-CN') }}
          </small>
        </article>
      </div>

      <!-- 2. 错误分类横向比例条 -->
      <section class="ops-card ai-routing-panel">
        <div class="ai-panel-head">
          <div>
            <h3>上游异常类别分布</h3>
            <p>按限流、鉴权额度、瞬态超时与参数错误统计近期拦截诱因</p>
          </div>
          <span class="ai-panel-hint-tag">累计异常 {{ errorBuckets.total }} 次</span>
        </div>

        <div v-if="errorBuckets.total > 0" class="ai-error-stacked-bar" aria-hidden="true">
          <span
            v-for="b in errorBuckets.items.filter((i) => i.count > 0)"
            :key="b.key"
            class="ai-error-bar-seg"
            :class="b.barClass"
            :style="{ width: `${b.widthPct}%` }"
            :title="`${b.label}: ${b.count}`"
          ></span>
        </div>
        <div class="ai-error-legend-row">
          <div v-for="b in errorBuckets.items" :key="b.key" class="ai-error-legend-pill">
            <i class="ai-error-dot" :class="b.barClass"></i>
            <span>{{ b.label }}</span>
            <strong>{{ b.count }}</strong>
          </div>
        </div>
      </section>

      <!-- 3. 当前活跃冷却 / 熔断 / 耗尽隔离矩阵（秒级实时倒计时 + 单键立即复位） -->
      <section class="ops-card ai-routing-panel">
        <div class="ai-panel-head">
          <div>
            <h3>活跃冷却与熔断隔离矩阵 ({{ data.degradedItems?.length || 0 }})</h3>
            <p>实时倒计时展示退避窗口，排查充值或限流恢复后可单键立即复位</p>
          </div>
        </div>

        <div v-if="data.degradedItems && data.degradedItems.length" class="ai-degraded-list">
          <div
            v-for="item in data.degradedItems"
            :key="`${item.capability}-${item.providerId}-${item.keyId}`"
            class="ai-degraded-row"
          >
            <div class="ai-degraded-main">
              <AiProviderLogo
                :preset-code="presetCodeForProvider(item.providerId, item.providerName)"
                :size="28"
              />
              <div class="ai-degraded-meta">
                <div class="ai-degraded-title">
                  <strong>{{ item.providerName || item.providerId }}</strong>
                  <span v-if="item.keyLabel" class="ai-degraded-key-label">{{
                    item.keyLabel
                  }}</span>
                  <code v-if="item.keyMask" class="ai-provider-key-mask">
                    {{ formatKeyMaskDisplay(item.keyMask) }}
                  </code>
                  <span class="ai-provider-bound-tag">
                    {{ formatCapabilityShortLabel(item.capability) }}
                  </span>
                </div>
                <div class="ai-degraded-sub">
                  <span>{{ formatErrorCategoryLabel(item.lastErrorCategory).label }}</span>
                  <span v-if="item.lastHttpStatus">· HTTP {{ item.lastHttpStatus }}</span>
                  <span>· 累计失败 {{ item.failureCount || 1 }} 次</span>
                </div>
              </div>
            </div>

            <div class="ai-degraded-right">
              <span class="ai-provider-key-health" :class="degradedStateLabel(item).badgeClass">
                {{ degradedStateLabel(item).label }}
              </span>
              <button
                type="button"
                class="outline-button small"
                :disabled="resettingKeyId === (item.keyId || item.providerId) || busy"
                @click="handleResetSingleKey(item)"
              >
                <Icon name="refresh" :size="12" />{{
                  resettingKeyId === (item.keyId || item.providerId) ? '复位中…' : '立即复位'
                }}
              </button>
            </div>
          </div>
        </div>

        <div v-else class="ai-degraded-healthy-empty">
          <Icon name="circleCheck" :size="18" />
          <span>当前全部启用供应商密钥与熔断器均处于健康就绪态</span>
        </div>
      </section>

      <!-- 4. 近期故障转移与选路事件流 -->
      <section class="ops-card ai-routing-panel">
        <div class="ai-panel-head">
          <div>
            <h3>近期选路与容灾事件流 ({{ filteredEvents.length }})</h3>
            <p>环形缓冲区仅保留脱敏路由元数据，严禁落盘用户提示词、模型输出或密钥</p>
          </div>
          <div class="ai-drawer-filter-pills" role="group" aria-label="事件筛选">
            <button
              type="button"
              class="ai-drawer-filter-pill"
              :class="{ active: eventFilter === 'ALL' }"
              @click="eventFilter = 'ALL'"
            >
              全部
            </button>
            <button
              type="button"
              class="ai-drawer-filter-pill"
              :class="{ active: eventFilter === 'DEGRADED' }"
              @click="eventFilter = 'DEGRADED'"
            >
              仅降级与失败
            </button>
          </div>
        </div>

        <div v-if="filteredEvents.length" class="ops-table-wrap">
          <table class="ops-table ai-events-table">
            <thead>
              <tr>
                <th>时间</th>
                <th>能力槽位</th>
                <th>结果</th>
                <th>多跳选路轨迹</th>
                <th>最终命中模型</th>
                <th class="t-right">首字 / 总耗时</th>
                <th class="t-right">Token</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="ev in filteredEvents" :key="ev.eventId">
                <td class="tabular-cell">{{ dateTime(ev.timestamp) }}</td>
                <td>
                  <span class="ai-provider-bound-tag">
                    {{ formatCapabilityShortLabel(ev.capability) }}
                  </span>
                </td>
                <td>
                  <span
                    class="ai-provider-key-health"
                    :class="formatOutcomeMeta(ev.outcome, ev.failoverOccurred).badgeClass"
                  >
                    {{ formatOutcomeMeta(ev.outcome, ev.failoverOccurred).label }}
                  </span>
                </td>
                <td class="ai-hops-summary-cell" :title="ev.hopsSummary">
                  <span>{{ ev.hopsSummary || ev.winningProviderName || '—' }}</span>
                </td>
                <td>
                  <div class="ai-event-model-cell">
                    <code v-if="ev.winningModel">{{ ev.winningModel }}</code>
                    <span v-else>—</span>
                    <code v-if="ev.winningKeyMask" class="ai-provider-key-mask">
                      {{ formatKeyMaskDisplay(ev.winningKeyMask) }}
                    </code>
                  </div>
                </td>
                <td class="t-right tabular-cell">
                  {{ formatLatencyBadge(ev.ttftMs) }} / {{ formatLatencyBadge(ev.totalMs) }}
                </td>
                <td class="t-right tabular-cell">
                  {{ (ev.promptTokens || 0) + (ev.completionTokens || 0) }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <div v-else class="ai-target-empty">
          <Icon name="activity" :size="18" />
          <span>当前筛选条件下暂无路由事件记录</span>
        </div>
      </section>
    </template>

    <!-- 5. 折叠式控制面配置审计日志（复用 /admin/audit-logs 并筛选 AI_* 动作） -->
    <section class="ops-card ai-routing-panel">
      <div class="ai-panel-head">
        <div>
          <h3>控制面配置变更审计 ({{ auditLogs.length }})</h3>
          <p>自动关联平台审计日志中的供应商、密钥轮换、模型目录、路由策略与健康复位操作</p>
        </div>
        <div class="ai-obs-toolbar-actions">
          <button
            type="button"
            class="outline-button small"
            :disabled="auditLoading"
            @click="loadAuditLogs()"
          >
            <Icon name="refresh" :size="13" />刷新审计
          </button>
          <button
            type="button"
            class="outline-button small"
            :aria-expanded="auditExpanded"
            @click="auditExpanded = !auditExpanded"
          >
            <Icon :name="auditExpanded ? 'chevronUp' : 'chevronDown'" :size="13" />
            {{ auditExpanded ? '收起' : '展开' }}
          </button>
        </div>
      </div>

      <template v-if="auditExpanded">
        <div v-if="auditError" class="governance-inline-warn" role="alert">
          <Icon name="alert" :size="15" />
          <span>{{ auditError }}</span>
        </div>

        <div v-else-if="auditLogs.length" class="ops-table-wrap ai-audit-table-wrap">
          <table class="ops-table ai-events-table">
            <thead>
              <tr>
                <th>时间</th>
                <th>操作人</th>
                <th>动作类型</th>
                <th>作用对象</th>
                <th>审计摘要</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="log in auditLogs" :key="log.id">
                <td class="tabular-cell">{{ dateTime(log.createdAt) }}</td>
                <td>
                  <code class="ai-uuid-cell" :title="log.actorUserId">{{ log.actorUserId }}</code>
                </td>
                <td>
                  <span
                    class="ai-provider-key-health"
                    :class="auditActionMeta(log.action).toneClass"
                  >
                    {{ auditActionMeta(log.action).label }}
                  </span>
                </td>
                <td>
                  <code class="ai-uuid-cell" :title="log.targetId">{{ log.targetId }}</code>
                </td>
                <td>{{ log.detail }}</td>
              </tr>
            </tbody>
          </table>
        </div>

        <div v-else class="ai-target-empty">
          <Icon name="clipboard" :size="18" />
          <span>{{
            auditLoading ? '正在读取审计记录…' : '近期暂无 AI 供应商与路由控制面变更记录'
          }}</span>
        </div>
      </template>
    </section>
  </div>
</template>
