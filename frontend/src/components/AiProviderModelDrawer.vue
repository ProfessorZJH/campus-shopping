<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import AiProviderLogo from './AiProviderLogo.vue';
import {
  aiProviderApi,
  type AiModelCapabilityTag,
  type AiProviderModelCatalogResponseDTO,
  type AiProviderModelResponseDTO,
  type AiProviderModelUpsertRequestDTO,
  type AiProviderPresetResponseDTO,
  type AiProviderProbeResponseDTO,
  type AiProviderResponseDTO,
} from '../services/ai-provider-api';
import {
  MODEL_CAPABILITY_TAGS,
  findPresetByCode,
  formatModelCapabilityTag,
  groupCatalogModels,
  inferModelCapabilitiesFromSlug,
  resolvePrimaryCapabilityForModel,
  validateEmbeddingDimensions,
} from '../services/ai-provider-helpers';
import { dateTime } from '../services/page-utils.js';
import { requestScope } from '../services/request-scope.js';
import { notify } from '../services/store.js';

type FilterTab = 'ALL' | 'ENABLED' | 'CHAT' | 'REASONING' | 'VISION' | 'EMBEDDING' | 'RERANKER';

interface EditableCatalogModel {
  modelId: string;
  displayName: string;
  ownedBy: string;
  capabilities: string[];
  suggestedDimensionsInput: string;
  contextLength: number | null;
  source: 'DISCOVERED' | 'MANUAL';
  manualOverride: boolean;
  enabled: boolean;
}

const props = defineProps<{
  provider: AiProviderResponseDTO;
  presets: readonly AiProviderPresetResponseDTO[];
  preview: boolean;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'catalog-updated', catalog: AiProviderModelCatalogResponseDTO): void;
  (e: 'refresh-providers'): void;
}>();

const scope = requestScope();
const searchQuery = ref('');
const activeFilter = ref<FilterTab>('ALL');
const enabledSectionCollapsed = ref(false);
const collapsedGroups = ref<Record<string, boolean>>({});
const editingTagModelId = ref('');

const discovering = ref(false);
const saving = ref(false);
const dirty = ref(false);
const bannerError = ref('');
const bannerInfo = ref('');
const syncedAt = ref<string | null>(props.provider.modelsSyncedAt || null);

const probingModelId = ref('');
const modelProbeResults = ref<Record<string, AiProviderProbeResponseDTO>>({});

const manualAddOpen = ref(false);
const manualDraft = reactive<{
  modelId: string;
  displayName: string;
  capabilities: AiModelCapabilityTag[];
  dimensionsInput: string;
}>({
  modelId: '',
  displayName: '',
  capabilities: ['CHAT_MAIN'],
  dimensionsInput: '',
});

const models = ref<EditableCatalogModel[]>([]);

function toEditableModel(raw: AiProviderModelResponseDTO): EditableCatalogModel {
  const inferred = inferModelCapabilitiesFromSlug(raw.modelId);
  const rawCaps =
    Array.isArray(raw.capabilities) && raw.capabilities.length
      ? raw.capabilities
      : inferred.capabilities;
  const dims =
    raw.suggestedDimensions != null && raw.suggestedDimensions > 0
      ? String(raw.suggestedDimensions)
      : inferred.suggestedDimensions != null
        ? String(inferred.suggestedDimensions)
        : '';
  return {
    modelId: String(raw.modelId || '').trim(),
    displayName: String(raw.displayName || raw.modelId || '').trim(),
    ownedBy: String(raw.ownedBy || '').trim(),
    capabilities: [
      ...new Set(
        rawCaps.map((c) =>
          String(c || '')
            .trim()
            .toUpperCase(),
        ),
      ),
    ].filter(Boolean),
    suggestedDimensionsInput: dims,
    contextLength:
      raw.contextLength != null && Number(raw.contextLength) > 0
        ? Math.round(Number(raw.contextLength))
        : null,
    source: String(raw.source || 'DISCOVERED').toUpperCase() === 'MANUAL' ? 'MANUAL' : 'DISCOVERED',
    manualOverride: Boolean(raw.manualOverride),
    enabled: raw.enabled !== false,
  };
}

function hydrateFromProvider() {
  bannerError.value = '';
  bannerInfo.value = '';
  dirty.value = false;
  syncedAt.value = props.provider.modelsSyncedAt || null;
  const incoming = Array.isArray(props.provider.models) ? props.provider.models : [];
  models.value = incoming.map(toEditableModel).filter((m) => Boolean(m.modelId));
}

watch(() => props.provider.providerId, hydrateFromProvider, { immediate: true });

function handleClose() {
  if (saving.value || discovering.value) return;
  emit('close');
}

function formatContextWindow(ctx: number | null): string {
  if (!ctx || ctx <= 0) return '';
  if (ctx >= 1000000) return `${Math.round(ctx / 100000) / 10}M`;
  if (ctx >= 1024) return `${Math.round(ctx / 1024)}K`;
  return String(ctx);
}

function matchesFilter(m: EditableCatalogModel, tab: FilterTab): boolean {
  if (tab === 'ALL') return true;
  if (tab === 'ENABLED') return m.enabled;
  const caps = m.capabilities;
  if (tab === 'CHAT') return caps.includes('CHAT_MAIN') || caps.includes('CHAT_FAST');
  if (tab === 'REASONING') return caps.includes('REASONING');
  if (tab === 'VISION') return caps.includes('VISION');
  if (tab === 'EMBEDDING') return caps.includes('EMBEDDING');
  if (tab === 'RERANKER') return caps.includes('RERANKER');
  return true;
}

const filterPills = computed<Array<{ code: FilterTab; label: string; count: number }>>(() => [
  { code: 'ALL', label: '全部', count: models.value.length },
  {
    code: 'ENABLED',
    label: '已启用',
    count: models.value.filter((m) => m.enabled).length,
  },
  {
    code: 'CHAT',
    label: '对话',
    count: models.value.filter((m) => matchesFilter(m, 'CHAT')).length,
  },
  {
    code: 'REASONING',
    label: '推理',
    count: models.value.filter((m) => matchesFilter(m, 'REASONING')).length,
  },
  {
    code: 'VISION',
    label: '视觉',
    count: models.value.filter((m) => matchesFilter(m, 'VISION')).length,
  },
  {
    code: 'EMBEDDING',
    label: '向量',
    count: models.value.filter((m) => matchesFilter(m, 'EMBEDDING')).length,
  },
  {
    code: 'RERANKER',
    label: '精排',
    count: models.value.filter((m) => matchesFilter(m, 'RERANKER')).length,
  },
]);

const searchedModels = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  return models.value.filter((m) => {
    if (!matchesFilter(m, activeFilter.value)) return false;
    if (!q) return true;
    return (
      m.modelId.toLowerCase().includes(q) ||
      m.displayName.toLowerCase().includes(q) ||
      m.ownedBy.toLowerCase().includes(q)
    );
  });
});

const enabledCount = computed(() => models.value.filter((m) => m.enabled).length);
const enabledFilteredModels = computed(() => searchedModels.value.filter((m) => m.enabled));

const catalogGroups = computed(() => {
  const dtoView: AiProviderModelResponseDTO[] = searchedModels.value.map((m) => ({
    modelId: m.modelId,
    displayName: m.displayName,
    ownedBy: m.ownedBy,
    capabilities: m.capabilities,
    suggestedDimensions: m.suggestedDimensionsInput ? Number(m.suggestedDimensionsInput) : null,
    contextLength: m.contextLength,
    source: m.source,
    manualOverride: m.manualOverride,
    enabled: m.enabled,
  }));
  const rawGroups = groupCatalogModels(dtoView);
  const byId = new Map(models.value.map((m) => [m.modelId, m]));
  return rawGroups.map((group) => ({
    ...group,
    editableModels: group.models
      .map((item) => byId.get(item.modelId))
      .filter((item): item is EditableCatalogModel => Boolean(item)),
  }));
});

function toggleGroupCollapse(key: string) {
  collapsedGroups.value = {
    ...collapsedGroups.value,
    [key]: !collapsedGroups.value[key],
  };
}

function toggleGroupEnabled(items: EditableCatalogModel[], enable: boolean) {
  for (const m of items) {
    m.enabled = enable;
  }
  dirty.value = true;
}

function toggleModelEnabled(m: EditableCatalogModel) {
  m.enabled = !m.enabled;
  dirty.value = true;
}

function toggleInlineEditor(modelId: string) {
  editingTagModelId.value = editingTagModelId.value === modelId ? '' : modelId;
}

function toggleCapabilityTag(m: EditableCatalogModel, tag: AiModelCapabilityTag) {
  const set = new Set(m.capabilities);
  if (set.has(tag)) {
    if (set.size <= 1) return;
    set.delete(tag);
  } else {
    set.add(tag);
  }
  m.capabilities = [...set];
  m.manualOverride = true;
  if (set.has('EMBEDDING') && !m.suggestedDimensionsInput) {
    const inferred = inferModelCapabilitiesFromSlug(m.modelId);
    if (inferred.suggestedDimensions) {
      m.suggestedDimensionsInput = String(inferred.suggestedDimensions);
    }
  }
  dirty.value = true;
}

function onDimensionsChange(m: EditableCatalogModel) {
  m.manualOverride = true;
  dirty.value = true;
}

function removeManualModel(modelId: string) {
  models.value = models.value.filter((m) => m.modelId !== modelId);
  if (editingTagModelId.value === modelId) editingTagModelId.value = '';
  dirty.value = true;
}

function onManualModelIdInput() {
  const inferred = inferModelCapabilitiesFromSlug(manualDraft.modelId);
  manualDraft.capabilities = [...inferred.capabilities];
  if (inferred.suggestedDimensions && !manualDraft.dimensionsInput) {
    manualDraft.dimensionsInput = String(inferred.suggestedDimensions);
  }
}

function toggleManualDraftTag(tag: AiModelCapabilityTag) {
  const set = new Set(manualDraft.capabilities);
  if (set.has(tag)) {
    if (set.size <= 1) return;
    set.delete(tag);
  } else {
    set.add(tag);
  }
  manualDraft.capabilities = [...set];
}

function submitManualModel() {
  bannerError.value = '';
  const cleanId = manualDraft.modelId.trim();
  if (!cleanId) {
    bannerError.value = '请输入要手动添加的模型 ID（如 deepseek-chat 或 BAAI/bge-m3）';
    return;
  }
  if (/\s/.test(cleanId) || cleanId.length > 128) {
    bannerError.value = '模型 ID 不能包含空格且长度不超过 128 字符';
    return;
  }
  if (manualDraft.capabilities.includes('EMBEDDING') && manualDraft.dimensionsInput.trim()) {
    const dimCheck = validateEmbeddingDimensions('EMBEDDING', manualDraft.dimensionsInput);
    if (!dimCheck.valid) {
      bannerError.value = dimCheck.error;
      return;
    }
  }

  const existing = models.value.find((m) => m.modelId.toLowerCase() === cleanId.toLowerCase());
  if (existing) {
    existing.enabled = true;
    existing.capabilities = [...manualDraft.capabilities];
    if (manualDraft.dimensionsInput.trim()) {
      existing.suggestedDimensionsInput = manualDraft.dimensionsInput.trim();
    }
    existing.manualOverride = true;
    bannerInfo.value = `模型「${existing.modelId}」已在目录中，已为您启用并更新标签`;
  } else {
    models.value.unshift({
      modelId: cleanId,
      displayName: manualDraft.displayName.trim() || cleanId,
      ownedBy: 'manual',
      capabilities: [...manualDraft.capabilities],
      suggestedDimensionsInput: manualDraft.capabilities.includes('EMBEDDING')
        ? manualDraft.dimensionsInput.trim()
        : '',
      contextLength: null,
      source: 'MANUAL',
      manualOverride: true,
      enabled: true,
    });
    bannerInfo.value = `已手动添加并启用模型「${cleanId}」`;
  }

  manualDraft.modelId = '';
  manualDraft.displayName = '';
  manualDraft.capabilities = ['CHAT_MAIN'];
  manualDraft.dimensionsInput = '';
  manualAddOpen.value = false;
  dirty.value = true;
}

function mergeDiscoveredModels(incoming: readonly AiProviderModelResponseDTO[]) {
  const existingById = new Map(models.value.map((m) => [m.modelId, m]));
  const seen = new Set<string>();
  const merged: EditableCatalogModel[] = [];

  // 保留手动新增模型
  for (const prev of models.value) {
    if (prev.source === 'MANUAL') {
      merged.push(prev);
      seen.add(prev.modelId);
    }
  }

  for (const raw of incoming) {
    const converted = toEditableModel(raw);
    if (!converted.modelId || seen.has(converted.modelId)) continue;
    seen.add(converted.modelId);
    const prev = existingById.get(converted.modelId);
    if (prev) {
      merged.push({
        ...converted,
        enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : prev.enabled,
        capabilities: prev.manualOverride ? prev.capabilities : converted.capabilities,
        suggestedDimensionsInput: prev.manualOverride
          ? prev.suggestedDimensionsInput
          : converted.suggestedDimensionsInput,
        manualOverride: prev.manualOverride || converted.manualOverride,
        source: prev.source,
      });
    } else {
      merged.push(converted);
    }
  }

  models.value = merged;
}

async function handleDiscoverLive() {
  if (discovering.value || saving.value) return;
  bannerError.value = '';
  bannerInfo.value = '';

  const activeKey =
    (props.provider.keys || []).find((k) => k.status === 'ACTIVE') ||
    (props.provider.keys || [])[0] ||
    null;

  if (!props.preview && !activeKey) {
    bannerError.value = '该供应商尚未配置可用 API Key，请先添加密钥或使用下方「手动添加模型」';
    return;
  }

  if (props.preview) {
    const preset = findPresetByCode(props.presets, props.provider.presetCode);
    const presetSlugs = [
      ...(preset?.suggestedChatModels || []),
      ...(preset?.suggestedEmbeddingModels || []),
      ...(preset?.suggestedVisionModels || []),
      ...(preset?.suggestedRerankerModels || []),
    ];
    const simulated: AiProviderModelResponseDTO[] = presetSlugs.map((slug) => {
      const inf = inferModelCapabilitiesFromSlug(slug);
      return {
        modelId: slug,
        displayName: slug,
        ownedBy: props.provider.presetCode,
        capabilities: inf.capabilities,
        suggestedDimensions: inf.suggestedDimensions,
        contextLength: 65536,
        source: 'DISCOVERED',
        manualOverride: false,
        enabled: true,
      };
    });
    mergeDiscoveredModels(simulated);
    syncedAt.value = new Date().toISOString();
    bannerInfo.value = `设计预览模式已拉取并归类 ${models.value.length} 个模型`;
    return;
  }

  discovering.value = true;
  const req = scope.begin();
  try {
    const res = await aiProviderApi.discoverModels(
      {
        providerId: props.provider.providerId,
        keyId: activeKey?.keyId || '',
        protocol: 'OPENAI_COMPAT',
        timeoutMs: 15000,
      },
      { signal: req.signal },
    );
    if (!req.current()) return;
    if (!res.ok) {
      bannerError.value = res.safeMessage || '拉取上游模型列表失败，请检查端点地址与密钥权限';
      return;
    }
    mergeDiscoveredModels(res.models || []);
    if (res.modelsSyncedAt) syncedAt.value = res.modelsSyncedAt;
    bannerInfo.value = res.safeMessage || `已同步 ${res.models?.length || 0} 个上游模型`;
    if (res.persisted) {
      dirty.value = false;
      emit('refresh-providers');
    }
  } catch (err: unknown) {
    if (!req.current()) return;
    const e = err as { message?: string };
    bannerError.value = e?.message || '拉取上游模型列表失败';
  } finally {
    if (req.current()) discovering.value = false;
  }
}

async function handleProbeSingleModel(m: EditableCatalogModel) {
  if (probingModelId.value || saving.value) return;
  const capability = resolvePrimaryCapabilityForModel({
    modelId: m.modelId,
    capabilities: m.capabilities,
  });
  const activeKey =
    (props.provider.keys || []).find((k) => k.status === 'ACTIVE') ||
    (props.provider.keys || [])[0] ||
    null;

  if (!props.preview && !activeKey) {
    bannerError.value = '该供应商暂无可用密钥，无法执行模型在线测速';
    return;
  }

  if (props.preview) {
    const detectedDims =
      capability === 'EMBEDDING' ? Number(m.suggestedDimensionsInput || 1024) : null;
    modelProbeResults.value = {
      ...modelProbeResults.value,
      [m.modelId]: {
        ok: true,
        httpStatus: 200,
        ttftMs: capability === 'EMBEDDING' ? 138 : 265,
        totalMs: capability === 'EMBEDDING' ? 142 : 340,
        errorCategory: '',
        safeMessage: '预览连通正常',
        detectedDimensions: detectedDims,
      },
    };
    if (detectedDims && !m.suggestedDimensionsInput) {
      m.suggestedDimensionsInput = String(detectedDims);
    }
    return;
  }

  probingModelId.value = m.modelId;
  const valid = scope.capture();
  try {
    const dimCheck = validateEmbeddingDimensions('EMBEDDING', m.suggestedDimensionsInput);
    const res = await aiProviderApi.probeProvider({
      capability,
      providerId: props.provider.providerId,
      keyId: activeKey?.keyId || '',
      protocol: 'OPENAI_COMPAT',
      baseUrl: props.provider.baseUrl,
      egressProxyUrl: props.provider.egressProxyUrl || '',
      apiKey: '',
      model: m.modelId,
      dimensions: capability === 'EMBEDDING' && dimCheck.valid ? dimCheck.normalized : null,
      timeoutMs: 12000,
    });
    if (!valid()) return;
    modelProbeResults.value = {
      ...modelProbeResults.value,
      [m.modelId]: res,
    };
    if (res.ok && res.detectedDimensions && !m.suggestedDimensionsInput) {
      m.suggestedDimensionsInput = String(res.detectedDimensions);
      m.manualOverride = true;
      dirty.value = true;
    }
  } catch (err: unknown) {
    const e = err as { message?: string };
    if (valid()) {
      modelProbeResults.value = {
        ...modelProbeResults.value,
        [m.modelId]: {
          ok: false,
          httpStatus: 0,
          ttftMs: null,
          totalMs: null,
          errorCategory: 'NETWORK',
          safeMessage: e?.message || '测速请求异常',
        },
      };
    }
  } finally {
    if (valid()) probingModelId.value = '';
  }
}

async function handleSaveCatalog() {
  if (saving.value || discovering.value) return;
  bannerError.value = '';

  const payloadModels: AiProviderModelUpsertRequestDTO[] = [];
  for (const m of models.value) {
    let dims: number | null = null;
    if (m.capabilities.includes('EMBEDDING') && m.suggestedDimensionsInput.trim()) {
      const check = validateEmbeddingDimensions('EMBEDDING', m.suggestedDimensionsInput);
      if (!check.valid) {
        bannerError.value = `模型「${m.modelId}」：${check.error}`;
        return;
      }
      dims = check.normalized;
    }
    payloadModels.push({
      modelId: m.modelId,
      displayName: m.displayName || m.modelId,
      capabilities: m.capabilities.length ? m.capabilities : ['CHAT_MAIN'],
      suggestedDimensions: dims,
      contextLength: m.contextLength,
      source: m.source,
      manualOverride: m.manualOverride,
      enabled: m.enabled,
    });
  }

  if (props.preview) {
    const nowIso = new Date().toISOString();
    emit('catalog-updated', {
      providerId: props.provider.providerId,
      modelsSyncedAt: syncedAt.value || nowIso,
      enabledModelCount: payloadModels.filter((m) => m.enabled).length,
      totalModelCount: payloadModels.length,
      models: payloadModels.map((m) => ({ ...m, updatedAt: nowIso })),
    });
    notify(`预览模式已更新「${props.provider.name}」模型目录（启用 ${enabledCount.value} 个）`);
    emit('close');
    return;
  }

  saving.value = true;
  const valid = scope.capture();
  try {
    const res = await aiProviderApi.saveProviderModels(props.provider.providerId, {
      models: payloadModels,
    });
    if (!valid()) return;
    dirty.value = false;
    emit('catalog-updated', res);
    notify(`已保存「${props.provider.name}」模型目录（已启用 ${res.enabledModelCount} 个）`);
    emit('close');
  } catch (err: unknown) {
    const e = err as { message?: string };
    if (valid()) bannerError.value = e?.message || '保存模型目录失败';
  } finally {
    if (valid()) saving.value = false;
  }
}
</script>

<template>
  <div v-modal="handleClose" class="ui-overlay is-drawer" @click.self="handleClose">
    <aside
      class="ai-slide-drawer ai-model-catalog-drawer"
      role="dialog"
      aria-modal="true"
      :aria-label="`${provider.name} 模型目录`"
    >
      <!-- 吸顶头部 -->
      <header class="ai-drawer-header">
        <div class="ai-drawer-header-brand">
          <AiProviderLogo :preset-code="provider.presetCode" :size="38" />
          <div class="ai-drawer-header-copy">
            <h2>{{ provider.name }} · 模型目录</h2>
            <p>
              <span>{{
                syncedAt ? `上次同步 ${dateTime(syncedAt)}` : '尚未拉取上游 /models 目录'
              }}</span>
            </p>
          </div>
        </div>

        <div class="ai-drawer-header-actions">
          <button
            type="button"
            class="outline-button small"
            :disabled="discovering || saving"
            @click="handleDiscoverLive"
          >
            <Icon name="refresh" :size="14" />
            {{ discovering ? '拉取中…' : '拉取最新模型' }}
          </button>
          <button
            type="button"
            class="ai-icon-btn"
            aria-label="关闭模型目录抽屉"
            :disabled="saving"
            @click="handleClose"
          >
            <Icon name="x" :size="16" />
          </button>
        </div>
      </header>

      <!-- 搜索 + 手动添加 + 能力过滤栏 -->
      <div class="ai-drawer-toolbar">
        <div class="ai-drawer-search-row">
          <div class="ai-drawer-search-box">
            <Icon name="search" :size="14" />
            <input
              v-model="searchQuery"
              type="search"
              class="admin-input"
              placeholder="搜索模型 ID 或厂商前缀（如 qwen / bge-m3）…"
              aria-label="搜索目录模型"
            />
          </div>
          <button
            type="button"
            class="outline-button small"
            :class="{ 'is-active-toggle': manualAddOpen }"
            @click="manualAddOpen = !manualAddOpen"
          >
            <Icon :name="manualAddOpen ? 'minus' : 'plus'" :size="13" />手动添加模型
          </button>
        </div>

        <!-- 手动添加模型折叠内联表单 -->
        <div v-if="manualAddOpen" class="ai-manual-model-card">
          <div class="ai-provider-form-grid">
            <label class="ai-provider-field">
              <span>模型 ID <em>*</em></span>
              <input
                v-model="manualDraft.modelId"
                type="text"
                class="admin-input ai-provider-mono-input"
                maxlength="128"
                placeholder="如 deepseek-chat / BAAI/bge-m3"
                @input="onManualModelIdInput"
                @keydown.enter.prevent="submitManualModel"
              />
            </label>
            <label class="ai-provider-field">
              <span>显示别名（可选）</span>
              <input
                v-model="manualDraft.displayName"
                type="text"
                class="admin-input"
                maxlength="128"
                placeholder="留空默认同模型 ID"
                @keydown.enter.prevent="submitManualModel"
              />
            </label>
          </div>

          <div class="ai-manual-tag-row">
            <span class="ai-manual-tag-caption">能力归类：</span>
            <div class="ai-cap-tag-editor-pills">
              <button
                v-for="tag in MODEL_CAPABILITY_TAGS"
                :key="tag.code"
                type="button"
                class="ai-model-cap-pill is-interactive"
                :class="[
                  tag.toneClass,
                  { 'is-selected': manualDraft.capabilities.includes(tag.code) },
                ]"
                @click="toggleManualDraftTag(tag.code)"
              >
                {{ tag.label }}
              </button>
            </div>

            <label
              v-if="manualDraft.capabilities.includes('EMBEDDING')"
              class="ai-inline-dim-field"
            >
              <span>默认维度</span>
              <input
                v-model="manualDraft.dimensionsInput"
                type="number"
                min="64"
                max="4096"
                placeholder="如 1024"
                class="admin-input"
              />
            </label>
          </div>

          <div class="ai-manual-actions">
            <button type="button" class="outline-button small" @click="manualAddOpen = false">
              取消
            </button>
            <button type="button" class="teal-button small" @click="submitManualModel">
              <Icon name="plus" :size="13" />加入目录并启用
            </button>
          </div>
        </div>

        <div class="ai-drawer-filter-pills" role="tablist" aria-label="按模型能力筛选">
          <button
            v-for="pill in filterPills"
            :key="pill.code"
            type="button"
            role="tab"
            class="ai-drawer-filter-pill"
            :class="{ active: activeFilter === pill.code }"
            :aria-selected="activeFilter === pill.code"
            @click="activeFilter = pill.code"
          >
            <span>{{ pill.label }}</span>
            <em>{{ pill.count }}</em>
          </button>
        </div>
      </div>

      <!-- 内部滚动模型列表 -->
      <div class="ai-drawer-body">
        <div v-if="bannerError" class="ai-provider-probe-feedback is-error" role="alert">
          <Icon name="alert" :size="15" />
          <span>{{ bannerError }}</span>
        </div>
        <div v-else-if="bannerInfo" class="ai-provider-probe-feedback is-ok" role="status">
          <Icon name="circleCheck" :size="15" />
          <span>{{ bannerInfo }}</span>
        </div>

        <div v-if="!models.length" class="ai-catalog-empty">
          <Icon name="box" :size="26" />
          <strong>尚未同步该供应商的模型目录</strong>
          <p>
            点击右上角「拉取最新模型」即可从上游
            <code>/models</code>
            自动发现并识别对话、推理、视觉、向量与精排能力，也可手动添加私有模型。
          </p>
          <div class="ai-catalog-empty-actions">
            <button
              type="button"
              class="teal-button small"
              :disabled="discovering"
              @click="handleDiscoverLive"
            >
              <Icon name="refresh" :size="14" />{{ discovering ? '正在拉取…' : '立即拉取上游模型' }}
            </button>
            <button type="button" class="outline-button small" @click="manualAddOpen = true">
              <Icon name="plus" :size="14" />手动添加模型
            </button>
          </div>
        </div>

        <div v-else-if="!searchedModels.length" class="ai-catalog-empty is-compact">
          <Icon name="search" :size="20" />
          <span>当前筛选条件下没有匹配的模型</span>
        </div>

        <template v-else>
          <!-- 折叠式「已启用模型」快捷总览区 -->
          <section
            v-if="enabledFilteredModels.length && activeFilter !== 'ENABLED'"
            class="ai-catalog-group is-enabled-highlight"
          >
            <div class="ai-catalog-group-head">
              <button
                type="button"
                class="ai-catalog-group-toggle"
                :aria-expanded="!enabledSectionCollapsed"
                @click="enabledSectionCollapsed = !enabledSectionCollapsed"
              >
                <Icon :name="enabledSectionCollapsed ? 'chevronRight' : 'chevronDown'" :size="14" />
                <strong>已启用模型</strong>
                <span class="ai-catalog-group-count">{{ enabledFilteredModels.length }}</span>
              </button>
              <span class="ai-catalog-group-note">已启用模型将出现在路由编排与探活下拉框首位</span>
            </div>

            <div v-if="!enabledSectionCollapsed" class="ai-catalog-enabled-chips">
              <span
                v-for="em in enabledFilteredModels"
                :key="'en-' + em.modelId"
                class="ai-enabled-quick-chip"
              >
                <code>{{ em.modelId }}</code>
                <button
                  type="button"
                  aria-label="取消启用该模型"
                  title="取消启用"
                  @click="toggleModelEnabled(em)"
                >
                  <Icon name="x" :size="11" />
                </button>
              </span>
            </div>
          </section>

          <!-- 自动按厂商前缀 (>=8个含/) 或能力分桶的模型目录 -->
          <section v-for="group in catalogGroups" :key="group.key" class="ai-catalog-group">
            <div class="ai-catalog-group-head">
              <button
                type="button"
                class="ai-catalog-group-toggle"
                :aria-expanded="!collapsedGroups[group.key]"
                @click="toggleGroupCollapse(group.key)"
              >
                <Icon
                  :name="collapsedGroups[group.key] ? 'chevronRight' : 'chevronDown'"
                  :size="14"
                />
                <strong>{{ group.label }}</strong>
                <span class="ai-catalog-group-count">{{ group.editableModels.length }}</span>
              </button>

              <div class="ai-catalog-group-actions">
                <button
                  type="button"
                  class="ai-link-btn"
                  @click="toggleGroupEnabled(group.editableModels, true)"
                >
                  全选本组
                </button>
                <button
                  type="button"
                  class="ai-link-btn is-muted"
                  @click="toggleGroupEnabled(group.editableModels, false)"
                >
                  清空
                </button>
              </div>
            </div>

            <div v-if="!collapsedGroups[group.key]" class="ai-catalog-model-list">
              <div
                v-for="m in group.editableModels"
                :key="m.modelId"
                class="ai-catalog-model-row"
                :class="{ 'is-enabled': m.enabled }"
              >
                <div class="ai-catalog-model-main">
                  <label class="ai-catalog-checkbox-wrap">
                    <input
                      type="checkbox"
                      :checked="m.enabled"
                      :aria-label="`启用模型 ${m.modelId}`"
                      @change="toggleModelEnabled(m)"
                    />
                    <span class="ai-catalog-custom-check">
                      <Icon v-if="m.enabled" name="check" :size="11" />
                    </span>
                  </label>

                  <div class="ai-catalog-model-info" @click="toggleModelEnabled(m)">
                    <div class="ai-catalog-model-id-line">
                      <code class="ai-catalog-model-id">{{ m.modelId }}</code>
                      <span v-if="m.contextLength" class="ai-catalog-ctx-pill">
                        {{ formatContextWindow(m.contextLength) }}
                      </span>
                      <span v-if="m.source === 'MANUAL'" class="ai-catalog-source-pill">手动</span>
                      <span
                        v-else-if="m.manualOverride"
                        class="ai-catalog-source-pill is-override"
                        title="已手动调优能力标签，重新拉取目录时自动保留"
                      >
                        已调优
                      </span>
                    </div>
                  </div>

                  <div class="ai-catalog-model-right">
                    <!-- 能力标签（点击展开内联标签与维度编辑器） -->
                    <button
                      type="button"
                      class="ai-catalog-tags-trigger"
                      title="点击调整模型能力标签或默认向量维度"
                      @click="toggleInlineEditor(m.modelId)"
                    >
                      <span
                        v-for="cap in m.capabilities"
                        :key="cap"
                        class="ai-model-cap-pill"
                        :class="formatModelCapabilityTag(cap).toneClass"
                      >
                        {{ formatModelCapabilityTag(cap).label }}
                      </span>
                      <span
                        v-if="m.capabilities.includes('EMBEDDING') && m.suggestedDimensionsInput"
                        class="ai-model-dim-pill"
                      >
                        {{ m.suggestedDimensionsInput }}维
                      </span>
                      <Icon name="tag" :size="11" class="ai-tag-edit-hint" />
                    </button>

                    <!-- 内联测速结果徽章 -->
                    <span
                      v-if="modelProbeResults[m.modelId]"
                      class="ai-provider-key-health"
                      :class="modelProbeResults[m.modelId].ok ? 'tone-ok' : 'tone-danger'"
                      :title="modelProbeResults[m.modelId].safeMessage"
                    >
                      <template v-if="modelProbeResults[m.modelId].ok">
                        {{
                          modelProbeResults[m.modelId].ttftMs ??
                          modelProbeResults[m.modelId].totalMs ??
                          0
                        }}ms<template v-if="modelProbeResults[m.modelId].detectedDimensions">
                          · {{ modelProbeResults[m.modelId].detectedDimensions }}维
                        </template>
                      </template>
                      <template v-else>失败</template>
                    </span>

                    <button
                      type="button"
                      class="ai-mini-probe-btn"
                      :disabled="probingModelId === m.modelId"
                      :title="`按「${resolvePrimaryCapabilityForModel(m)}」能力测试该模型`"
                      @click="handleProbeSingleModel(m)"
                    >
                      <Icon name="zap" :size="12" />
                      <span>{{ probingModelId === m.modelId ? '测速…' : '测速' }}</span>
                    </button>

                    <button
                      v-if="m.source === 'MANUAL'"
                      type="button"
                      class="ai-icon-btn is-danger"
                      title="移除手动模型"
                      aria-label="移除手动模型"
                      @click="removeManualModel(m.modelId)"
                    >
                      <Icon name="trash" :size="13" />
                    </button>
                  </div>
                </div>

                <!-- 点击标签展开的内联能力标签 & 默认向量维度调优面板 -->
                <div v-if="editingTagModelId === m.modelId" class="ai-catalog-inline-editor">
                  <div class="ai-cap-tag-editor-pills">
                    <span class="ai-inline-editor-label">能力标签（重新拉取保留）：</span>
                    <button
                      v-for="tag in MODEL_CAPABILITY_TAGS"
                      :key="tag.code"
                      type="button"
                      class="ai-model-cap-pill is-interactive"
                      :class="[tag.toneClass, { 'is-selected': m.capabilities.includes(tag.code) }]"
                      @click="toggleCapabilityTag(m, tag.code)"
                    >
                      {{ tag.label }}
                    </button>
                  </div>

                  <div v-if="m.capabilities.includes('EMBEDDING')" class="ai-inline-dim-editor-row">
                    <label class="ai-inline-dim-field">
                      <span>推荐向量维度 (64~4096)</span>
                      <input
                        v-model="m.suggestedDimensionsInput"
                        type="number"
                        min="64"
                        max="4096"
                        placeholder="留空默认"
                        class="admin-input"
                        @input="onDimensionsChange(m)"
                      />
                    </label>
                  </div>
                </div>
              </div>
            </div>
          </section>
        </template>
      </div>

      <!-- 吸底操作栏 -->
      <footer class="ai-drawer-footer">
        <div class="ai-drawer-footer-summary">
          <strong>已启用 {{ enabledCount }} 个模型</strong>
          <span>· 目录共 {{ models.length }} 个</span>
          <em v-if="dirty" class="ai-dirty-pill">待保存</em>
        </div>

        <div class="ai-modal-footer-right">
          <button type="button" class="outline-button" :disabled="saving" @click="handleClose">
            取消
          </button>
          <button
            type="button"
            class="teal-button"
            :disabled="saving || discovering"
            @click="handleSaveCatalog"
          >
            <Icon name="check" :size="15" />{{ saving ? '保存中…' : '保存模型目录' }}
          </button>
        </div>
      </footer>
    </aside>
  </div>
</template>
