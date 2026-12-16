<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue';
import AiProviderLogo from './AiProviderLogo.vue';
import AiRoutingPlaygroundDrawer from './AiRoutingPlaygroundDrawer.vue';
import {
  aiProviderApi,
  type AiCapability,
  type AiProviderModelResponseDTO,
  type AiProviderPresetResponseDTO,
  type AiProviderResponseDTO,
  type AiRoutingPolicyResponseDTO,
  type AiRoutingStrategy,
  type UpdateAiRoutingPolicyRequestDTO,
} from '../services/ai-provider-api';
import {
  AI_CAPABILITY_OPTIONS,
  createDefaultRoutingPolicy,
  detectEmbeddingDimensionConflict,
  ensureAllCapabilityPolicies,
  findPresetByCode,
  formatLatencyBadge,
  getSuggestedModelsForCapability,
  inferModelCapabilitiesFromSlug,
  normalizeRoutingPolicyPayload,
  resolveTargetHealthMeta,
  sortEditableRouteTargets,
  type EditableRouteTarget,
} from '../services/ai-provider-helpers';

interface TargetBenchmarkState {
  ok: boolean;
  latencyMs: number | null;
  message: string;
}

interface PickerModelCandidate {
  providerId: string;
  providerName: string;
  presetCode: string;
  modelId: string;
  matched: boolean;
  suggestedDimensions: number | null;
  fromCatalog: boolean;
  alreadyAdded: boolean;
}

interface AutoSaveResult {
  ok: boolean;
  syncStatus?: string;
  message?: string;
}

type AutoSaveFn = (
  capability: AiCapability,
  payload: UpdateAiRoutingPolicyRequestDTO,
) => Promise<AutoSaveResult>;

const STRATEGY_CARDS: readonly {
  code: AiRoutingStrategy;
  title: string;
  summary: string;
  flowIntro: string;
  firstConnectorLabel: string;
  connectorLabel: string;
}[] = [
  {
    code: 'PRIORITY_FAILOVER',
    title: '主备顺序降级',
    summary: '先用 P1 主力，遇欠费、限流或超时自动切到下一个',
    flowIntro: '按 P1 → P2 顺序调用，遇欠费、限流或超时自动无缝切换',
    firstConnectorLabel: '首先调用',
    connectorLabel: '失败 / 402 / 429 / 超时自动切',
  },
  {
    code: 'WEIGHTED_ROUND_ROBIN',
    title: '按比例分流',
    summary: '在启用的模型间按权重均摊请求，故障节点自动跳过',
    flowIntro: '按各模型占比自动分摊流量，异常节点自动绕行',
    firstConnectorLabel: '按权重比例分流',
    connectorLabel: '按比例并行分流',
  },
  {
    code: 'LOWEST_LATENCY',
    title: '自动选最快',
    summary: '实时追踪各模型首字速度，优先发往最快的健康节点',
    flowIntro: '持续统计实时首字延迟，优先调度响应最快的健康模型',
    firstConnectorLabel: '优先发往实测最快节点',
    connectorLabel: '动态择快调度',
  },
  {
    code: 'DRAIN_QUOTA',
    title: '用完额度再切',
    summary: '持续消耗 P1 主力额度，触发 402/429 后再顺延到备用',
    flowIntro: '持续锁定消耗 P1 额度，耗尽或限流后自动顺延至备用',
    firstConnectorLabel: '优先消耗主力额度',
    connectorLabel: '额度耗尽或限流后顺延',
  },
];

const props = withDefaults(
  defineProps<{
    policies: readonly AiRoutingPolicyResponseDTO[];
    providers: readonly AiProviderResponseDTO[];
    presets: readonly AiProviderPresetResponseDTO[];
    busy: boolean;
    preview?: boolean;
    autoSavePolicy?: AutoSaveFn;
  }>(),
  {
    preview: false,
    autoSavePolicy: undefined,
  },
);

const emit = defineEmits<{
  (e: 'save-policy', capability: AiCapability, payload: UpdateAiRoutingPolicyRequestDTO): void;
  (e: 'reset-health', capability: AiCapability): void;
  (e: 'open-model-drawer', providerId: string): void;
  (e: 'benchmark-finished'): void;
  (e: 'go-providers'): void;
}>();

const selectedCapability = ref<AiCapability>('CHAT_MAIN');
const lastHydratedCapability = ref<AiCapability | null>(null);
const playgroundOpen = ref(false);
const advancedParamsOpen = ref(false);
const pickerOpen = ref(false);
const pickerSearch = ref('');
const pickerProviderFilter = ref<string>('ALL');
const customProviderId = ref('');
const customModelInput = ref('');

const validationError = ref('');
const saveState = ref<'idle' | 'pending' | 'saving' | 'saved' | 'degraded' | 'error'>('idle');
const saveStatusHint = ref('');
const benchmarking = ref(false);
const targetBenchmarks = ref<Record<string, TargetBenchmarkState>>({});

// HTML5 拖拽调序状态（参考 CC Switch 故障转移队列）
const draggingIndex = ref<number | null>(null);
const dragOverIndex = ref<number | null>(null);

let localSeq = 0;
let inFlightSaves = 0;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let savedToastTimer: ReturnType<typeof setTimeout> | null = null;

const draft = reactive<{
  strategy: AiRoutingStrategy;
  maxAttempts: number;
  firstTokenTimeoutMs: number;
  fallbackToEnv: boolean;
  cbFailureThreshold: number;
  cbCooldownSeconds: number;
  envFallbackAvailable: boolean;
  targets: EditableRouteTarget[];
}>({
  strategy: 'PRIORITY_FAILOVER',
  maxAttempts: 3,
  firstTokenTimeoutMs: 15000,
  fallbackToEnv: true,
  cbFailureThreshold: 3,
  cbCooldownSeconds: 20,
  envFallbackAvailable: true,
  targets: [],
});

const normalizedPolicies = computed(() => ensureAllCapabilityPolicies(props.policies));

const activePolicyFromProps = computed(
  () =>
    normalizedPolicies.value.find((p) => p.capability === selectedCapability.value) ||
    createDefaultRoutingPolicy(selectedCapability.value),
);

const currentCapabilityMeta = computed(
  () =>
    AI_CAPABILITY_OPTIONS.find((item) => item.code === selectedCapability.value) ||
    AI_CAPABILITY_OPTIONS[0],
);

const currentStrategyCard = computed(
  () => STRATEGY_CARDS.find((s) => s.code === draft.strategy) || STRATEGY_CARDS[0],
);

const isSequentialStrategy = computed(
  () => draft.strategy === 'PRIORITY_FAILOVER' || draft.strategy === 'DRAIN_QUOTA',
);

const isWeightedStrategy = computed(() => draft.strategy === 'WEIGHTED_ROUND_ROBIN');
const enabledTargets = computed(() => draft.targets.filter((t) => t.enabled));

const providerById = computed(() => {
  const map = new Map<string, AiProviderResponseDTO>();
  for (const p of props.providers || []) {
    map.set(p.providerId, p);
  }
  return map;
});

// 顶部当前路由模式徽标：一眼看清是「直连单模型」还是「自动故障转移队列」
const activeModeBadge = computed<{ label: string; tone: string }>(() => {
  const count = enabledTargets.value.length;
  if (count === 0) {
    return {
      label: selectedCapability.value === 'CHAT_FAST' ? '复用主对话' : '环境变量基线',
      tone: 'is-muted',
    };
  }
  if (count === 1) {
    return { label: '直连单模型', tone: 'is-direct' };
  }
  if (draft.strategy === 'PRIORITY_FAILOVER') {
    return { label: `故障转移队列 · ${count} 级`, tone: 'is-queue' };
  }
  if (draft.strategy === 'DRAIN_QUOTA') {
    return { label: `额度顺延队列 · ${count} 级`, tone: 'is-queue' };
  }
  if (draft.strategy === 'WEIGHTED_ROUND_ROBIN') {
    return { label: `按比例分流 · ${count} 节点`, tone: 'is-queue' };
  }
  return { label: `择快调度 · ${count} 节点`, tone: 'is-queue' };
});

function clearDebounceTimer() {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
}

function hydrateDraftFromPolicy(
  policy: AiRoutingPolicyResponseDTO,
  options: { preserveUiState?: boolean } = {},
) {
  validationError.value = '';
  if (!options.preserveUiState) {
    targetBenchmarks.value = {};
    pickerSearch.value = '';
    pickerProviderFilter.value = 'ALL';
    saveState.value = 'idle';
    saveStatusHint.value = '';
  }

  draft.strategy = policy.strategy || 'PRIORITY_FAILOVER';
  draft.maxAttempts = Number(policy.maxAttempts || 3);
  draft.firstTokenTimeoutMs = Number(policy.firstTokenTimeoutMs || 15000);
  draft.fallbackToEnv = Boolean(policy.fallbackToEnv);
  draft.cbFailureThreshold = Number(policy.cbFailureThreshold || 3);
  draft.cbCooldownSeconds = Number(policy.cbCooldownSeconds || 20);
  draft.envFallbackAvailable = policy.envFallbackAvailable !== false;

  const sorted = sortEditableRouteTargets(policy.targets || []);
  draft.targets = sorted.map((t) => ({
    localKey: t.targetId || `local-${++localSeq}`,
    targetId: t.targetId || '',
    providerId: t.providerId,
    providerName: t.providerName || providerById.value.get(t.providerId)?.name || t.providerId,
    providerStatus: t.providerStatus || providerById.value.get(t.providerId)?.status || 'ENABLED',
    upstreamModel: t.upstreamModel || '',
    priority: Math.max(1, Math.min(1000, Number(t.priority || 10))),
    weight: Math.max(1, Math.min(1000, Number(t.weight || 100))),
    dimensionsInput: t.dimensions != null && t.dimensions > 0 ? String(t.dimensions) : '',
    enabled: Boolean(t.enabled),
    activeKeyCount: Number(
      providerById.value.get(t.providerId)?.activeKeyCount ?? t.activeKeyCount ?? 0,
    ),
    healthState: t.healthState || 'UNKNOWN',
    ewmaTtftMs: t.ewmaTtftMs != null && t.ewmaTtftMs > 0 ? t.ewmaTtftMs : null,
    failoverCount: Number(t.failoverCount || 0),
  }));

  if (!options.preserveUiState) {
    // 队列为空且已有接入厂商时，参考 CC Switch 自动展开「可一键加入队列的模型」
    pickerOpen.value = draft.targets.length === 0 && props.providers.length > 0;
  }

  const defaultProvider =
    props.providers.find((p) => p.status === 'ENABLED') || props.providers[0] || null;
  if (!customProviderId.value || !providerById.value.has(customProviderId.value)) {
    customProviderId.value = defaultProvider?.providerId || '';
  }
  customModelInput.value = '';
  lastHydratedCapability.value = policy.capability;
}

watch(
  [activePolicyFromProps, () => props.providers.length],
  ([policy]) => {
    const switchingCap = lastHydratedCapability.value !== policy.capability;
    if (switchingCap) {
      hydrateDraftFromPolicy(policy, { preserveUiState: false });
      return;
    }
    // 同槽位静默刷新时：若有正在输入的防抖或保存请求进行中，不打断用户输入；否则平滑同步服务端健康元数据且保持选模器展开状态
    if (inFlightSaves > 0 || debounceTimer) return;
    hydrateDraftFromPolicy(policy, { preserveUiState: true });
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  clearDebounceTimer();
  if (savedToastTimer) {
    clearTimeout(savedToastTimer);
    savedToastTimer = null;
  }
});

async function selectCapability(cap: AiCapability) {
  if (selectedCapability.value === cap) return;
  if (debounceTimer) {
    await flushPendingDebounce();
  }
  selectedCapability.value = cap;
}

function syncPrioritiesForStrategy() {
  if (isSequentialStrategy.value) {
    draft.targets.forEach((row, idx) => {
      row.priority = Math.min(1000, (idx + 1) * 10);
    });
  } else {
    draft.targets.forEach((row) => {
      row.priority = 10;
    });
  }
}

async function persistNow() {
  clearDebounceTimer();
  syncPrioritiesForStrategy();
  const cap = selectedCapability.value;
  const check = normalizeRoutingPolicyPayload({
    capability: cap,
    strategy: draft.strategy,
    maxAttempts: draft.maxAttempts,
    firstTokenTimeoutMs: draft.firstTokenTimeoutMs,
    fallbackToEnv: draft.fallbackToEnv,
    cbFailureThreshold: draft.cbFailureThreshold,
    cbCooldownSeconds: draft.cbCooldownSeconds,
    targets: draft.targets,
  });
  if (!check.valid || !check.payload) {
    validationError.value = check.error;
    saveState.value = 'error';
    saveStatusHint.value = check.error;
    return;
  }
  validationError.value = '';

  if (!props.autoSavePolicy) {
    emit('save-policy', cap, check.payload);
    return;
  }

  inFlightSaves += 1;
  saveState.value = 'saving';
  saveStatusHint.value = '正在热同步…';
  try {
    const res = await props.autoSavePolicy(cap, check.payload);
    if (!res.ok) {
      saveState.value = 'error';
      saveStatusHint.value = res.message || '同步失败，请重试';
      return;
    }
    if (res.syncStatus === 'DEGRADED') {
      saveState.value = 'degraded';
      saveStatusHint.value = '已保存，热同步降级';
    } else {
      saveState.value = 'saved';
      saveStatusHint.value = '已实时生效';
      if (savedToastTimer) clearTimeout(savedToastTimer);
      savedToastTimer = setTimeout(() => {
        if (saveState.value === 'saved') {
          saveState.value = 'idle';
          saveStatusHint.value = '';
        }
      }, 2600);
    }
  } finally {
    inFlightSaves = Math.max(0, inFlightSaves - 1);
  }
}

function scheduleDebouncedSave() {
  validationError.value = '';
  saveState.value = 'pending';
  saveStatusHint.value = '输入完自动生效…';
  clearDebounceTimer();
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    void persistNow();
  }, 650);
}

async function flushPendingDebounce() {
  if (!debounceTimer && saveState.value !== 'pending') return;
  await persistNow();
}

function chooseStrategy(code: AiRoutingStrategy) {
  if (draft.strategy === code) return;
  draft.strategy = code;
  syncPrioritiesForStrategy();
  void persistNow();
}

function moveStep(index: number, direction: 'up' | 'down') {
  const targetIdx = direction === 'up' ? index - 1 : index + 1;
  if (targetIdx < 0 || targetIdx >= draft.targets.length) return;
  const copy = [...draft.targets];
  const [item] = copy.splice(index, 1);
  copy.splice(targetIdx, 0, item);
  draft.targets = copy;
  void persistNow();
}

// CC Switch 一键「设为主力 (P1)」：立刻顶到队列首位并热同步
function promoteToPrimary(index: number) {
  if (index <= 0 || index >= draft.targets.length) return;
  const copy = [...draft.targets];
  const [item] = copy.splice(index, 1);
  item.enabled = true;
  copy.unshift(item);
  draft.targets = copy;
  void persistNow();
}

function toggleStepEnabled(row: EditableRouteTarget) {
  row.enabled = !row.enabled;
  void persistNow();
}

function removeStep(index: number) {
  draft.targets.splice(index, 1);
  void persistNow();
}

function toggleFallbackToEnv() {
  draft.fallbackToEnv = !draft.fallbackToEnv;
  void persistNow();
}

// 拖拽调序处理
function onDragStart(index: number, event: DragEvent) {
  if (!isSequentialStrategy.value || draft.targets.length <= 1) return;
  draggingIndex.value = index;
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', String(index));
  }
}

function onDragOver(index: number, event: DragEvent) {
  if (draggingIndex.value === null || draggingIndex.value === index) return;
  event.preventDefault();
  if (event.dataTransfer) {
    event.dataTransfer.dropEffect = 'move';
  }
  dragOverIndex.value = index;
}

function onDrop(index: number, event: DragEvent) {
  event.preventDefault();
  const from = draggingIndex.value;
  draggingIndex.value = null;
  dragOverIndex.value = null;
  if (from === null || from === index || from < 0 || from >= draft.targets.length) return;
  const copy = [...draft.targets];
  const [moved] = copy.splice(from, 1);
  copy.splice(index, 0, moved);
  draft.targets = copy;
  void persistNow();
}

function onDragEnd() {
  draggingIndex.value = null;
  dragOverIndex.value = null;
}

// Magpie 路由组总览条：每个槽位直接展示当前生效主力模型 + 品牌 Logo + 模式标签
function groupSummaryFor(cap: AiCapability): {
  configured: boolean;
  modeTag: string;
  primaryModel: string;
  primaryPresetCode: string;
  fallbackLabel: string;
} {
  const isCurrent = cap === selectedCapability.value;
  const policy = normalizedPolicies.value.find((p) => p.capability === cap);
  const targets = isCurrent
    ? draft.targets.filter((t) => t.enabled)
    : sortEditableRouteTargets(policy?.targets || []).filter((t) => t.enabled);
  const strategy = isCurrent ? draft.strategy : policy?.strategy || 'PRIORITY_FAILOVER';

  if (targets.length === 0) {
    return {
      configured: false,
      modeTag: cap === 'CHAT_FAST' ? '复用' : '.env',
      primaryModel: '',
      primaryPresetCode: 'custom',
      fallbackLabel: cap === 'CHAT_FAST' ? '跟随「主对话」路由' : '使用 .env 基线',
    };
  }

  const first = targets[0];
  let modeTag = '直连';
  if (targets.length > 1) {
    if (strategy === 'WEIGHTED_ROUND_ROBIN') modeTag = `分流×${targets.length}`;
    else if (strategy === 'LOWEST_LATENCY') modeTag = `择快×${targets.length}`;
    else modeTag = `1+${targets.length - 1}备`;
  }
  return {
    configured: true,
    modeTag,
    primaryModel: first.upstreamModel,
    primaryPresetCode: presetCodeForProviderId(first.providerId),
    fallbackLabel: '',
  };
}

function presetCodeForProviderId(providerId: string): string {
  return providerById.value.get(providerId)?.presetCode || 'custom';
}

function providerNameForId(providerId: string): string {
  return providerById.value.get(providerId)?.name || providerId;
}

// 计算加权分流时的实时百分比
const totalEnabledWeight = computed(() => {
  let sum = 0;
  for (const t of draft.targets) {
    if (t.enabled) sum += Math.max(1, Number(t.weight || 100));
  }
  return sum;
});

function sharePercentForRow(row: EditableRouteTarget): number {
  if (!row.enabled || totalEnabledWeight.value <= 0) return 0;
  return Math.round((Math.max(1, Number(row.weight || 100)) / totalEnabledWeight.value) * 100);
}

// 计算最低延迟模式下的当前最快节点
const fastestLocalKey = computed(() => {
  let bestKey = '';
  let bestMs = Number.POSITIVE_INFINITY;
  for (const row of draft.targets) {
    if (!row.enabled) continue;
    const ms = effectiveRowLatencyMs(row);
    if (ms != null && ms > 0 && ms < bestMs) {
      bestMs = ms;
      bestKey = row.localKey;
    }
  }
  return bestKey;
});

function effectiveRowLatencyMs(row: EditableRouteTarget): number | null {
  const bench = targetBenchmarks.value[row.localKey];
  if (bench?.ok && bench.latencyMs != null && bench.latencyMs > 0) return bench.latencyMs;
  if (row.ewmaTtftMs != null && row.ewmaTtftMs > 0) return Math.round(row.ewmaTtftMs);
  return null;
}

const maxBenchLatencyMs = computed(() => {
  let max = 0;
  for (const item of Object.values(targetBenchmarks.value)) {
    if (item.ok && item.latencyMs != null && item.latencyMs > max) {
      max = item.latencyMs;
    }
  }
  return max;
});

function benchBarPct(localKey: string): number {
  const item = targetBenchmarks.value[localKey];
  if (!item?.ok || item.latencyMs == null || maxBenchLatencyMs.value <= 0) return 0;
  return Math.max(14, Math.min(100, Math.round((item.latencyMs / maxBenchLatencyMs.value) * 100)));
}

const hasSortableBenchmarks = computed(() => {
  const okCount = draft.targets.filter(
    (t) => targetBenchmarks.value[t.localKey]?.ok && targetBenchmarks.value[t.localKey]?.latencyMs,
  ).length;
  return okCount >= 2;
});

function reorderByFastest() {
  draft.targets = [...draft.targets].sort((a, b) => {
    const ba = targetBenchmarks.value[a.localKey];
    const bb = targetBenchmarks.value[b.localKey];
    const la = ba?.ok && ba.latencyMs != null ? ba.latencyMs : Number.MAX_SAFE_INTEGER;
    const lb = bb?.ok && bb.latencyMs != null ? bb.latencyMs : Number.MAX_SAFE_INTEGER;
    return la - lb;
  });
  void persistNow();
}

// 顺序模式下计算启用节点的 P1 / P2 / P3 顺位号
function enabledRankOf(row: EditableRouteTarget): number {
  if (!row.enabled) return 0;
  let rank = 0;
  for (const item of draft.targets) {
    if (item.enabled) rank += 1;
    if (item.localKey === row.localKey) return rank;
  }
  return 0;
}

const embeddingDimensionNotice = computed(() => {
  if (selectedCapability.value !== 'EMBEDDING') return '';
  return detectEmbeddingDimensionConflict(draft.targets);
});

// ---------- CC Switch 风格内联「可一键加入队列的模型」分组选择器 ----------
function modelMatchesCapability(caps: readonly string[], capability: AiCapability): boolean {
  if (caps.includes(capability)) return true;
  if (capability === 'CHAT_FAST' && caps.includes('CHAT_MAIN')) return true;
  if (capability === 'CHAT_MAIN' && caps.includes('CHAT_FAST')) return true;
  return false;
}

const existingPairSet = computed(
  () => new Set(draft.targets.map((t) => `${t.providerId}::${t.upstreamModel}`)),
);

const allPickerGroups = computed(() => {
  const q = pickerSearch.value.trim().toLowerCase();
  const cap = selectedCapability.value;
  const groups: {
    provider: AiProviderResponseDTO;
    items: PickerModelCandidate[];
  }[] = [];

  for (const provider of props.providers || []) {
    const items: PickerModelCandidate[] = [];
    const seen = new Set<string>();
    const catalog = (provider.models || []).filter((m: AiProviderModelResponseDTO) => m.enabled);

    for (const m of catalog) {
      const id = String(m.modelId || '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const caps =
        m.capabilities && m.capabilities.length
          ? m.capabilities
          : inferModelCapabilitiesFromSlug(id).capabilities;
      const matched = modelMatchesCapability(caps, cap);
      if (q && !id.toLowerCase().includes(q) && !provider.name.toLowerCase().includes(q)) continue;
      items.push({
        providerId: provider.providerId,
        providerName: provider.name,
        presetCode: provider.presetCode || 'custom',
        modelId: id,
        matched,
        suggestedDimensions:
          m.suggestedDimensions ?? inferModelCapabilitiesFromSlug(id).suggestedDimensions,
        fromCatalog: true,
        alreadyAdded: existingPairSet.value.has(`${provider.providerId}::${id}`),
      });
    }

    if (items.length === 0) {
      const preset = findPresetByCode(props.presets, provider.presetCode);
      const presetModels = getSuggestedModelsForCapability(preset, cap);
      for (const id of presetModels) {
        if (!id || seen.has(id)) continue;
        seen.add(id);
        if (q && !id.toLowerCase().includes(q) && !provider.name.toLowerCase().includes(q))
          continue;
        items.push({
          providerId: provider.providerId,
          providerName: provider.name,
          presetCode: provider.presetCode || 'custom',
          modelId: id,
          matched: true,
          suggestedDimensions: inferModelCapabilitiesFromSlug(id).suggestedDimensions,
          fromCatalog: false,
          alreadyAdded: existingPairSet.value.has(`${provider.providerId}::${id}`),
        });
      }
    }

    items.sort((a, b) => Number(b.matched) - Number(a.matched));
    if (items.length > 0) {
      groups.push({ provider, items });
    }
  }
  return groups;
});

// 仅展示实际存在候选模型的厂商过滤胶囊，杜绝点击后落空
const pickerProviderTabs = computed(() => allPickerGroups.value.map((g) => g.provider));

const pickerGroups = computed(() => {
  if (
    pickerProviderFilter.value === 'ALL' ||
    !pickerProviderTabs.value.some((p) => p.providerId === pickerProviderFilter.value)
  ) {
    return allPickerGroups.value;
  }
  return allPickerGroups.value.filter((g) => g.provider.providerId === pickerProviderFilter.value);
});

function toggleModelInChain(item: PickerModelCandidate) {
  const existingIdx = draft.targets.findIndex(
    (t) => t.providerId === item.providerId && t.upstreamModel === item.modelId,
  );
  if (existingIdx >= 0) {
    draft.targets.splice(existingIdx, 1);
    void persistNow();
    return;
  }
  addModelToChain(item.providerId, item.modelId, item.suggestedDimensions);
}

function addModelToChain(
  providerId: string,
  modelId: string,
  suggestedDimensions: number | null = null,
) {
  const cleanModel = modelId.trim();
  if (!providerId || !cleanModel) {
    validationError.value = '请选择服务商并填入模型 ID';
    return;
  }
  const provider = providerById.value.get(providerId);
  const dims =
    selectedCapability.value === 'EMBEDDING' && suggestedDimensions && suggestedDimensions >= 64
      ? String(suggestedDimensions)
      : '';

  draft.targets.push({
    localKey: `local-${++localSeq}`,
    targetId: '',
    providerId,
    providerName: provider?.name || providerId,
    providerStatus: provider?.status || 'ENABLED',
    upstreamModel: cleanModel,
    priority: isSequentialStrategy.value ? Math.min(1000, (draft.targets.length + 1) * 10) : 10,
    weight: 100,
    dimensionsInput: dims,
    enabled: true,
    activeKeyCount: Number(provider?.activeKeyCount || 0),
    healthState: 'UNKNOWN',
    ewmaTtftMs: null,
    failoverCount: 0,
  });
  customModelInput.value = '';
  void persistNow();
}

function addCustomModelToChain() {
  if (!customProviderId.value) {
    validationError.value = '请先选择一个已接入的服务商';
    return;
  }
  const id = customModelInput.value.trim();
  if (!id) {
    validationError.value = '请输入自定义模型 ID';
    return;
  }
  const inferred = inferModelCapabilitiesFromSlug(id);
  addModelToChain(customProviderId.value, id, inferred.suggestedDimensions);
}

// ---------- 全链路一键测速 ----------
async function handleBenchmarkAllTargets() {
  if (benchmarking.value || props.busy) return;
  const targetsToTest = draft.targets.filter((t) => t.enabled);
  if (!targetsToTest.length) return;
  benchmarking.value = true;
  try {
    const queue = [...targetsToTest];
    const worker = async () => {
      while (queue.length) {
        const row = queue.shift();
        if (!row) return;
        const provider = providerById.value.get(row.providerId);
        if (!provider) continue;
        const activeKey =
          (provider.keys || []).find((k) => k.status === 'ACTIVE') || (provider.keys || [])[0];
        if (!activeKey) {
          targetBenchmarks.value = {
            ...targetBenchmarks.value,
            [row.localKey]: { ok: false, latencyMs: null, message: '无可用 Key' },
          };
          continue;
        }
        try {
          if (props.preview) {
            targetBenchmarks.value = {
              ...targetBenchmarks.value,
              [row.localKey]: {
                ok: true,
                latencyMs: 220 + Math.round(Math.random() * 240),
                message: '连接正常',
              },
            };
          } else {
            const dimNum = Number(row.dimensionsInput);
            const res = await aiProviderApi.probeProvider({
              capability: selectedCapability.value,
              providerId: provider.providerId,
              keyId: activeKey.keyId,
              protocol: 'OPENAI_COMPAT',
              baseUrl: provider.baseUrl,
              egressProxyUrl: provider.egressProxyUrl || '',
              apiKey: '',
              model: row.upstreamModel,
              timeoutMs: 12000,
              dimensions:
                selectedCapability.value === 'EMBEDDING' && Number.isFinite(dimNum) && dimNum >= 64
                  ? Math.round(dimNum)
                  : null,
              extraHeaders: provider.extraHeaders || {},
              endpointPaths: provider.endpointPaths || {},
              compatOptions: provider.compatOptions || {},
            });
            targetBenchmarks.value = {
              ...targetBenchmarks.value,
              [row.localKey]: {
                ok: res.ok,
                latencyMs: res.ok ? Math.round(res.ttftMs ?? res.totalMs ?? 0) : null,
                message: res.safeMessage || (res.ok ? '正常' : '失败'),
              },
            };
          }
        } catch (err: unknown) {
          const e = err as { message?: string };
          targetBenchmarks.value = {
            ...targetBenchmarks.value,
            [row.localKey]: { ok: false, latencyMs: null, message: e?.message || '探活失败' },
          };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, targetsToTest.length) }, () => worker()));
    emit('benchmark-finished');
  } finally {
    benchmarking.value = false;
  }
}
</script>

<template>
  <div class="ai-provider-routing-stack">
    <!-- 1. Magpie 风格 5 大路由组总览切页条：一眼看清每个业务场景当前跑的是哪家模型 -->
    <div class="ai-cap-segment-bar" role="tablist" aria-label="AI 路由组总览切换">
      <button
        v-for="cap in AI_CAPABILITY_OPTIONS"
        :key="cap.code"
        type="button"
        role="tab"
        class="ai-cap-segment-item"
        :class="{ active: selectedCapability === cap.code }"
        :aria-selected="selectedCapability === cap.code"
        :title="cap.description"
        @click="selectCapability(cap.code)"
      >
        <div class="ai-cap-segment-top">
          <Icon :name="cap.icon" :size="14" />
          <strong>{{ cap.shortLabel }}</strong>
          <span
            class="ai-cap-mode-chip"
            :class="{ 'is-configured': groupSummaryFor(cap.code).configured }"
          >
            {{ groupSummaryFor(cap.code).modeTag }}
          </span>
        </div>

        <div
          class="ai-cap-segment-model"
          :class="{ 'is-configured': groupSummaryFor(cap.code).configured }"
        >
          <template v-if="groupSummaryFor(cap.code).configured">
            <AiProviderLogo
              :preset-code="groupSummaryFor(cap.code).primaryPresetCode"
              :size="16"
              variant="plain"
            />
            <code>{{ groupSummaryFor(cap.code).primaryModel }}</code>
          </template>
          <template v-else>
            <i class="ai-cap-mini-dot"></i>
            <span>{{ groupSummaryFor(cap.code).fallbackLabel }}</span>
          </template>
        </div>
      </button>
    </div>

    <!-- 2. CC Switch × Magpie 即时故障转移与路由工作台（左 66% 拖拽队列 + 右 34% 调度策略与实时同步状态） -->
    <div class="ai-routing-workbench">
      <section class="ai-flow-card">
        <header class="ai-flow-card-head">
          <div class="ai-flow-head-copy">
            <div class="ai-flow-head-title-row">
              <h3>{{ currentCapabilityMeta.shortLabel }} · 路由执行链路</h3>
              <span class="ai-flow-mode-pill" :class="activeModeBadge.tone">
                {{ activeModeBadge.label }}
              </span>
            </div>
            <p>{{ currentStrategyCard.flowIntro }}</p>
          </div>

          <div class="ai-flow-head-tools">
            <button
              v-if="hasSortableBenchmarks && isSequentialStrategy"
              type="button"
              class="ai-wb-ghost-btn is-accent"
              :disabled="busy"
              @click="reorderByFastest"
            >
              按实测最快排序
            </button>
            <button
              type="button"
              class="outline-button small"
              :disabled="benchmarking || busy || !draft.targets.some((t) => t.enabled)"
              @click="handleBenchmarkAllTargets"
            >
              <Icon name="zap" :size="13" />{{ benchmarking ? '测速中…' : '测速对比' }}
            </button>
            <button
              type="button"
              class="outline-button small"
              :disabled="busy"
              @click="playgroundOpen = true"
            >
              <Icon name="activity" :size="13" />模拟演练
            </button>
          </div>
        </header>

        <div
          v-if="selectedCapability === 'EMBEDDING' && embeddingDimensionNotice"
          class="ai-provider-embedding-banner is-conflict"
          role="alert"
        >
          <Icon name="alert" :size="15" />
          <span>{{ embeddingDimensionNotice }}</span>
        </div>

        <!-- 垂直所见即所得流程画布 -->
        <div class="ai-flow-canvas">
          <!-- 入口起点 -->
          <div class="ai-flow-start-node">
            <span class="ai-flow-start-dot"></span>
            <span>当用户发起「{{ currentCapabilityMeta.shortLabel }}」请求</span>
          </div>

          <!-- 生效中的队列节点：支持拖拽调序、一键设为主力、开关、移出，所有操作实时热生效 -->
          <template v-if="draft.targets.length">
            <template v-for="(row, idx) in draft.targets" :key="row.localKey">
              <div class="ai-flow-connector">
                <span class="ai-flow-line"></span>
                <span class="ai-flow-conn-pill">
                  {{
                    idx === 0
                      ? currentStrategyCard.firstConnectorLabel
                      : currentStrategyCard.connectorLabel
                  }}
                </span>
              </div>

              <div
                class="ai-flow-node"
                :class="{
                  'is-off': !row.enabled,
                  'is-draggable': isSequentialStrategy && draft.targets.length > 1,
                  'is-dragging': draggingIndex === idx,
                  'is-drag-over': dragOverIndex === idx && draggingIndex !== idx,
                }"
                :draggable="isSequentialStrategy && draft.targets.length > 1"
                @dragstart="onDragStart(idx, $event)"
                @dragover="onDragOver(idx, $event)"
                @drop="onDrop(idx, $event)"
                @dragend="onDragEnd"
              >
                <div class="ai-flow-node-left">
                  <!-- 拖拽手柄（顺序模式多节点时显现） -->
                  <span
                    v-if="isSequentialStrategy && draft.targets.length > 1"
                    class="ai-flow-drag-grip"
                    title="上下拖动可调整故障转移顺位"
                    aria-hidden="true"
                  >
                    <i></i><i></i><i></i><i></i><i></i><i></i>
                  </span>

                  <!-- 定宽顺位 / 占比 / 最快徽标：确保上下品牌 Logo 垂直一条线 -->
                  <span
                    v-if="isSequentialStrategy"
                    class="ai-flow-rank-badge"
                    :class="
                      !row.enabled
                        ? 'is-muted'
                        : enabledRankOf(row) === 1
                          ? 'is-first'
                          : 'is-backup'
                    "
                  >
                    <template v-if="!row.enabled">已停用</template>
                    <template v-else-if="enabledRankOf(row) === 1">P1 主力</template>
                    <template v-else>P{{ enabledRankOf(row) }} 备选</template>
                  </span>

                  <span
                    v-else-if="isWeightedStrategy"
                    class="ai-flow-rank-badge"
                    :class="row.enabled ? 'is-first' : 'is-muted'"
                  >
                    {{ row.enabled ? `${sharePercentForRow(row)}%` : '已停用' }}
                  </span>

                  <span
                    v-else
                    class="ai-flow-rank-badge"
                    :class="
                      !row.enabled
                        ? 'is-muted'
                        : fastestLocalKey === row.localKey
                          ? 'is-fastest'
                          : 'is-backup'
                    "
                  >
                    <template v-if="!row.enabled">已停用</template>
                    <template v-else-if="fastestLocalKey === row.localKey">⚡ 最快</template>
                    <template v-else>候选</template>
                  </span>

                  <AiProviderLogo
                    :preset-code="presetCodeForProviderId(row.providerId)"
                    :size="30"
                  />

                  <div class="ai-flow-node-info">
                    <div class="ai-flow-node-title">
                      <code class="ai-flow-model-name">{{ row.upstreamModel }}</code>
                      <span class="ai-flow-provider-name">{{
                        providerNameForId(row.providerId)
                      }}</span>
                      <span
                        v-if="row.providerStatus === 'DISABLED' || row.activeKeyCount <= 0"
                        class="ai-wb-key-pill is-warn"
                      >
                        {{ row.providerStatus === 'DISABLED' ? '厂商已停用' : '无可用 Key' }}
                      </span>
                    </div>

                    <div class="ai-flow-node-sub">
                      <span
                        class="ai-provider-key-health"
                        :class="resolveTargetHealthMeta(row.healthState).badgeClass"
                      >
                        {{ resolveTargetHealthMeta(row.healthState).label }}
                      </span>
                      <span v-if="effectiveRowLatencyMs(row) != null" class="ai-wb-key-pill is-ok">
                        {{ formatLatencyBadge(effectiveRowLatencyMs(row)) }}
                      </span>
                      <span
                        v-else-if="
                          targetBenchmarks[row.localKey] && !targetBenchmarks[row.localKey].ok
                        "
                        class="ai-wb-key-pill is-danger"
                      >
                        {{ targetBenchmarks[row.localKey].message }}
                      </span>
                    </div>
                  </div>
                </div>

                <div class="ai-flow-node-right">
                  <!-- CC Switch 一键「设为主力」：任意备用节点点一下立刻升为 P1 并热生效 -->
                  <button
                    v-if="isSequentialStrategy && idx > 0"
                    type="button"
                    class="ai-flow-promote-btn"
                    title="立刻升为 P1 主力模型"
                    :disabled="busy"
                    @click="promoteToPrimary(idx)"
                  >
                    <Icon name="arrowUp" :size="12" />设为主力
                  </button>

                  <!-- 仅在按比例分流时显示权重框 -->
                  <label
                    v-if="isWeightedStrategy"
                    class="ai-flow-inline-num"
                    title="分流权重（自动按总和换算百分比）"
                  >
                    <span>权重</span>
                    <input
                      v-model.number="row.weight"
                      type="number"
                      min="1"
                      max="1000"
                      @input="scheduleDebouncedSave"
                      @blur="flushPendingDebounce"
                      @keydown.enter.prevent="flushPendingDebounce"
                    />
                  </label>

                  <!-- 仅在向量检索槽位显示维度框 -->
                  <label
                    v-if="selectedCapability === 'EMBEDDING'"
                    class="ai-flow-inline-num"
                    title="输出向量维度（须与 Milvus 保持一致）"
                  >
                    <span>维度</span>
                    <input
                      v-model="row.dimensionsInput"
                      type="number"
                      min="64"
                      max="4096"
                      placeholder="默认"
                      @input="scheduleDebouncedSave"
                      @blur="flushPendingDebounce"
                      @keydown.enter.prevent="flushPendingDebounce"
                    />
                  </label>

                  <!-- 顺序模式无障碍上下微调按钮 -->
                  <template v-if="isSequentialStrategy && draft.targets.length > 1">
                    <button
                      type="button"
                      class="ai-icon-btn"
                      title="上移一位"
                      aria-label="上移一位"
                      :disabled="idx === 0 || busy"
                      @click="moveStep(idx, 'up')"
                    >
                      <Icon name="chevronUp" :size="14" />
                    </button>
                    <button
                      type="button"
                      class="ai-icon-btn"
                      title="下移一位"
                      aria-label="下移一位"
                      :disabled="idx === draft.targets.length - 1 || busy"
                      @click="moveStep(idx, 'down')"
                    >
                      <Icon name="chevronDown" :size="14" />
                    </button>
                  </template>

                  <button
                    type="button"
                    role="switch"
                    class="ai-switch is-sm"
                    :class="{ 'is-on': row.enabled }"
                    :aria-checked="row.enabled"
                    :aria-label="`开关模型 ${row.upstreamModel}`"
                    @click="toggleStepEnabled(row)"
                  >
                    <span class="ai-switch-thumb"></span>
                  </button>

                  <button
                    type="button"
                    class="ai-icon-btn is-danger"
                    title="移出队列"
                    aria-label="移出队列"
                    :disabled="busy"
                    @click="removeStep(idx)"
                  >
                    <Icon name="trash" :size="13" />
                  </button>
                </div>

                <!-- 测速延迟对比细条 -->
                <div
                  v-if="targetBenchmarks[row.localKey]?.ok && benchBarPct(row.localKey) > 0"
                  class="ai-flow-bench-bar"
                >
                  <div :style="{ width: `${benchBarPct(row.localKey)}%` }"></div>
                </div>
              </div>
            </template>
          </template>

          <!-- 空链提示 -->
          <template v-else>
            <div class="ai-flow-connector">
              <span class="ai-flow-line"></span>
            </div>
            <div class="ai-flow-empty-node">
              <Icon :name="selectedCapability === 'CHAT_FAST' ? 'sparkles' : 'server'" :size="16" />
              <span>
                {{
                  selectedCapability === 'CHAT_FAST'
                    ? '当前未单独指定快速意图模型，将自动复用「主对话」路由队列'
                    : providers.length
                      ? '当前未选入模型，直接点选下方任意模型芯片即可即时生效'
                      : '尚未接入任何模型服务商，请先前往「模型服务」填入 API Key'
                }}
              </span>
              <button
                v-if="!providers.length"
                type="button"
                class="outline-button small"
                @click="emit('go-providers')"
              >
                去接入厂商 <Icon name="arrowRight" :size="13" />
              </button>
            </div>
          </template>

          <!-- CC Switch 风格「可加入队列的模型」：点一下加入、再点一下移出，即时同步 -->
          <div v-if="providers.length" class="ai-flow-add-wrap">
            <div class="ai-flow-connector is-short">
              <span class="ai-flow-line"></span>
            </div>

            <button
              type="button"
              class="ai-flow-add-trigger"
              :class="{ active: pickerOpen }"
              @click="pickerOpen = !pickerOpen"
            >
              <Icon :name="pickerOpen ? 'minus' : 'plus'" :size="14" />
              <span>
                {{
                  pickerOpen
                    ? '收起可选模型池'
                    : draft.targets.length
                      ? isSequentialStrategy
                        ? '添加一个备选降级模型到队列'
                        : '再添加一个参与调度的模型'
                      : `从已接入厂商中选入「${currentCapabilityMeta.shortLabel}」主力模型`
                }}
              </span>
            </button>

            <div v-if="pickerOpen" class="ai-flow-picker">
              <div class="ai-flow-picker-bar">
                <div class="ai-wb-search-inline ai-flow-picker-search">
                  <Icon name="search" :size="13" />
                  <input
                    v-model="pickerSearch"
                    type="search"
                    placeholder="搜索已拉取的模型…"
                    aria-label="搜索可选模型"
                  />
                </div>

                <div v-if="pickerProviderTabs.length > 1" class="ai-flow-picker-tabs">
                  <button
                    type="button"
                    class="ai-wb-filter-pill"
                    :class="{ active: pickerProviderFilter === 'ALL' }"
                    @click="pickerProviderFilter = 'ALL'"
                  >
                    全部厂商
                  </button>
                  <button
                    v-for="p in pickerProviderTabs"
                    :key="p.providerId"
                    type="button"
                    class="ai-wb-filter-pill"
                    :class="{ active: pickerProviderFilter === p.providerId }"
                    @click="pickerProviderFilter = p.providerId"
                  >
                    {{ p.name }}
                  </button>
                </div>
              </div>

              <div v-if="pickerGroups.length" class="ai-flow-picker-groups">
                <div
                  v-for="g in pickerGroups"
                  :key="g.provider.providerId"
                  class="ai-flow-picker-group"
                >
                  <div class="ai-flow-picker-group-head">
                    <AiProviderLogo :preset-code="g.provider.presetCode" :size="20" />
                    <strong>{{ g.provider.name }}</strong>
                    <button
                      type="button"
                      class="ai-wb-ghost-btn"
                      @click="emit('open-model-drawer', g.provider.providerId)"
                    >
                      去获取更多 ↗
                    </button>
                  </div>

                  <div class="ai-flow-picker-chips">
                    <button
                      v-for="item in g.items"
                      :key="item.providerId + ':' + item.modelId"
                      type="button"
                      class="ai-flow-pick-chip"
                      :class="{
                        'is-added': item.alreadyAdded,
                        'is-secondary': !item.matched && !item.alreadyAdded,
                      }"
                      :title="
                        item.alreadyAdded
                          ? '已在队列中，点击可快速移出'
                          : '点击立刻加入当前路由队列'
                      "
                      @click="toggleModelInChain(item)"
                    >
                      <Icon :name="item.alreadyAdded ? 'check' : 'plus'" :size="12" />
                      <code>{{ item.modelId }}</code>
                      <small v-if="item.suggestedDimensions">{{ item.suggestedDimensions }}d</small>
                    </button>
                  </div>
                </div>
              </div>

              <!-- 自由输入任意自定义模型 ID -->
              <div class="ai-flow-picker-custom">
                <select v-model="customProviderId" class="admin-input">
                  <option v-for="p in providers" :key="p.providerId" :value="p.providerId">
                    {{ p.name }}
                  </option>
                </select>
                <input
                  v-model="customModelInput"
                  type="text"
                  class="admin-input ai-provider-mono-input"
                  placeholder="或手动输入任意模型 ID，回车立即加入队列"
                  @keydown.enter.prevent="addCustomModelToChain"
                />
                <button type="button" class="outline-button small" @click="addCustomModelToChain">
                  加入
                </button>
              </div>
            </div>
          </div>

          <!-- 最终兜底节点：环境变量 .env（直接融进流程终点） -->
          <div class="ai-flow-connector">
            <span class="ai-flow-line is-dashed"></span>
            <span class="ai-flow-conn-pill is-muted">全部不可用时最终兜底</span>
          </div>

          <div class="ai-flow-fallback-node" :class="{ 'is-off': !draft.fallbackToEnv }">
            <div class="ai-flow-fallback-left">
              <span class="ai-flow-shield-icon">
                <Icon name="shield" :size="15" />
              </span>
              <div>
                <strong>
                  回退环境变量 <code>.env</code> 基线
                  <span
                    class="ai-env-state-dot"
                    :class="draft.envFallbackAvailable ? 'is-ready' : 'is-empty'"
                  >
                    {{ draft.envFallbackAvailable ? '已就绪' : '未配置' }}
                  </span>
                </strong>
                <span>
                  {{
                    draft.fallbackToEnv
                      ? '开启后，上方队列为空或全部故障时自动使用服务端默认配置'
                      : '已关闭，上方队列全部不可用时直接返回本地安全提示'
                  }}
                </span>
              </div>
            </div>

            <button
              type="button"
              role="switch"
              class="ai-switch"
              :class="{ 'is-on': draft.fallbackToEnv }"
              :aria-checked="draft.fallbackToEnv"
              aria-label="允许回退环境变量基线"
              @click="toggleFallbackToEnv"
            >
              <span class="ai-switch-thumb"></span>
            </button>
          </div>
        </div>

        <div v-if="validationError" class="ai-wb-inline-alert is-error" role="alert">
          <Icon name="alert" :size="15" />
          <span>{{ validationError }}</span>
        </div>
      </section>

      <!-- 右侧（34%）：调度方式 + 折叠高级熔断 + CC Switch 零保存焦虑实时同步条 -->
      <aside class="ai-routing-side-col">
        <section class="ai-flow-card ai-flow-side-card">
          <div class="ai-panel-head">
            <div>
              <h3>调度方式</h3>
              <p>切换后自动生效，无需手动点击保存或重启</p>
            </div>
          </div>

          <div class="ai-strategy-list" role="radiogroup" aria-label="路由调度方式">
            <button
              v-for="item in STRATEGY_CARDS"
              :key="item.code"
              type="button"
              role="radio"
              class="ai-strategy-option"
              :class="{ active: draft.strategy === item.code }"
              :aria-checked="draft.strategy === item.code"
              @click="chooseStrategy(item.code)"
            >
              <span class="ai-strategy-radio" aria-hidden="true"></span>
              <div class="ai-strategy-copy">
                <strong>{{ item.title }}</strong>
                <span>{{ item.summary }}</span>
              </div>
            </button>
          </div>

          <!-- 默认折叠的高级熔断与超时参数 -->
          <div class="ai-advanced-box ai-routing-advanced-box">
            <button
              type="button"
              class="ai-advanced-trigger"
              :aria-expanded="advancedParamsOpen"
              @click="advancedParamsOpen = !advancedParamsOpen"
            >
              <span>高级熔断与超时参数</span>
              <small
                >重试 {{ draft.maxAttempts }}次 ·
                {{ Math.round(draft.firstTokenTimeoutMs / 1000) }}s</small
              >
              <Icon :name="advancedParamsOpen ? 'chevronUp' : 'chevronDown'" :size="14" />
            </button>

            <div v-if="advancedParamsOpen" class="ai-advanced-body">
              <div class="ai-policy-num-grid">
                <label class="ai-provider-field">
                  <span>最大尝试 (次)</span>
                  <input
                    v-model.number="draft.maxAttempts"
                    type="number"
                    min="1"
                    max="10"
                    class="admin-input"
                    @input="scheduleDebouncedSave"
                    @blur="flushPendingDebounce"
                    @keydown.enter.prevent="flushPendingDebounce"
                  />
                </label>

                <label class="ai-provider-field">
                  <span>首字超时 (ms)</span>
                  <input
                    v-model.number="draft.firstTokenTimeoutMs"
                    type="number"
                    min="1000"
                    max="120000"
                    step="500"
                    class="admin-input"
                    @input="scheduleDebouncedSave"
                    @blur="flushPendingDebounce"
                    @keydown.enter.prevent="flushPendingDebounce"
                  />
                </label>

                <label class="ai-provider-field">
                  <span>熔断阈值 (次)</span>
                  <input
                    v-model.number="draft.cbFailureThreshold"
                    type="number"
                    min="1"
                    max="20"
                    class="admin-input"
                    @input="scheduleDebouncedSave"
                    @blur="flushPendingDebounce"
                    @keydown.enter.prevent="flushPendingDebounce"
                  />
                </label>

                <label class="ai-provider-field">
                  <span>冷却时长 (s)</span>
                  <input
                    v-model.number="draft.cbCooldownSeconds"
                    type="number"
                    min="5"
                    max="3600"
                    class="admin-input"
                    @input="scheduleDebouncedSave"
                    @blur="flushPendingDebounce"
                    @keydown.enter.prevent="flushPendingDebounce"
                  />
                </label>
              </div>
            </div>
          </div>

          <!-- 实时生效状态条 + 复位操作（告别繁琐保存表单感） -->
          <div class="ai-flow-sync-footer">
            <div class="ai-flow-sync-status" :class="`is-${saveState}`">
              <span class="ai-flow-sync-dot"></span>
              <span>
                {{ saveStatusHint || '已开启实时同步 · 拖拽、切换、增删自动生效' }}
              </span>
              <button
                v-if="saveState === 'error' || saveState === 'pending'"
                type="button"
                class="ai-wb-ghost-btn is-accent"
                @click="persistNow"
              >
                {{ saveState === 'error' ? '重试同步' : '立即应用' }}
              </button>
            </div>

            <button
              type="button"
              class="outline-button small ai-flow-reset-btn"
              :disabled="busy"
              @click="emit('reset-health', selectedCapability)"
            >
              <Icon name="refresh" :size="13" />复位当前槽位冷却与熔断
            </button>
          </div>
        </section>
      </aside>
    </div>

    <!-- 在线路由演练抽屉 -->
    <AiRoutingPlaygroundDrawer
      v-if="playgroundOpen"
      :initial-capability="selectedCapability"
      :providers="providers"
      :policies="normalizedPolicies"
      :preview="preview"
      @close="playgroundOpen = false"
    />
  </div>
</template>
