<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from 'vue';
import AiModelCombobox, { type ComboboxModelSelectPayload } from './AiModelCombobox.vue';
import AiProviderLogo from './AiProviderLogo.vue';
import {
  aiProviderApi,
  type AiCapability,
  type AiProviderCompatOptionsDTO,
  type AiProviderModelResponseDTO,
  type AiProviderPresetResponseDTO,
  type AiProviderProbeResponseDTO,
  type AiProviderResponseDTO,
  type AiRerankAdapter,
  type AiTokenParamMode,
  type CreateAiProviderRequestDTO,
  type UpdateAiProviderRequestDTO,
} from '../services/ai-provider-api';
import {
  AI_CAPABILITY_OPTIONS,
  applyPresetToProviderDraft,
  createEmptyProviderDraft,
  findPresetByCode,
  formatKeyMaskDisplay,
  formatPresetShortName,
  getSuggestedModelsForCapability,
  inferModelCapabilitiesFromSlug,
  recordToExtraHeaderRows,
  resolvePrimaryCapabilityForModel,
  validateEndpointPaths,
  validateExtraHeaders,
  validateProviderEndpointUrl,
  type ProviderFormDraft,
} from '../services/ai-provider-helpers';
import { requestScope } from '../services/request-scope.js';

const props = withDefaults(
  defineProps<{
    provider: AiProviderResponseDTO | null;
    initialPresetCode?: string;
    presets: readonly AiProviderPresetResponseDTO[];
    saving: boolean;
    preview: boolean;
  }>(),
  {
    initialPresetCode: 'deepseek',
  },
);

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'submit-create', payload: CreateAiProviderRequestDTO): void;
  (e: 'submit-update', providerId: string, payload: UpdateAiProviderRequestDTO): void;
  (e: 'probe-recorded'): void;
}>();

const scope = requestScope();
const isEdit = computed(() => Boolean(props.provider?.providerId));

const defaultPreset = computed(
  () =>
    findPresetByCode(props.presets, props.initialPresetCode || 'deepseek') ||
    findPresetByCode(props.presets, 'deepseek') ||
    props.presets[0],
);

const draft = reactive<ProviderFormDraft>(createEmptyProviderDraft(defaultPreset.value));
const showInitialKey = ref(false);
const advancedOpen = ref(false);
const advancedBoxRef = ref<HTMLElement | null>(null);

function toggleAdvancedOpen() {
  advancedOpen.value = !advancedOpen.value;
  if (advancedOpen.value) {
    nextTick(() => {
      advancedBoxRef.value?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  }
}
const selectedSavedKeyId = ref('');
const formError = ref('');
const probing = ref(false);
const probeResult = ref<AiProviderProbeResponseDTO | null>(null);
const probeError = ref('');
const probeDimensionsHint = ref<number | null>(null);

const discoveringModels = ref(false);
const draftDiscoveredModels = ref<AiProviderModelResponseDTO[]>([]);
const discoverFeedback = ref('');

function clearSensitiveDraft() {
  draft.initialApiKey = '';
  showInitialKey.value = false;
}

function hasNonDefaultAdvancedConfig(p: AiProviderResponseDTO): boolean {
  const hasHeaders = p.extraHeaders && Object.keys(p.extraHeaders).length > 0;
  const ep = p.endpointPaths;
  const hasPaths = Boolean(ep?.chatPath || ep?.embeddingPath || ep?.rerankPath || ep?.modelsPath);
  const co = p.compatOptions;
  const hasCompat = Boolean(
    (co?.rerankAdapter && co.rerankAdapter !== 'OPENAI_COMPAT' && p.presetCode !== 'qwen') ||
    (co?.tokenParam && co.tokenParam !== 'AUTO') ||
    co?.supportsJsonMode === false ||
    co?.supportsStreamUsage === false,
  );
  return Boolean(p.egressProxyUrl || p.remark || hasHeaders || hasPaths || hasCompat);
}

function syncDraftFromProps() {
  clearSensitiveDraft();
  formError.value = '';
  probeResult.value = null;
  probeError.value = '';
  discoverFeedback.value = '';
  probeDimensionsHint.value = null;

  if (props.provider) {
    const p = props.provider;
    const matchedPreset = findPresetByCode(props.presets, p.presetCode);
    const enabledCatalogModels = (p.models || []).filter((m) => m.enabled !== false);
    const suggested = getSuggestedModelsForCapability(matchedPreset, 'CHAT_MAIN');
    const firstModel = enabledCatalogModels[0]?.modelId || suggested[0] || '';

    draft.name = p.name || '';
    draft.presetCode = p.presetCode || 'custom';
    draft.protocol = 'OPENAI_COMPAT';
    draft.baseUrl = p.baseUrl || '';
    draft.egressProxyUrl = p.egressProxyUrl || '';
    draft.connectTimeoutMs = Number(p.connectTimeoutMs || 8000);
    draft.readTimeoutMs = Number(p.readTimeoutMs || 60000);
    draft.status = p.status === 'DISABLED' ? 'DISABLED' : 'ENABLED';
    draft.remark = p.remark || '';
    draft.initialKeyLabel = '主账号';
    draft.initialKeyWeight = 100;
    draft.probeModel = firstModel;
    draft.probeCapability = enabledCatalogModels[0]
      ? resolvePrimaryCapabilityForModel(enabledCatalogModels[0])
      : resolvePrimaryCapabilityForModel(firstModel);
    draft.extraHeaderRows = recordToExtraHeaderRows(p.extraHeaders);
    draft.endpointPaths = {
      chatPath: p.endpointPaths?.chatPath || '',
      embeddingPath: p.endpointPaths?.embeddingPath || '',
      rerankPath: p.endpointPaths?.rerankPath || '',
      modelsPath: p.endpointPaths?.modelsPath || '',
    };
    draft.compatOptions = {
      rerankAdapter:
        (p.compatOptions?.rerankAdapter as AiRerankAdapter) ||
        (p.presetCode === 'qwen' ? 'DASHSCOPE' : 'OPENAI_COMPAT'),
      tokenParam: (p.compatOptions?.tokenParam as AiTokenParamMode) || 'AUTO',
      supportsJsonMode: p.compatOptions?.supportsJsonMode !== false,
      supportsStreamUsage: p.compatOptions?.supportsStreamUsage !== false,
    };
    draftDiscoveredModels.value = Array.isArray(p.models) ? [...p.models] : [];
    const firstActiveKey =
      (p.keys || []).find((k) => k.status === 'ACTIVE') || (p.keys || [])[0] || null;
    selectedSavedKeyId.value = firstActiveKey?.keyId || '';
    advancedOpen.value = hasNonDefaultAdvancedConfig(p);
  } else {
    const empty = createEmptyProviderDraft(defaultPreset.value);
    Object.assign(draft, empty);
    draft.extraHeaderRows = [];
    draft.endpointPaths = { ...empty.endpointPaths };
    draft.compatOptions = { ...empty.compatOptions };
    if (defaultPreset.value && defaultPreset.value.presetCode !== 'custom') {
      draft.name = defaultPreset.value.displayName;
    }
    draftDiscoveredModels.value = [];
    selectedSavedKeyId.value = '';
    advancedOpen.value = false;
  }
}

watch(() => [props.provider, props.initialPresetCode], syncDraftFromProps, { immediate: true });

onBeforeUnmount(() => {
  clearSensitiveDraft();
});

const currentPreset = computed(() => findPresetByCode(props.presets, draft.presetCode));
const suggestedProbeModels = computed(() =>
  getSuggestedModelsForCapability(currentPreset.value, draft.probeCapability),
);

function selectPreset(preset: AiProviderPresetResponseDTO) {
  const prev = currentPreset.value;
  const updated = applyPresetToProviderDraft({ ...draft }, preset, prev);
  Object.assign(draft, updated);
  draftDiscoveredModels.value = [];
  discoverFeedback.value = '';
  probeResult.value = null;
  probeError.value = '';
  formError.value = '';
}

function onProbeCapabilityChange(cap: AiCapability) {
  draft.probeCapability = cap;
  const models = getSuggestedModelsForCapability(currentPreset.value, cap);
  if (models.length && !models.includes(draft.probeModel)) {
    draft.probeModel = models[0];
  }
  probeResult.value = null;
  probeError.value = '';
}

function onSelectComboboxModel(payload: ComboboxModelSelectPayload) {
  draft.probeModel = payload.modelId;
  draft.probeCapability = payload.probeCapability;
  probeDimensionsHint.value = payload.suggestedDimensions;
  probeResult.value = null;
  probeError.value = '';
}

function addExtraHeaderRow() {
  if (draft.extraHeaderRows.length >= 16) return;
  draft.extraHeaderRows.push({ key: '', value: '' });
}

function removeExtraHeaderRow(idx: number) {
  draft.extraHeaderRows.splice(idx, 1);
}

function fillOpenRouterRecommendedHeaders() {
  const map = new Map<string, string>();
  for (const row of draft.extraHeaderRows) {
    if (row.key.trim()) map.set(row.key.trim(), row.value);
  }
  if (!map.has('HTTP-Referer')) {
    map.set('HTTP-Referer', 'https://campus-shopping.local');
  }
  if (!map.has('X-Title')) {
    map.set('X-Title', 'Campus Shopping AI');
  }
  draft.extraHeaderRows = [...map.entries()].map(([key, value]) => ({ key, value }));
}

function handleClose() {
  if (props.saving) return;
  clearSensitiveDraft();
  emit('close');
}

function buildCompatOptionsPayload(): AiProviderCompatOptionsDTO {
  return {
    rerankAdapter: draft.compatOptions.rerankAdapter || 'OPENAI_COMPAT',
    tokenParam: draft.compatOptions.tokenParam || 'AUTO',
    supportsJsonMode: Boolean(draft.compatOptions.supportsJsonMode),
    supportsStreamUsage: Boolean(draft.compatOptions.supportsStreamUsage),
  };
}

function validateNetworkAndCompatFields(requireName = true) {
  if (requireName && !draft.name.trim()) {
    return {
      ok: false as const,
      error: '请输入供应商名称（如 DeepSeek 主力）',
      baseUrl: '',
      egressProxyUrl: '',
      connectTimeoutMs: 8000,
      readTimeoutMs: 60000,
      extraHeaders: {} as Record<string, string>,
      endpointPaths: { chatPath: '', embeddingPath: '', rerankPath: '', modelsPath: '' },
      compatOptions: buildCompatOptionsPayload(),
    };
  }
  const baseCheck = validateProviderEndpointUrl(draft.baseUrl, {
    allowEmpty: false,
    fieldLabel: 'Base URL',
  });
  if (!baseCheck.valid) {
    return {
      ok: false as const,
      error: baseCheck.error,
      baseUrl: '',
      egressProxyUrl: '',
      connectTimeoutMs: 8000,
      readTimeoutMs: 60000,
      extraHeaders: {} as Record<string, string>,
      endpointPaths: { chatPath: '', embeddingPath: '', rerankPath: '', modelsPath: '' },
      compatOptions: buildCompatOptionsPayload(),
    };
  }
  const proxyCheck = validateProviderEndpointUrl(draft.egressProxyUrl, {
    allowEmpty: true,
    fieldLabel: '出站代理 URL',
  });
  if (!proxyCheck.valid) {
    return {
      ok: false as const,
      error: proxyCheck.error,
      baseUrl: '',
      egressProxyUrl: '',
      connectTimeoutMs: 8000,
      readTimeoutMs: 60000,
      extraHeaders: {} as Record<string, string>,
      endpointPaths: { chatPath: '', embeddingPath: '', rerankPath: '', modelsPath: '' },
      compatOptions: buildCompatOptionsPayload(),
    };
  }
  const headerCheck = validateExtraHeaders(draft.extraHeaderRows);
  if (!headerCheck.valid) {
    advancedOpen.value = true;
    return {
      ok: false as const,
      error: headerCheck.error,
      baseUrl: '',
      egressProxyUrl: '',
      connectTimeoutMs: 8000,
      readTimeoutMs: 60000,
      extraHeaders: {} as Record<string, string>,
      endpointPaths: { chatPath: '', embeddingPath: '', rerankPath: '', modelsPath: '' },
      compatOptions: buildCompatOptionsPayload(),
    };
  }
  const pathCheck = validateEndpointPaths(draft.endpointPaths);
  if (!pathCheck.valid) {
    advancedOpen.value = true;
    return {
      ok: false as const,
      error: pathCheck.error,
      baseUrl: '',
      egressProxyUrl: '',
      connectTimeoutMs: 8000,
      readTimeoutMs: 60000,
      extraHeaders: {} as Record<string, string>,
      endpointPaths: { chatPath: '', embeddingPath: '', rerankPath: '', modelsPath: '' },
      compatOptions: buildCompatOptionsPayload(),
    };
  }
  return {
    ok: true as const,
    error: '',
    baseUrl: baseCheck.normalized,
    egressProxyUrl: proxyCheck.normalized,
    connectTimeoutMs: Math.max(
      500,
      Math.min(60000, Math.round(Number(draft.connectTimeoutMs || 8000))),
    ),
    readTimeoutMs: Math.max(
      1000,
      Math.min(300000, Math.round(Number(draft.readTimeoutMs || 60000))),
    ),
    extraHeaders: headerCheck.headers,
    endpointPaths: pathCheck.normalized,
    compatOptions: buildCompatOptionsPayload(),
  };
}

async function runDraftDiscoverModels() {
  if (discoveringModels.value || props.saving) return;
  formError.value = '';
  probeError.value = '';
  discoverFeedback.value = '';

  const checked = validateNetworkAndCompatFields(false);
  if (!checked.ok) {
    probeError.value = checked.error;
    return;
  }

  const draftSecret = draft.initialApiKey.trim();
  const useSavedKey = isEdit.value && !draftSecret && Boolean(selectedSavedKeyId.value);
  if (!props.preview && !useSavedKey && !draftSecret) {
    probeError.value = isEdit.value
      ? '该供应商暂无已存密钥，请保存后在密钥池中添加再拉取模型'
      : '请先输入初始 API Key 再拉取上游模型目录';
    return;
  }

  if (props.preview) {
    const preset = currentPreset.value;
    const slugs = [
      ...(preset?.suggestedChatModels || []),
      ...(preset?.suggestedEmbeddingModels || []),
      ...(preset?.suggestedVisionModels || []),
      ...(preset?.suggestedRerankerModels || []),
    ];
    const items: AiProviderModelResponseDTO[] = (slugs.length ? slugs : ['gpt-4o-mini']).map(
      (slug) => {
        const inf = inferModelCapabilitiesFromSlug(slug);
        return {
          modelId: slug,
          displayName: slug,
          ownedBy: draft.presetCode,
          capabilities: inf.capabilities,
          suggestedDimensions: inf.suggestedDimensions,
          contextLength: 65536,
          enabled: true,
        };
      },
    );
    draftDiscoveredModels.value = items;
    if (!draft.probeModel && items[0]) {
      draft.probeModel = items[0].modelId;
      draft.probeCapability = resolvePrimaryCapabilityForModel(items[0]);
    }
    discoverFeedback.value = `预览模式已发现 ${items.length} 个模型`;
    return;
  }

  discoveringModels.value = true;
  const req = scope.begin();
  try {
    const res = await aiProviderApi.discoverModels(
      {
        providerId: useSavedKey && props.provider ? props.provider.providerId : '',
        keyId: useSavedKey ? selectedSavedKeyId.value : '',
        protocol: 'OPENAI_COMPAT',
        baseUrl: checked.baseUrl,
        egressProxyUrl: checked.egressProxyUrl,
        apiKey: useSavedKey ? '' : draftSecret,
        extraHeaders: checked.extraHeaders,
        endpointPaths: checked.endpointPaths,
        timeoutMs: 12000,
      },
      { signal: req.signal },
    );
    if (!req.current()) return;
    if (!res.ok) {
      probeError.value = res.safeMessage || '拉取模型目录失败，请检查 Base URL 与密钥权限';
      return;
    }
    draftDiscoveredModels.value = (res.models || []).map((m) => ({
      ...m,
      enabled: m.enabled !== false,
    }));
    if (draftDiscoveredModels.value.length && !draft.probeModel.trim()) {
      const first = draftDiscoveredModels.value[0];
      draft.probeModel = first.modelId;
      draft.probeCapability = resolvePrimaryCapabilityForModel(first);
    }
    discoverFeedback.value =
      res.safeMessage || `已发现 ${draftDiscoveredModels.value.length} 个可用模型`;
    if (res.persisted) emit('probe-recorded');
  } catch (err: unknown) {
    if (!req.current()) return;
    const e = err as { message?: string };
    probeError.value = e?.message || '拉取模型列表失败，请检查网络或代理设置';
  } finally {
    if (req.current()) discoveringModels.value = false;
  }
}

async function runDraftProbe() {
  if (probing.value || props.saving) return;
  formError.value = '';
  probeError.value = '';
  probeResult.value = null;

  const checked = validateNetworkAndCompatFields(false);
  if (!checked.ok) {
    probeError.value = checked.error;
    return;
  }

  const model = draft.probeModel.trim();
  if (!model) {
    probeError.value = '请填写或点选用于测速的模型名称';
    return;
  }

  const draftSecret = draft.initialApiKey.trim();
  const useSavedKey = isEdit.value && !draftSecret && Boolean(selectedSavedKeyId.value);
  if (!props.preview && !useSavedKey && !draftSecret) {
    probeError.value = isEdit.value
      ? '该供应商暂无已存密钥，请保存后在密钥池中添加再测速'
      : '请先输入 API Key 再执行连通性测速';
    return;
  }

  if (props.preview) {
    probeResult.value = {
      ok: true,
      httpStatus: 200,
      ttftMs: draft.probeCapability === 'EMBEDDING' ? 142 : 286,
      totalMs: draft.probeCapability === 'EMBEDDING' ? 148 : 368,
      errorCategory: '',
      safeMessage: '连接正常',
      detectedDimensions:
        draft.probeCapability === 'EMBEDDING' ? (probeDimensionsHint.value ?? 1024) : null,
    };
    return;
  }

  probing.value = true;
  const req = scope.begin();
  try {
    const res = await aiProviderApi.probeProvider(
      {
        capability: draft.probeCapability,
        providerId: useSavedKey && props.provider ? props.provider.providerId : '',
        keyId: useSavedKey ? selectedSavedKeyId.value : '',
        protocol: 'OPENAI_COMPAT',
        baseUrl: checked.baseUrl,
        egressProxyUrl: checked.egressProxyUrl,
        apiKey: useSavedKey ? '' : draftSecret,
        model,
        dimensions: draft.probeCapability === 'EMBEDDING' ? probeDimensionsHint.value : null,
        extraHeaders: checked.extraHeaders,
        endpointPaths: checked.endpointPaths,
        compatOptions: checked.compatOptions,
        timeoutMs: 12000,
      },
      { signal: req.signal },
    );
    if (!req.current()) return;
    probeResult.value = res;
    if (useSavedKey) emit('probe-recorded');
  } catch (err: unknown) {
    if (!req.current()) return;
    const e = err as { message?: string };
    probeError.value = e?.message || '探活请求失败，请检查地址与密钥';
  } finally {
    if (req.current()) probing.value = false;
  }
}

function handleSubmit() {
  if (props.saving) return;
  formError.value = '';
  const checked = validateNetworkAndCompatFields(true);
  if (!checked.ok) {
    formError.value = checked.error;
    return;
  }

  if (isEdit.value && props.provider) {
    const payload: UpdateAiProviderRequestDTO = {
      name: draft.name.trim(),
      presetCode: draft.presetCode || 'custom',
      protocol: 'OPENAI_COMPAT',
      baseUrl: checked.baseUrl,
      egressProxyUrl: checked.egressProxyUrl,
      connectTimeoutMs: checked.connectTimeoutMs,
      readTimeoutMs: checked.readTimeoutMs,
      status: draft.status,
      remark: draft.remark.trim(),
      extraHeaders: checked.extraHeaders,
      endpointPaths: checked.endpointPaths,
      compatOptions: checked.compatOptions,
    };
    clearSensitiveDraft();
    emit('submit-update', props.provider.providerId, payload);
    return;
  }

  const payload: CreateAiProviderRequestDTO = {
    name: draft.name.trim(),
    presetCode: draft.presetCode || 'custom',
    protocol: 'OPENAI_COMPAT',
    baseUrl: checked.baseUrl,
    egressProxyUrl: checked.egressProxyUrl,
    connectTimeoutMs: checked.connectTimeoutMs,
    readTimeoutMs: checked.readTimeoutMs,
    status: draft.status,
    remark: draft.remark.trim(),
    initialKeyLabel: draft.initialKeyLabel.trim() || '主账号',
    initialApiKey: draft.initialApiKey.trim(),
    initialKeyWeight: Math.max(
      1,
      Math.min(1000, Math.round(Number(draft.initialKeyWeight || 100))),
    ),
    extraHeaders: checked.extraHeaders,
    endpointPaths: checked.endpointPaths,
    compatOptions: checked.compatOptions,
  };
  clearSensitiveDraft();
  emit('submit-create', payload);
}
</script>

<template>
  <div v-modal="handleClose" class="ui-overlay" @click.self="handleClose">
    <form
      class="merchant-modal ai-provider-modal"
      role="dialog"
      aria-modal="true"
      :aria-label="isEdit ? '编辑 AI 供应商' : '新增 AI 供应商'"
      novalidate
      @submit.prevent="handleSubmit"
    >
      <!-- 固定顶部 -->
      <div class="ai-modal-header">
        <div class="ai-modal-header-brand">
          <AiProviderLogo :preset-code="draft.presetCode" :size="34" />
          <div>
            <h2>{{ isEdit ? '编辑 AI 供应商' : '接入 AI 供应商' }}</h2>
            <p class="ai-provider-modal-sub">兼容 OpenAI 接口协议，密钥加密存储后永不回显明文</p>
          </div>
        </div>
        <button
          type="button"
          class="ai-icon-btn"
          aria-label="关闭弹窗"
          :disabled="saving"
          @click="handleClose"
        >
          <Icon name="x" :size="16" />
        </button>
      </div>

      <!-- 可滚动主体（确保任何屏幕高度都不截断底部操作栏） -->
      <div class="ai-modal-body">
        <!-- 1. CC Switch 风格 4 列矢量品牌预设网格 -->
        <div class="ai-preset-section">
          <div class="ai-preset-section-head">
            <span class="ai-provider-field-label">选择厂商预设</span>
            <span v-if="discoverFeedback" class="ai-discover-inline-ok">
              <Icon name="circleCheck" :size="13" />{{ discoverFeedback }}
            </span>
          </div>
          <div class="ai-preset-grid" role="group" aria-label="厂商预设模板">
            <button
              v-for="preset in presets"
              :key="preset.presetCode"
              type="button"
              class="ai-preset-tile"
              :class="{ active: draft.presetCode === preset.presetCode }"
              :aria-pressed="draft.presetCode === preset.presetCode"
              :title="preset.displayName"
              @click="selectPreset(preset)"
            >
              <AiProviderLogo :preset-code="preset.presetCode" :size="24" />
              <span class="ai-preset-tile-name">{{
                formatPresetShortName(preset.presetCode, preset.displayName)
              }}</span>
              <Icon
                v-if="draft.presetCode === preset.presetCode"
                name="check"
                :size="13"
                class="ai-preset-tile-check"
              />
            </button>
          </div>
          <div v-if="currentPreset" class="ai-preset-selected-hint">
            <strong>{{ currentPreset.displayName }}</strong>
            <span v-if="currentPreset.description">· {{ currentPreset.description }}</span>
          </div>
        </div>

        <!-- 2. 首屏核心项：名称 + 地址 + 初始密钥 + 在线拉取模型 -->
        <div class="ai-provider-form-grid">
          <label class="ai-provider-field">
            <span>供应商名称 <em>*</em></span>
            <input
              v-model="draft.name"
              type="text"
              class="admin-input"
              maxlength="80"
              placeholder="如 DeepSeek 主力"
              required
            />
          </label>

          <label class="ai-provider-field">
            <span>API Base URL <em>*</em></span>
            <input
              v-model="draft.baseUrl"
              type="url"
              class="admin-input ai-provider-mono-input"
              maxlength="512"
              placeholder="https://api.deepseek.com/v1"
              required
            />
          </label>

          <template v-if="!isEdit">
            <div class="ai-provider-field is-full">
              <div class="ai-field-head-row">
                <label for="ai-provider-initial-secret">初始 API Key</label>
                <span class="ai-field-inline-hint"
                  >填写后可直接点击下方「拉取模型」与「测试连通性」</span
                >
              </div>
              <div class="ai-secret-input-wrap">
                <input
                  v-if="!showInitialKey"
                  id="ai-provider-initial-secret"
                  v-model="draft.initialApiKey"
                  type="password"
                  class="admin-input ai-provider-mono-input"
                  autocomplete="new-password"
                  spellcheck="false"
                  placeholder="sk-..."
                />
                <input
                  v-else
                  id="ai-provider-initial-secret"
                  v-model="draft.initialApiKey"
                  type="text"
                  class="admin-input ai-provider-mono-input"
                  autocomplete="off"
                  spellcheck="false"
                  placeholder="sk-..."
                />
                <button
                  type="button"
                  class="ai-secret-eye-btn"
                  :aria-label="showInitialKey ? '隐藏 API Key' : '临时显示未保存的 API Key'"
                  @click="showInitialKey = !showInitialKey"
                >
                  <Icon :name="showInitialKey ? 'eyeOff' : 'eye'" :size="15" />
                </button>
              </div>
            </div>

            <label class="ai-provider-field">
              <span>密钥标签</span>
              <input
                v-model="draft.initialKeyLabel"
                type="text"
                class="admin-input"
                maxlength="64"
                placeholder="主账号"
              />
            </label>

            <div class="ai-provider-field">
              <div class="ai-field-head-row">
                <span>测试模型（用于试连）</span>
                <button
                  type="button"
                  class="ai-link-btn"
                  :disabled="discoveringModels || saving"
                  @click="runDraftDiscoverModels"
                >
                  <Icon name="refresh" :size="12" />{{ discoveringModels ? '拉取中…' : '拉取模型' }}
                </button>
              </div>
              <AiModelCombobox
                v-model="draft.probeModel"
                :capability="draft.probeCapability"
                :provider="provider"
                :draft-models="draftDiscoveredModels"
                :preset="currentPreset"
                :discovering="discoveringModels"
                placeholder="如 deepseek-chat"
                aria-label="测试模型"
                @select-model="onSelectComboboxModel"
                @discover-click="runDraftDiscoverModels"
              />
            </div>
          </template>

          <template v-else>
            <label v-if="provider?.keys?.length" class="ai-provider-field">
              <span>试连与拉取所用密钥</span>
              <select v-model="selectedSavedKeyId" class="admin-input">
                <option v-for="k in provider.keys" :key="k.keyId" :value="k.keyId">
                  {{ k.label }} ({{ formatKeyMaskDisplay(k.keyMask, k.hasKey) }})
                </option>
              </select>
            </label>

            <div class="ai-provider-field" :class="{ 'is-full': !provider?.keys?.length }">
              <div class="ai-field-head-row">
                <span>测试模型</span>
                <button
                  type="button"
                  class="ai-link-btn"
                  :disabled="discoveringModels || saving"
                  @click="runDraftDiscoverModels"
                >
                  <Icon name="refresh" :size="12" />{{ discoveringModels ? '拉取中…' : '拉取模型' }}
                </button>
              </div>
              <AiModelCombobox
                v-model="draft.probeModel"
                :capability="draft.probeCapability"
                :provider="provider"
                :draft-models="draftDiscoveredModels"
                :preset="currentPreset"
                :discovering="discoveringModels"
                placeholder="如 deepseek-chat"
                aria-label="测试模型"
                @select-model="onSelectComboboxModel"
                @discover-click="runDraftDiscoverModels"
              />
            </div>
          </template>
        </div>

        <div
          v-if="!draftDiscoveredModels.length && suggestedProbeModels.length"
          class="ai-provider-model-suggestions"
        >
          <span>推荐模型：</span>
          <button
            v-for="m in suggestedProbeModels"
            :key="m"
            type="button"
            class="ai-provider-model-chip"
            :class="{ active: draft.probeModel === m }"
            @click="
              draft.probeModel = m;
              draft.probeCapability = resolvePrimaryCapabilityForModel(m);
            "
          >
            {{ m }}
          </button>
        </div>

        <!-- 实时连通性测试结果条 -->
        <div v-if="probeError" class="ai-provider-probe-feedback is-error" role="alert">
          <Icon name="alert" :size="15" />
          <span>{{ probeError }}</span>
        </div>
        <div
          v-else-if="probeResult"
          class="ai-provider-probe-feedback"
          :class="probeResult.ok ? 'is-ok' : 'is-error'"
          role="status"
        >
          <Icon :name="probeResult.ok ? 'circleCheck' : 'alert'" :size="16" />
          <div class="ai-provider-probe-metrics">
            <strong>{{ probeResult.ok ? '连通正常' : '连通失败' }}</strong>
            <span v-if="probeResult.httpStatus" class="mono-chip">
              HTTP {{ probeResult.httpStatus }}
            </span>
            <span v-if="probeResult.ttftMs != null" class="ai-provider-latency-pill">
              首字 {{ probeResult.ttftMs }} ms
            </span>
            <span v-if="probeResult.detectedDimensions" class="ai-model-dim-pill">
              实测 {{ probeResult.detectedDimensions }} 维
            </span>
            <span class="ai-provider-probe-msg">{{ probeResult.safeMessage }}</span>
          </div>
        </div>

        <!-- 3. 折叠高级网络、请求头、自定义端点路径与兼容参数 -->
        <div ref="advancedBoxRef" class="ai-advanced-box">
          <button
            type="button"
            class="ai-advanced-trigger"
            :aria-expanded="advancedOpen"
            @click="toggleAdvancedOpen"
          >
            <span>高级网络与调度参数</span>
            <small>代理 / 超时 / 请求头 / 端点路径 / 兼容协议</small>
            <Icon :name="advancedOpen ? 'chevronUp' : 'chevronDown'" :size="14" />
          </button>

          <div v-if="advancedOpen" class="ai-advanced-body">
            <div class="ai-provider-form-grid">
              <label class="ai-provider-field is-full">
                <span>出站代理地址（可选）</span>
                <input
                  v-model="draft.egressProxyUrl"
                  type="url"
                  class="admin-input ai-provider-mono-input"
                  maxlength="512"
                  placeholder="留空直连；支持受控代理地址"
                />
              </label>

              <label class="ai-provider-field">
                <span>探测能力类型</span>
                <select
                  :value="draft.probeCapability"
                  class="admin-input"
                  @change="
                    onProbeCapabilityChange(
                      ($event.target as HTMLSelectElement).value as AiCapability,
                    )
                  "
                >
                  <option v-for="cap in AI_CAPABILITY_OPTIONS" :key="cap.code" :value="cap.code">
                    {{ cap.shortLabel }}
                  </option>
                </select>
              </label>

              <label class="ai-provider-field">
                <span>启用状态</span>
                <select v-model="draft.status" class="admin-input">
                  <option value="ENABLED">启用</option>
                  <option value="DISABLED">停用</option>
                </select>
              </label>

              <label class="ai-provider-field">
                <span>连接超时 (ms)</span>
                <input
                  v-model.number="draft.connectTimeoutMs"
                  type="number"
                  min="500"
                  max="60000"
                  step="500"
                  class="admin-input"
                />
              </label>

              <label class="ai-provider-field">
                <span>读取超时 (ms)</span>
                <input
                  v-model.number="draft.readTimeoutMs"
                  type="number"
                  min="1000"
                  max="300000"
                  step="1000"
                  class="admin-input"
                />
              </label>

              <label v-if="!isEdit" class="ai-provider-field">
                <span>初始密钥权重</span>
                <input
                  v-model.number="draft.initialKeyWeight"
                  type="number"
                  min="1"
                  max="1000"
                  class="admin-input"
                />
              </label>

              <label class="ai-provider-field" :class="{ 'is-full': isEdit }">
                <span>备注</span>
                <input
                  v-model="draft.remark"
                  type="text"
                  class="admin-input"
                  maxlength="255"
                  placeholder="如账号归属或用途说明"
                />
              </label>
            </div>

            <!-- 自定义 HTTP 请求头 KV 编辑器 -->
            <div class="ai-adv-subpanel">
              <div class="ai-adv-subpanel-head">
                <div>
                  <strong>自定义 HTTP 请求头</strong>
                  <span>（最多 16 项，禁止覆盖 Authorization / Host / Cookie）</span>
                </div>
                <div class="ai-adv-subpanel-actions">
                  <button
                    type="button"
                    class="ai-link-btn"
                    @click="fillOpenRouterRecommendedHeaders"
                  >
                    OpenRouter 推荐头
                  </button>
                  <button
                    type="button"
                    class="outline-button small"
                    :disabled="draft.extraHeaderRows.length >= 16"
                    @click="addExtraHeaderRow"
                  >
                    <Icon name="plus" :size="12" />添加头
                  </button>
                </div>
              </div>

              <div v-if="draft.extraHeaderRows.length" class="ai-kv-list">
                <div v-for="(row, idx) in draft.extraHeaderRows" :key="idx" class="ai-kv-row">
                  <input
                    v-model="row.key"
                    type="text"
                    class="admin-input ai-provider-mono-input"
                    maxlength="64"
                    placeholder="Header 名称（如 HTTP-Referer）"
                    aria-label="自定义请求头名称"
                  />
                  <input
                    v-model="row.value"
                    type="text"
                    class="admin-input ai-provider-mono-input"
                    maxlength="256"
                    placeholder="Header 取值"
                    aria-label="自定义请求头取值"
                  />
                  <button
                    type="button"
                    class="ai-icon-btn is-danger"
                    title="移除该请求头"
                    aria-label="移除该请求头"
                    @click="removeExtraHeaderRow(idx)"
                  >
                    <Icon name="trash" :size="13" />
                  </button>
                </div>
              </div>
            </div>

            <!-- 端点相对路径覆写 -->
            <div class="ai-adv-subpanel">
              <div class="ai-adv-subpanel-head">
                <div>
                  <strong>端点路径覆写（可选）</strong>
                  <span>（留空采用标准路径，非空须以 / 开头）</span>
                </div>
              </div>

              <div class="ai-provider-form-grid">
                <label class="ai-provider-field">
                  <span>对话路径 (chatPath)</span>
                  <input
                    v-model="draft.endpointPaths.chatPath"
                    type="text"
                    class="admin-input ai-provider-mono-input"
                    maxlength="160"
                    placeholder="/chat/completions"
                  />
                </label>
                <label class="ai-provider-field">
                  <span>向量路径 (embeddingPath)</span>
                  <input
                    v-model="draft.endpointPaths.embeddingPath"
                    type="text"
                    class="admin-input ai-provider-mono-input"
                    maxlength="160"
                    placeholder="/embeddings"
                  />
                </label>
                <label class="ai-provider-field">
                  <span>精排路径 (rerankPath)</span>
                  <input
                    v-model="draft.endpointPaths.rerankPath"
                    type="text"
                    class="admin-input ai-provider-mono-input"
                    maxlength="160"
                    placeholder="/rerank"
                  />
                </label>
                <label class="ai-provider-field">
                  <span>模型列表路径 (modelsPath)</span>
                  <input
                    v-model="draft.endpointPaths.modelsPath"
                    type="text"
                    class="admin-input ai-provider-mono-input"
                    maxlength="160"
                    placeholder="/models"
                  />
                </label>
              </div>
            </div>

            <!-- 协议兼容选项 -->
            <div class="ai-adv-subpanel">
              <div class="ai-adv-subpanel-head">
                <div>
                  <strong>协议兼容策略</strong>
                  <span>（适配百炼精排、推理模型 Token 参数与流式用量）</span>
                </div>
              </div>

              <div class="ai-provider-form-grid">
                <label class="ai-provider-field">
                  <span>精排适配器</span>
                  <select v-model="draft.compatOptions.rerankAdapter" class="admin-input">
                    <option value="OPENAI_COMPAT">标准 OpenAI /rerank</option>
                    <option value="DASHSCOPE">阿里云百炼 DashScope</option>
                  </select>
                </label>

                <label class="ai-provider-field">
                  <span>最大输出 Token 参数名</span>
                  <select v-model="draft.compatOptions.tokenParam" class="admin-input">
                    <option value="AUTO">自动识别</option>
                    <option value="MAX_COMPLETION_TOKENS">max_completion_tokens</option>
                    <option value="MAX_TOKENS">max_tokens</option>
                  </select>
                </label>

                <label class="ai-compat-check-card">
                  <input v-model="draft.compatOptions.supportsJsonMode" type="checkbox" />
                  <div>
                    <strong>支持 JSON 结构化模式</strong>
                    <span>允许发送 response_format: json_object</span>
                  </div>
                </label>

                <label class="ai-compat-check-card">
                  <input v-model="draft.compatOptions.supportsStreamUsage" type="checkbox" />
                  <div>
                    <strong>流式回传 Token 用量</strong>
                    <span>附带 stream_options.include_usage</span>
                  </div>
                </label>
              </div>
            </div>
          </div>
        </div>

        <div v-if="formError" class="governance-inline-warn ai-provider-form-error" role="alert">
          <Icon name="alert" :size="15" />
          <span>{{ formError }}</span>
        </div>
      </div>

      <!-- 固定底部操作栏：测速 + 取消 + 提交永远可见 -->
      <div class="ai-modal-footer">
        <button
          type="button"
          class="outline-button small"
          :disabled="probing || saving"
          @click="runDraftProbe"
        >
          <Icon name="zap" :size="14" />{{ probing ? '测速中…' : '测试连通性' }}
        </button>

        <div class="ai-modal-footer-right">
          <button type="button" class="outline-button" :disabled="saving" @click="handleClose">
            取消
          </button>
          <button type="submit" class="teal-button" :disabled="saving">
            {{ saving ? '保存中…' : isEdit ? '保存更改' : '创建供应商' }}
          </button>
        </div>
      </div>
    </form>
  </div>
</template>
