<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { api } from '../services/api.js';
import { dateTime } from '../services/page-utils.js';
import { requestScope } from '../services/request-scope.js';
import { preview, store } from '../services/store.js';
import type {
  ObservabilitySnapshotResponseDTO,
  RouteMetricResponseDTO,
} from '../services/api-types';

type SortKey = 'p95Ms' | 'count' | 'p99Ms' | 'count5xx';

const DEMO_SNAPSHOT: ObservabilitySnapshotResponseDTO = {
  totalRequests: 18420,
  total4xx: 142,
  total5xx: 6,
  errorRate5xx: 0.000325,
  inFlightRequests: 4,
  heapUsedBytes: 218 * 1024 * 1024,
  heapMaxBytes: 512 * 1024 * 1024,
  heapUsageRatio: 218 / 512,
  liveThreads: 46,
  uptimeSeconds: 186420,
  generatedAt: '2026-11-27T14:30:00Z',
  routes: [
    {
      route: 'POST /api/v1/ai/chat/stream',
      count: 1280,
      p50Ms: 142.5,
      p95Ms: 468.2,
      p99Ms: 812.0,
      count4xx: 18,
      count5xx: 2,
    },
    {
      route: 'POST /api/v1/orders',
      count: 2640,
      p50Ms: 18.4,
      p95Ms: 46.0,
      p99Ms: 92.3,
      count4xx: 34,
      count5xx: 1,
    },
    {
      route: 'GET /api/v1/products/page',
      count: 8930,
      p50Ms: 6.2,
      p95Ms: 19.8,
      p99Ms: 38.5,
      count4xx: 12,
      count5xx: 0,
    },
    {
      route: 'POST /api/v1/merchants/{merchantId}/pickups/quick-verify',
      count: 1950,
      p50Ms: 14.1,
      p95Ms: 35.4,
      p99Ms: 64.0,
      count4xx: 41,
      count5xx: 0,
    },
    {
      route: 'POST /api/v1/ai/proposals/{proposalId}/confirm',
      count: 860,
      p50Ms: 15.8,
      p95Ms: 41.2,
      p99Ms: 79.6,
      count4xx: 22,
      count5xx: 3,
    },
  ],
};

const scope = requestScope();
const snapshot = ref<ObservabilitySnapshotResponseDTO | null>(null);
const loading = ref(false);
const error = ref('');
const degraded = ref(false);
const autoRefresh = ref(false);
const sortBy = ref<SortKey>('p95Ms');

let pollTimer: ReturnType<typeof setInterval> | null = null;
let loadVersion = 0;

function currentActorId(): string {
  return (store.user as { userId?: string } | null)?.userId || '';
}

function normalizeRouteMetric(raw: Record<string, unknown>, idx: number): RouteMetricResponseDTO {
  const method = typeof raw.method === 'string' && raw.method.trim() ? raw.method.trim() : '';
  const path = String(raw.route ?? raw.path ?? raw.uri ?? `/route-${idx}`);
  const routeLabel = method && !path.startsWith(method + ' ') ? `${method} ${path}` : path;
  return {
    route: routeLabel,
    method: method || undefined,
    count: Number(raw.count ?? raw.totalCount ?? raw.requests ?? 0),
    p50Ms: Number(raw.p50Ms ?? raw.p50 ?? 0),
    p95Ms: Number(raw.p95Ms ?? raw.p95 ?? 0),
    p99Ms: Number(raw.p99Ms ?? raw.p99 ?? 0),
    count4xx: Number(raw.count4xx ?? raw.status4xx ?? raw.clientErrors ?? 0),
    count5xx: Number(raw.count5xx ?? raw.status5xx ?? raw.serverErrors ?? 0),
  };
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
  const totalRequests = Number(
    obj.totalRequests ?? routes.reduce((acc, item) => acc + item.count, 0),
  );
  const total5xx = Number(obj.total5xx ?? routes.reduce((acc, item) => acc + item.count5xx, 0));
  const rawErrorRate =
    obj.errorRate5xx != null
      ? Number(obj.errorRate5xx)
      : totalRequests > 0
        ? total5xx / totalRequests
        : 0;
  const heapUsedBytes = Number(obj.heapUsedBytes ?? obj.jvmHeapUsedBytes ?? 0);
  const heapMaxBytes = Number(obj.heapMaxBytes ?? obj.jvmHeapMaxBytes ?? 0);
  const uptimeSeconds =
    obj.uptimeSeconds != null
      ? Number(obj.uptimeSeconds)
      : obj.uptimeMs != null
        ? Math.floor(Number(obj.uptimeMs) / 1000)
        : 0;

  return {
    totalRequests,
    total4xx: Number(obj.total4xx ?? routes.reduce((acc, item) => acc + item.count4xx, 0)),
    total5xx,
    errorRate5xx: Number.isFinite(rawErrorRate) ? rawErrorRate : 0,
    inFlightRequests: Number(obj.inFlightRequests ?? obj.inFlight ?? 0),
    heapUsedBytes,
    heapMaxBytes,
    heapUsageRatio:
      obj.heapUsageRatio != null
        ? Number(obj.heapUsageRatio)
        : heapMaxBytes > 0
          ? heapUsedBytes / heapMaxBytes
          : 0,
    liveThreads: Number(obj.liveThreads ?? obj.jvmLiveThreads ?? 0),
    uptimeSeconds,
    generatedAt: typeof obj.generatedAt === 'string' ? obj.generatedAt : undefined,
    routes,
  };
}

const sortedRoutes = computed(() => {
  const list = [...(snapshot.value?.routes || [])];
  const key = sortBy.value;
  list.sort((a, b) => Number(b[key] || 0) - Number(a[key] || 0) || b.count - a.count);
  return list;
});

const heapPercent = computed(() => {
  if (!snapshot.value) return 0;
  const ratio =
    snapshot.value.heapMaxBytes > 0
      ? snapshot.value.heapUsedBytes / snapshot.value.heapMaxBytes
      : Number(snapshot.value.heapUsageRatio || 0);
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
    snapshot.value = { ...DEMO_SNAPSHOT, routes: DEMO_SNAPSHOT.routes.map((r) => ({ ...r })) };
    error.value = '';
    degraded.value = false;
    loading.value = false;
    return;
  }

  if (!silent) {
    loading.value = true;
  }
  error.value = '';
  degraded.value = false;

  try {
    const raw = await api('/admin/observability/snapshot', { signal: req.signal });
    if (stamp !== loadVersion || currentActorId() !== actor) return;
    snapshot.value = normalizeSnapshot(raw);
  } catch (err: unknown) {
    if (stamp !== loadVersion) return;
    const e = err as { status?: number; message?: string };
    degraded.value = e?.status === 404 || e?.status === 501 || e?.status === 503;
    error.value = e?.message || '获取可观测性快照失败';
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
        <Icon :name="degraded ? 'info' : 'alert'" :size="18" />
        <div>
          <strong>{{ degraded ? '可观测性快照接口暂未启用' : '读取可观测性快照失败' }}</strong>
          <p>{{ error }}</p>
        </div>
        <button type="button" class="outline-button small" @click="refreshSnapshot(false)">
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
            <small>4xx 客户端拒绝 {{ snapshot.total4xx || 0 }} 次</small>
          </article>

          <article class="obs-kpi-card">
            <span>5xx 服务端异常率</span>
            <strong :class="{ 'red-text': (snapshot.total5xx || 0) > 0 }">
              {{ formatErrorRate(snapshot.errorRate5xx) }}
            </strong>
            <small>累计 5xx {{ snapshot.total5xx || 0 }} 次</small>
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
            <small>含 HTTP 与异步流线程池</small>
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
          <button type="button" :class="{ active: sortBy === 'p95Ms' }" @click="sortBy = 'p95Ms'">
            按 P95 延迟
          </button>
          <button type="button" :class="{ active: sortBy === 'p99Ms' }" @click="sortBy = 'p99Ms'">
            按 P99 延迟
          </button>
          <button type="button" :class="{ active: sortBy === 'count' }" @click="sortBy = 'count'">
            按请求量
          </button>
          <button
            type="button"
            :class="{ active: sortBy === 'count5xx' }"
            @click="sortBy = 'count5xx'"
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
            <tr v-for="r in sortedRoutes" :key="r.route">
              <td>
                <code class="mono-chip route-chip">{{ r.route }}</code>
              </td>
              <td class="t-right tabular-cell">{{ r.count.toLocaleString('zh-CN') }}</td>
              <td class="t-right tabular-cell">{{ formatMs(r.p50Ms) }}</td>
              <td
                class="t-right tabular-cell"
                :class="{ 'warn-text': r.p95Ms >= 500, 'red-text': r.p95Ms >= 1000 }"
              >
                {{ formatMs(r.p95Ms) }}
              </td>
              <td
                class="t-right tabular-cell"
                :class="{ 'warn-text': r.p99Ms >= 800, 'red-text': r.p99Ms >= 1500 }"
              >
                {{ formatMs(r.p99Ms) }}
              </td>
              <td class="t-right tabular-cell">{{ r.count4xx }}</td>
              <td class="t-right tabular-cell" :class="{ 'red-text': r.count5xx > 0 }">
                {{ r.count5xx }}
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
