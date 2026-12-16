<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { aiProviderApi, type AiRoutingObservabilityResponseDTO } from '../services/ai-provider-api';
import { buildDemoAiProvidersData, formatLatencyBadge } from '../services/ai-provider-helpers';
import { api } from '../services/api.js';
import { dateTime } from '../services/page-utils.js';
import { requestScope } from '../services/request-scope.js';
import { go, preview, store } from '../services/store.js';
import type {
  ObservabilitySnapshotResponseDTO,
  RouteMetricResponseDTO,
} from '../services/api-types';

type SortKey = 'p95LatencyMs' | 'count' | 'p99LatencyMs' | 'status5xx';

const DEMO_SNAPSHOT: ObservabilitySnapshotResponseDTO = {
  generatedAt: '2026-11-27T14:30:00Z',
  uptimeSeconds: 186420,
  inFlightRequests: 4,
  totalRequests: 18420,
  status2xxCount: 18272,
  status4xxCount: 142,
  status5xxCount: 6,
  errorRate: 0.000325,
  heapUsedBytes: 218 * 1024 * 1024,
  heapMaxBytes: 512 * 1024 * 1024,
  nonHeapUsedBytes: 64 * 1024 * 1024,
  liveThreads: 46,
  peakThreads: 58,
  gcCount: 24,
  gcTimeMs: 312,
  routes: [
    {
      method: 'POST',
      route: '/api/v1/ai/chat/stream',
      count: 1280,
      status2xx: 1260,
      status4xx: 18,
      status5xx: 2,
      avgLatencyMs: 215.4,
      p50LatencyMs: 142.5,
      p95LatencyMs: 468.2,
      p99LatencyMs: 812.0,
      maxLatencyMs: 1120.5,
    },
    {
      method: 'POST',
      route: '/api/v1/orders',
      count: 2640,
      status2xx: 2605,
      status4xx: 34,
      status5xx: 1,
      avgLatencyMs: 24.1,
      p50LatencyMs: 18.4,
      p95LatencyMs: 46.0,
      p99LatencyMs: 92.3,
      maxLatencyMs: 164.0,
    },
    {
      method: 'GET',
      route: '/api/v1/products/page',
      count: 8930,
      status2xx: 8918,
      status4xx: 12,
      status5xx: 0,
      avgLatencyMs: 9.3,
      p50LatencyMs: 6.2,
      p95LatencyMs: 19.8,
      p99LatencyMs: 38.5,
      maxLatencyMs: 88.2,
    },
    {
      method: 'POST',
      route: '/api/v1/merchants/{merchantId}/pickups/quick-verify',
      count: 1950,
      status2xx: 1909,
      status4xx: 41,
      status5xx: 0,
      avgLatencyMs: 19.2,
      p50LatencyMs: 14.1,
      p95LatencyMs: 35.4,
      p99LatencyMs: 64.0,
      maxLatencyMs: 122.0,
    },
    {
      method: 'POST',
      route: '/api/v1/ai/proposals/{proposalId}/confirm',
      count: 860,
      status2xx: 835,
      status4xx: 22,
      status5xx: 3,
      avgLatencyMs: 22.8,
      p50LatencyMs: 15.8,
      p95LatencyMs: 41.2,
      p99LatencyMs: 79.6,
      maxLatencyMs: 145.0,
    },
  ],
  customCounters: {},
};

const scope = requestScope();
const snapshot = ref<ObservabilitySnapshotResponseDTO | null>(null);
const aiObs = ref<AiRoutingObservabilityResponseDTO | null>(null);
const loading = ref(false);
const error = ref('');
const degraded = ref(false);
const forbidden = ref(false);
const autoRefresh = ref(false);
const sortBy = ref<SortKey>('p95LatencyMs');

let pollTimer: ReturnType<typeof setInterval> | null = null;
let loadVersion = 0;

function currentActorId(): string {
  return (store.user as { userId?: string } | null)?.userId || '';
}

function safeNumber(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeRouteMetric(raw: Record<string, unknown>, idx: number): RouteMetricResponseDTO {
  const method =
    typeof raw.method === 'string' && raw.method.trim() ? raw.method.trim().toUpperCase() : '';
  const route = String(raw.route ?? raw.path ?? raw.uri ?? `/route-${idx}`);
  return {
    method,
    route,
    count: safeNumber(raw.count ?? raw.totalCount ?? raw.requests, 0),
    status2xx: safeNumber(raw.status2xx ?? raw.count2xx, 0),
    status4xx: safeNumber(raw.status4xx ?? raw.count4xx ?? raw.clientErrors, 0),
    status5xx: safeNumber(raw.status5xx ?? raw.count5xx ?? raw.serverErrors, 0),
    avgLatencyMs: safeNumber(raw.avgLatencyMs ?? raw.avgMs, 0),
    p50LatencyMs: safeNumber(raw.p50LatencyMs ?? raw.p50Ms ?? raw.p50, 0),
    p95LatencyMs: safeNumber(raw.p95LatencyMs ?? raw.p95Ms ?? raw.p95, 0),
    p99LatencyMs: safeNumber(raw.p99LatencyMs ?? raw.p99Ms ?? raw.p99, 0),
    maxLatencyMs: safeNumber(raw.maxLatencyMs ?? raw.maxMs, 0),
  };
}

function routeDisplayLabel(metric: RouteMetricResponseDTO): string {
  if (metric.method && !metric.route.startsWith(metric.method + ' ')) {
    return `${metric.method} ${metric.route}`;
  }
  return metric.route;
}

function normalizeSnapshot(raw: unknown): ObservabilitySnapshotResponseDTO {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const rawRoutes = Array.isArray(obj.routes)
    ? obj.routes
    : Array.isArray(obj.routeMetrics)
      ? obj.routeMetrics
      : [];
  const routes = rawRoutes.map((r, idx) =>
    normalizeRouteMetric((r || {}) as Record<string, unknown>, idx),
  );
  const totalRequests = safeNumber(
    obj.totalRequests ?? routes.reduce((acc, item) => acc + item.count, 0),
    0,
  );
  const status2xxCount = safeNumber(
    obj.status2xxCount ?? obj.total2xx ?? routes.reduce((acc, item) => acc + item.status2xx, 0),
    0,
  );
  const status4xxCount = safeNumber(
    obj.status4xxCount ?? obj.total4xx ?? routes.reduce((acc, item) => acc + item.status4xx, 0),
    0,
  );
  const status5xxCount = safeNumber(
    obj.status5xxCount ?? obj.total5xx ?? routes.reduce((acc, item) => acc + item.status5xx, 0),
    0,
  );
  const rawErrorRate =
    obj.errorRate != null
      ? safeNumber(obj.errorRate, 0)
      : obj.errorRate5xx != null
        ? safeNumber(obj.errorRate5xx, 0)
        : totalRequests > 0
          ? status5xxCount / totalRequests
          : 0;
  const heapUsedBytes = safeNumber(obj.heapUsedBytes ?? obj.jvmHeapUsedBytes, 0);
  const heapMaxBytes = safeNumber(obj.heapMaxBytes ?? obj.jvmHeapMaxBytes, 0);
  const nonHeapUsedBytes = safeNumber(obj.nonHeapUsedBytes, 0);
  const uptimeSeconds =
    obj.uptimeSeconds != null
      ? safeNumber(obj.uptimeSeconds, 0)
      : obj.uptimeMs != null
        ? Math.floor(safeNumber(obj.uptimeMs, 0) / 1000)
        : 0;
  const rawCounters =
    obj.customCounters && typeof obj.customCounters === 'object'
      ? (obj.customCounters as Record<string, unknown>)
      : {};
  const customCounters: Record<string, number> = {};
  for (const [k, v] of Object.entries(rawCounters)) {
    customCounters[k] = safeNumber(v, 0);
  }

  return {
    generatedAt: typeof obj.generatedAt === 'string' ? obj.generatedAt : '',
    uptimeSeconds,
    inFlightRequests: safeNumber(obj.inFlightRequests ?? obj.inFlight, 0),
    totalRequests,
    status2xxCount,
    status4xxCount,
    status5xxCount,
    errorRate: rawErrorRate,
    heapUsedBytes,
    heapMaxBytes,
    nonHeapUsedBytes,
    liveThreads: safeNumber(obj.liveThreads ?? obj.jvmLiveThreads, 0),
    peakThreads: safeNumber(obj.peakThreads, 0),
    gcCount: safeNumber(obj.gcCount, 0),
    gcTimeMs: safeNumber(obj.gcTimeMs, 0),
    routes,
    customCounters,
  };
}

const sortedRoutes = computed(() => {
  const list = [...(snapshot.value?.routes || [])];
  const key = sortBy.value;
  list.sort((a, b) => Number(b[key] || 0) - Number(a[key] || 0) || b.count - a.count);
  return list;
});

const heapPercent = computed(() => {
  if (!snapshot.value || snapshot.value.heapMaxBytes <= 0) return 0;
  const ratio = snapshot.value.heapUsedBytes / snapshot.value.heapMaxBytes;
  return Math.min(100, Math.max(0, Math.round(ratio * 100)));
});

function formatMegabytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  return Math.round(bytes / (1024 * 1024)) + ' MB';
}

function formatErrorRate(rate: number): string {
  if (!Number.isFinite(rate) || rate <= 0) return '0.00%';
  const pct = rate > 1 ? rate : rate * 100;
  return pct.toFixed(2) + '%';
}

function formatUptime(seconds: number): string {
  const total = Math.max(0, Math.floor(Number(seconds || 0)));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const mins = Math.floor((total % 3600) / 60);
  if (days > 0) return `${days}天 ${hours}小时 ${mins}分`;
  if (hours > 0) return `${hours}小时 ${mins}分`;
  return `${mins}分 ${total % 60}秒`;
}

function formatMs(value: number): string {
  if (!Number.isFinite(value)) return '—';
  return value >= 100 ? Math.round(value) + ' ms' : value.toFixed(1) + ' ms';
}

async function refreshSnapshot(silent = false) {
  const stamp = ++loadVersion;
  const actor = currentActorId();
  const req = scope.begin();

  if (preview) {
    snapshot.value = {
      ...DEMO_SNAPSHOT,
      routes: DEMO_SNAPSHOT.routes.map((r) => ({ ...r })),
      customCounters: { ...DEMO_SNAPSHOT.customCounters },
    };
    aiObs.value = buildDemoAiProvidersData().observability;
    error.value = '';
    degraded.value = false;
    forbidden.value = false;
    loading.value = false;
    return;
  }

  if (!silent) {
    loading.value = true;
  }
  error.value = '';
  degraded.value = false;
  forbidden.value = false;

  aiProviderApi
    .getRoutingObservability({ signal: req.signal })
    .then((res) => {
      if (stamp === loadVersion && currentActorId() === actor) {
        aiObs.value = res;
      }
    })
    .catch(() => {
      // 非平台管理员或 AI 服务离线时静默降级，不阻塞实例 HTTP 观测主看板
    });

  try {
    const raw = await api('/admin/observability/snapshot', { signal: req.signal });
    if (stamp !== loadVersion || currentActorId() !== actor) return;
    snapshot.value = normalizeSnapshot(raw);
  } catch (err: unknown) {
    const e = err as { name?: string; code?: string; status?: number; message?: string };
    if (stamp !== loadVersion || e?.name === 'AbortError') return;
    if (e?.status === 403 || e?.code === 'A0003' || e?.status === 401 || e?.code === 'A0004') {
      autoRefresh.value = false;
      stopPolling();
      snapshot.value = null;
      forbidden.value = true;
      degraded.value = true;
      error.value = e?.message || '当前账号无权查看平台运行可观测性指标';
    } else if (
      e?.code === 'NETWORK' ||
      e?.code === 'TIMEOUT' ||
      e?.status === 0 ||
      e?.status === 404 ||
      e?.status === 501 ||
      e?.status === 503
    ) {
      degraded.value = true;
      error.value = e?.message || '可观测性服务暂时不可用或网络异常，请稍后重试';
    } else {
      error.value = e?.message || '获取可观测性快照失败';
    }
  } finally {
    if (stamp === loadVersion) {
      loading.value = false;
    }
  }
}

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

watch(autoRefresh, (enabled) => {
  stopPolling();
  if (enabled && !preview) {
    pollTimer = setInterval(() => {
      refreshSnapshot(true);
    }, 15000);
  }
});

onMounted(() => {
  refreshSnapshot(false);
});

onUnmounted(() => {
  ++loadVersion;
  stopPolling();
});
</script>

<template>
  <div class="observability-stack" aria-label="平台运行可观测性看板">
    <section v-if="aiObs" class="ops-card governance-panel ai-obs-overview-banner">
      <div class="ops-card-header">
        <div class="telemetry-title-group">
          <h2>AI 供应商与路由健康概览</h2>
          <span class="governance-pill">配置快照 v{{ aiObs.revision }}</span>
        </div>
        <div class="ops-header-controls">
          <button
            type="button"
            class="outline-button small"
            @click="go('/admin/ai-providers?tab=observability')"
          >
            <span>进入 AI 路由控制台</span>
            <Icon name="arrowRight" :size="13" />
          </button>
        </div>
      </div>

      <div class="ai-obs-summary-strip">
        <div class="ai-obs-summary-item">
          <span>AI 路由成功率</span>
          <strong>{{ Number(aiObs.summary?.successRate ?? 100).toFixed(1) }}%</strong>
          <small>滚动请求 {{ aiObs.summary?.totalRequests ?? 0 }} 次</small>
        </div>
        <div class="ai-obs-summary-item">
          <span>自动容灾挽回</span>
          <strong class="brand-text">{{ aiObs.summary?.failoverSuccessCount ?? 0 }} 次</strong>
          <small>首包前自动秒切备用池</small>
        </div>
        <div class="ai-obs-summary-item">
          <span>冷却 / 熔断 / 耗尽节点</span>
          <strong
            :class="{
              'red-text':
                (aiObs.summary?.activeCooldownCount || 0) +
                  (aiObs.summary?.circuitOpenCount || 0) +
                  (aiObs.summary?.exhaustedKeyCount || 0) >
                0,
            }"
          >
            {{
              (aiObs.summary?.activeCooldownCount || 0) +
              (aiObs.summary?.circuitOpenCount || 0) +
              (aiObs.summary?.exhaustedKeyCount || 0)
            }}
          </strong>
          <small>异常隔离中的密钥与熔断器</small>
        </div>
        <div class="ai-obs-summary-item">
          <span>P50 / P95 首字延迟</span>
          <strong>
            {{ formatLatencyBadge(aiObs.summary?.p50TtftMs) }} /
            {{ formatLatencyBadge(aiObs.summary?.p95TtftMs) }}
          </strong>
          <small>Token 累计 {{ (aiObs.summary?.totalTokens || 0).toLocaleString('zh-CN') }}</small>
        </div>
      </div>
    </section>

    <section class="ops-card governance-panel">
      <div class="ops-card-header">
        <div class="telemetry-title-group">
          <h2>HTTP 路由延迟与 JVM 实时可观测性</h2>
          <span v-if="snapshot?.generatedAt" class="governance-pill">
            采样时间 {{ dateTime(snapshot.generatedAt) }}
          </span>
        </div>
        <div class="ops-header-controls">
          <button
            type="button"
            class="outline-button small"
            :class="{ 'is-polling': autoRefresh }"
            :aria-pressed="autoRefresh"
            @click="autoRefresh = !autoRefresh"
          >
            <Icon name="clock" :size="14" />
            {{ autoRefresh ? '自动刷新：每 15 秒' : '开启 15s 自动刷新' }}
          </button>
          <button
            type="button"
            class="outline-button small"
            :disabled="loading"
            @click="refreshSnapshot(false)"
          >
            <Icon name="refresh" :size="14" />刷新快照
          </button>
        </div>
      </div>

      <div v-if="loading && !snapshot" class="admin-empty" role="status">正在读取实例运行指标…</div>

      <div
        v-else-if="error && !snapshot"
        class="governance-degraded"
        :class="{ 'is-warn': degraded }"
        role="alert"
      >
        <Icon :name="forbidden ? 'shield' : degraded ? 'info' : 'alert'" :size="18" />
        <div>
          <strong>{{
            forbidden
              ? '无权访问可观测性指标'
              : degraded
                ? '可观测性快照暂不可用（已降级）'
                : '读取可观测性快照失败'
          }}</strong>
          <p>{{ error }}</p>
        </div>
        <button
          v-if="!forbidden"
          type="button"
          class="outline-button small"
          @click="refreshSnapshot(false)"
        >
          重试
        </button>
      </div>

      <template v-else-if="snapshot">
        <div v-if="error" class="governance-inline-warn" role="alert">
          <Icon name="alert" :size="15" />
          <span>最近一次刷新失败（{{ error }}），当前展示上一份快照</span>
        </div>

        <div class="obs-kpi-grid">
          <article class="obs-kpi-card">
            <span>累计请求总量</span>
            <strong>{{ snapshot.totalRequests.toLocaleString('zh-CN') }}</strong>
            <small>
              2xx {{ snapshot.status2xxCount }} · 4xx {{ snapshot.status4xxCount }} 次
            </small>
          </article>

          <article class="obs-kpi-card">
            <span>5xx 服务端异常率</span>
            <strong :class="{ 'red-text': snapshot.status5xxCount > 0 }">
              {{ formatErrorRate(snapshot.errorRate) }}
            </strong>
            <small>累计 5xx {{ snapshot.status5xxCount }} 次</small>
          </article>

          <article class="obs-kpi-card">
            <span>当前在途并发 (In-Flight)</span>
            <strong :class="{ 'brand-text': snapshot.inFlightRequests > 0 }">
              {{ snapshot.inFlightRequests }}
            </strong>
            <small>实时活跃 HTTP 请求</small>
          </article>

          <article class="obs-kpi-card">
            <span>JVM 堆内存占用</span>
            <strong>{{ heapPercent }}%</strong>
            <small>
              {{ formatMegabytes(snapshot.heapUsedBytes) }} /
              {{ formatMegabytes(snapshot.heapMaxBytes) }}
            </small>
          </article>

          <article class="obs-kpi-card">
            <span>JVM 活跃线程数</span>
            <strong>{{ snapshot.liveThreads }}</strong>
            <small>
              <template v-if="snapshot.peakThreads > 0">
                峰值 {{ snapshot.peakThreads }} · GC {{ snapshot.gcCount }} 次
              </template>
              <template v-else>含 HTTP 与异步流线程池</template>
            </small>
          </article>

          <article class="obs-kpi-card">
            <span>实例连续运行时长</span>
            <strong class="obs-uptime-val">{{ formatUptime(snapshot.uptimeSeconds) }}</strong>
            <small>单实例进程内存观测窗口</small>
          </article>
        </div>
      </template>
    </section>

    <section v-if="snapshot" class="ops-card governance-panel">
      <div class="ops-card-header">
        <div>
          <h2>分路由延迟分位数与错误分布</h2>
          <span>共 {{ sortedRoutes.length }} 条活跃路由</span>
        </div>
        <div class="filter-pills" role="group" aria-label="路由指标排序">
          <button
            type="button"
            :class="{ active: sortBy === 'p95LatencyMs' }"
            @click="sortBy = 'p95LatencyMs'"
          >
            按 P95 延迟
          </button>
          <button
            type="button"
            :class="{ active: sortBy === 'p99LatencyMs' }"
            @click="sortBy = 'p99LatencyMs'"
          >
            按 P99 延迟
          </button>
          <button type="button" :class="{ active: sortBy === 'count' }" @click="sortBy = 'count'">
            按请求量
          </button>
          <button
            type="button"
            :class="{ active: sortBy === 'status5xx' }"
            @click="sortBy = 'status5xx'"
          >
            按 5xx 错误
          </button>
        </div>
      </div>

      <div v-if="sortedRoutes.length" class="ops-table-wrap">
        <table class="ops-table obs-route-table">
          <thead>
            <tr>
              <th>路由模板</th>
              <th class="t-right">请求次数</th>
              <th class="t-right">P50</th>
              <th class="t-right">P95</th>
              <th class="t-right">P99</th>
              <th class="t-right">4xx</th>
              <th class="t-right">5xx</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in sortedRoutes" :key="routeDisplayLabel(r)">
              <td>
                <code class="mono-chip route-chip">{{ routeDisplayLabel(r) }}</code>
              </td>
              <td class="t-right tabular-cell">{{ r.count.toLocaleString('zh-CN') }}</td>
              <td class="t-right tabular-cell">{{ formatMs(r.p50LatencyMs) }}</td>
              <td
                class="t-right tabular-cell"
                :class="{ 'warn-text': r.p95LatencyMs >= 500, 'red-text': r.p95LatencyMs >= 1000 }"
              >
                {{ formatMs(r.p95LatencyMs) }}
              </td>
              <td
                class="t-right tabular-cell"
                :class="{ 'warn-text': r.p99LatencyMs >= 800, 'red-text': r.p99LatencyMs >= 1500 }"
              >
                {{ formatMs(r.p99LatencyMs) }}
              </td>
              <td class="t-right tabular-cell">{{ r.status4xx }}</td>
              <td class="t-right tabular-cell" :class="{ 'red-text': r.status5xx > 0 }">
                {{ r.status5xx }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-else class="admin-empty">
        <Icon name="activity" :size="22" />
        <span>当前周期暂无已采样的路由请求指标</span>
      </div>
    </section>
  </div>
</template>
