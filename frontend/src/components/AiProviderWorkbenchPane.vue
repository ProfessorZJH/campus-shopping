<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import AiProviderLogo from './AiProviderLogo.vue';
import {
  aiProviderApi,
  type AiCapability,
  type AiModelCapabilityTag,
  type AiProviderCompatOptionsDTO,
  type AiProviderEndpointPathsDTO,
  type AiProviderKeyResponseDTO,
  type AiProviderModelResponseDTO,
  type AiProviderModelUpsertRequestDTO,
  type AiProviderPresetResponseDTO,
  type AiProviderProbeResponseDTO,
  type AiProviderResponseDTO,
  type AiRerankAdapter,
  type AiRoutingPolicyResponseDTO,
  type AiTokenParamMode,
  type CreateAiProviderKeyRequestDTO,
  type CreateAiProviderRequestDTO,
  type UpdateAiProviderRequestDTO,
} from '../services/ai-provider-api';
import {
  AI_CAPABILITY_OPTIONS,
  formatCooldownCountdown,
  formatKeyMaskDisplay,
  formatPresetShortName,
  groupCatalogModels,
  inferModelCapabilitiesFromSlug,
  recordToExtraHeaderRows,
  resolveKeyRuntimeHealthMeta,
  resolvePrimaryCapabilityForModel,
  validateEndpointPaths,
  validateExtraHeaders,
  validateProviderEndpointUrl,
  type ExtraHeaderEntry,
} from '../services/ai-provider-helpers';
import { requestScope } from '../services/request-scope.js';

type ModelFilterKey = 'ALL' | 'ENABLED' | AiModelCapabilityTag;

const MODEL_FILTERS: readonly { key: ModelFilterKey; label: string }[] = [
  { key: 'ALL', label: '全部' },
  { key: 'ENABLED', label: '已启用' },
  { key: 'CHAT_MAIN', label: '对话' },
  { key: 'REASONING', label: '推理' },
  { key: 'VISION', label: '识图' },
  { key: 'EMBEDDING', label: '向量' },
  { key: 'RERANKER', label: '精排' },
];

const CAP_TAG_LABELS: Record<AiModelCapabilityTag, string> = {
  CHAT_MAIN: '对话',
  CHAT_FAST: '快速',
  REASONING: '推理',
  VISION: '识图',
  EMBEDDING: '向量',
  RERANKER: '精排',
};

const ROUTE_QUICK_SLOTS: readonly {
  capability: AiCapability;
  label: string;
  shortLabel: string;
}[] = [
  { capability: 'CHAT_MAIN', label: '主对话', shortLabel: '主对话' },
  { capability: 'CHAT_FAST', label: '快速意图', shortLabel: '快速意图' },
  { capability: 'EMBEDDING', label: '向量检索', shortLabel: '向量' },
  { capability: 'VISION', label: '图像识图', shortLabel: '识图' },
  { capability: 'RERANKER', label: '精排', shortLabel: '精排' },
];

const props = defineProps<{
  provider: AiProviderResponseDTO | null;
  preset: AiProviderPresetResponseDTO;
  isCustomDraft: boolean;
  policies: readonly AiRoutingPolicyResponseDTO[];
  busy: boolean;
  preview: boolean;
  probingKeyId: string;
  benchmarking: boolean;
  transientProbeResults: Readonly<Record<string, AiProviderProbeResponseDTO>>;
  cooldownOffsetSec: number;
}>();

const emit = defineEmits<{
  (
    e: 'create-provider',
    payload: CreateAiProviderRequestDTO,
    discoveredModels?: AiProviderModelResponseDTO[],
  ): void;
  (e: 'update-provider', providerId: string, payload: UpdateAiProviderRequestDTO): void;
  (e: 'toggle-provider', provider: AiProviderResponseDTO): void;
  (e: 'delete-provider', provider: AiProviderResponseDTO): void;
  (e: 'create-key', providerId: string, payload: CreateAiProviderKeyRequestDTO): void;
  (e: 'open-batch-keys', provider: AiProviderResponseDTO): void;
  (e: 'edit-key', provider: AiProviderResponseDTO, key: AiProviderKeyResponseDTO): void;
  (e: 'toggle-key', provider: AiProviderResponseDTO, key: AiProviderKeyResponseDTO): void;
  (e: 'delete-key', provider: AiProviderResponseDTO, key: AiProviderKeyResponseDTO): void;
  (e: 'reset-key-health', provider: AiProviderResponseDTO, key: AiProviderKeyResponseDTO): void;
  (
    e: 'probe-key',
    provider: AiProviderResponseDTO,
    key: AiProviderKeyResponseDTO,
    modelId: string,
    capability: AiCapability,
  ): void;
  (
    e: 'benchmark-pool',
    provider: AiProviderResponseDTO,
    modelId: string,
    capability: AiCapability,
  ): void;
  (e: 'models-changed'): void;
  (
    e: 'quick-bind-route',
    payload: {
      provider: AiProviderResponseDTO;
      modelId: string;
      capability: AiCapability;
      mode: 'primary' | 'backup';
      dimensions: number | null;
    },
  ): void;
  (e: 'notify', message: string): void;
}>();

const scope = requestScope();
const isSaved = computed(() => Boolean(props.provider?.providerId));

// ---------- 内联表单状态（零弹窗编辑地址、名称、草稿 Key 与高级项） ----------
const formName = ref('');
const formBaseUrl = ref('');
const formRemark = ref('');
const formEgressProxyUrl = ref('');
const formConnectTimeoutMs = ref(8000);
const formReadTimeoutMs = ref(60000);
const extraHeaderRows = ref<ExtraHeaderEntry[]>([]);

function rowsToHeaderRecord(rows: readonly ExtraHeaderEntry[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of rows) {
    const k = String(r.key || '').trim();
    if (k) out[k] = String(r.value ?? '').trim();
  }
  return out;
}
const endpointPaths = reactive<AiProviderEndpointPathsDTO>({
  chatPath: '',
  embeddingPath: '',
  rerankPath: '',
  modelsPath: '',
});
const compatOptions = reactive<AiProviderCompatOptionsDTO>({
  rerankAdapter: 'OPENAI_COMPAT',
  tokenParam: 'AUTO',
  supportsJsonMode: true,
  supportsStreamUsage: true,
});

// 未保存草稿的初始 Key
const draftApiKey = ref('');
const showDraftKey = ref(false);
const draftProbing = ref(false);
const draftProbeResult = ref<AiProviderProbeResponseDTO | null>(null);
const draftProbeError = ref('');
const draftModels = ref<AiProviderModelResponseDTO[]>([]);

// 已保存供应商的内联追加 Key 条
const quickAddKeyOpen = ref(false);
const quickKeyLabel = ref('');
const quickKeySecret = ref('');
const showQuickKeySecret = ref(false);
const quickKeyWeight = ref(100);

// 头部更多菜单 & 名称内联编辑
const moreMenuOpen = ref(false);
const editingMeta = ref(false);
const advancedOpen = ref(false);
const formError = ref('');

// 模型目录内联状态
const modelSearch = ref('');
const activeModelFilter = ref<ModelFilterKey>('ALL');
const discovering = ref(false);
const savingModels = ref(false);
const modelNotice = ref('');
const modelError = ref('');
const manualAddOpen = ref(false);
const manualModelId = ref('');
const manualCapability = ref<AiCapability>('CHAT_MAIN');
const manualDimensions = ref('');
const probingModelId = ref('');
const modelProbeResults = ref<Record<string, AiProviderProbeResponseDTO>>({});
const openRouteMenuModelId = ref('');
const routeMenuFlipUp = ref(false);
const localModels = ref<AiProviderModelResponseDTO[]>([]);

// CC Switch 风格「先获取模型，再勾选确认」弹窗状态
type DiscoverFilterKey =
  'ALL' | 'CHAT_MAIN' | 'REASONING' | 'VISION' | 'EMBEDDING' | 'RERANKER' | 'SELECTED';
const discoverModalOpen = ref(false);
const discoverModalError = ref('');
const discoveredCatalog = ref<AiProviderModelResponseDTO[]>([]);
const discoveredTotalMs = ref<number | null>(null);
const discoverSearch = ref('');
const discoverFilter = ref<DiscoverFilterKey>('ALL');
const pickerCheckedIds = ref<Set<string>>(new Set());

const DISCOVER_FILTERS: readonly { key: DiscoverFilterKey; label: string }[] = [
  { key: 'ALL', label: '全部' },
  { key: 'CHAT_MAIN', label: '对话' },
  { key: 'REASONING', label: '推理' },
  { key: 'VISION', label: '识图' },
  { key: 'EMBEDDING', label: '向量' },
  { key: 'RERANKER', label: '精排' },
  { key: 'SELECTED', label: '已勾选' },
];

const activePresetCode = computed(
  () => props.provider?.presetCode || (props.isCustomDraft ? 'custom' : props.preset.presetCode),
);

const providerDisplayName = computed(
  () =>
    props.provider?.name ||
    formName.value.trim() ||
    (props.isCustomDraft
      ? '自定义服务商'
      : formatPresetShortName(props.preset.presetCode, props.preset.displayName)),
);

function toggleRouteMenu(modelId: string, evt: MouseEvent) {
  if (openRouteMenuModelId.value === modelId) {
    openRouteMenuModelId.value = '';
    routeMenuFlipUp.value = false;
    return;
  }
  const btn = evt.currentTarget as HTMLElement | null;
  if (btn && typeof window !== 'undefined') {
    const rect = btn.getBoundingClientRect();
    routeMenuFlipUp.value = window.innerHeight - rect.bottom < 310;
  } else {
    routeMenuFlipUp.value = false;
  }
  openRouteMenuModelId.value = modelId;
}

function buildFallbackPresetModels(
  preset: AiProviderPresetResponseDTO,
): AiProviderModelResponseDTO[] {
  const out: AiProviderModelResponseDTO[] = [];
  const seen = new Set<string>();
  const pushList = (list: readonly string[], cap: AiModelCapabilityTag) => {
    for (const raw of list || []) {
      const id = String(raw || '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const inferred = inferModelCapabilitiesFromSlug(id);
      const caps = Array.from(new Set<AiModelCapabilityTag>([cap, ...inferred.capabilities]));
      out.push({
        modelId: id,
        displayName: id,
        capabilities: caps,
        suggestedDimensions: inferred.suggestedDimensions,
        contextLength: null,
        source: 'DISCOVERED',
        manualOverride: false,
        enabled: true,
        updatedAt: null,
      });
    }
  };
  pushList(preset.suggestedChatModels, 'CHAT_MAIN');
  pushList(preset.suggestedVisionModels, 'VISION');
  pushList(preset.suggestedEmbeddingModels, 'EMBEDDING');
  pushList(preset.suggestedRerankerModels, 'RERANKER');
  return out;
}

function hydrateFromProps() {
  formError.value = '';
  draftProbeResult.value = null;
  draftProbeError.value = '';
  modelNotice.value = '';
  modelError.value = '';
  moreMenuOpen.value = false;
  editingMeta.value = false;
  quickAddKeyOpen.value = false;
  manualAddOpen.value = false;
  openRouteMenuModelId.value = '';
  modelSearch.value = '';
  activeModelFilter.value = 'ALL';

  if (props.provider) {
    const p = props.provider;
    formName.value = p.name || '';
    formBaseUrl.value = p.baseUrl || '';
    formRemark.value = p.remark || '';
    formEgressProxyUrl.value = p.egressProxyUrl || '';
    formConnectTimeoutMs.value = Number(p.connectTimeoutMs || 8000);
    formReadTimeoutMs.value = Number(p.readTimeoutMs || 60000);
    extraHeaderRows.value = recordToExtraHeaderRows(p.extraHeaders);
    endpointPaths.chatPath = p.endpointPaths?.chatPath || '';
    endpointPaths.embeddingPath = p.endpointPaths?.embeddingPath || '';
    endpointPaths.rerankPath = p.endpointPaths?.rerankPath || '';
    endpointPaths.modelsPath = p.endpointPaths?.modelsPath || '';
    compatOptions.rerankAdapter =
      (p.compatOptions?.rerankAdapter as AiRerankAdapter) || 'OPENAI_COMPAT';
    compatOptions.tokenParam = (p.compatOptions?.tokenParam as AiTokenParamMode) || 'AUTO';
    compatOptions.supportsJsonMode = p.compatOptions?.supportsJsonMode !== false;
    compatOptions.supportsStreamUsage = p.compatOptions?.supportsStreamUsage !== false;
    localModels.value = (p.models || []).map((m) => ({
      ...m,
      capabilities: [...(m.capabilities || ['CHAT_MAIN'])],
    }));
    draftApiKey.value = '';
    showDraftKey.value = false;
    draftModels.value = [];
    advancedOpen.value = false;
    discoverModalOpen.value = false;
  } else {
    formName.value = props.isCustomDraft
      ? ''
      : formatPresetShortName(props.preset.presetCode, props.preset.displayName);
    formBaseUrl.value = props.isCustomDraft ? '' : props.preset.defaultBaseUrl || '';
    formRemark.value = '';
    formEgressProxyUrl.value = '';
    formConnectTimeoutMs.value = 8000;
    formReadTimeoutMs.value = 60000;
    extraHeaderRows.value = [];
    endpointPaths.chatPath = '';
    endpointPaths.embeddingPath = '';
    endpointPaths.rerankPath = '';
    endpointPaths.modelsPath = '';
    compatOptions.rerankAdapter = 'OPENAI_COMPAT';
    compatOptions.tokenParam = 'AUTO';
    compatOptions.supportsJsonMode = true;
    compatOptions.supportsStreamUsage = true;
    localModels.value = [];
    draftModels.value = [];
    draftApiKey.value = '';
    showDraftKey.value = false;
    advancedOpen.value = false;
    discoverModalOpen.value = false;
  }
}

watch(
  () => [
    props.provider?.providerId,
    props.provider?.updatedAt,
    props.preset.presetCode,
    props.isCustomDraft,
  ],
  () => {
    hydrateFromProps();
  },
  { immediate: true },
);

// 保持已保存模型列表在外部刷新后同步
watch(
  () => props.provider?.models,
  (next) => {
    if (props.provider && Array.isArray(next)) {
      localModels.value = next.map((m) => ({
        ...m,
        capabilities: [...(m.capabilities || ['CHAT_MAIN'])],
      }));
    }
  },
);

function handleDocClick(evt: MouseEvent) {
  const target = evt.target as HTMLElement | null;
  if (!target?.closest('.ai-wb-route-menu-wrap')) {
    openRouteMenuModelId.value = '';
  }
  if (!target?.closest('.ai-wb-more-wrap')) {
    moreMenuOpen.value = false;
  }
}

onMounted(() => {
  if (typeof document !== 'undefined') {
    document.addEventListener('click', handleDocClick);
  }
});

onBeforeUnmount(() => {
  draftApiKey.value = '';
  quickKeySecret.value = '';
  if (typeof document !== 'undefined') {
    document.removeEventListener('click', handleDocClick);
  }
});

// Cherry Studio 标志性的接口地址实时预览
const previewChatEndpoint = computed(() => {
  const base = formBaseUrl.value.trim().replace(/\/+$/, '');
  if (!base) return '填写 Base URL 后自动预览最终请求地址';
  const suffix = endpointPaths.chatPath?.trim() || '/chat/completions';
  return `${base}${suffix.startsWith('/') ? suffix : `/${suffix}`}`;
});

// 检测保存态是否有未保存的基础配置修改
const hasUnsavedProviderChanges = computed(() => {
  if (!props.provider) return false;
  const p = props.provider;
  const headersNow = JSON.stringify(rowsToHeaderRecord(extraHeaderRows.value));
  const headersOrig = JSON.stringify(p.extraHeaders || {});
  return (
    formName.value.trim() !== (p.name || '') ||
    formBaseUrl.value.trim() !== (p.baseUrl || '') ||
    formRemark.value.trim() !== (p.remark || '') ||
    formEgressProxyUrl.value.trim() !== (p.egressProxyUrl || '') ||
    Number(formConnectTimeoutMs.value) !== Number(p.connectTimeoutMs || 8000) ||
    Number(formReadTimeoutMs.value) !== Number(p.readTimeoutMs || 60000) ||
    headersNow !== headersOrig ||
    (endpointPaths.chatPath || '') !== (p.endpointPaths?.chatPath || '') ||
    (endpointPaths.embeddingPath || '') !== (p.endpointPaths?.embeddingPath || '') ||
    (endpointPaths.rerankPath || '') !== (p.endpointPaths?.rerankPath || '') ||
    (endpointPaths.modelsPath || '') !== (p.endpointPaths?.modelsPath || '') ||
    compatOptions.rerankAdapter !== (p.compatOptions?.rerankAdapter || 'OPENAI_COMPAT') ||
    compatOptions.tokenParam !== (p.compatOptions?.tokenParam || 'AUTO') ||
    Boolean(compatOptions.supportsJsonMode) !== (p.compatOptions?.supportsJsonMode !== false) ||
    Boolean(compatOptions.supportsStreamUsage) !== (p.compatOptions?.supportsStreamUsage !== false)
  );
});

// 展示用模型清单：已拉取 > 预设常用模型参考
const usingPresetSuggestionsOnly = computed(() =>
  isSaved.value ? localModels.value.length === 0 : draftModels.value.length === 0,
);

const effectiveModels = computed<AiProviderModelResponseDTO[]>(() => {
  if (isSaved.value) {
    return localModels.value.length ? localModels.value : buildFallbackPresetModels(props.preset);
  }
  return draftModels.value.length ? draftModels.value : buildFallbackPresetModels(props.preset);
});

const enabledModelCount = computed(() =>
  isSaved.value
    ? localModels.value.filter((m) => m.enabled).length
    : draftModels.value.filter((m) => m.enabled).length,
);

const totalModelCount = computed(() =>
  isSaved.value ? localModels.value.length : draftModels.value.length,
);

const filteredModels = computed(() => {
  const q = modelSearch.value.trim().toLowerCase();
  return effectiveModels.value.filter((m) => {
    if (activeModelFilter.value === 'ENABLED' && !m.enabled) return false;
    if (activeModelFilter.value !== 'ALL' && activeModelFilter.value !== 'ENABLED') {
      const caps = m.capabilities || [];
      if (activeModelFilter.value === 'CHAT_MAIN') {
        if (!caps.includes('CHAT_MAIN') && !caps.includes('CHAT_FAST')) return false;
      } else if (!caps.includes(activeModelFilter.value)) {
        return false;
      }
    }
    if (!q) return true;
    return (
      m.modelId.toLowerCase().includes(q) ||
      String(m.displayName || '')
        .toLowerCase()
        .includes(q)
    );
  });
});

const groupedModels = computed(() => groupCatalogModels(filteredModels.value));

// 实时计算某模型在当前 5 个能力槽位上的路由绑定徽章（如 "主对话 P1" / "向量 P2"）
const routeBindingsByModel = computed(() => {
  const map = new Map<string, { label: string; isPrimary: boolean }[]>();
  if (!props.provider) return map;
  const pid = props.provider.providerId;
  const shortMap: Record<AiCapability, string> = {
    CHAT_MAIN: '主对话',
    CHAT_FAST: '快速',
    EMBEDDING: '向量',
    VISION: '识图',
    RERANKER: '精排',
  };
  for (const policy of props.policies) {
    const enabledTargets = (policy.targets || [])
      .filter((t) => t.enabled)
      .sort((a, b) => a.priority - b.priority);
    const uniquePrios = Array.from(new Set(enabledTargets.map((t) => t.priority)));
    for (const t of enabledTargets) {
      if (t.providerId !== pid) continue;
      const tierIdx = Math.max(0, uniquePrios.indexOf(t.priority)) + 1;
      const arr = map.get(t.upstreamModel) || [];
      arr.push({
        label: `${shortMap[policy.capability]} P${tierIdx}`,
        isPrimary: tierIdx === 1,
      });
      map.set(t.upstreamModel, arr);
    }
  }
  return map;
});

function defaultProbeTarget(): { modelId: string; capability: AiCapability } {
  const firstEnabled =
    effectiveModels.value.find((m) => m.enabled) || effectiveModels.value[0] || null;
  if (firstEnabled) {
    return {
      modelId: firstEnabled.modelId,
      capability: resolvePrimaryCapabilityForModel(firstEnabled),
    };
  }
  return { modelId: 'deepseek-chat', capability: 'CHAT_MAIN' };
}

function keyLiveCooldownSec(key: AiProviderKeyResponseDTO): number {
  const raw = Number(key.runtimeHealth?.cooldownRemainingSec || 0);
  if (raw <= 0) return 0;
  return Math.max(0, raw - props.cooldownOffsetSec);
}

function isKeyDegraded(key: AiProviderKeyResponseDTO): boolean {
  const st = String(key.runtimeHealth?.state || '').toUpperCase();
  return (
    key.status === 'EXHAUSTED' || st === 'EXHAUSTED' || st === 'COOLDOWN' || st === 'CIRCUIT_OPEN'
  );
}

function keyHealthMeta(key: AiProviderKeyResponseDTO) {
  const cd = keyLiveCooldownSec(key);
  const patched =
    key.runtimeHealth && cd !== key.runtimeHealth.cooldownRemainingSec
      ? { ...key.runtimeHealth, cooldownRemainingSec: cd }
      : key.runtimeHealth;
  return resolveKeyRuntimeHealthMeta(patched, key.status);
}

function sortedKeys(keys: readonly AiProviderKeyResponseDTO[] | undefined) {
  return [...(keys || [])].sort((a, b) => Number(b.weight || 0) - Number(a.weight || 0));
}

function keyLatencyMs(key: AiProviderKeyResponseDTO): number | null {
  const tr = props.transientProbeResults[key.keyId];
  if (tr?.ok) {
    const v = tr.ttftMs ?? tr.totalMs ?? null;
    if (typeof v === 'number' && v > 0) return Math.round(v);
  }
  const ewma = key.runtimeHealth?.ewmaTtftMs;
  if (typeof ewma === 'number' && ewma > 0) return Math.round(ewma);
  const last = key.lastProbeLatencyMs;
  if (typeof last === 'number' && last > 0) return Math.round(last);
  return null;
}

// ---------- 校验 & 提交 ----------
function validateBaseForm() {
  formError.value = '';
  const name = formName.value.trim();
  if (!name) {
    formError.value = '请输入服务商名称';
    return null;
  }
  const baseCheck = validateProviderEndpointUrl(formBaseUrl.value, {
    allowEmpty: false,
    fieldLabel: 'API 地址',
  });
  if (!baseCheck.valid) {
    formError.value = baseCheck.error;
    return null;
  }
  const proxyCheck = validateProviderEndpointUrl(formEgressProxyUrl.value, {
    allowEmpty: true,
    fieldLabel: '出站代理地址',
  });
  if (!proxyCheck.valid) {
    formError.value = proxyCheck.error;
    return null;
  }
  const headerCheck = validateExtraHeaders(extraHeaderRows.value);
  if (!headerCheck.valid) {
    formError.value = headerCheck.error;
    return null;
  }
  const pathCheck = validateEndpointPaths(endpointPaths);
  if (!pathCheck.valid) {
    formError.value = pathCheck.error;
    return null;
  }
  return {
    name,
    baseUrl: baseCheck.normalized,
    egressProxyUrl: proxyCheck.normalized,
    connectTimeoutMs: Math.max(
      500,
      Math.min(60000, Math.round(Number(formConnectTimeoutMs.value || 8000))),
    ),
    readTimeoutMs: Math.max(
      1000,
      Math.min(300000, Math.round(Number(formReadTimeoutMs.value || 60000))),
    ),
    extraHeaders: headerCheck.headers,
    endpointPaths: pathCheck.normalized,
    compatOptions: {
      rerankAdapter: compatOptions.rerankAdapter,
      tokenParam: compatOptions.tokenParam,
      supportsJsonMode: Boolean(compatOptions.supportsJsonMode),
      supportsStreamUsage: Boolean(compatOptions.supportsStreamUsage),
    },
  };
}

function handleSaveNewProvider() {
  if (props.busy) return;
  const v = validateBaseForm();
  if (!v) return;
  const secret = draftApiKey.value.trim();
  const payload: CreateAiProviderRequestDTO = {
    name: v.name,
    presetCode: props.isCustomDraft ? 'custom' : props.preset.presetCode,
    protocol: 'OPENAI_COMPAT',
    baseUrl: v.baseUrl,
    egressProxyUrl: v.egressProxyUrl,
    connectTimeoutMs: v.connectTimeoutMs,
    readTimeoutMs: v.readTimeoutMs,
    status: 'ENABLED',
    remark: formRemark.value.trim(),
    extraHeaders: v.extraHeaders,
    endpointPaths: v.endpointPaths,
    compatOptions: v.compatOptions,
    initialKeyLabel: '主账号',
    initialApiKey: secret,
    initialKeyWeight: 100,
  };
  const discovered = draftModels.value.length ? [...draftModels.value] : undefined;
  draftApiKey.value = '';
  showDraftKey.value = false;
  emit('create-provider', payload, discovered);
}

function handleSaveExistingProvider() {
  if (!props.provider || props.busy) return;
  const v = validateBaseForm();
  if (!v) return;
  const payload: UpdateAiProviderRequestDTO = {
    name: v.name,
    presetCode: props.provider.presetCode || 'custom',
    protocol: 'OPENAI_COMPAT',
    baseUrl: v.baseUrl,
    egressProxyUrl: v.egressProxyUrl,
    connectTimeoutMs: v.connectTimeoutMs,
    readTimeoutMs: v.readTimeoutMs,
    status: props.provider.status,
    remark: formRemark.value.trim(),
    extraHeaders: v.extraHeaders,
    endpointPaths: v.endpointPaths,
    compatOptions: v.compatOptions,
  };
  editingMeta.value = false;
  emit('update-provider', props.provider.providerId, payload);
}

// 内联追加单把备用 Key
function openQuickAddKey() {
  const nextIdx = (props.provider?.keys?.length || 0) + 1;
  quickKeyLabel.value = nextIdx === 1 ? '主账号' : `备用号 #${nextIdx}`;
  quickKeySecret.value = '';
  showQuickKeySecret.value = false;
  quickKeyWeight.value = 100;
  quickAddKeyOpen.value = true;
}

function submitQuickAddKey() {
  if (!props.provider || props.busy) return;
  const cleanSecret = quickKeySecret.value.trim();
  if (!cleanSecret) {
    emit('notify', '请先粘贴有效的 API Key');
    return;
  }
  const cleanLabel = quickKeyLabel.value.trim() || '备用密钥';
  const payload: CreateAiProviderKeyRequestDTO = {
    label: cleanLabel,
    apiKey: cleanSecret,
    weight: Math.max(1, Math.min(1000, Math.round(Number(quickKeyWeight.value || 100)))),
    status: 'ACTIVE',
  };
  quickKeySecret.value = '';
  showQuickKeySecret.value = false;
  quickAddKeyOpen.value = false;
  emit('create-key', props.provider.providerId, payload);
}

// 未保存草稿连通检测
async function handleProbeDraft() {
  if (draftProbing.value) return;
  draftProbeError.value = '';
  draftProbeResult.value = null;
  const v = validateBaseForm();
  if (!v) return;
  const secret = draftApiKey.value.trim();
  if (!secret) {
    draftProbeError.value = '请先填入 API Key 再点击检测';
    return;
  }
  const target = defaultProbeTarget();
  if (props.preview) {
    draftProbeResult.value = {
      ok: true,
      httpStatus: 200,
      ttftMs: 242,
      totalMs: 318,
      errorCategory: '',
      safeMessage: '连接正常',
    };
    return;
  }
  draftProbing.value = true;
  const req = scope.begin();
  try {
    const res = await aiProviderApi.probeProvider(
      {
        capability: target.capability,
        providerId: '',
        keyId: '',
        protocol: 'OPENAI_COMPAT',
        baseUrl: v.baseUrl,
        egressProxyUrl: v.egressProxyUrl,
        apiKey: secret,
        model: target.modelId,
        timeoutMs: 10000,
        extraHeaders: v.extraHeaders,
        endpointPaths: v.endpointPaths,
        compatOptions: v.compatOptions,
      },
      { signal: req.signal },
    );
    if (!req.current()) return;
    draftProbeResult.value = res;
  } catch (err: unknown) {
    if (!req.current()) return;
    const e = err as { message?: string };
    draftProbeError.value = e?.message || '检测请求失败';
  } finally {
    if (req.current()) draftProbing.value = false;
  }
}

// ---------- 上游 /v1/models 实时拉取 ----------
const currentSavedModelsList = computed<AiProviderModelResponseDTO[]>(() =>
  isSaved.value ? localModels.value : draftModels.value,
);

const savedModelIdSet = computed<Set<string>>(
  () => new Set(currentSavedModelsList.value.map((m) => m.modelId)),
);

const discoveredCatalogIdSet = computed<Set<string>>(
  () => new Set(discoveredCatalog.value.map((m) => m.modelId)),
);

const preservedNonCatalogModels = computed<AiProviderModelResponseDTO[]>(() =>
  currentSavedModelsList.value.filter((m) => !discoveredCatalogIdSet.value.has(m.modelId)),
);

function matchesDiscoverCapabilityFilter(
  m: AiProviderModelResponseDTO,
  filter: DiscoverFilterKey,
): boolean {
  const caps = m.capabilities || [];
  if (filter === 'CHAT_MAIN') {
    return caps.includes('CHAT_MAIN') || caps.includes('CHAT_FAST');
  }
  return caps.includes(filter);
}

const discoverFilteredModels = computed<AiProviderModelResponseDTO[]>(() => {
  const q = discoverSearch.value.trim().toLowerCase();
  const f = discoverFilter.value;
  return discoveredCatalog.value.filter((m) => {
    if (f === 'SELECTED' && !pickerCheckedIds.value.has(m.modelId)) return false;
    if (f !== 'ALL' && f !== 'SELECTED' && !matchesDiscoverCapabilityFilter(m, f)) return false;
    if (q) {
      const hay = `${m.modelId} ${m.displayName || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
});

const discoverGroupedModels = computed(() => {
  const filtered = discoverFilteredModels.value;
  if (!filtered.length) return [];
  if (discoverFilter.value !== 'ALL' || discoverSearch.value.trim()) {
    return [{ key: 'flat', label: '匹配模型', models: filtered }];
  }
  return groupCatalogModels(filtered);
});

const pickerDelta = computed(() => {
  let added = 0;
  let removed = 0;
  for (const m of discoveredCatalog.value) {
    const wasSaved = savedModelIdSet.value.has(m.modelId);
    const isChecked = pickerCheckedIds.value.has(m.modelId);
    if (!wasSaved && isChecked) added += 1;
    if (wasSaved && !isChecked) removed += 1;
  }
  return { added, removed };
});

const finalSelectionCount = computed(
  () => pickerCheckedIds.value.size + preservedNonCatalogModels.value.length,
);

function formatContextBadge(ctx?: number | null): string {
  if (!ctx || ctx <= 0) return '';
  if (ctx >= 1_000_000) return `${Math.round(ctx / 100_000) / 10}M`;
  if (ctx >= 1000) return `${Math.round(ctx / 1000)}K`;
  return String(ctx);
}

function togglePickerModel(modelId: string) {
  const next = new Set(pickerCheckedIds.value);
  if (next.has(modelId)) next.delete(modelId);
  else next.add(modelId);
  pickerCheckedIds.value = next;
}

function selectAllFilteredDiscovered() {
  const next = new Set(pickerCheckedIds.value);
  for (const m of discoverFilteredModels.value) {
    next.add(m.modelId);
  }
  pickerCheckedIds.value = next;
}

function clearFilteredDiscovered() {
  const next = new Set(pickerCheckedIds.value);
  for (const m of discoverFilteredModels.value) {
    next.delete(m.modelId);
  }
  pickerCheckedIds.value = next;
}

async function handleDiscoverModels() {
  if (discovering.value) return;
  modelError.value = '';
  modelNotice.value = '';
  discoverModalError.value = '';

  const v = validateBaseForm();
  if (!v && !isSaved.value) return;

  if (!isSaved.value && !draftApiKey.value.trim() && !props.preview) {
    modelError.value = '请先在上方粘贴 API Key，再点击「获取模型」';
    return;
  }

  // 先打开 CC Switch 风格勾选弹窗，即时展现获取过程与可选模型清单
  discoverModalOpen.value = true;
  discoverSearch.value = '';
  discoverFilter.value = 'ALL';

  if (props.preview) {
    const fallback = buildFallbackPresetModels(props.preset);
    discoveredCatalog.value = fallback;
    discoveredTotalMs.value = 186;
    pickerCheckedIds.value = new Set(
      fallback.filter((m) => savedModelIdSet.value.has(m.modelId)).map((m) => m.modelId),
    );
    return;
  }

  discovering.value = true;
  const req = scope.begin();
  try {
    const res = await aiProviderApi.discoverModels(
      isSaved.value && props.provider
        ? { providerId: props.provider.providerId, timeoutMs: 12000, persist: false }
        : {
            protocol: 'OPENAI_COMPAT',
            baseUrl: v?.baseUrl || formBaseUrl.value.trim(),
            egressProxyUrl: v?.egressProxyUrl || '',
            apiKey: draftApiKey.value.trim(),
            extraHeaders: v?.extraHeaders || {},
            endpointPaths: v?.endpointPaths || {},
            timeoutMs: 12000,
            persist: false,
          },
      { signal: req.signal },
    );
    if (!req.current()) return;
    if (!res.ok) {
      discoveredCatalog.value = [];
      discoveredTotalMs.value = res.totalMs ?? null;
      discoverModalError.value = res.safeMessage || '上游未返回模型列表，可关闭后手动添加模型 ID';
      return;
    }
    const fetched = Array.isArray(res.models) ? res.models : [];
    discoveredCatalog.value = fetched;
    discoveredTotalMs.value = res.totalMs ?? null;
    // 仅预勾选已在该服务商列表中的模型；新接入厂商默认不勾选，由管理员按需挑选
    pickerCheckedIds.value = new Set(
      fetched.filter((m) => savedModelIdSet.value.has(m.modelId)).map((m) => m.modelId),
    );
  } catch (err: unknown) {
    if (!req.current()) return;
    const e = err as { message?: string };
    discoveredCatalog.value = [];
    discoverModalError.value = e?.message || '获取上游模型失败';
  } finally {
    if (req.current()) discovering.value = false;
  }
}

async function handleConfirmDiscoverSelection() {
  if (savingModels.value) return;
  const existingById = new Map<string, AiProviderModelResponseDTO>();
  for (const m of currentSavedModelsList.value) {
    existingById.set(m.modelId, m);
  }

  const nextList: AiProviderModelResponseDTO[] = [];
  // 1. 保留未出现在上游 /models 清单中的手工或历史私有模型，绝不静默误删
  for (const preserved of preservedNonCatalogModels.value) {
    nextList.push({ ...preserved, capabilities: [...(preserved.capabilities || ['CHAT_MAIN'])] });
  }
  // 2. 合并本次勾选的模型
  for (const candidate of discoveredCatalog.value) {
    if (!pickerCheckedIds.value.has(candidate.modelId)) continue;
    const prev = existingById.get(candidate.modelId);
    if (prev) {
      nextList.push({
        ...prev,
        capabilities: prev.capabilities?.length
          ? [...prev.capabilities]
          : [...(candidate.capabilities || ['CHAT_MAIN'])],
        contextLength: prev.contextLength ?? candidate.contextLength ?? null,
        enabled: true,
      });
    } else {
      nextList.push({
        ...candidate,
        capabilities: candidate.capabilities?.length ? [...candidate.capabilities] : ['CHAT_MAIN'],
        source: 'DISCOVERED',
        manualOverride: false,
        enabled: true,
      });
    }
  }

  const delta = pickerDelta.value;
  const toast =
    delta.added > 0 && delta.removed > 0
      ? `已更新模型列表（新增 ${delta.added} 个，移出 ${delta.removed} 个）`
      : delta.added > 0
        ? `已勾选添加 ${delta.added} 个模型`
        : delta.removed > 0
          ? `已移出 ${delta.removed} 个模型`
          : `已保存 ${nextList.length} 个模型`;

  await persistModelsList(nextList, toast);
  discoverModalOpen.value = false;
  modelNotice.value = toast;
}

async function handleRemoveModel(model: AiProviderModelResponseDTO) {
  if (savingModels.value || usingPresetSuggestionsOnly.value) return;
  const next = currentSavedModelsList.value.filter((item) => item.modelId !== model.modelId);
  await persistModelsList(next, `已从列表中移出「${model.modelId}」`);
}

async function persistModelsList(nextList: AiProviderModelResponseDTO[], toast?: string) {
  if (!props.provider) {
    draftModels.value = nextList;
    return;
  }
  if (props.preview) {
    localModels.value = nextList;
    if (toast) emit('notify', toast);
    return;
  }
  savingModels.value = true;
  try {
    const upsert: AiProviderModelUpsertRequestDTO[] = nextList.map((m) => ({
      modelId: m.modelId,
      displayName: m.displayName || m.modelId,
      capabilities: m.capabilities?.length ? [...m.capabilities] : ['CHAT_MAIN'],
      suggestedDimensions: m.suggestedDimensions ?? null,
      contextLength: m.contextLength ?? null,
      source: m.source || 'DISCOVERED',
      manualOverride: Boolean(m.manualOverride),
      enabled: Boolean(m.enabled),
    }));
    const saved = await aiProviderApi.saveProviderModels(props.provider.providerId, {
      models: upsert,
    });
    localModels.value = saved.models || nextList;
    emit('models-changed');
    if (toast) emit('notify', toast);
  } catch (err: unknown) {
    const e = err as { message?: string };
    emit('notify', e?.message || '保存模型状态失败');
  } finally {
    savingModels.value = false;
  }
}

async function handleToggleModelEnabled(model: AiProviderModelResponseDTO) {
  if (savingModels.value) return;
  const base = usingPresetSuggestionsOnly.value
    ? [...effectiveModels.value]
    : [...(isSaved.value ? localModels.value : draftModels.value)];
  const next = base.map((item) =>
    item.modelId === model.modelId ? { ...item, enabled: !item.enabled } : item,
  );
  await persistModelsList(next);
}

async function handleAddManualModel() {
  const id = manualModelId.value.trim();
  if (!id) {
    modelError.value = '请输入模型 ID（如 deepseek-chat 或 Qwen/Qwen2.5-72B-Instruct）';
    return;
  }
  modelError.value = '';
  const dimNum = Number(manualDimensions.value);
  const dims =
    manualCapability.value === 'EMBEDDING' &&
    Number.isFinite(dimNum) &&
    dimNum >= 64 &&
    dimNum <= 4096
      ? Math.round(dimNum)
      : null;
  const base = usingPresetSuggestionsOnly.value
    ? []
    : [...(isSaved.value ? localModels.value : draftModels.value)];
  const existingIdx = base.findIndex((m) => m.modelId === id);
  const entry: AiProviderModelResponseDTO = {
    modelId: id,
    displayName: id,
    capabilities: [manualCapability.value],
    suggestedDimensions: dims,
    contextLength: null,
    source: 'MANUAL',
    manualOverride: true,
    enabled: true,
    updatedAt: null,
  };
  if (existingIdx >= 0) {
    base[existingIdx] = entry;
  } else {
    base.unshift(entry);
  }
  manualModelId.value = '';
  manualDimensions.value = '';
  manualAddOpen.value = false;
  await persistModelsList(base, `已添加模型「${id}」`);
}

async function handleQuickProbeModel(model: AiProviderModelResponseDTO) {
  if (probingModelId.value) return;
  const cap = resolvePrimaryCapabilityForModel(model);
  if (props.preview) {
    modelProbeResults.value = {
      ...modelProbeResults.value,
      [model.modelId]: {
        ok: true,
        httpStatus: 200,
        ttftMs: 264,
        totalMs: 320,
        errorCategory: '',
        safeMessage: '连接正常',
        detectedDimensions: cap === 'EMBEDDING' ? model.suggestedDimensions || 1024 : null,
      },
    };
    return;
  }

  let reqPayload: Parameters<typeof aiProviderApi.probeProvider>[0];
  if (props.provider) {
    const activeKey =
      (props.provider.keys || []).find((k) => k.status === 'ACTIVE') || props.provider.keys?.[0];
    if (!activeKey) {
      emit('notify', '请先为该服务商添加至少一把 API Key');
      return;
    }
    reqPayload = {
      capability: cap,
      providerId: props.provider.providerId,
      keyId: activeKey.keyId,
      protocol: 'OPENAI_COMPAT',
      baseUrl: props.provider.baseUrl,
      egressProxyUrl: props.provider.egressProxyUrl || '',
      apiKey: '',
      model: model.modelId,
      timeoutMs: 12000,
      dimensions: cap === 'EMBEDDING' ? (model.suggestedDimensions ?? null) : null,
      extraHeaders: props.provider.extraHeaders || {},
      endpointPaths: props.provider.endpointPaths || {},
      compatOptions: props.provider.compatOptions || {},
    };
  } else {
    const secret = draftApiKey.value.trim();
    if (!secret) {
      emit('notify', '请先在上方填入 API Key');
      return;
    }
    reqPayload = {
      capability: cap,
      providerId: '',
      keyId: '',
      protocol: 'OPENAI_COMPAT',
      baseUrl: formBaseUrl.value.trim(),
      egressProxyUrl: formEgressProxyUrl.value.trim(),
      apiKey: secret,
      model: model.modelId,
      timeoutMs: 12000,
      dimensions: cap === 'EMBEDDING' ? (model.suggestedDimensions ?? null) : null,
      extraHeaders: rowsToHeaderRecord(extraHeaderRows.value),
      endpointPaths: { ...endpointPaths },
      compatOptions: { ...compatOptions },
    };
  }

  probingModelId.value = model.modelId;
  try {
    const res = await aiProviderApi.probeProvider(reqPayload);
    modelProbeResults.value = { ...modelProbeResults.value, [model.modelId]: res };
    if (!res.ok) {
      emit('notify', `${model.modelId} 测速失败：${res.safeMessage}`);
    }
  } catch (err: unknown) {
    const e = err as { message?: string };
    emit('notify', e?.message || '测速失败');
  } finally {
    probingModelId.value = '';
  }
}

async function handleQuickBind(
  model: AiProviderModelResponseDTO,
  capability: AiCapability,
  mode: 'primary' | 'backup',
) {
  openRouteMenuModelId.value = '';
  if (!props.provider) {
    emit('notify', '请先点击上方「保存并启用」完成接入，再一键设为路由');
    return;
  }
  if (!model.enabled) {
    await handleToggleModelEnabled(model);
  }
  emit('quick-bind-route', {
    provider: props.provider,
    modelId: model.modelId,
    capability,
    mode,
    dimensions: capability === 'EMBEDDING' ? (model.suggestedDimensions ?? null) : null,
  });
}

function visibleModelTags(model: AiProviderModelResponseDTO): string[] {
  const tags: string[] = [];
  for (const cap of model.capabilities || []) {
    if (cap === 'CHAT_MAIN') continue;
    if (cap === 'EMBEDDING' && model.suggestedDimensions) {
      tags.push(`向量 ${model.suggestedDimensions}d`);
    } else {
      tags.push(CAP_TAG_LABELS[cap as AiModelCapabilityTag] || cap);
    }
  }
  return tags.slice(0, 2);
}

function addExtraHeaderRow() {
  if (extraHeaderRows.value.length >= 16) return;
  extraHeaderRows.value.push({ key: '', value: '' });
}

function removeExtraHeaderRow(idx: number) {
  extraHeaderRows.value.splice(idx, 1);
}

function applyOpenRouterHeaderPreset() {
  const map = rowsToHeaderRecord(extraHeaderRows.value);
  map['HTTP-Referer'] = map['HTTP-Referer'] || 'https://campus-shopping.local';
  map['X-Title'] = map['X-Title'] || 'Campus Shopping AI';
  extraHeaderRows.value = recordToExtraHeaderRows(map);
}
</script>

<template>
  <div class="ai-wb-pane">
    <!-- 1. 顶部服务商标题栏（极简干净） -->
    <header class="ai-wb-header">
      <div class="ai-wb-header-brand">
        <AiProviderLogo
          :preset-code="provider?.presetCode || (isCustomDraft ? 'custom' : preset.presetCode)"
          :size="38"
        />
        <div class="ai-wb-header-title">
          <div class="ai-wb-title-line">
            <input
              v-if="!isSaved || editingMeta"
              v-model="formName"
              type="text"
              class="ai-wb-inline-title-input"
              maxlength="80"
              :placeholder="isCustomDraft ? '输入自定义服务商名称（如公司内网网关）' : '服务商名称'"
              aria-label="服务商名称"
            />
            <h2 v-else>{{ provider?.name }}</h2>
            <span v-if="!isSaved" class="ai-wb-status-pill is-draft">未接入 · 填 Key 即启用</span>
            <span
              v-else-if="provider?.status === 'ENABLED' && (provider?.activeKeyCount || 0) > 0"
              class="ai-wb-status-pill is-active"
            >
              运行中
            </span>
            <span v-else class="ai-wb-status-pill is-muted">
              {{ provider?.status === 'DISABLED' ? '已停用' : '缺少可用 Key' }}
            </span>
          </div>
          <p class="ai-wb-header-sub">
            {{
              isSaved
                ? provider?.remark || preset.description || '兼容 OpenAI 协议标准接口'
                : preset.description || '支持任意 OpenAI 协议兼容 API 地址'
            }}
          </p>
        </div>
      </div>

      <div class="ai-wb-header-actions">
        <template v-if="isSaved && provider">
          <button
            v-if="hasUnsavedProviderChanges"
            type="button"
            class="teal-button small"
            :disabled="busy"
            @click="handleSaveExistingProvider"
          >
            <Icon name="check" :size="14" />保存更改
          </button>

          <button
            type="button"
            role="switch"
            class="ai-switch"
            :class="{ 'is-on': provider.status === 'ENABLED' }"
            :aria-checked="provider.status === 'ENABLED'"
            :title="provider.status === 'ENABLED' ? '已启用，点击停用' : '已停用，点击启用'"
            :disabled="busy"
            @click="emit('toggle-provider', provider)"
          >
            <span class="ai-switch-thumb"></span>
          </button>

          <div class="ai-wb-more-wrap">
            <button
              type="button"
              class="ai-icon-btn"
              aria-label="更多操作"
              @click.stop="moreMenuOpen = !moreMenuOpen"
            >
              <Icon name="more" :size="16" />
            </button>
            <div v-if="moreMenuOpen" class="ai-wb-popover-menu is-right" @click.stop>
              <button
                type="button"
                @click="
                  editingMeta = !editingMeta;
                  moreMenuOpen = false;
                "
              >
                <Icon name="edit" :size="13" />{{ editingMeta ? '完成重命名' : '重命名 / 备注' }}
              </button>
              <button
                type="button"
                class="is-danger"
                @click="
                  moreMenuOpen = false;
                  emit('delete-provider', provider);
                "
              >
                <Icon name="trash" :size="13" />删除该服务商
              </button>
            </div>
          </div>
        </template>

        <button
          v-else
          type="button"
          class="teal-button small"
          :disabled="busy"
          @click="handleSaveNewProvider"
        >
          <Icon name="check" :size="14" />{{ busy ? '保存中…' : '保存并启用' }}
        </button>
      </div>
    </header>

    <div v-if="formError" class="ai-wb-inline-alert is-error" role="alert">
      <Icon name="alert" :size="14" />
      <span>{{ formError }}</span>
    </div>

    <!-- 2. API 密钥区（未保存：单行即填即测即存；已保存：清爽多 Key 条带 + 内联追加） -->
    <section class="ai-wb-section">
      <div class="ai-wb-section-head">
        <h3>API 密钥</h3>
        <div v-if="isSaved && provider" class="ai-wb-section-tools">
          <button
            v-if="(provider.keys?.length || 0) >= 2"
            type="button"
            class="ai-wb-ghost-btn"
            :disabled="benchmarking || busy"
            @click="
              emit(
                'benchmark-pool',
                provider,
                defaultProbeTarget().modelId,
                defaultProbeTarget().capability,
              )
            "
          >
            <Icon name="zap" :size="13" />{{ benchmarking ? '测速中…' : '全池测速' }}
          </button>
          <button
            type="button"
            class="ai-wb-ghost-btn"
            :disabled="busy"
            @click="emit('open-batch-keys', provider)"
          >
            <Icon name="upload" :size="13" />批量导入
          </button>
          <button
            type="button"
            class="ai-wb-ghost-btn is-accent"
            :disabled="busy"
            @click="openQuickAddKey"
          >
            <Icon name="plus" :size="13" />添加备用 Key
          </button>
        </div>
      </div>

      <!-- 未保存草稿态：Cherry Studio 标志性极简单行输入 + 检测 -->
      <template v-if="!isSaved">
        <div class="ai-wb-input-action-row">
          <div class="ai-secret-input-wrap ai-wb-flex-1">
            <input
              v-if="!showDraftKey"
              v-model="draftApiKey"
              type="password"
              class="admin-input ai-provider-mono-input"
              autocomplete="new-password"
              spellcheck="false"
              placeholder="粘贴 API Key（sk-...）"
            />
            <input
              v-else
              v-model="draftApiKey"
              type="text"
              class="admin-input ai-provider-mono-input"
              autocomplete="off"
              spellcheck="false"
              placeholder="粘贴 API Key（sk-...）"
            />
            <button
              type="button"
              class="ai-secret-eye-btn"
              :aria-label="showDraftKey ? '隐藏密钥' : '临时显示密钥'"
              @click="showDraftKey = !showDraftKey"
            >
              <Icon :name="showDraftKey ? 'eyeOff' : 'eye'" :size="15" />
            </button>
          </div>

          <button
            type="button"
            class="outline-button small"
            :disabled="draftProbing || busy"
            @click="handleProbeDraft"
          >
            {{ draftProbing ? '检测中…' : '检测' }}
          </button>
        </div>

        <p class="ai-wb-field-hint">
          密钥采用 AES-256-GCM 加密存储且永不回显明文；接入后可随时追加多把备用 Key 实现 402/429
          自动无感切换。
        </p>

        <div v-if="draftProbeError" class="ai-wb-inline-alert is-error">
          <Icon name="alert" :size="14" />
          <span>{{ draftProbeError }}</span>
        </div>
        <div
          v-else-if="draftProbeResult"
          class="ai-wb-inline-alert"
          :class="draftProbeResult.ok ? 'is-ok' : 'is-error'"
        >
          <Icon :name="draftProbeResult.ok ? 'circleCheck' : 'alert'" :size="14" />
          <span>
            {{ draftProbeResult.ok ? '连接正常' : '连接失败' }}
            <template v-if="draftProbeResult.httpStatus">
              · HTTP {{ draftProbeResult.httpStatus }}</template
            >
            <template v-if="draftProbeResult.ttftMs != null">
              · {{ draftProbeResult.ttftMs }} ms</template
            >
            <template v-if="draftProbeResult.safeMessage">
              · {{ draftProbeResult.safeMessage }}</template
            >
          </span>
        </div>
      </template>

      <!-- 已保存态：清爽浅底多 Key 条带（零边框套边框） -->
      <template v-else-if="provider">
        <div v-if="provider.keys && provider.keys.length" class="ai-wb-key-stack">
          <div
            v-for="key in sortedKeys(provider.keys)"
            :key="key.keyId"
            class="ai-wb-key-item"
            :class="{
              'is-disabled': key.status === 'DISABLED',
              'is-degraded': isKeyDegraded(key),
            }"
          >
            <div class="ai-wb-key-row-main">
              <span
                class="ai-provider-health-dot"
                :class="keyHealthMeta(key).dotClass"
                :title="keyHealthMeta(key).detail"
              ></span>
              <strong class="ai-wb-key-label">{{ key.label }}</strong>
              <code class="ai-wb-key-mask">{{
                formatKeyMaskDisplay(key.keyMask, key.hasKey)
              }}</code>
              <span v-if="keyLiveCooldownSec(key) > 0" class="ai-wb-key-pill is-warn">
                冷却 {{ formatCooldownCountdown(keyLiveCooldownSec(key)) }}
              </span>
              <span v-else-if="keyLatencyMs(key) != null" class="ai-wb-key-pill is-ok">
                {{ keyLatencyMs(key) }} ms
              </span>
              <span v-else-if="isKeyDegraded(key)" class="ai-wb-key-pill is-danger">
                {{ keyHealthMeta(key).label }}
              </span>
            </div>

            <div class="ai-wb-key-row-actions">
              <button
                v-if="isKeyDegraded(key)"
                type="button"
                class="ai-wb-ghost-btn is-accent"
                :disabled="busy"
                @click="emit('reset-key-health', provider, key)"
              >
                复位
              </button>
              <button
                type="button"
                class="ai-wb-ghost-btn"
                :disabled="probingKeyId === key.keyId || busy"
                @click="
                  emit(
                    'probe-key',
                    provider,
                    key,
                    defaultProbeTarget().modelId,
                    defaultProbeTarget().capability,
                  )
                "
              >
                {{ probingKeyId === key.keyId ? '测速…' : '检测' }}
              </button>
              <button
                type="button"
                class="ai-icon-btn"
                title="轮换或编辑权重"
                aria-label="编辑密钥"
                :disabled="busy"
                @click="emit('edit-key', provider, key)"
              >
                <Icon name="edit" :size="13" />
              </button>
              <button
                type="button"
                role="switch"
                class="ai-switch is-sm"
                :class="{ 'is-on': key.status === 'ACTIVE' }"
                :aria-checked="key.status === 'ACTIVE'"
                :disabled="busy"
                @click="emit('toggle-key', provider, key)"
              >
                <span class="ai-switch-thumb"></span>
              </button>
              <button
                type="button"
                class="ai-icon-btn is-danger"
                title="删除此密钥"
                aria-label="删除密钥"
                :disabled="busy"
                @click="emit('delete-key', provider, key)"
              >
                <Icon name="trash" :size="13" />
              </button>
            </div>

            <div v-if="key.lastProbeError && key.lastProbeOk === false" class="ai-wb-key-err">
              最近检测失败：{{ key.lastProbeError }}
            </div>
          </div>
        </div>

        <div v-else class="ai-wb-empty-strip">
          <span>该服务商尚未添加 API Key</span>
          <button type="button" class="ai-wb-ghost-btn is-accent" @click="openQuickAddKey">
            <Icon name="plus" :size="13" />立即添加
          </button>
        </div>

        <!-- 零弹窗内联快速追加 Key 条 -->
        <div v-if="quickAddKeyOpen" class="ai-wb-quick-add-row">
          <input
            v-model="quickKeyLabel"
            type="text"
            class="admin-input ai-wb-quick-label"
            maxlength="64"
            placeholder="标签（如备用号 #2）"
          />
          <div class="ai-secret-input-wrap ai-wb-flex-1">
            <input
              v-if="!showQuickKeySecret"
              v-model="quickKeySecret"
              type="password"
              class="admin-input ai-provider-mono-input"
              autocomplete="new-password"
              spellcheck="false"
              placeholder="粘贴新 API Key（sk-...）"
              @keydown.enter.prevent="submitQuickAddKey"
            />
            <input
              v-else
              v-model="quickKeySecret"
              type="text"
              class="admin-input ai-provider-mono-input"
              autocomplete="off"
              spellcheck="false"
              placeholder="粘贴新 API Key（sk-...）"
              @keydown.enter.prevent="submitQuickAddKey"
            />
            <button
              type="button"
              class="ai-secret-eye-btn"
              @click="showQuickKeySecret = !showQuickKeySecret"
            >
              <Icon :name="showQuickKeySecret ? 'eyeOff' : 'eye'" :size="14" />
            </button>
          </div>
          <button
            type="button"
            class="teal-button small"
            :disabled="busy"
            @click="submitQuickAddKey"
          >
            添加
          </button>
          <button
            type="button"
            class="outline-button small"
            @click="
              quickAddKeyOpen = false;
              quickKeySecret = '';
            "
          >
            取消
          </button>
        </div>
      </template>
    </section>

    <!-- 3. API 地址区（Cherry Studio 标志性预览 + 折叠高级项） -->
    <section class="ai-wb-section">
      <div class="ai-wb-section-head">
        <h3>API 地址</h3>
        <button
          type="button"
          class="ai-wb-ghost-btn"
          :aria-expanded="advancedOpen"
          @click="advancedOpen = !advancedOpen"
        >
          <Icon :name="advancedOpen ? 'chevronUp' : 'chevronDown'" :size="13" />
          高级选项（代理 / 超时 / 请求头 / 兼容）
        </button>
      </div>

      <div class="ai-wb-input-action-row">
        <input
          v-model="formBaseUrl"
          type="url"
          class="admin-input ai-provider-mono-input ai-wb-flex-1"
          maxlength="512"
          placeholder="https://api.deepseek.com/v1"
        />
        <button
          v-if="isSaved && hasUnsavedProviderChanges"
          type="button"
          class="outline-button small"
          :disabled="busy"
          @click="handleSaveExistingProvider"
        >
          保存地址
        </button>
      </div>

      <p class="ai-wb-endpoint-preview">
        <span>预览：</span><code>{{ previewChatEndpoint }}</code>
      </p>

      <!-- 默认安静隐藏的高级配置区（零弹窗、零裁切、直接页内展开） -->
      <div v-if="advancedOpen || editingMeta" class="ai-wb-advanced-panel">
        <div class="ai-provider-form-grid">
          <label class="ai-provider-field is-full">
            <span>备注说明</span>
            <input
              v-model="formRemark"
              type="text"
              class="admin-input"
              maxlength="255"
              placeholder="如主力账号、高校额度或用途说明"
            />
          </label>

          <label class="ai-provider-field is-full">
            <span>出站代理地址（可选）</span>
            <input
              v-model="formEgressProxyUrl"
              type="url"
              class="admin-input ai-provider-mono-input"
              maxlength="512"
              placeholder="留空直连"
            />
          </label>

          <label class="ai-provider-field">
            <span>连接超时 (ms)</span>
            <input
              v-model.number="formConnectTimeoutMs"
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
              v-model.number="formReadTimeoutMs"
              type="number"
              min="1000"
              max="300000"
              step="1000"
              class="admin-input"
            />
          </label>

          <label class="ai-provider-field">
            <span>精排协议适配</span>
            <select v-model="compatOptions.rerankAdapter" class="admin-input">
              <option value="OPENAI_COMPAT">标准 OpenAI 兼容 (/rerank)</option>
              <option value="DASHSCOPE">阿里云百炼 DashScope 精排</option>
            </select>
          </label>

          <label class="ai-provider-field">
            <span>Token 上限参数</span>
            <select v-model="compatOptions.tokenParam" class="admin-input">
              <option value="AUTO">自动适配</option>
              <option value="MAX_COMPLETION_TOKENS">max_completion_tokens</option>
              <option value="MAX_TOKENS">max_tokens</option>
            </select>
          </label>

          <label class="ai-provider-field">
            <span>对话路径覆盖</span>
            <input
              v-model="endpointPaths.chatPath"
              type="text"
              class="admin-input ai-provider-mono-input"
              placeholder="默认 /chat/completions"
            />
          </label>

          <label class="ai-provider-field">
            <span>精排路径覆盖</span>
            <input
              v-model="endpointPaths.rerankPath"
              type="text"
              class="admin-input ai-provider-mono-input"
              placeholder="默认 /rerank"
            />
          </label>

          <label class="ai-provider-field">
            <span>向量路径覆盖</span>
            <input
              v-model="endpointPaths.embeddingPath"
              type="text"
              class="admin-input ai-provider-mono-input"
              placeholder="默认 /embeddings"
            />
          </label>

          <label class="ai-provider-field">
            <span>模型列表路径覆盖</span>
            <input
              v-model="endpointPaths.modelsPath"
              type="text"
              class="admin-input ai-provider-mono-input"
              placeholder="默认 /models"
            />
          </label>
        </div>

        <div class="ai-wb-advanced-headers">
          <div class="ai-wb-advanced-subhead">
            <span>自定义扩展请求头</span>
            <div class="ai-wb-section-tools">
              <button type="button" class="ai-wb-ghost-btn" @click="applyOpenRouterHeaderPreset">
                填入 OpenRouter 推荐头
              </button>
              <button type="button" class="ai-wb-ghost-btn is-accent" @click="addExtraHeaderRow">
                <Icon name="plus" :size="12" />添加
              </button>
            </div>
          </div>
          <div v-for="(row, idx) in extraHeaderRows" :key="idx" class="ai-wb-kv-row">
            <input
              v-model="row.key"
              type="text"
              class="admin-input ai-provider-mono-input"
              placeholder="Header 名称"
            />
            <input
              v-model="row.value"
              type="text"
              class="admin-input ai-provider-mono-input"
              placeholder="Header 值"
            />
            <button type="button" class="ai-icon-btn is-danger" @click="removeExtraHeaderRow(idx)">
              <Icon name="trash" :size="13" />
            </button>
          </div>
        </div>

        <div class="ai-wb-compat-checks">
          <label>
            <input v-model="compatOptions.supportsJsonMode" type="checkbox" />
            支持 JSON Mode 结构化输出
          </label>
          <label>
            <input v-model="compatOptions.supportsStreamUsage" type="checkbox" />
            流式返回 Token 用量
          </label>
          <button
            v-if="isSaved"
            type="button"
            class="teal-button small ai-wb-compat-save-btn"
            :disabled="busy"
            @click="handleSaveExistingProvider"
          >
            保存高级配置
          </button>
        </div>
      </div>
    </section>

    <!-- 4. 模型目录区（页内直出：拉取模型 + 搜索筛选 + 开关 + 一键设为路由主力/备用！） -->
    <section class="ai-wb-section">
      <div class="ai-wb-section-head">
        <div class="ai-wb-model-title-group">
          <h3>模型</h3>
          <span v-if="totalModelCount > 0" class="ai-wb-muted-count">
            已启用 {{ enabledModelCount }} / {{ totalModelCount }}
          </span>
          <span v-else class="ai-wb-muted-count">常用推荐</span>
        </div>

        <div class="ai-wb-model-controls">
          <div class="ai-wb-search-inline">
            <Icon name="search" :size="13" />
            <input
              v-model="modelSearch"
              type="search"
              placeholder="筛选模型…"
              aria-label="筛选模型"
            />
          </div>

          <button
            type="button"
            class="outline-button small"
            @click="manualAddOpen = !manualAddOpen"
          >
            <Icon name="plus" :size="13" />添加
          </button>

          <button
            type="button"
            class="teal-button small"
            :disabled="discovering"
            @click="handleDiscoverModels"
          >
            <Icon name="download" :size="13" />{{ discovering ? '获取中…' : '获取模型' }}
          </button>
        </div>
      </div>

      <div v-if="modelError" class="ai-wb-inline-alert is-error">
        <Icon name="alert" :size="14" />
        <span>{{ modelError }}</span>
      </div>
      <div v-else-if="modelNotice" class="ai-wb-inline-alert is-ok">
        <Icon name="circleCheck" :size="14" />
        <span>{{ modelNotice }}</span>
      </div>

      <!-- 手动补充模型内联条 -->
      <div v-if="manualAddOpen" class="ai-wb-quick-add-row">
        <input
          v-model="manualModelId"
          type="text"
          class="admin-input ai-provider-mono-input ai-wb-flex-1"
          placeholder="输入模型 ID，如 deepseek-chat 或 BAAI/bge-m3"
          @keydown.enter.prevent="handleAddManualModel"
        />
        <select v-model="manualCapability" class="admin-input ai-wb-cap-select">
          <option v-for="c in AI_CAPABILITY_OPTIONS" :key="c.code" :value="c.code">
            {{ c.shortLabel }}
          </option>
        </select>
        <input
          v-if="manualCapability === 'EMBEDDING'"
          v-model="manualDimensions"
          type="number"
          min="64"
          max="4096"
          class="admin-input ai-wb-dim-input"
          placeholder="维度"
        />
        <button
          type="button"
          class="teal-button small"
          :disabled="savingModels"
          @click="handleAddManualModel"
        >
          确认添加
        </button>
      </div>

      <!-- 轻量能力筛选条 -->
      <div v-if="effectiveModels.length > 0" class="ai-wb-filter-row">
        <button
          v-for="f in MODEL_FILTERS"
          :key="f.key"
          type="button"
          class="ai-wb-filter-pill"
          :class="{ active: activeModelFilter === f.key }"
          @click="activeModelFilter = f.key"
        >
          {{ f.label }}
        </button>
        <span v-if="usingPresetSuggestionsOnly" class="ai-wb-filter-tip">
          点击「获取模型」可从上游拉取完整列表并按需勾选
        </span>
      </div>

      <!-- 清爽分组模型列表（零卡片套卡片，行高宽敞，支持一键设为路由） -->
      <div v-if="groupedModels.length" class="ai-wb-model-groups">
        <div v-for="group in groupedModels" :key="group.key" class="ai-wb-model-group">
          <div v-if="groupedModels.length > 1" class="ai-wb-group-label">
            {{ group.label }} <span>{{ group.models.length }}</span>
          </div>

          <div class="ai-wb-model-list">
            <div
              v-for="model in group.models"
              :key="model.modelId"
              class="ai-wb-model-row"
              :class="{ 'is-off': !model.enabled }"
            >
              <div class="ai-wb-model-main">
                <code class="ai-wb-model-id" :title="model.modelId">{{ model.modelId }}</code>
                <span v-for="tag in visibleModelTags(model)" :key="tag" class="ai-wb-cap-tag">
                  {{ tag }}
                </span>
                <span
                  v-for="binding in routeBindingsByModel.get(model.modelId) || []"
                  :key="binding.label"
                  class="ai-wb-route-badge"
                  :class="binding.isPrimary ? 'is-primary' : 'is-backup'"
                >
                  {{ binding.label }}
                </span>
              </div>

              <div class="ai-wb-model-actions">
                <span
                  v-if="modelProbeResults[model.modelId]"
                  class="ai-wb-key-pill"
                  :class="modelProbeResults[model.modelId].ok ? 'is-ok' : 'is-danger'"
                >
                  <template v-if="modelProbeResults[model.modelId].ok">
                    {{
                      modelProbeResults[model.modelId].ttftMs ??
                      modelProbeResults[model.modelId].totalMs
                    }}
                    ms
                    <template v-if="modelProbeResults[model.modelId].detectedDimensions">
                      · {{ modelProbeResults[model.modelId].detectedDimensions }}d
                    </template>
                  </template>
                  <template v-else>失败</template>
                </span>

                <!-- 一键设为任意槽位主力 / 备用 -->
                <div class="ai-wb-route-menu-wrap">
                  <button
                    type="button"
                    class="ai-wb-set-route-btn"
                    :disabled="busy"
                    @click.stop="toggleRouteMenu(model.modelId, $event)"
                  >
                    设为路由 <Icon name="chevronDown" :size="12" />
                  </button>

                  <div
                    v-if="openRouteMenuModelId === model.modelId"
                    class="ai-wb-popover-menu is-right is-wide"
                    :class="{ 'is-up': routeMenuFlipUp }"
                    @click.stop
                  >
                    <div class="ai-wb-popover-caption">设为对应能力的主力 (P1)</div>
                    <button
                      v-for="slot in ROUTE_QUICK_SLOTS"
                      :key="slot.capability + '-p1'"
                      type="button"
                      @click="handleQuickBind(model, slot.capability, 'primary')"
                    >
                      <Icon name="sparkles" :size="13" />设为「{{ slot.label }}」主力
                    </button>
                    <div class="ai-wb-popover-divider"></div>
                    <div class="ai-wb-popover-caption">追加为自动降级备用 (P2+)</div>
                    <button
                      type="button"
                      @click="
                        handleQuickBind(model, resolvePrimaryCapabilityForModel(model), 'backup')
                      "
                    >
                      <Icon name="plus" :size="13" />追加为「{{
                        ROUTE_QUICK_SLOTS.find(
                          (s) => s.capability === resolvePrimaryCapabilityForModel(model),
                        )?.label || '主对话'
                      }}」备用节点
                    </button>
                  </div>
                </div>

                <button
                  type="button"
                  class="ai-icon-btn"
                  title="测速该模型"
                  aria-label="测速该模型"
                  :disabled="probingModelId === model.modelId"
                  @click="handleQuickProbeModel(model)"
                >
                  <Icon name="zap" :size="13" />
                </button>

                <button
                  type="button"
                  role="switch"
                  class="ai-switch is-sm"
                  :class="{ 'is-on': model.enabled }"
                  :aria-checked="model.enabled"
                  :title="model.enabled ? '已在目录中启用' : '已停用，点击启用'"
                  :disabled="savingModels"
                  @click="handleToggleModelEnabled(model)"
                >
                  <span class="ai-switch-thumb"></span>
                </button>

                <button
                  v-if="!usingPresetSuggestionsOnly"
                  type="button"
                  class="ai-icon-btn is-danger"
                  title="移出该模型"
                  aria-label="移出该模型"
                  :disabled="savingModels"
                  @click="handleRemoveModel(model)"
                >
                  <Icon name="trash" :size="13" />
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div v-else class="ai-wb-empty-strip">
        <span>暂无匹配模型，可清空筛选或点击右上角「获取模型 / 添加」</span>
      </div>
    </section>

    <!-- CC Switch 风格「先获取上游模型，再搜索筛选勾选」弹窗 -->
    <div
      v-if="discoverModalOpen"
      v-modal="() => (discoverModalOpen = false)"
      class="ui-overlay"
      @click.self="discoverModalOpen = false"
    >
      <div
        class="merchant-modal ai-discover-modal"
        role="dialog"
        aria-modal="true"
        aria-label="获取并勾选上游模型"
      >
        <div class="ai-modal-header">
          <div class="ai-discover-head-brand">
            <AiProviderLogo :preset-code="activePresetCode" :size="30" />
            <div>
              <h2>获取并勾选模型 · {{ providerDisplayName }}</h2>
              <p v-if="discovering" class="ai-discover-head-sub">
                正在连接上游接口拉取实时可用模型列表…
              </p>
              <p v-else-if="discoveredCatalog.length" class="ai-discover-head-sub">
                共获取到 <strong>{{ discoveredCatalog.length }}</strong> 个模型<template
                  v-if="discoveredTotalMs != null"
                >
                  （{{ discoveredTotalMs }} ms）</template
                >· 勾选要加入本平台的模型后确认保存
              </p>
              <p v-else class="ai-discover-head-sub">从上游实时获取模型后按需勾选加入</p>
            </div>
          </div>

          <button
            type="button"
            class="ai-icon-btn"
            aria-label="关闭弹窗"
            @click="discoverModalOpen = false"
          >
            <Icon name="x" :size="16" />
          </button>
        </div>

        <div class="ai-modal-body ai-discover-body">
          <div v-if="discovering" class="ai-discover-state">
            <Icon name="refresh" :size="18" />
            <span>正在获取上游模型列表，请稍候…</span>
          </div>

          <div v-else-if="discoverModalError" class="ai-discover-state is-error" role="alert">
            <Icon name="alert" :size="18" />
            <div class="ai-discover-state-copy">
              <strong>未能获取上游模型列表</strong>
              <span>{{ discoverModalError }}</span>
            </div>
            <div class="ai-discover-state-actions">
              <button type="button" class="outline-button small" @click="handleDiscoverModels">
                重试获取
              </button>
              <button
                type="button"
                class="teal-button small"
                @click="
                  discoverModalOpen = false;
                  manualAddOpen = true;
                "
              >
                改用手动添加
              </button>
            </div>
          </div>

          <template v-else-if="discoveredCatalog.length">
            <!-- 搜索 + 能力筛选 + 当前筛选全选/取消 -->
            <div class="ai-discover-toolbar">
              <div class="ai-wb-search-inline ai-discover-search">
                <Icon name="search" :size="13" />
                <input
                  v-model="discoverSearch"
                  type="search"
                  placeholder="搜索模型 ID，如 deepseek / qwen / bge…"
                  aria-label="搜索上游模型"
                />
              </div>

              <div class="ai-discover-batch-btns">
                <button
                  type="button"
                  class="ai-wb-ghost-btn is-accent"
                  :disabled="!discoverFilteredModels.length"
                  @click="selectAllFilteredDiscovered"
                >
                  全选当前 ({{ discoverFilteredModels.length }})
                </button>
                <button
                  type="button"
                  class="ai-wb-ghost-btn"
                  :disabled="!discoverFilteredModels.length"
                  @click="clearFilteredDiscovered"
                >
                  取消当前
                </button>
              </div>
            </div>

            <div class="ai-wb-filter-row">
              <button
                v-for="f in DISCOVER_FILTERS"
                :key="f.key"
                type="button"
                class="ai-wb-filter-pill"
                :class="{ active: discoverFilter === f.key }"
                @click="discoverFilter = f.key"
              >
                {{ f.label }}
                <template v-if="f.key === 'SELECTED'"> ({{ pickerCheckedIds.size }})</template>
              </button>
            </div>

            <!-- 可滚动勾选清单 -->
            <div v-if="discoverGroupedModels.length" class="ai-discover-list-scroll">
              <div
                v-for="group in discoverGroupedModels"
                :key="group.key"
                class="ai-discover-group"
              >
                <div v-if="discoverGroupedModels.length > 1" class="ai-wb-group-label">
                  {{ group.label }} <span>{{ group.models.length }}</span>
                </div>

                <div class="ai-discover-rows">
                  <button
                    v-for="m in group.models"
                    :key="m.modelId"
                    type="button"
                    role="checkbox"
                    class="ai-discover-row"
                    :class="{ 'is-checked': pickerCheckedIds.has(m.modelId) }"
                    :aria-checked="pickerCheckedIds.has(m.modelId)"
                    @click="togglePickerModel(m.modelId)"
                  >
                    <span
                      class="ai-discover-checkbox"
                      :class="{ 'is-checked': pickerCheckedIds.has(m.modelId) }"
                      aria-hidden="true"
                    >
                      <Icon v-if="pickerCheckedIds.has(m.modelId)" name="check" :size="11" />
                    </span>

                    <div class="ai-discover-row-main">
                      <code class="ai-discover-model-id">{{ m.modelId }}</code>
                      <span v-for="tag in visibleModelTags(m)" :key="tag" class="ai-wb-cap-tag">
                        {{ tag }}
                      </span>
                      <span v-if="formatContextBadge(m.contextLength)" class="ai-discover-ctx-tag">
                        {{ formatContextBadge(m.contextLength) }}
                      </span>
                    </div>

                    <span
                      v-if="savedModelIdSet.has(m.modelId) && pickerCheckedIds.has(m.modelId)"
                      class="ai-discover-row-state is-saved"
                    >
                      已在列表
                    </span>
                    <span
                      v-else-if="savedModelIdSet.has(m.modelId) && !pickerCheckedIds.has(m.modelId)"
                      class="ai-discover-row-state is-remove"
                    >
                      将移出
                    </span>
                    <span
                      v-else-if="pickerCheckedIds.has(m.modelId)"
                      class="ai-discover-row-state is-add"
                    >
                      将新增
                    </span>
                  </button>
                </div>
              </div>
            </div>

            <div v-else class="ai-wb-empty-strip">
              <span>当前搜索或筛选下暂无匹配模型</span>
              <button
                type="button"
                class="ai-wb-ghost-btn is-accent"
                @click="
                  discoverSearch = '';
                  discoverFilter = 'ALL';
                "
              >
                清空筛选
              </button>
            </div>
          </template>

          <div v-else class="ai-discover-state">
            <span>上游返回了空模型列表，你可以关闭弹窗后点击「添加」手动录入模型 ID。</span>
          </div>
        </div>

        <div class="ai-modal-footer ai-discover-footer">
          <div class="ai-discover-footer-summary">
            <span>
              已勾选 <strong>{{ pickerCheckedIds.size }}</strong> 个模型
            </span>
            <span v-if="pickerDelta.added > 0" class="ai-discover-delta is-add">
              +{{ pickerDelta.added }} 新增
            </span>
            <span v-if="pickerDelta.removed > 0" class="ai-discover-delta is-remove">
              -{{ pickerDelta.removed }} 移出
            </span>
            <span v-if="preservedNonCatalogModels.length > 0" class="ai-discover-preserved">
              · 另保留 {{ preservedNonCatalogModels.length }} 个手工模型
            </span>
          </div>

          <div class="ai-discover-footer-actions">
            <button
              type="button"
              class="outline-button small"
              :disabled="discovering || savingModels"
              @click="handleDiscoverModels"
            >
              <Icon name="refresh" :size="13" />重新获取
            </button>
            <button
              type="button"
              class="outline-button small"
              :disabled="savingModels"
              @click="discoverModalOpen = false"
            >
              取消
            </button>
            <button
              type="button"
              class="teal-button small"
              :disabled="discovering || savingModels || !discoveredCatalog.length"
              @click="handleConfirmDiscoverSelection"
            >
              <Icon name="check" :size="13" />{{
                savingModels ? '保存中…' : `确认保存（${finalSelectionCount}）`
              }}
            </button>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
