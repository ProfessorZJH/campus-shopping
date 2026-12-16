<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import AiProviderKeyModal from '../components/AiProviderKeyModal.vue';
import AiProviderLogo from '../components/AiProviderLogo.vue';
import AiProviderWorkbenchPane from '../components/AiProviderWorkbenchPane.vue';
import AiRoutingEditor from '../components/AiRoutingEditor.vue';
import AiRoutingObservabilityPanel from '../components/AiRoutingObservabilityPanel.vue';
import BackofficeShell from '../components/BackofficeShell.vue';
import StatusPanel from '../components/StatusPanel.vue';
import {
  aiProviderApi,
  type AiCapability,
  type AiProviderKeyResponseDTO,
  type AiProviderModelResponseDTO,
  type AiProviderPresetResponseDTO,
  type AiProviderProbeResponseDTO,
  type AiProviderResponseDTO,
  type AiRoutingPolicyResponseDTO,
  type AiSyncStatus,
  type CreateAiProviderKeyRequestDTO,
  type CreateAiProviderRequestDTO,
  type UpdateAiProviderKeyRequestDTO,
  type UpdateAiProviderRequestDTO,
  type UpdateAiRoutingPolicyRequestDTO,
} from '../services/ai-provider-api';
import {
  BUILTIN_AI_PROVIDER_PRESETS,
  buildDemoAiProvidersData,
  createDefaultRoutingPolicy,
  ensureAllCapabilityPolicies,
  findPresetByCode,
  formatPresetShortName,
  mergeAiProviderPresets,
  resolveSyncStatusMeta,
  summarizeProviderPoolMetrics,
} from '../services/ai-provider-helpers';
import { api } from '../services/api.js';
import { requestScope } from '../services/request-scope.js';
import { go, notify, preview, store } from '../services/store.js';

type ActiveTab = 'providers' | 'routing' | 'observability';

type SelectionKey =
  | { kind: 'saved'; providerId: string }
  | { kind: 'preset'; presetCode: string }
  | { kind: 'custom' };

function parseTabFromRoute(rawRoute: string): ActiveTab {
  const qs = String(rawRoute || '').split('?')[1] || '';
  const tab = new URLSearchParams(qs).get('tab');
  if (tab === 'routing') return 'routing';
  if (tab === 'observability') return 'observability';
  return 'providers';
}

const scope = requestScope();
const activeTab = ref<ActiveTab>(parseTabFromRoute(store.route));

const loading = ref(false);
const pageError = ref('');
const actionBusy = ref(false);
const syncing = ref(false);
const probingKeyId = ref('');
const benchmarkingProviderId = ref('');

const presets = ref<AiProviderPresetResponseDTO[]>([...BUILTIN_AI_PROVIDER_PRESETS]);
const providers = ref<AiProviderResponseDTO[]>([]);
const policies = ref<AiRoutingPolicyResponseDTO[]>(ensureAllCapabilityPolicies([]));
const revision = ref(1);
const pythonRevision = ref(1);
const syncStatus = ref<AiSyncStatus>('SYNCED');

const sidebarSearch = ref('');
const selection = ref<SelectionKey>({ kind: 'preset', presetCode: 'deepseek' });

const transientProbeResults = ref<Record<string, AiProviderProbeResponseDTO>>({});

// 1 秒冷却倒计时偏移
const cooldownOffsetSec = ref(0);
let cooldownTicker: ReturnType<typeof setInterval> | null = null;

function resetCooldownTicker() {
  cooldownOffsetSec.value = 0;
}

onMounted(() => {
  if (typeof window !== 'undefined') {
    cooldownTicker = window.setInterval(() => {
      cooldownOffsetSec.value += 1;
    }, 1000);
  }
  loadAll();
});

onBeforeUnmount(() => {
  if (cooldownTicker !== null) {
    clearInterval(cooldownTicker);
    cooldownTicker = null;
  }
});

// 密钥批量导入 / 轮换弹窗状态
const keyModalOpen = ref(false);
const keyModalProvider = ref<AiProviderResponseDTO | null>(null);
const editingKey = ref<AiProviderKeyResponseDTO | null>(null);
const keyModalInitialMode = ref<'single' | 'batch'>('single');

// 自定义轻量确认弹窗（替代浏览器原生确认框）
const confirmDialog = ref<{
  title: string;
  message: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => void | Promise<void>;
} | null>(null);

function requestConfirm(options: {
  title: string;
  message: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => void | Promise<void>;
}) {
  confirmDialog.value = options;
}

async function runConfirmAction() {
  const current = confirmDialog.value;
  confirmDialog.value = null;
  if (current) {
    await current.onConfirm();
  }
}

function isPlatformAdminWorkspace(): boolean {
  const ws = store.workspace as { platformAdmin?: boolean } | null;
  return ws?.platformAdmin === true;
}

const isAllowed = computed(() => preview || isPlatformAdminWorkspace());
const poolMetrics = computed(() => summarizeProviderPoolMetrics(providers.value));
const syncMeta = computed(() =>
  resolveSyncStatusMeta(syncStatus.value, revision.value, pythonRevision.value),
);
const activeRouteSlotCount = computed(
  () => policies.value.filter((p) => (p.targets || []).some((t) => t.enabled)).length,
);
const observabilityAlertCount = computed(
  () => poolMetrics.value.exhaustedKeys + poolMetrics.value.degradedKeys,
);

// 左侧栏过滤后的已接入供应商与未接入快捷预设
const configuredPresetCodes = computed(
  () => new Set(providers.value.map((p) => String(p.presetCode || '').toLowerCase())),
);

const filteredSavedProviders = computed(() => {
  const q = sidebarSearch.value.trim().toLowerCase();
  if (!q) return providers.value;
  return providers.value.filter(
    (p) =>
      p.name.toLowerCase().includes(q) ||
      String(p.presetCode || '')
        .toLowerCase()
        .includes(q) ||
      p.baseUrl.toLowerCase().includes(q),
  );
});

const unconfiguredPresets = computed(() => {
  const q = sidebarSearch.value.trim().toLowerCase();
  return presets.value.filter((preset) => {
    if (preset.presetCode === 'custom') return false;
    if (configuredPresetCodes.value.has(preset.presetCode.toLowerCase())) return false;
    if (!q) return true;
    const shortName = formatPresetShortName(preset.presetCode, preset.displayName).toLowerCase();
    return (
      shortName.includes(q) ||
      preset.displayName.toLowerCase().includes(q) ||
      preset.presetCode.toLowerCase().includes(q)
    );
  });
});

// 解析当前右侧沉浸工作区绑定的 Provider 与 Preset
const activeSavedProvider = computed<AiProviderResponseDTO | null>(() => {
  const sel = selection.value;
  if (sel.kind !== 'saved') return null;
  return providers.value.find((p) => p.providerId === sel.providerId) || null;
});

const activePreset = computed<AiProviderPresetResponseDTO>(() => {
  if (activeSavedProvider.value) {
    return (
      findPresetByCode(presets.value, activeSavedProvider.value.presetCode) ||
      findPresetByCode(presets.value, 'custom') ||
      presets.value[0]
    );
  }
  const sel = selection.value;
  if (sel.kind === 'preset') {
    return (
      findPresetByCode(presets.value, sel.presetCode) ||
      findPresetByCode(presets.value, 'deepseek') ||
      presets.value[0]
    );
  }
  return findPresetByCode(presets.value, 'custom') || presets.value[presets.value.length - 1];
});

function ensureValidSelection() {
  const sel = selection.value;
  if (sel.kind === 'saved') {
    const exists = providers.value.some((p) => p.providerId === sel.providerId);
    if (exists) return;
  }
  if (sel.kind === 'preset') {
    const matched = providers.value.find(
      (p) => String(p.presetCode || '').toLowerCase() === sel.presetCode.toLowerCase(),
    );
    if (matched) {
      selection.value = { kind: 'saved', providerId: matched.providerId };
      return;
    }
    return;
  }
  if (sel.kind === 'custom') return;
  if (providers.value.length > 0) {
    selection.value = { kind: 'saved', providerId: providers.value[0].providerId };
  } else {
    selection.value = { kind: 'preset', presetCode: 'deepseek' };
  }
}

function selectTab(tab: ActiveTab) {
  activeTab.value = tab;
  const target =
    tab === 'routing'
      ? '/admin/ai-providers?tab=routing'
      : tab === 'observability'
        ? '/admin/ai-providers?tab=observability'
        : '/admin/ai-providers';
  if (store.route !== target) {
    go(target);
  }
}

watch(
  () => store.route,
  (next) => {
    if (String(next || '').startsWith('/admin/ai-providers')) {
      activeTab.value = parseTabFromRoute(next);
    }
  },
);

async function ensureAdminWorkspaceVerified(signal: AbortSignal, isCurrent: () => boolean) {
  if (preview || isPlatformAdminWorkspace()) return true;
  const [user, workspace] = await Promise.all([
    api('/auth/me', { signal }),
    api('/workspace', { signal }),
  ]);
  if (!isCurrent()) return false;
  (store as { user: unknown; workspace: unknown }).user = user;
  (store as { user: unknown; workspace: unknown }).workspace = workspace;
  return Boolean((workspace as { platformAdmin?: boolean } | null)?.platformAdmin);
}

async function loadAll(options: { silent?: boolean; autoSelectFirst?: boolean } = {}) {
  const req = scope.begin();
  pageError.value = '';
  if (!options.silent) loading.value = true;

  if (preview) {
    const demo = buildDemoAiProvidersData();
    presets.value = mergeAiProviderPresets(BUILTIN_AI_PROVIDER_PRESETS);
    providers.value = demo.providers.items;
    policies.value = demo.routing.policies;
    revision.value = demo.providers.revision;
    pythonRevision.value = demo.providers.pythonRevision;
    syncStatus.value = demo.providers.syncStatus;
    resetCooldownTicker();
    if (options.autoSelectFirst && providers.value.length) {
      selection.value = { kind: 'saved', providerId: providers.value[0].providerId };
    } else {
      ensureValidSelection();
    }
    loading.value = false;
    return;
  }

  try {
    const verified = await ensureAdminWorkspaceVerified(req.signal, req.current);
    if (!req.current()) return;
    if (!verified) {
      providers.value = [];
      loading.value = false;
      return;
    }

    const [remotePresets, providerRes, routingRes] = await Promise.all([
      aiProviderApi.listPresets({ signal: req.signal }).catch(() => BUILTIN_AI_PROVIDER_PRESETS),
      aiProviderApi.listProviders({ signal: req.signal }),
      aiProviderApi.getRoutingOverview({ signal: req.signal }),
    ]);
    if (!req.current()) return;

    presets.value = mergeAiProviderPresets(remotePresets);
    providers.value = Array.isArray(providerRes?.items) ? providerRes.items : [];
    policies.value = ensureAllCapabilityPolicies(routingRes?.policies);
    resetCooldownTicker();

    const latestRev = Math.max(
      Number(providerRes?.revision || 0),
      Number(routingRes?.revision || 0),
    );
    revision.value = latestRev;
    pythonRevision.value = Number(
      routingRes?.pythonRevision ?? providerRes?.pythonRevision ?? latestRev,
    );
    syncStatus.value = routingRes?.syncStatus || providerRes?.syncStatus || 'SYNCED';

    if (options.autoSelectFirst && providers.value.length) {
      selection.value = { kind: 'saved', providerId: providers.value[0].providerId };
    } else if (selection.value.kind === 'preset' && providers.value.length > 0 && !options.silent) {
      selection.value = { kind: 'saved', providerId: providers.value[0].providerId };
    } else {
      ensureValidSelection();
    }
  } catch (err: unknown) {
    if (!req.current()) return;
    const e = err as { message?: string };
    pageError.value = e?.message || '加载 AI 服务配置失败';
  } finally {
    if (req.current()) loading.value = false;
  }
}

watch(
  () => store.identityVersion,
  () => {
    keyModalOpen.value = false;
    keyModalProvider.value = null;
    editingKey.value = null;
    confirmDialog.value = null;
    loadAll({ autoSelectFirst: true });
  },
);

// ---------- 供应商与密钥操作 ----------
async function handleCreateProvider(
  payload: CreateAiProviderRequestDTO,
  discoveredModels?: AiProviderModelResponseDTO[],
) {
  if (preview) {
    notify('设计预览模式下不写入真实数据库');
    return;
  }
  if (actionBusy.value) return;
  const valid = scope.capture();
  actionBusy.value = true;
  try {
    const res = await aiProviderApi.createProvider(payload);
    if (!valid()) return;
    const newId = res.provider.providerId;
    revision.value = res.revision;
    syncStatus.value = res.syncStatus;

    // 若草稿阶段已拉取模型，顺手直接持久化模型目录
    if (discoveredModels && discoveredModels.length > 0) {
      await aiProviderApi
        .saveProviderModels(newId, {
          models: discoveredModels.map((m) => ({
            modelId: m.modelId,
            displayName: m.displayName || m.modelId,
            capabilities: m.capabilities?.length ? [...m.capabilities] : ['CHAT_MAIN'],
            suggestedDimensions: m.suggestedDimensions ?? null,
            contextLength: m.contextLength ?? null,
            source: m.source || 'DISCOVERED',
            manualOverride: Boolean(m.manualOverride),
            enabled: Boolean(m.enabled),
          })),
        })
        .catch(() => null);
    }

    selection.value = { kind: 'saved', providerId: newId };
    notify(`「${res.provider.name}」已启用并同步生效`);
    await loadAll({ silent: true });
  } catch (err: unknown) {
    const e = err as { message?: string };
    if (valid()) notify(e?.message || '保存服务商失败');
  } finally {
    if (valid()) actionBusy.value = false;
  }
}

async function handleUpdateProvider(providerId: string, payload: UpdateAiProviderRequestDTO) {
  if (preview) {
    notify('设计预览模式下不写入真实数据库');
    return;
  }
  if (actionBusy.value) return;
  const valid = scope.capture();
  actionBusy.value = true;
  try {
    const res = await aiProviderApi.updateProvider(providerId, payload);
    if (!valid()) return;
    revision.value = res.revision;
    syncStatus.value = res.syncStatus;
    notify('配置已保存并热同步');
    await loadAll({ silent: true });
  } catch (err: unknown) {
    const e = err as { message?: string };
    if (valid()) notify(e?.message || '保存配置失败');
  } finally {
    if (valid()) actionBusy.value = false;
  }
}

async function handleToggleProviderStatus(provider: AiProviderResponseDTO) {
  if (preview) {
    notify('设计预览模式下不修改真实状态');
    return;
  }
  if (actionBusy.value) return;
  const nextStatus = provider.status === 'ENABLED' ? 'DISABLED' : 'ENABLED';
  const valid = scope.capture();
  actionBusy.value = true;
  try {
    const res = await aiProviderApi.updateProvider(provider.providerId, {
      name: provider.name,
      presetCode: provider.presetCode || 'custom',
      protocol: 'OPENAI_COMPAT',
      baseUrl: provider.baseUrl,
      egressProxyUrl: provider.egressProxyUrl || '',
      connectTimeoutMs: Number(provider.connectTimeoutMs || 8000),
      readTimeoutMs: Number(provider.readTimeoutMs || 60000),
      status: nextStatus,
      remark: provider.remark || '',
      extraHeaders: provider.extraHeaders || {},
      endpointPaths: provider.endpointPaths || {},
      compatOptions: provider.compatOptions || {},
    });
    if (!valid()) return;
    revision.value = res.revision;
    syncStatus.value = res.syncStatus;
    notify(nextStatus === 'ENABLED' ? `已启用「${provider.name}」` : `已停用「${provider.name}」`);
    await loadAll({ silent: true });
  } catch (err: unknown) {
    const e = err as { message?: string };
    if (valid()) notify(e?.message || '切换服务商状态失败');
  } finally {
    if (valid()) actionBusy.value = false;
  }
}

function handleDeleteProvider(provider: AiProviderResponseDTO) {
  if (preview) {
    notify('设计预览模式下不删除真实配置');
    return;
  }
  requestConfirm({
    title: `删除「${provider.name}」？`,
    message: '将移除该服务商及其加密密钥池与模型目录；若仍被活跃路由引用，系统将拒绝删除。',
    confirmLabel: '确认删除',
    danger: true,
    onConfirm: async () => {
      if (actionBusy.value) return;
      const valid = scope.capture();
      actionBusy.value = true;
      try {
        const res = await aiProviderApi.deleteProvider(provider.providerId);
        if (!valid()) return;
        revision.value = res.revision;
        pythonRevision.value = res.pythonRevision;
        syncStatus.value = res.syncStatus;
        notify(res.message || `已删除「${provider.name}」`);
        await loadAll({ silent: true, autoSelectFirst: true });
      } catch (err: unknown) {
        const e = err as { message?: string };
        if (valid()) notify(e?.message || '删除服务商失败');
      } finally {
        if (valid()) actionBusy.value = false;
      }
    },
  });
}

function openBatchKeys(provider: AiProviderResponseDTO) {
  keyModalProvider.value = provider;
  editingKey.value = null;
  keyModalInitialMode.value = 'batch';
  keyModalOpen.value = true;
}

function openEditKey(provider: AiProviderResponseDTO, key: AiProviderKeyResponseDTO) {
  keyModalProvider.value = provider;
  editingKey.value = key;
  keyModalInitialMode.value = 'single';
  keyModalOpen.value = true;
}

async function handleCreateKey(providerId: string, payload: CreateAiProviderKeyRequestDTO) {
  if (preview) {
    notify('设计预览模式下不写入真实密钥');
    keyModalOpen.value = false;
    return;
  }
  if (actionBusy.value) return;
  const valid = scope.capture();
  actionBusy.value = true;
  try {
    const res = await aiProviderApi.createProviderKey(providerId, payload);
    if (!valid()) return;
    revision.value = res.revision;
    syncStatus.value = res.syncStatus;
    keyModalOpen.value = false;
    notify(`已添加密钥「${res.key.label}」`);
    await loadAll({ silent: true });
  } catch (err: unknown) {
    const e = err as { message?: string };
    if (valid()) notify(e?.message || '添加 API Key 失败');
  } finally {
    if (valid()) actionBusy.value = false;
  }
}

async function handleBatchCreateKeys(providerId: string, items: CreateAiProviderKeyRequestDTO[]) {
  if (preview) {
    notify(`预览模式：已模拟导入 ${items.length} 把密钥`);
    keyModalOpen.value = false;
    return;
  }
  if (actionBusy.value) return;
  const valid = scope.capture();
  actionBusy.value = true;
  try {
    const res = await aiProviderApi.batchCreateProviderKeys(providerId, { items });
    if (!valid()) return;
    revision.value = res.revision;
    syncStatus.value = res.syncStatus;
    keyModalOpen.value = false;
    notify(
      `批量导入完成：新增 ${res.createdCount} 把${res.skippedCount > 0 ? `，去重跳过 ${res.skippedCount} 把` : ''}`,
    );
    await loadAll({ silent: true });
  } catch (err: unknown) {
    const e = err as { message?: string };
    if (valid()) notify(e?.message || '批量导入 API Key 失败');
  } finally {
    if (valid()) actionBusy.value = false;
  }
}

async function handleUpdateKey(
  providerId: string,
  keyId: string,
  payload: UpdateAiProviderKeyRequestDTO,
) {
  if (preview) {
    notify('设计预览模式下不修改真实密钥');
    keyModalOpen.value = false;
    return;
  }
  if (actionBusy.value) return;
  const valid = scope.capture();
  actionBusy.value = true;
  try {
    const res = await aiProviderApi.updateProviderKey(providerId, keyId, payload);
    if (!valid()) return;
    revision.value = res.revision;
    syncStatus.value = res.syncStatus;
    keyModalOpen.value = false;
    editingKey.value = null;
    notify(payload.apiKey ? '密钥已轮换并清除冷却态' : `密钥「${res.key.label}」已更新`);
    await loadAll({ silent: true });
  } catch (err: unknown) {
    const e = err as { message?: string };
    if (valid()) notify(e?.message || '更新 API Key 失败');
  } finally {
    if (valid()) actionBusy.value = false;
  }
}

async function handleQuickToggleKey(
  provider: AiProviderResponseDTO,
  key: AiProviderKeyResponseDTO,
) {
  if (preview) {
    notify('设计预览模式下不修改真实状态');
    return;
  }
  if (actionBusy.value) return;
  const nextStatus = key.status === 'ACTIVE' ? 'DISABLED' : 'ACTIVE';
  const valid = scope.capture();
  actionBusy.value = true;
  try {
    const res = await aiProviderApi.updateProviderKey(provider.providerId, key.keyId, {
      label: key.label,
      apiKey: '',
      weight: Number(key.weight || 100),
      status: nextStatus,
    });
    if (!valid()) return;
    revision.value = res.revision;
    syncStatus.value = res.syncStatus;
    notify(nextStatus === 'ACTIVE' ? `已启用「${key.label}」` : `已停用「${key.label}」`);
    await loadAll({ silent: true });
  } catch (err: unknown) {
    const e = err as { message?: string };
    if (valid()) notify(e?.message || '切换密钥状态失败');
  } finally {
    if (valid()) actionBusy.value = false;
  }
}

function handleDeleteKey(provider: AiProviderResponseDTO, key: AiProviderKeyResponseDTO) {
  if (preview) {
    notify('设计预览模式下不删除真实密钥');
    return;
  }
  requestConfirm({
    title: `移除密钥「${key.label}」？`,
    message: `将永久删除「${provider.name}」下的加密密钥（${key.keyMask}），移除后不可恢复。`,
    confirmLabel: '确认移除',
    danger: true,
    onConfirm: async () => {
      if (actionBusy.value) return;
      const valid = scope.capture();
      actionBusy.value = true;
      try {
        const res = await aiProviderApi.deleteProviderKey(provider.providerId, key.keyId);
        if (!valid()) return;
        revision.value = res.revision;
        pythonRevision.value = res.pythonRevision;
        syncStatus.value = res.syncStatus;
        notify(res.message || `已移除密钥「${key.label}」`);
        await loadAll({ silent: true });
      } catch (err: unknown) {
        const e = err as { message?: string };
        if (valid()) notify(e?.message || '删除密钥失败');
      } finally {
        if (valid()) actionBusy.value = false;
      }
    },
  });
}

async function handleResetSingleKeyHealth(
  provider: AiProviderResponseDTO,
  key: AiProviderKeyResponseDTO,
) {
  if (preview) {
    notify(`预览模式：已复位「${key.label}」冷却状态`);
    return;
  }
  if (actionBusy.value) return;
  const valid = scope.capture();
  actionBusy.value = true;
  try {
    const res = await aiProviderApi.resetRoutingHealth('ALL', {
      providerId: provider.providerId,
      keyId: key.keyId,
    });
    if (!valid()) return;
    revision.value = res.revision;
    pythonRevision.value = res.pythonRevision;
    syncStatus.value = res.syncStatus;
    notify(`密钥「${key.label}」已解除冷却并恢复调度`);
    await loadAll({ silent: true });
  } catch (err: unknown) {
    const e = err as { message?: string };
    if (valid()) notify(e?.message || '复位密钥失败');
  } finally {
    if (valid()) actionBusy.value = false;
  }
}

async function handleProbeSavedKey(
  provider: AiProviderResponseDTO,
  key: AiProviderKeyResponseDTO,
  modelId: string,
  capability: AiCapability,
) {
  if (probingKeyId.value || actionBusy.value) return;
  if (preview) {
    transientProbeResults.value = {
      ...transientProbeResults.value,
      [key.keyId]: {
        ok: true,
        httpStatus: 200,
        ttftMs: 248,
        totalMs: 312,
        errorCategory: '',
        safeMessage: '连接正常',
      },
    };
    notify(`预览测速正常（248 ms）`);
    return;
  }
  const valid = scope.capture();
  probingKeyId.value = key.keyId;
  try {
    const res = await aiProviderApi.probeProvider({
      capability,
      providerId: provider.providerId,
      keyId: key.keyId,
      protocol: 'OPENAI_COMPAT',
      baseUrl: provider.baseUrl,
      egressProxyUrl: provider.egressProxyUrl || '',
      apiKey: '',
      model: modelId,
      timeoutMs: 12000,
      extraHeaders: provider.extraHeaders || {},
      endpointPaths: provider.endpointPaths || {},
      compatOptions: provider.compatOptions || {},
    });
    if (!valid()) return;
    transientProbeResults.value = { ...transientProbeResults.value, [key.keyId]: res };
    notify(
      res.ok
        ? `「${key.label}」检测正常（${res.ttftMs ?? res.totalMs} ms）`
        : `「${key.label}」检测失败：${res.safeMessage}`,
    );
    await loadAll({ silent: true });
  } catch (err: unknown) {
    const e = err as { message?: string };
    if (valid()) notify(e?.message || '检测失败');
  } finally {
    if (valid()) probingKeyId.value = '';
  }
}

async function handleBenchmarkPool(
  provider: AiProviderResponseDTO,
  modelId: string,
  capability: AiCapability,
) {
  if (benchmarkingProviderId.value || actionBusy.value) return;
  const activeKeys = (provider.keys || []).filter((k) => k.status === 'ACTIVE');
  if (!activeKeys.length) {
    notify('该服务商暂无启用状态的 Key');
    return;
  }
  const valid = scope.capture();
  benchmarkingProviderId.value = provider.providerId;
  try {
    let okCount = 0;
    const queue = [...activeKeys];
    const worker = async () => {
      while (queue.length) {
        const key = queue.shift();
        if (!key) return;
        const res: AiProviderProbeResponseDTO = preview
          ? {
              ok: true,
              httpStatus: 200,
              ttftMs: 220 + Math.round(Math.random() * 200),
              totalMs: 360,
              errorCategory: '',
              safeMessage: '连接正常',
            }
          : await aiProviderApi
              .probeProvider({
                capability,
                providerId: provider.providerId,
                keyId: key.keyId,
                protocol: 'OPENAI_COMPAT',
                baseUrl: provider.baseUrl,
                egressProxyUrl: provider.egressProxyUrl || '',
                apiKey: '',
                model: modelId,
                timeoutMs: 12000,
                extraHeaders: provider.extraHeaders || {},
                endpointPaths: provider.endpointPaths || {},
                compatOptions: provider.compatOptions || {},
              })
              .catch((): AiProviderProbeResponseDTO => ({
                ok: false,
                httpStatus: 0,
                ttftMs: null,
                totalMs: 0,
                errorCategory: 'NETWORK',
                safeMessage: '连接异常',
              }));
        if (!valid()) return;
        if (res.ok) okCount += 1;
        transientProbeResults.value = { ...transientProbeResults.value, [key.keyId]: res };
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, activeKeys.length) }, () => worker()));
    if (!valid()) return;
    notify(`全池测速完成：${okCount}/${activeKeys.length} 把正常`);
    if (!preview) await loadAll({ silent: true });
  } finally {
    if (valid()) benchmarkingProviderId.value = '';
  }
}

// ---------- 一键将任意模型设为对应能力槽位的主力 (P1) 或备用 (P2+) ----------
async function handleQuickBindRoute(event: {
  provider: AiProviderResponseDTO;
  modelId: string;
  capability: AiCapability;
  mode: 'primary' | 'backup';
  dimensions: number | null;
}) {
  if (preview) {
    notify(`预览模式：已将 ${event.modelId} 设为 ${event.capability} 路由`);
    return;
  }
  if (actionBusy.value) return;
  const existingPolicy =
    policies.value.find((p) => p.capability === event.capability) ||
    createDefaultRoutingPolicy(event.capability);

  const otherTargets = (existingPolicy.targets || [])
    .filter(
      (t) => !(t.providerId === event.provider.providerId && t.upstreamModel === event.modelId),
    )
    .sort((a, b) => a.priority - b.priority);

  let nextTargets: UpdateAiRoutingPolicyRequestDTO['targets'];
  if (event.mode === 'primary') {
    // 将所选模型置为 P1 (priority=10)，既有节点顺延为 20, 30... 保留主备降级链！
    nextTargets = [
      {
        targetId: '',
        providerId: event.provider.providerId,
        upstreamModel: event.modelId,
        priority: 10,
        weight: 100,
        dimensions: event.capability === 'EMBEDDING' ? event.dimensions : null,
        enabled: true,
      },
      ...otherTargets.map((t, idx) => ({
        targetId: t.targetId || '',
        providerId: t.providerId,
        upstreamModel: t.upstreamModel,
        priority: Math.min(1000, Math.max(20, (idx + 2) * 10)),
        weight: Math.max(1, Math.min(1000, Number(t.weight || 100))),
        dimensions: event.capability === 'EMBEDDING' ? (t.dimensions ?? null) : null,
        enabled: Boolean(t.enabled),
      })),
    ];
  } else {
    const maxPrio = otherTargets.length
      ? Math.max(...otherTargets.map((t) => Number(t.priority || 10)))
      : 10;
    const nextPrio = Math.min(1000, Math.ceil((maxPrio + 1) / 10) * 10);
    nextTargets = [
      ...otherTargets.map((t) => ({
        targetId: t.targetId || '',
        providerId: t.providerId,
        upstreamModel: t.upstreamModel,
        priority: Math.max(1, Math.min(1000, Number(t.priority || 10))),
        weight: Math.max(1, Math.min(1000, Number(t.weight || 100))),
        dimensions: event.capability === 'EMBEDDING' ? (t.dimensions ?? null) : null,
        enabled: Boolean(t.enabled),
      })),
      {
        targetId: '',
        providerId: event.provider.providerId,
        upstreamModel: event.modelId,
        priority: otherTargets.length ? nextPrio : 10,
        weight: 100,
        dimensions: event.capability === 'EMBEDDING' ? event.dimensions : null,
        enabled: true,
      },
    ];
  }

  const capLabel: Record<AiCapability, string> = {
    CHAT_MAIN: '主对话',
    CHAT_FAST: '快速意图',
    EMBEDDING: '向量检索',
    VISION: '图像识图',
    RERANKER: '精排',
  };

  await handleSavePolicy(
    event.capability,
    {
      strategy: existingPolicy.strategy || 'PRIORITY_FAILOVER',
      maxAttempts: Number(existingPolicy.maxAttempts || 3),
      firstTokenTimeoutMs: Number(existingPolicy.firstTokenTimeoutMs || 15000),
      fallbackToEnv: Boolean(existingPolicy.fallbackToEnv),
      cbFailureThreshold: Number(existingPolicy.cbFailureThreshold || 3),
      cbCooldownSeconds: Number(existingPolicy.cbCooldownSeconds || 20),
      targets: nextTargets,
    },
    event.mode === 'primary'
      ? `已将 ${event.modelId} 设为「${capLabel[event.capability]}」主力并热同步生效`
      : `已将 ${event.modelId} 追加为「${capLabel[event.capability]}」备用节点`,
  );
}

const routingSaveQueues = new Map<
  AiCapability,
  {
    running: boolean;
    queued: UpdateAiRoutingPolicyRequestDTO | null;
    promise: Promise<{ ok: boolean; syncStatus?: string; message?: string }> | null;
  }
>();

async function handleAutoSavePolicy(
  capability: AiCapability,
  payload: UpdateAiRoutingPolicyRequestDTO,
): Promise<{ ok: boolean; syncStatus?: string; message?: string }> {
  if (preview) {
    policies.value = policies.value.map((p) =>
      p.capability === capability
        ? {
            ...p,
            strategy: payload.strategy,
            maxAttempts: payload.maxAttempts,
            firstTokenTimeoutMs: payload.firstTokenTimeoutMs,
            fallbackToEnv: payload.fallbackToEnv,
            cbFailureThreshold: payload.cbFailureThreshold,
            cbCooldownSeconds: payload.cbCooldownSeconds,
            targets: payload.targets.map((t, idx) => ({
              targetId: t.targetId || `preview-${capability}-${idx}`,
              capability,
              providerId: t.providerId,
              providerName:
                providers.value.find((pr) => pr.providerId === t.providerId)?.name || t.providerId,
              providerStatus:
                providers.value.find((pr) => pr.providerId === t.providerId)?.status || 'ENABLED',
              upstreamModel: t.upstreamModel,
              priority: t.priority,
              weight: t.weight,
              dimensions: t.dimensions ?? null,
              enabled: t.enabled,
              activeKeyCount:
                providers.value.find((pr) => pr.providerId === t.providerId)?.activeKeyCount ?? 1,
              healthState: 'HEALTHY',
              ewmaTtftMs: null,
              failoverCount: 0,
            })),
          }
        : p,
    );
    return { ok: true, syncStatus: 'SYNCED', message: '预览模式已实时生效' };
  }

  let state = routingSaveQueues.get(capability);
  if (!state) {
    state = { running: false, queued: null, promise: null };
    routingSaveQueues.set(capability, state);
  }
  // 同一槽位快速连续拖拽/勾选时合并为最新一次快照，并等待队列落库完成
  if (state.running) {
    state.queued = payload;
    return state.promise ? await state.promise : { ok: true, syncStatus: 'SYNCED' };
  }

  const valid = scope.capture();
  state.running = true;
  const runPromise = (async () => {
    let currentPayload: UpdateAiRoutingPolicyRequestDTO | null = payload;
    let lastResult: { ok: boolean; syncStatus?: string; message?: string } = { ok: true };
    try {
      while (currentPayload) {
        const nextPayload = currentPayload;
        state.queued = null;
        const res = await aiProviderApi.updateRoutingPolicy(capability, nextPayload);
        if (!valid()) return { ok: true };
        revision.value = res.revision;
        syncStatus.value = res.syncStatus;
        lastResult = {
          ok: true,
          syncStatus: res.syncStatus,
          message:
            res.syncStatus === 'DEGRADED'
              ? '路由已保存，热同步暂降级（可点击右上角手动同步）'
              : '已自动保存并热同步生效',
        };
        currentPayload = state.queued;
      }
      await loadAll({ silent: true });
      return lastResult;
    } catch (err: unknown) {
      const e = err as { message?: string };
      const msg = e?.message || '自动保存路由策略失败';
      if (valid()) notify(msg);
      return { ok: false, message: msg };
    } finally {
      state.running = false;
      state.promise = null;
    }
  })();
  state.promise = runPromise;
  return await runPromise;
}

async function handleSavePolicy(
  capability: AiCapability,
  payload: UpdateAiRoutingPolicyRequestDTO,
  customSuccessToast?: string,
) {
  if (preview) {
    notify(customSuccessToast || `预览模式：已模拟保存 ${capability} 路由`);
    return;
  }
  if (actionBusy.value) return;
  const valid = scope.capture();
  actionBusy.value = true;
  try {
    const res = await aiProviderApi.updateRoutingPolicy(capability, payload);
    if (!valid()) return;
    revision.value = res.revision;
    syncStatus.value = res.syncStatus;
    notify(
      res.syncStatus === 'DEGRADED'
        ? '路由已保存，热同步暂降级（可点击右上角同步）'
        : customSuccessToast || `路由策略已保存并热同步生效`,
    );
    await loadAll({ silent: true });
  } catch (err: unknown) {
    const e = err as { message?: string };
    if (valid()) notify(e?.message || '保存路由策略失败');
  } finally {
    if (valid()) actionBusy.value = false;
  }
}

async function handleResetHealth(capability: AiCapability) {
  if (preview) {
    notify('设计预览模式下已模拟复位冷却状态');
    return;
  }
  if (actionBusy.value) return;
  const valid = scope.capture();
  actionBusy.value = true;
  try {
    const res = await aiProviderApi.resetRoutingHealth(capability, {
      providerId: '',
      keyId: '',
    });
    if (!valid()) return;
    revision.value = res.revision;
    pythonRevision.value = res.pythonRevision;
    syncStatus.value = res.syncStatus;
    notify(res.message || '冷却与熔断状态已复位');
    await loadAll({ silent: true });
  } catch (err: unknown) {
    const e = err as { message?: string };
    if (valid()) notify(e?.message || '复位冷却与熔断失败');
  } finally {
    if (valid()) actionBusy.value = false;
  }
}

async function handleManualSync() {
  if (preview) {
    notify('设计预览模式下配置已同步');
    return;
  }
  if (syncing.value || actionBusy.value) return;
  const valid = scope.capture();
  syncing.value = true;
  try {
    const res = await aiProviderApi.syncRoutingSnapshot();
    if (!valid()) return;
    revision.value = res.revision;
    pythonRevision.value = res.pythonRevision;
    syncStatus.value = res.syncStatus;
    notify(
      res.syncStatus === 'SYNCED'
        ? `配置已热同步（v${res.pythonRevision}）`
        : res.message || '同步完成（请检查 AI 服务连通性）',
    );
    await loadAll({ silent: true });
  } catch (err: unknown) {
    const e = err as { message?: string };
    if (valid()) notify(e?.message || '同步配置失败');
  } finally {
    if (valid()) syncing.value = false;
  }
}

function handleDiscoverFromRouting(providerId: string) {
  selection.value = { kind: 'saved', providerId };
  selectTab('providers');
  notify('已定位到该服务商，点击「获取模型」即可勾选所需模型');
}
</script>

<template>
  <BackofficeShell role="admin" title="AI 供应商与路由">
    <template #actions>
      <div v-if="isAllowed" class="ai-calm-header-actions">
        <button
          type="button"
          class="ai-calm-sync-pill"
          :class="syncMeta.badgeClass"
          :disabled="syncing || actionBusy"
          :title="`${syncMeta.summary} · 点击手动热同步`"
          @click="handleManualSync"
        >
          <i class="ai-provider-dot"></i>
          <span>{{ syncing ? '同步中…' : syncMeta.label }}</span>
        </button>

        <button
          type="button"
          class="outline-button small"
          :class="{ 'is-active-obs': activeTab === 'observability' }"
          @click="selectTab(activeTab === 'observability' ? 'providers' : 'observability')"
        >
          <Icon name="barChart" :size="14" />
          <span>{{ activeTab === 'observability' ? '返回模型服务' : '运行观测' }}</span>
          <i
            v-if="observabilityAlertCount > 0 && activeTab !== 'observability'"
            class="ai-calm-alert-dot"
          ></i>
        </button>
      </div>
    </template>

    <StatusPanel
      v-if="loading && !providers.length && !pageError"
      state="loading"
      message="正在加载 AI 模型服务配置…"
    />

    <div v-else-if="!isAllowed && !preview" class="ops-card access-denied">
      <Icon name="shield" :size="38" />
      <h2>无权限访问</h2>
      <p>仅平台管理员可管理 AI 模型服务与主备路由</p>
    </div>

    <StatusPanel
      v-else-if="pageError && !providers.length"
      state="error"
      :message="pageError"
      action-label="重新加载"
      @retry="loadAll()"
    />

    <div v-else class="ai-provider-page-stack">
      <!-- 极简顶条：仅保留「模型服务 | 主备路由」双核心视图切换（次要观测入口收在右上角） -->
      <div class="ai-provider-summary-bar" aria-label="AI 模型服务导航">
        <div class="ai-provider-segmented-tabs" role="tablist" aria-label="核心视图切换">
          <button
            type="button"
            role="tab"
            class="ai-provider-seg-tab"
            :class="{ active: activeTab === 'providers' }"
            :aria-selected="activeTab === 'providers'"
            @click="selectTab('providers')"
          >
            <Icon name="server" :size="14" />
            <span>模型服务</span>
            <em v-if="providers.length" class="ai-provider-tab-badge">{{ providers.length }}</em>
          </button>
          <button
            type="button"
            role="tab"
            class="ai-provider-seg-tab"
            :class="{ active: activeTab === 'routing' }"
            :aria-selected="activeTab === 'routing'"
            @click="selectTab('routing')"
          >
            <Icon name="activity" :size="14" />
            <span>主备路由</span>
            <em class="ai-provider-tab-badge">{{ activeRouteSlotCount }}/5</em>
          </button>
        </div>

        <div class="ai-calm-summary-meta">
          <span v-if="poolMetrics.enabledProviders > 0">
            已启用 <strong>{{ poolMetrics.enabledProviders }}</strong> 家服务商 ·
            <strong>{{ poolMetrics.activeKeys }}</strong> 把 Key
          </span>
          <span v-else>当前使用环境变量基线运行 · 点选左侧任一厂商填 Key 即可启用</span>
        </div>
      </div>

      <div v-if="pageError" class="governance-inline-warn" role="alert">
        <Icon name="alert" :size="15" />
        <span>{{ pageError }}</span>
        <button type="button" class="outline-button small" @click="loadAll()">重试</button>
      </div>

      <!-- 视图 1：Cherry Studio / LobeChat 经典「左侧厂商栏 + 右侧沉浸工作区」（几乎零弹窗） -->
      <div v-if="activeTab === 'providers'" class="ai-studio-shell">
        <aside class="ai-studio-rail" aria-label="模型服务商列表">
          <div class="ai-studio-rail-search">
            <Icon name="search" :size="14" />
            <input
              v-model="sidebarSearch"
              type="search"
              placeholder="搜索模型平台…"
              aria-label="搜索模型平台"
            />
          </div>

          <div class="ai-studio-rail-scroll">
            <div v-if="filteredSavedProviders.length" class="ai-studio-rail-group">
              <div class="ai-studio-rail-label">已接入</div>
              <button
                v-for="p in filteredSavedProviders"
                :key="p.providerId"
                type="button"
                class="ai-studio-rail-item"
                :class="{
                  active: selection.kind === 'saved' && selection.providerId === p.providerId,
                }"
                @click="selection = { kind: 'saved', providerId: p.providerId }"
              >
                <AiProviderLogo :preset-code="p.presetCode" :size="26" />
                <span class="ai-studio-rail-name">{{ p.name }}</span>
                <span
                  v-if="p.status === 'ENABLED' && p.activeKeyCount > 0"
                  class="ai-studio-on-badge"
                >
                  ON
                </span>
                <span v-else class="ai-studio-off-dot" title="未启用或无可用 Key"></span>
              </button>
            </div>

            <div v-if="unconfiguredPresets.length" class="ai-studio-rail-group">
              <div class="ai-studio-rail-label">
                {{ filteredSavedProviders.length ? '更多主流厂商' : '选择厂商快速接入' }}
              </div>
              <button
                v-for="preset in unconfiguredPresets"
                :key="preset.presetCode"
                type="button"
                class="ai-studio-rail-item"
                :class="{
                  active: selection.kind === 'preset' && selection.presetCode === preset.presetCode,
                }"
                @click="selection = { kind: 'preset', presetCode: preset.presetCode }"
              >
                <AiProviderLogo :preset-code="preset.presetCode" :size="26" />
                <span class="ai-studio-rail-name">{{
                  formatPresetShortName(preset.presetCode, preset.displayName)
                }}</span>
              </button>
            </div>
          </div>

          <div class="ai-studio-rail-footer">
            <button
              type="button"
              class="ai-studio-add-custom-btn"
              :class="{ active: selection.kind === 'custom' }"
              @click="selection = { kind: 'custom' }"
            >
              <Icon name="plus" :size="14" />
              <span>添加自定义服务商</span>
            </button>
          </div>
        </aside>

        <main class="ai-studio-canvas">
          <AiProviderWorkbenchPane
            :provider="activeSavedProvider"
            :preset="activePreset"
            :is-custom-draft="selection.kind === 'custom'"
            :policies="policies"
            :busy="actionBusy"
            :preview="preview"
            :probing-key-id="probingKeyId"
            :benchmarking="
              Boolean(
                activeSavedProvider && benchmarkingProviderId === activeSavedProvider.providerId,
              )
            "
            :transient-probe-results="transientProbeResults"
            :cooldown-offset-sec="cooldownOffsetSec"
            @create-provider="handleCreateProvider"
            @update-provider="handleUpdateProvider"
            @toggle-provider="handleToggleProviderStatus"
            @delete-provider="handleDeleteProvider"
            @create-key="handleCreateKey"
            @open-batch-keys="openBatchKeys"
            @edit-key="openEditKey"
            @toggle-key="handleQuickToggleKey"
            @delete-key="handleDeleteKey"
            @reset-key-health="handleResetSingleKeyHealth"
            @probe-key="handleProbeSavedKey"
            @benchmark-pool="handleBenchmarkPool"
            @models-changed="loadAll({ silent: true })"
            @quick-bind-route="handleQuickBindRoute"
            @notify="notify"
          />
        </main>
      </div>

      <!-- 视图 2：参考 CC Switch 与 Magpie 的即时故障转移与路由组工作台 -->
      <AiRoutingEditor
        v-else-if="activeTab === 'routing'"
        :policies="policies"
        :providers="providers"
        :presets="presets"
        :busy="actionBusy"
        :preview="preview"
        :auto-save-policy="handleAutoSavePolicy"
        @save-policy="handleSavePolicy"
        @reset-health="handleResetHealth"
        @open-model-drawer="handleDiscoverFromRouting"
        @benchmark-finished="loadAll({ silent: true })"
        @go-providers="selectTab('providers')"
      />

      <!-- 二级按需入口：运行观测与降级日志 -->
      <AiRoutingObservabilityPanel
        v-else
        :providers="providers"
        :preview="preview"
        :busy="actionBusy"
        @health-changed="loadAll({ silent: true })"
        @notify="notify"
      />
    </div>

    <!-- 仅用于批量导入 Key 或密钥轮换的轻量弹窗 -->
    <AiProviderKeyModal
      v-if="keyModalOpen && keyModalProvider"
      :provider="keyModalProvider"
      :editing-key="editingKey"
      :initial-mode="keyModalInitialMode"
      :saving="actionBusy"
      @close="
        keyModalOpen = false;
        keyModalProvider = null;
        editingKey = null;
      "
      @submit-create="handleCreateKey"
      @submit-batch="handleBatchCreateKeys"
      @submit-update="handleUpdateKey"
    />

    <!-- 自定义轻量确认弹窗 -->
    <div
      v-if="confirmDialog"
      v-modal="() => (confirmDialog = null)"
      class="ui-overlay"
      @click.self="confirmDialog = null"
    >
      <div class="merchant-modal ai-confirm-modal" role="alertdialog" aria-modal="true">
        <div class="ai-modal-header">
          <h2>{{ confirmDialog.title }}</h2>
          <button type="button" class="ai-icon-btn" aria-label="关闭" @click="confirmDialog = null">
            <Icon name="x" :size="16" />
          </button>
        </div>
        <div class="ai-modal-body">
          <p class="ai-confirm-message">{{ confirmDialog.message }}</p>
        </div>
        <div class="ai-modal-footer is-end">
          <button type="button" class="outline-button" @click="confirmDialog = null">取消</button>
          <button
            type="button"
            class="teal-button"
            :class="{ 'is-danger-btn': confirmDialog.danger }"
            @click="runConfirmAction"
          >
            {{ confirmDialog.confirmLabel }}
          </button>
        </div>
      </div>
    </div>
  </BackofficeShell>
</template>
