<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { api, query } from '../services/api.js';
import { formatErrorWithTrace } from '../services/api-error.js';
import { dateTime, pathId } from '../services/page-utils.js';
import { requestScope } from '../services/request-scope.js';
import { preview, store } from '../services/store.js';
import type { AuditLogPageResponseDTO, AuditLogResponseDTO } from '../services/api-types';

interface MerchantOption {
  merchantId: string;
  name?: string;
  storeName?: string;
}

const props = withDefaults(
  defineProps<{
    mode: 'platform' | 'merchant';
    merchantId?: string;
    merchantName?: string;
    merchants?: MerchantOption[];
  }>(),
  {
    merchantId: '',
    merchantName: '',
    merchants: () => [],
  },
);

const ACTION_META: Record<
  string,
  { label: string; tone: 'tone-ok' | 'tone-warn' | 'tone-danger' | 'tone-info' }
> = {
  MERCHANT_APPROVED: { label: '商户入驻通过', tone: 'tone-ok' },
  MERCHANT_REJECTED: { label: '商户入驻驳回', tone: 'tone-danger' },
  MERCHANT_RESUMED: { label: '恢复商户营业', tone: 'tone-ok' },
  MERCHANT_SUSPENDED: { label: '停用违规商户', tone: 'tone-danger' },
  MERCHANT_PROFILE_CHANGED: { label: '修改门店资料', tone: 'tone-info' },
  PRODUCT_FORCE_UNPUBLISH: { label: '平台强制下架', tone: 'tone-danger' },
  CATEGORY_CHANGED: { label: '调整商品类目', tone: 'tone-info' },
  PICKUP_COMPLETED: { label: '自提核销完成', tone: 'tone-ok' },
  REFUND_APPROVED: { label: '批准售后退款', tone: 'tone-ok' },
  REFUND_REJECTED: { label: '驳回售后退款', tone: 'tone-warn' },
  MEMBER_INVITED: { label: '邀请门店成员', tone: 'tone-info' },
  INVITATION_ACCEPTED: { label: '接受成员邀请', tone: 'tone-ok' },
  MEMBER_REVOKED: { label: '撤销成员权限', tone: 'tone-danger' },
  INVITATIONS_CANCELED: { label: '取消待定邀请', tone: 'tone-warn' },
  ROLE_CREATED: { label: '新建商户角色', tone: 'tone-info' },
  ROLE_CHANGED: { label: '变更角色权限', tone: 'tone-warn' },
  ROLE_DELETED: { label: '删除商户角色', tone: 'tone-danger' },
  MEMBER_ROLE_CHANGED: { label: '调整成员角色', tone: 'tone-warn' },
  KNOWLEDGE_BASE_CREATED: { label: '新建知识库', tone: 'tone-info' },
  AI_EXTERNAL_INDEX_REQUESTED: { label: '触发知识索引', tone: 'tone-info' },
  KNOWLEDGE_PUBLISHED: { label: '发布知识文档', tone: 'tone-ok' },
  KNOWLEDGE_WITHDRAWN: { label: '撤回知识文档', tone: 'tone-warn' },
};

const ACTION_OPTIONS = Object.entries(ACTION_META).map(([code, meta]) => ({
  code,
  label: meta.label,
}));

const DEMO_AUDIT_LOGS: AuditLogResponseDTO[] = [
  {
    id: 'aud-preview-1',
    actorUserId: 'admin-01',
    action: 'MERCHANT_APPROVED',
    targetId: 'AP-1024',
    merchantId: 'preview-m2',
    detail: '核验校内经营资质齐备，批准入驻',
    createdAt: '2026-11-27T14:20:00Z',
  },
  {
    id: 'aud-preview-2',
    actorUserId: 'owner-m1',
    action: 'PICKUP_COMPLETED',
    targetId: 'CS202610270016',
    merchantId: 'preview-m1',
    detail: '门店现场核验 6 位自提码完成出库',
    createdAt: '2026-11-27T12:08:00Z',
  },
  {
    id: 'aud-preview-3',
    actorUserId: 'owner-m1',
    action: 'KNOWLEDGE_PUBLISHED',
    targetId: 'D-11',
    merchantId: 'preview-m1',
    detail: '发布门店营业与自提规则文档 v2',
    createdAt: '2026-11-26T19:45:00Z',
  },
  {
    id: 'aud-preview-4',
    actorUserId: 'admin-01',
    action: 'PRODUCT_FORCE_UNPUBLISH',
    targetId: 'preview-p8',
    merchantId: 'preview-m2',
    detail: '巡检图文规格描述需补充，临时下架整改',
    createdAt: '2026-11-25T16:12:00Z',
  },
  {
    id: 'aud-preview-5',
    actorUserId: 'owner-m1',
    action: 'ROLE_CHANGED',
    targetId: 'CLERK_PLUS',
    merchantId: 'preview-m1',
    detail: '更新自定义角色库存与核销权限集',
    createdAt: '2026-11-24T09:30:00Z',
  },
];

const scope = requestScope();
const actionFilter = ref('');
const targetDraft = ref('');
const targetFilter = ref('');
const merchantFilter = ref(props.mode === 'platform' ? props.merchantId : '');
const timeRange = ref<'ALL' | '24H' | '7D' | '30D'>('ALL');

const items = ref<AuditLogResponseDTO[]>([]);
const nextCursor = ref<string | null>(null);
const hasNext = ref(false);
const loading = ref(false);
const loadingMore = ref(false);
const error = ref('');
const degraded = ref(false);
const forbidden = ref(false);

let searchTimer: ReturnType<typeof setTimeout> | undefined;
let loadVersion = 0;

function currentActorId(): string {
  return (store.user as { userId?: string } | null)?.userId || '';
}

function actionLabel(code: string): string {
  return ACTION_META[code]?.label || code || '未知动作';
}

function actionTone(code: string): string {
  return ACTION_META[code]?.tone || 'tone-info';
}

function resolveMerchantLabel(mid: string | null | undefined): string {
  if (!mid) return '平台全局';
  if (props.mode === 'merchant' && props.merchantName) return props.merchantName;
  const matched = props.merchants.find((m) => m.merchantId === mid);
  return matched?.name || matched?.storeName || mid;
}

function computeStartIso(): string {
  if (timeRange.value === 'ALL') return '';
  const hours = timeRange.value === '24H' ? 24 : timeRange.value === '7D' ? 24 * 7 : 24 * 30;
  return new Date(Date.now() - hours * 3600 * 1000).toISOString();
}

function normalizeAuditRow(raw: Record<string, unknown>, idx: number): AuditLogResponseDTO {
  return {
    id: String(raw.id ?? raw.auditId ?? `audit-${idx}`),
    actorUserId: String(raw.actorUserId ?? raw.actor ?? '—'),
    action: String(raw.action ?? ''),
    targetId: String(raw.targetId ?? raw.target ?? '—'),
    merchantId: raw.merchantId != null && raw.merchantId !== '' ? String(raw.merchantId) : null,
    detail: String(raw.detail ?? ''),
    createdAt: String(raw.createdAt ?? ''),
  };
}

function normalizePagePayload(raw: unknown): AuditLogPageResponseDTO {
  if (Array.isArray(raw)) {
    const normalized = raw.map((row, idx) =>
      normalizeAuditRow((row || {}) as Record<string, unknown>, idx),
    );
    return {
      items: normalized,
      size: normalized.length,
      hasNext: false,
      nextCursor: null,
    };
  }
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const rawItems = Array.isArray(obj.items) ? obj.items : [];
  const cursor =
    typeof obj.nextCursor === 'string' && obj.nextCursor.trim()
      ? obj.nextCursor.trim()
      : typeof obj.cursor === 'string' && obj.cursor.trim()
        ? obj.cursor.trim()
        : null;
  const nextFlag =
    typeof obj.hasNext === 'boolean'
      ? obj.hasNext
      : typeof obj.hasMore === 'boolean'
        ? obj.hasMore
        : Boolean(cursor);
  const normalized = rawItems.map((row, idx) =>
    normalizeAuditRow((row || {}) as Record<string, unknown>, idx),
  );
  return {
    items: normalized,
    size: typeof obj.size === 'number' && Number.isFinite(obj.size) ? obj.size : normalized.length,
    hasNext: Boolean(cursor && nextFlag),
    nextCursor: cursor,
  };
}

const visibleItems = computed(() => {
  if (!preview) {
    // 真实模式下服务端已完成条件与游标过滤，前端仅保留商户作用域防串扰守卫。
    if (props.mode === 'merchant' && props.merchantId) {
      return items.value.filter((row) => !row.merchantId || row.merchantId === props.merchantId);
    }
    return items.value;
  }
  const startIso = computeStartIso();
  const startMs = startIso ? Date.parse(startIso) : NaN;
  return items.value.filter((row) => {
    if (props.mode === 'merchant' && row.merchantId !== 'preview-m1') return false;
    if (
      props.mode === 'platform' &&
      merchantFilter.value &&
      row.merchantId !== merchantFilter.value
    )
      return false;
    if (actionFilter.value && row.action !== actionFilter.value) return false;
    if (
      targetFilter.value &&
      !row.targetId.toLowerCase().includes(targetFilter.value.trim().toLowerCase())
    ) {
      return false;
    }
    if (Number.isFinite(startMs) && row.createdAt) {
      const createdMs = Date.parse(row.createdAt);
      if (Number.isFinite(createdMs) && createdMs < startMs) return false;
    }
    return true;
  });
});

async function fetchLogs(reset = true) {
  if (props.mode === 'merchant' && !preview && !props.merchantId) {
    items.value = [];
    nextCursor.value = null;
    hasNext.value = false;
    return;
  }
  if (!reset && (!hasNext.value || !nextCursor.value || loadingMore.value)) return;

  const stamp = ++loadVersion;
  const actor = currentActorId();
  const activeMerchant = props.mode === 'merchant' ? props.merchantId : merchantFilter.value;
  const req = scope.begin();

  if (preview) {
    items.value = DEMO_AUDIT_LOGS.filter((row) =>
      props.mode === 'merchant' ? row.merchantId === 'preview-m1' : true,
    );
    nextCursor.value = null;
    hasNext.value = false;
    error.value = '';
    degraded.value = false;
    forbidden.value = false;
    loading.value = false;
    loadingMore.value = false;
    return;
  }

  if (reset) {
    loading.value = true;
    error.value = '';
    degraded.value = false;
    forbidden.value = false;
  } else {
    loadingMore.value = true;
  }

  const fromIso = computeStartIso();
  const endpoint =
    props.mode === 'platform'
      ? '/admin/audit-logs' +
        query({
          merchantId: merchantFilter.value.trim(),
          action: actionFilter.value,
          targetId: targetFilter.value.trim(),
          from: fromIso,
          cursor: reset ? '' : nextCursor.value || '',
          size: 20,
        })
      : '/merchants/' +
        pathId(props.merchantId) +
        '/audit-logs' +
        query({
          action: actionFilter.value,
          targetId: targetFilter.value.trim(),
          from: fromIso,
          cursor: reset ? '' : nextCursor.value || '',
          size: 20,
        });

  try {
    const raw = await api(endpoint, { signal: req.signal });
    if (
      stamp !== loadVersion ||
      currentActorId() !== actor ||
      (props.mode === 'merchant' && props.merchantId !== activeMerchant)
    ) {
      return;
    }
    const page = normalizePagePayload(raw);
    if (reset) {
      items.value = page.items;
    } else {
      const merged = new Map<string, AuditLogResponseDTO>();
      for (const row of [...items.value, ...page.items]) {
        merged.set(row.id, row);
      }
      items.value = [...merged.values()];
    }
    nextCursor.value = page.nextCursor;
    hasNext.value = page.hasNext;
  } catch (err: unknown) {
    const e = err as { name?: string; code?: string; status?: number; message?: string };
    if (stamp !== loadVersion || e?.name === 'AbortError') return;
    if (e?.status === 403 || e?.code === 'A0003' || e?.status === 401 || e?.code === 'A0004') {
      forbidden.value = true;
      degraded.value = true;
      error.value = e?.message || '当前账号无权查看该作用域的审计日志';
      items.value = [];
      nextCursor.value = null;
      hasNext.value = false;
    } else if (
      e?.code === 'NETWORK' ||
      e?.code === 'TIMEOUT' ||
      e?.status === 0 ||
      e?.status === 404 ||
      e?.status === 501 ||
      e?.status === 503
    ) {
      degraded.value = true;
      error.value = formatErrorWithTrace(
        err,
        e?.message || '审计查询服务暂不可用或网络异常，稍后可重试刷新',
      );
      if (reset) {
        items.value = [];
        nextCursor.value = null;
        hasNext.value = false;
      }
    } else {
      error.value = formatErrorWithTrace(err, e?.message || '加载审计日志失败');
      if (reset) {
        items.value = [];
        nextCursor.value = null;
        hasNext.value = false;
      }
    }
  } finally {
    if (stamp === loadVersion) {
      loading.value = false;
      loadingMore.value = false;
    }
  }
}

function onTargetInput(event: Event) {
  const val = (event.target as HTMLInputElement).value;
  targetDraft.value = val;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    targetFilter.value = val;
  }, 250);
}

function flushTargetSearch() {
  clearTimeout(searchTimer);
  targetFilter.value = targetDraft.value;
}

function resetFilters() {
  clearTimeout(searchTimer);
  actionFilter.value = '';
  targetDraft.value = '';
  targetFilter.value = '';
  timeRange.value = 'ALL';
  if (props.mode === 'platform') {
    merchantFilter.value = '';
  }
}

watch([actionFilter, targetFilter, merchantFilter, timeRange], () => {
  fetchLogs(true);
});

watch(
  () => [props.merchantId, currentActorId()],
  () => {
    if (props.mode === 'merchant') {
      fetchLogs(true);
    }
  },
);

onMounted(() => {
  fetchLogs(true);
});

onUnmounted(() => {
  ++loadVersion;
  clearTimeout(searchTimer);
});
</script>

<template>
  <section class="ops-card governance-panel" aria-label="安全与操作审计日志">
    <div class="ops-card-header">
      <div class="telemetry-title-group">
        <h2>{{ mode === 'platform' ? '全站治理审计追踪' : '门店操作审计记录' }}</h2>
        <span class="governance-pill">只追加不可篡改 · 游标分页</span>
      </div>
      <div class="ops-header-controls">
        <span>已加载 {{ visibleItems.length }} 条</span>
        <button
          type="button"
          class="outline-button small"
          :disabled="loading"
          @click="fetchLogs(true)"
        >
          <Icon name="refresh" :size="14" />刷新
        </button>
      </div>
    </div>

    <div class="ops-toolbar audit-filter-bar">
      <label class="ops-search">
        <Icon name="search" :size="16" />
        <input
          :value="targetDraft"
          placeholder="按目标单号 / 资源 ID 搜索 (targetId)"
          aria-label="搜索审计目标ID"
          @input="onTargetInput"
          @keydown.enter.prevent="flushTargetSearch"
        />
      </label>

      <select
        v-model="actionFilter"
        class="admin-input compact-select audit-action-select"
        aria-label="筛选审计动作"
      >
        <option value="">全部审计动作</option>
        <option v-for="opt in ACTION_OPTIONS" :key="opt.code" :value="opt.code">
          {{ opt.label }} ({{ opt.code }})
        </option>
      </select>

      <select
        v-if="mode === 'platform'"
        v-model="merchantFilter"
        class="admin-input compact-select audit-scope-select"
        aria-label="按商户筛选审计日志"
      >
        <option value="">全部作用域（含平台与商家）</option>
        <option v-for="m in merchants" :key="m.merchantId" :value="m.merchantId">
          {{ m.name || m.storeName || m.merchantId }}
        </option>
      </select>

      <div class="filter-pills" role="group" aria-label="审计时间范围">
        <button type="button" :class="{ active: timeRange === 'ALL' }" @click="timeRange = 'ALL'">
          全部时间
        </button>
        <button type="button" :class="{ active: timeRange === '24H' }" @click="timeRange = '24H'">
          近 24 小时
        </button>
        <button type="button" :class="{ active: timeRange === '7D' }" @click="timeRange = '7D'">
          近 7 天
        </button>
        <button type="button" :class="{ active: timeRange === '30D' }" @click="timeRange = '30D'">
          近 30 天
        </button>
      </div>

      <button type="button" class="filter-reset" @click="resetFilters">重置</button>
    </div>

    <div v-if="loading" class="admin-empty" role="status">正在加载审计记录…</div>

    <div
      v-else-if="error"
      class="governance-degraded"
      :class="{ 'is-warn': degraded }"
      role="alert"
    >
      <Icon :name="forbidden ? 'shield' : degraded ? 'info' : 'alert'" :size="18" />
      <div>
        <strong>{{
          forbidden
            ? '无权查看审计日志'
            : degraded
              ? '审计查询当前处于降级状态'
              : '审计日志读取未完成'
        }}</strong>
        <p>{{ error }}</p>
      </div>
      <button v-if="!forbidden" type="button" class="outline-button small" @click="fetchLogs(true)">
        重试
      </button>
    </div>

    <template v-else>
      <div v-if="visibleItems.length" class="ops-table-wrap">
        <table class="ops-table audit-log-table">
          <thead>
            <tr>
              <th>时间</th>
              <th>审计动作</th>
              <th>目标对象</th>
              <th v-if="mode === 'platform'">归属商户</th>
              <th>操作主体</th>
              <th>变更摘要</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in visibleItems" :key="row.id">
              <td class="audit-time-cell">{{ dateTime(row.createdAt) }}</td>
              <td>
                <div class="audit-action-cell">
                  <span class="status-tag" :class="actionTone(row.action)">
                    {{ actionLabel(row.action) }}
                  </span>
                  <code class="audit-code-sub">{{ row.action }}</code>
                </div>
              </td>
              <td>
                <code class="mono-chip">{{ row.targetId }}</code>
              </td>
              <td v-if="mode === 'platform'">
                <span>{{ resolveMerchantLabel(row.merchantId) }}</span>
              </td>
              <td>
                <code class="mono-chip muted">{{ row.actorUserId }}</code>
              </td>
              <td class="audit-detail-cell">{{ row.detail || '—' }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-else class="admin-empty">
        <Icon name="clipboard" :size="22" />
        <span>当前筛选条件下暂无匹配的审计记录</span>
      </div>

      <div v-if="hasNext" class="governance-load-more">
        <button
          type="button"
          class="outline-button small"
          :disabled="loadingMore"
          @click="fetchLogs(false)"
        >
          {{ loadingMore ? '正在加载…' : '加载更多' }}
        </button>
      </div>
    </template>
  </section>
</template>
