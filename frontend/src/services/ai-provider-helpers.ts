import type {
  AiCapability,
  AiHealthState,
  AiKeyRuntimeHealthDTO,
  AiKeyStatus,
  AiModelCapabilityTag,
  AiProtocol,
  AiProviderCompatOptionsDTO,
  AiProviderEndpointPathsDTO,
  AiProviderListResponseDTO,
  AiProviderModelResponseDTO,
  AiProviderPresetResponseDTO,
  AiProviderResponseDTO,
  AiProviderStatus,
  AiRerankAdapter,
  AiRoutingObservabilityResponseDTO,
  AiRoutingOverviewResponseDTO,
  AiRoutingPolicyResponseDTO,
  AiRoutingStrategy,
  AiSyncStatus,
  AiTokenParamMode,
  CreateAiProviderKeyRequestDTO,
  UpdateAiRoutingPolicyRequestDTO,
  UpdateAiRouteTargetRequestDTO,
} from './ai-provider-api';

export interface AiCapabilityMeta {
  code: AiCapability;
  label: string;
  shortLabel: string;
  icon: string;
  description: string;
}

export interface AiStrategyMeta {
  code: AiRoutingStrategy;
  label: string;
  shortTitle: string;
  shortSummary: string;
  summary: string;
}

export interface PresetBrandStyle {
  monogram: string;
  toneClass: string;
}

export function resolvePresetBrandStyle(presetCode?: string | null): PresetBrandStyle {
  switch (String(presetCode || '').toLowerCase()) {
    case 'deepseek':
      return { monogram: 'DS', toneClass: 'is-brand-deepseek' };
    case 'qwen':
      return { monogram: 'QW', toneClass: 'is-brand-qwen' };
    case 'siliconflow':
      return { monogram: 'SF', toneClass: 'is-brand-siliconflow' };
    case 'openrouter':
      return { monogram: 'OR', toneClass: 'is-brand-openrouter' };
    case 'openai':
      return { monogram: 'OA', toneClass: 'is-brand-openai' };
    case 'gemini':
    case 'gemini_openai':
      return { monogram: 'GM', toneClass: 'is-brand-gemini' };
    case 'zhipu':
      return { monogram: 'ZP', toneClass: 'is-brand-zhipu' };
    default:
      return { monogram: 'AI', toneClass: 'is-brand-custom' };
  }
}

export function formatPresetShortName(
  presetCode?: string | null,
  displayName?: string | null,
): string {
  switch (String(presetCode || '').toLowerCase()) {
    case 'deepseek':
      return 'DeepSeek';
    case 'qwen':
      return '通义千问';
    case 'siliconflow':
      return '硅基流动';
    case 'openrouter':
      return 'OpenRouter';
    case 'openai':
      return 'OpenAI';
    case 'gemini':
    case 'gemini_openai':
      return 'Gemini';
    case 'zhipu':
      return '智谱 GLM';
    case 'custom':
      return '自定义兼容';
    default: {
      const cleaned = String(displayName || presetCode || '')
        .replace(/\s*[（(][^）)]*[）)]\s*/g, '')
        .trim();
      return cleaned || '自定义兼容';
    }
  }
}

export function formatEndpointHost(rawUrl?: string | null): string {
  const s = String(rawUrl || '').trim();
  if (!s) return '未配置地址';
  try {
    const u = new URL(s);
    const pathPart = u.pathname && u.pathname !== '/' ? u.pathname.replace(/\/+$/, '') : '';
    return `${u.host}${pathPart}`;
  } catch {
    return s;
  }
}

export const AI_CAPABILITY_ORDER: readonly AiCapability[] = [
  'CHAT_MAIN',
  'CHAT_FAST',
  'EMBEDDING',
  'VISION',
  'RERANKER',
] as const;

export const AI_CAPABILITY_OPTIONS: readonly AiCapabilityMeta[] = [
  {
    code: 'CHAT_MAIN',
    label: '主对话',
    shortLabel: '主对话',
    icon: 'sparkles',
    description: '生成式 UI 导购主回答、多轮追问与现货比价流式输出',
  },
  {
    code: 'CHAT_FAST',
    label: '快速意图',
    shortLabel: '快速意图',
    icon: 'zap',
    description: '轻量意图识别与检索词改写；未单独启用目标时自动复用主对话路线',
  },
  {
    code: 'EMBEDDING',
    label: '向量检索',
    shortLabel: '向量检索',
    icon: 'database',
    description: '商品目录与校园知识库语义向量编码，同一槽位内各目标须保持向量维度一致',
  },
  {
    code: 'VISION',
    label: '图像识图',
    shortLabel: '图像识图',
    icon: 'camera',
    description: '以图搜商品多模态视觉理解与品类特征提取',
  },
  {
    code: 'RERANKER',
    label: '精排重排',
    shortLabel: '精排',
    icon: 'filter',
    description: '候选商品与知识切片 Cross-Encoder 相关性二次重排序',
  },
] as const;

export const AI_STRATEGY_OPTIONS: readonly AiStrategyMeta[] = [
  {
    code: 'PRIORITY_FAILOVER',
    label: '优先级故障转移',
    shortTitle: '优先级故障转移',
    shortSummary: 'P1 → P2 顺序兜底，402/429/超时首包前自动秒切',
    summary:
      '按 P1 → P2 → P3 优先级顺序路由；流式首包前遇 401/402/429/5xx 或首字超时自动无缝切往下一健康节点。',
  },
  {
    code: 'WEIGHTED_ROUND_ROBIN',
    label: '加权负载均衡',
    shortTitle: '加权负载均衡',
    shortSummary: '在健康目标间按权重平滑分流，自动跳过冷却节点',
    summary:
      '在所有健康启用目标之间按权重比例平滑分流，自动跳过处于退避冷却、额度耗尽或熔断打开的节点。',
  },
  {
    code: 'LOWEST_LATENCY',
    label: '最低延迟优先',
    shortTitle: '最低延迟优先',
    shortSummary: '依据实时首字延迟（EWMA）优先调度最快节点',
    summary: '依据滑动平均首字延迟（EWMA TTFT）优先调度响应最快的健康节点，兼顾新节点冷启动探测。',
  },
  {
    code: 'DRAIN_QUOTA',
    label: '额度耗尽顺延',
    shortTitle: '额度耗尽顺延',
    shortSummary: '优先消耗主力池额度，触发 402/429 自动顺延备用',
    summary:
      '持续锁定消耗最高优先级主池的首个健康 Key，直至触发 402 余额耗尽或 429 限流冷却后再自动顺延备用池。',
  },
] as const;

export const MODEL_CAPABILITY_TAGS: readonly {
  code: AiModelCapabilityTag;
  label: string;
  toneClass: string;
}[] = [
  { code: 'CHAT_MAIN', label: '对话', toneClass: 'is-cap-chat' },
  { code: 'CHAT_FAST', label: '轻量', toneClass: 'is-cap-fast' },
  { code: 'REASONING', label: '推理', toneClass: 'is-cap-reasoning' },
  { code: 'VISION', label: '识图', toneClass: 'is-cap-vision' },
  { code: 'EMBEDDING', label: '向量', toneClass: 'is-cap-embedding' },
  { code: 'RERANKER', label: '精排', toneClass: 'is-cap-rerank' },
] as const;

export function formatModelCapabilityTag(tag: string): { label: string; toneClass: string } {
  const upper = String(tag || '')
    .trim()
    .toUpperCase();
  const matched = MODEL_CAPABILITY_TAGS.find((item) => item.code === upper);
  if (matched) return { label: matched.label, toneClass: matched.toneClass };
  return { label: '对话', toneClass: 'is-cap-chat' };
}

export function formatCapabilityShortLabel(capability?: string | null): string {
  const upper = String(capability || '')
    .trim()
    .toUpperCase();
  const matched = AI_CAPABILITY_OPTIONS.find((item) => item.code === upper);
  return matched ? matched.shortLabel : upper === 'ALL' ? '全部槽位' : '通用对话';
}

export function formatStrategyShortLabel(strategy?: string | null): string {
  const upper = String(strategy || '')
    .trim()
    .toUpperCase();
  const matched = AI_STRATEGY_OPTIONS.find((item) => item.code === upper);
  return matched ? matched.shortTitle : '优先级故障转移';
}

export function formatErrorCategoryLabel(category?: string | null): {
  label: string;
  toneClass: string;
} {
  const upper = String(category || '')
    .trim()
    .toUpperCase();
  if (upper === 'RATE_LIMIT' || upper === 'HTTP_429') {
    return { label: '429 限流退避', toneClass: 'tone-warn' };
  }
  if (
    upper === 'AUTH_OR_BILLING' ||
    upper === 'BILLING_EXHAUSTED' ||
    upper === 'AUTH_FAILED' ||
    upper === 'HTTP_401' ||
    upper === 'HTTP_402' ||
    upper === 'HTTP_403'
  ) {
    return { label: '401·402 鉴权与额度', toneClass: 'tone-danger' };
  }
  if (
    upper === 'TIMEOUT' ||
    upper === 'TRANSIENT' ||
    upper === 'UPSTREAM_5XX' ||
    upper === 'NETWORK' ||
    upper === 'FIRST_TOKEN_TIMEOUT'
  ) {
    return { label: '5xx·超时瞬态', toneClass: 'tone-warn' };
  }
  if (upper === 'SIMULATED_FAILURE') {
    return { label: '演练模拟故障', toneClass: 'tone-info' };
  }
  if (upper === 'BAD_REQUEST' || upper === 'INVALID_PARAM' || upper === 'HTTP_400') {
    return { label: '参数不兼容', toneClass: 'tone-muted' };
  }
  if (!upper) {
    return { label: '正常', toneClass: 'tone-ok' };
  }
  return { label: '上游异常', toneClass: 'tone-warn' };
}

export const BUILTIN_AI_PROVIDER_PRESETS: readonly AiProviderPresetResponseDTO[] = [
  {
    presetCode: 'deepseek',
    displayName: 'DeepSeek',
    protocol: 'OPENAI_COMPAT',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    suggestedChatModels: ['deepseek-chat', 'deepseek-reasoner'],
    suggestedEmbeddingModels: [],
    suggestedVisionModels: [],
    suggestedRerankerModels: [],
    description: '高性价比国产主力对话模型（OpenAI 兼容）',
  },
  {
    presetCode: 'qwen',
    displayName: '通义千问',
    protocol: 'OPENAI_COMPAT',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    suggestedChatModels: ['qwen-plus', 'qwen-turbo', 'qwen-max'],
    suggestedEmbeddingModels: ['text-embedding-v3'],
    suggestedVisionModels: ['qwen-vl-plus'],
    suggestedRerankerModels: ['gte-rerank'],
    description: '阿里云百炼 DashScope 全模态兼容端点（对话 / 向量 / 视觉）',
  },
  {
    presetCode: 'siliconflow',
    displayName: '硅基流动',
    protocol: 'OPENAI_COMPAT',
    defaultBaseUrl: 'https://api.siliconflow.cn/v1',
    suggestedChatModels: ['deepseek-ai/DeepSeek-V3', 'Qwen/Qwen2.5-72B-Instruct'],
    suggestedEmbeddingModels: ['BAAI/bge-m3', 'BAAI/bge-large-zh-v1.5'],
    suggestedVisionModels: ['Qwen/Qwen2.5-VL-72B-Instruct'],
    suggestedRerankerModels: ['BAAI/bge-reranker-v2-m3'],
    description: '聚合开源对话、BGE 向量与精排模型的高并发推理平台',
  },
  {
    presetCode: 'openrouter',
    displayName: 'OpenRouter',
    protocol: 'OPENAI_COMPAT',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    suggestedChatModels: [
      'openai/gpt-4o-mini',
      'deepseek/deepseek-chat',
      'google/gemini-2.5-flash',
    ],
    suggestedEmbeddingModels: [],
    suggestedVisionModels: ['openai/gpt-4o-mini', 'google/gemini-2.5-flash'],
    suggestedRerankerModels: [],
    description: '全球多厂商统一网关，适合作为跨区域异构兜底线路',
  },
  {
    presetCode: 'openai',
    displayName: 'OpenAI',
    protocol: 'OPENAI_COMPAT',
    defaultBaseUrl: 'https://api.openai.com/v1',
    suggestedChatModels: ['gpt-4o-mini', 'gpt-4o'],
    suggestedEmbeddingModels: ['text-embedding-3-small', 'text-embedding-3-large'],
    suggestedVisionModels: ['gpt-4o-mini', 'gpt-4o'],
    suggestedRerankerModels: [],
    description: 'OpenAI 官方标准 API 端点',
  },
  {
    presetCode: 'gemini_openai',
    displayName: 'Gemini OpenAI 兼容',
    protocol: 'OPENAI_COMPAT',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    suggestedChatModels: ['gemini-2.5-flash', 'gemini-2.5-pro'],
    suggestedEmbeddingModels: ['text-embedding-004'],
    suggestedVisionModels: ['gemini-2.5-flash'],
    suggestedRerankerModels: [],
    description: 'Google Gemini 官方 OpenAI 兼容层，擅长低延迟与多模态识图',
  },
  {
    presetCode: 'zhipu',
    displayName: '智谱',
    protocol: 'OPENAI_COMPAT',
    defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    suggestedChatModels: ['glm-4-flash', 'glm-4-plus'],
    suggestedEmbeddingModels: ['embedding-3'],
    suggestedVisionModels: ['glm-4v-flash'],
    suggestedRerankerModels: [],
    description: '智谱 BigModel 开放平台（支持 GLM 对话、向量与视觉模型）',
  },
  {
    presetCode: 'custom',
    displayName: '自定义',
    protocol: 'OPENAI_COMPAT',
    defaultBaseUrl: '',
    suggestedChatModels: [],
    suggestedEmbeddingModels: [],
    suggestedVisionModels: [],
    suggestedRerankerModels: [],
    description: '任意遵循 OpenAI Chat/Embeddings 协议的自建或企业网关端点',
  },
] as const;

export function mergeAiProviderPresets(
  remotePresets?: readonly AiProviderPresetResponseDTO[] | null,
): AiProviderPresetResponseDTO[] {
  const byCode = new Map<string, AiProviderPresetResponseDTO>();
  const result: AiProviderPresetResponseDTO[] = [];

  for (const raw of remotePresets || []) {
    const code = String(raw?.presetCode || '').trim();
    if (!code || byCode.has(code)) continue;
    const normalized: AiProviderPresetResponseDTO = {
      presetCode: code,
      displayName: String(raw.displayName || code).trim(),
      protocol: (String(raw.protocol || 'OPENAI_COMPAT').trim() || 'OPENAI_COMPAT') as AiProtocol,
      defaultBaseUrl: String(raw.defaultBaseUrl || '').trim(),
      suggestedChatModels: Array.isArray(raw.suggestedChatModels)
        ? raw.suggestedChatModels.map((m) => String(m || '').trim()).filter(Boolean)
        : [],
      suggestedEmbeddingModels: Array.isArray(raw.suggestedEmbeddingModels)
        ? raw.suggestedEmbeddingModels.map((m) => String(m || '').trim()).filter(Boolean)
        : [],
      suggestedVisionModels: Array.isArray(raw.suggestedVisionModels)
        ? raw.suggestedVisionModels.map((m) => String(m || '').trim()).filter(Boolean)
        : [],
      suggestedRerankerModels: Array.isArray(raw.suggestedRerankerModels)
        ? raw.suggestedRerankerModels.map((m) => String(m || '').trim()).filter(Boolean)
        : [],
      description: String(raw.description || '').trim(),
    };
    byCode.set(code, normalized);
    result.push(normalized);
  }

  for (const builtin of BUILTIN_AI_PROVIDER_PRESETS) {
    if (!byCode.has(builtin.presetCode)) {
      const copy: AiProviderPresetResponseDTO = {
        ...builtin,
        suggestedChatModels: [...builtin.suggestedChatModels],
        suggestedEmbeddingModels: [...builtin.suggestedEmbeddingModels],
        suggestedVisionModels: [...builtin.suggestedVisionModels],
        suggestedRerankerModels: [...builtin.suggestedRerankerModels],
      };
      byCode.set(copy.presetCode, copy);
      result.push(copy);
    }
  }
  return result;
}

export function findPresetByCode(
  presets: readonly AiProviderPresetResponseDTO[],
  presetCode: string | null | undefined,
): AiProviderPresetResponseDTO | null {
  const code = String(presetCode || '')
    .trim()
    .toLowerCase();
  if (!code) return null;
  return (
    presets.find(
      (item) =>
        String(item.presetCode || '')
          .trim()
          .toLowerCase() === code,
    ) || null
  );
}

export function resolvePresetBadgeLabel(
  presetCode: string | null | undefined,
  presets: readonly AiProviderPresetResponseDTO[] = BUILTIN_AI_PROVIDER_PRESETS,
): string {
  const matched = findPresetByCode(presets, presetCode);
  if (matched) return matched.displayName;
  const raw = String(presetCode || '').trim();
  return raw || '自定义';
}

export function getSuggestedModelsForCapability(
  preset: AiProviderPresetResponseDTO | null | undefined,
  capability: AiCapability = 'CHAT_MAIN',
): string[] {
  if (!preset) return [];
  if (capability === 'EMBEDDING') return [...(preset.suggestedEmbeddingModels || [])];
  if (capability === 'VISION') {
    const vision = preset.suggestedVisionModels || [];
    return vision.length ? [...vision] : [...(preset.suggestedChatModels || [])];
  }
  if (capability === 'RERANKER') return [...(preset.suggestedRerankerModels || [])];
  return [...(preset.suggestedChatModels || [])];
}

export interface ExtraHeaderEntry {
  key: string;
  value: string;
}

export interface ProviderFormDraft {
  name: string;
  presetCode: string;
  protocol: AiProtocol;
  baseUrl: string;
  egressProxyUrl: string;
  connectTimeoutMs: number;
  readTimeoutMs: number;
  status: AiProviderStatus;
  remark: string;
  initialKeyLabel: string;
  initialApiKey: string;
  initialKeyWeight: number;
  probeCapability: AiCapability;
  probeModel: string;
  extraHeaderRows: ExtraHeaderEntry[];
  endpointPaths: Required<AiProviderEndpointPathsDTO>;
  compatOptions: {
    rerankAdapter: AiRerankAdapter;
    tokenParam: AiTokenParamMode;
    supportsJsonMode: boolean;
    supportsStreamUsage: boolean;
  };
}

export function createEmptyProviderDraft(
  defaultPreset: AiProviderPresetResponseDTO = BUILTIN_AI_PROVIDER_PRESETS[0],
): ProviderFormDraft {
  const models = getSuggestedModelsForCapability(defaultPreset, 'CHAT_MAIN');
  return {
    name: '',
    presetCode: defaultPreset.presetCode,
    protocol: 'OPENAI_COMPAT',
    baseUrl: defaultPreset.defaultBaseUrl,
    egressProxyUrl: '',
    connectTimeoutMs: 8000,
    readTimeoutMs: 60000,
    status: 'ENABLED',
    remark: '',
    initialKeyLabel: '主账号',
    initialApiKey: '',
    initialKeyWeight: 100,
    probeCapability: 'CHAT_MAIN',
    probeModel: models[0] || '',
    extraHeaderRows: [],
    endpointPaths: {
      chatPath: '',
      embeddingPath: '',
      rerankPath: '',
      modelsPath: '',
    },
    compatOptions: {
      rerankAdapter: defaultPreset.presetCode === 'qwen' ? 'DASHSCOPE' : 'OPENAI_COMPAT',
      tokenParam: 'AUTO',
      supportsJsonMode: true,
      supportsStreamUsage: true,
    },
  };
}

export function applyPresetToProviderDraft(
  draft: ProviderFormDraft,
  preset: AiProviderPresetResponseDTO,
  previousPreset?: AiProviderPresetResponseDTO | null,
): ProviderFormDraft {
  const currentName = String(draft.name || '').trim();
  const prevDisplayName = String(previousPreset?.displayName || '').trim();
  const shouldFillName =
    preset.presetCode !== 'custom' && (!currentName || currentName === prevDisplayName);

  const currentBaseUrl = String(draft.baseUrl || '').trim();
  const prevDefaultUrl = String(previousPreset?.defaultBaseUrl || '').trim();
  let nextBaseUrl = currentBaseUrl;
  if (preset.presetCode !== 'custom') {
    nextBaseUrl = preset.defaultBaseUrl;
  } else if (prevDefaultUrl && currentBaseUrl === prevDefaultUrl) {
    nextBaseUrl = '';
  }

  const suggested = getSuggestedModelsForCapability(preset, draft.probeCapability || 'CHAT_MAIN');
  const nextProbeModel = suggested[0] || (preset.presetCode === 'custom' ? draft.probeModel : '');
  const prevCompat = draft.compatOptions || {
    rerankAdapter: 'OPENAI_COMPAT' as AiRerankAdapter,
    tokenParam: 'AUTO' as AiTokenParamMode,
    supportsJsonMode: true,
    supportsStreamUsage: true,
  };
  const nextRerankAdapter: AiRerankAdapter =
    preset.presetCode === 'qwen'
      ? 'DASHSCOPE'
      : previousPreset?.presetCode === 'qwen' && prevCompat.rerankAdapter === 'DASHSCOPE'
        ? 'OPENAI_COMPAT'
        : prevCompat.rerankAdapter;

  return {
    ...draft,
    presetCode: preset.presetCode,
    protocol: 'OPENAI_COMPAT',
    name: shouldFillName ? preset.displayName : draft.name,
    baseUrl: nextBaseUrl,
    probeModel: nextProbeModel,
    compatOptions: {
      ...prevCompat,
      rerankAdapter: nextRerankAdapter,
    },
  };
}

export const FORBIDDEN_EXTRA_HEADER_NAMES: ReadonlySet<string> = new Set([
  'authorization',
  'host',
  'cookie',
  'set-cookie',
  'content-length',
  'transfer-encoding',
  'connection',
  'traceparent',
  'tracestate',
  'x-forwarded-for',
  'x-real-ip',
  'proxy-authorization',
]);

export function recordToExtraHeaderRows(
  headers?: Record<string, string> | null,
): ExtraHeaderEntry[] {
  if (!headers || typeof headers !== 'object') return [];
  return Object.entries(headers)
    .filter(([k]) => String(k || '').trim().length > 0)
    .map(([key, value]) => ({ key: String(key).trim(), value: String(value ?? '') }));
}

export function validateExtraHeaders(rows: readonly ExtraHeaderEntry[] | null | undefined): {
  valid: boolean;
  headers: Record<string, string>;
  error: string;
} {
  const nonEmpty = (rows || []).filter(
    (r) => String(r?.key ?? '').trim() !== '' || String(r?.value ?? '').trim() !== '',
  );
  if (nonEmpty.length > 16) {
    return { valid: false, headers: {}, error: '自定义请求头最多允许配置 16 项' };
  }
  const headers: Record<string, string> = {};
  for (let i = 0; i < nonEmpty.length; i += 1) {
    const key = String(nonEmpty[i].key ?? '').trim();
    const rawVal = String(nonEmpty[i].value ?? '');
    if (!key) {
      return { valid: false, headers: {}, error: `第 ${i + 1} 项自定义请求头缺少名称` };
    }
    if (key.length > 64 || !/^[A-Za-z0-9-]+$/.test(key)) {
      return {
        valid: false,
        headers: {},
        error: `请求头「${key}」格式非法，仅允许字母、数字与连字符（最长 64 字符）`,
      };
    }
    if (FORBIDDEN_EXTRA_HEADER_NAMES.has(key.toLowerCase())) {
      return {
        valid: false,
        headers: {},
        error: `请求头「${key}」受平台安全策略保护，禁止手动覆盖`,
      };
    }
    if (rawVal.length > 256 || /[\r\n\0]/.test(rawVal) || !/^[\x20-\x7E]*$/.test(rawVal)) {
      return {
        valid: false,
        headers: {},
        error: `请求头「${key}」取值仅允许可打印 ASCII 字符且不超过 256 字符`,
      };
    }
    headers[key] = rawVal.trim();
  }
  return { valid: true, headers, error: '' };
}

export function validateEndpointPaths(paths?: Partial<AiProviderEndpointPathsDTO> | null): {
  valid: boolean;
  normalized: Required<AiProviderEndpointPathsDTO>;
  error: string;
} {
  const fields: Array<{ key: keyof AiProviderEndpointPathsDTO; label: string }> = [
    { key: 'chatPath', label: '对话路径 (chatPath)' },
    { key: 'embeddingPath', label: '向量路径 (embeddingPath)' },
    { key: 'rerankPath', label: '精排路径 (rerankPath)' },
    { key: 'modelsPath', label: '模型列表路径 (modelsPath)' },
  ];
  const normalized: Required<AiProviderEndpointPathsDTO> = {
    chatPath: '',
    embeddingPath: '',
    rerankPath: '',
    modelsPath: '',
  };
  for (const { key, label } of fields) {
    const val = String(paths?.[key] ?? '').trim();
    if (!val) {
      normalized[key] = '';
      continue;
    }
    if (!val.startsWith('/')) {
      return { valid: false, normalized, error: `${label} 必须以 "/" 开头（留空则使用默认路径）` };
    }
    if (val.length > 160) {
      return { valid: false, normalized, error: `${label} 长度不得超过 160 字符` };
    }
    if (
      val.includes('..') ||
      /\s/.test(val) ||
      val.includes('://') ||
      val.includes('?') ||
      val.includes('#')
    ) {
      return {
        valid: false,
        normalized,
        error: `${label} 禁止包含 ".."、空格、协议头或查询参数`,
      };
    }
    normalized[key] = val;
  }
  return { valid: true, normalized, error: '' };
}

export function validateProviderEndpointUrl(
  rawUrl: string | null | undefined,
  options: { allowEmpty?: boolean; fieldLabel?: string } = {},
): { valid: boolean; normalized: string; error: string } {
  const fieldLabel = options.fieldLabel || 'Base URL';
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) {
    if (options.allowEmpty) return { valid: true, normalized: '', error: '' };
    return { valid: false, normalized: '', error: `请填写${fieldLabel}` };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      valid: false,
      normalized: trimmed,
      error: `${fieldLabel}格式非法，请输入完整的 https:// 地址`,
    };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return {
      valid: false,
      normalized: trimmed,
      error: `${fieldLabel}仅支持 https://（或受控本地测试 http://）协议`,
    };
  }
  if (parsed.username || parsed.password) {
    return {
      valid: false,
      normalized: trimmed,
      error: `${fieldLabel}禁止内嵌用户名或密码凭据`,
    };
  }
  if (parsed.search || parsed.hash) {
    return {
      valid: false,
      normalized: trimmed,
      error: `${fieldLabel}禁止携带查询参数（?）或锚点（#）`,
    };
  }
  const rawPath = trimmed.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*/, '');
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)|%2e%2e/i.test(rawPath) || parsed.pathname.includes('..')) {
    return {
      valid: false,
      normalized: trimmed,
      error: `${fieldLabel}禁止包含路径穿越片段（..）`,
    };
  }
  const host = parsed.hostname.toLowerCase();
  if (host === '169.254.169.254' || host === 'metadata.google.internal') {
    return {
      valid: false,
      normalized: trimmed,
      error: `${fieldLabel}命中云元数据高危地址，已被安全策略拦截`,
    };
  }
  return { valid: true, normalized: trimmed.replace(/\/+$/, ''), error: '' };
}

export function formatKeyMaskDisplay(keyMask: string | null | undefined, hasKey = true): string {
  const raw = String(keyMask ?? '').trim();
  if (!raw) return hasKey ? '****' : '未配置密钥';
  if (raw.includes('*')) return raw;
  if (raw.length < 8) return '****';
  return `${raw.slice(0, 3)}****${raw.slice(-4)}`;
}

export function formatCooldownCountdown(sec: number | null | undefined): string {
  const n = Number(sec);
  if (sec === null || sec === undefined || !Number.isFinite(n) || n <= 0) return '0s';
  const total = Math.max(0, Math.round(n));
  if (total < 60) return `${total}s`;
  const mins = Math.floor(total / 60);
  const rem = total % 60;
  return `${mins}m ${String(rem).padStart(2, '0')}s`;
}

export interface BatchKeyInvalidLine {
  lineNumber: number;
  reason: string;
}

export interface ParsedBatchKeysResult {
  items: CreateAiProviderKeyRequestDTO[];
  duplicateCount: number;
  invalidLines: BatchKeyInvalidLine[];
}

export function parseBatchKeyLines(
  rawText: string | null | undefined,
  labelPrefix = '备用号',
  defaultWeight = 100,
): ParsedBatchKeysResult {
  const cleanPrefix = String(labelPrefix || '').trim() || '备用号';
  const fallbackWeight = Math.max(1, Math.min(1000, Math.round(Number(defaultWeight || 100))));
  const lines = String(rawText ?? '').split(/\r?\n/);

  const items: CreateAiProviderKeyRequestDTO[] = [];
  const seenKeys = new Set<string>();
  let duplicateCount = 0;
  const invalidLines: BatchKeyInvalidLine[] = [];

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNumber = idx + 1;
    const trimmed = lines[idx].trim();
    if (!trimmed) continue;

    let label = '';
    let apiKey = '';
    let weight = fallbackWeight;

    if (trimmed.includes(',') || trimmed.includes('，')) {
      const parts = trimmed.split(/[,，]/).map((p) => p.trim());
      if (parts.length === 2) {
        if (/^\d+$/.test(parts[1]) && parts[0].length >= 4 && !/\s/.test(parts[0])) {
          apiKey = parts[0];
          const parsedW = Number(parts[1]);
          if (!Number.isInteger(parsedW) || parsedW < 1 || parsedW > 1000) {
            invalidLines.push({ lineNumber, reason: '权重须为 1 ~ 1000 的整数' });
            continue;
          }
          weight = parsedW;
        } else {
          label = parts[0];
          apiKey = parts[1];
        }
      } else if (parts.length >= 3) {
        label = parts[0];
        apiKey = parts[1];
        if (parts[2] !== '') {
          const parsedW = Number(parts[2]);
          if (!Number.isInteger(parsedW) || parsedW < 1 || parsedW > 1000) {
            invalidLines.push({ lineNumber, reason: '权重须为 1 ~ 1000 的整数' });
            continue;
          }
          weight = parsedW;
        }
      }
    } else if (trimmed.includes('#')) {
      const hashIdx = trimmed.indexOf('#');
      apiKey = trimmed.slice(0, hashIdx).trim();
      label = trimmed.slice(hashIdx + 1).trim();
    } else {
      apiKey = trimmed;
    }

    if (!apiKey || /\s/.test(apiKey) || apiKey.length < 4 || apiKey.length > 512) {
      invalidLines.push({
        lineNumber,
        reason: '未识别出合法密钥（支持「sk-xxx」、「标签, sk-xxx, 权重」或「sk-xxx # 标签」）',
      });
      continue;
    }

    if (seenKeys.has(apiKey)) {
      duplicateCount += 1;
      continue;
    }

    seenKeys.add(apiKey);
    const finalLabel = (label || `${cleanPrefix} #${items.length + 1}`).slice(0, 64);
    items.push({
      label: finalLabel,
      apiKey,
      weight,
      status: 'ACTIVE',
    });
  }

  return {
    items,
    duplicateCount,
    invalidLines,
  };
}

export function inferModelCapabilitiesFromSlug(modelId: string | null | undefined): {
  capabilities: AiModelCapabilityTag[];
  suggestedDimensions: number | null;
} {
  const slug = String(modelId || '')
    .trim()
    .toLowerCase();
  if (!slug) {
    return { capabilities: ['CHAT_MAIN'], suggestedDimensions: null };
  }

  let suggestedDimensions: number | null = null;
  if (slug.includes('bge-m3') || slug.includes('bge-large')) suggestedDimensions = 1024;
  else if (slug.includes('text-embedding-3-small')) suggestedDimensions = 1536;
  else if (slug.includes('text-embedding-3-large')) suggestedDimensions = 3072;
  else if (slug.includes('text-embedding-v3')) suggestedDimensions = 1024;
  else if (slug.includes('text-embedding-004')) suggestedDimensions = 768;
  else if (slug.includes('embedding-3')) suggestedDimensions = 1024;

  if (/rerank/.test(slug)) {
    return { capabilities: ['RERANKER'], suggestedDimensions: null };
  }
  if (/embed|bge-(?!rerank)/.test(slug)) {
    return { capabilities: ['EMBEDDING'], suggestedDimensions };
  }

  const tags = new Set<AiModelCapabilityTag>(['CHAT_MAIN']);
  if (/-vl\b|vision|gpt-4o|gemini-2|claude-3|glm-4v|qvq/.test(slug)) {
    tags.add('VISION');
  }
  if (/reasoner|-r1\b|qwq|(?:^|\/)o[134](?:$|-)/.test(slug)) {
    tags.add('REASONING');
  }
  if (/flash|mini|turbo|lite|\b7b\b|\b8b\b|haiku/.test(slug)) {
    tags.add('CHAT_FAST');
  }
  return { capabilities: [...tags], suggestedDimensions: null };
}

export function resolvePrimaryCapabilityForModel(
  model:
    | Pick<AiProviderModelResponseDTO, 'modelId' | 'capabilities'>
    | { modelId?: string; capabilities?: readonly string[] | null }
    | string
    | null
    | undefined,
): AiCapability {
  const modelId = typeof model === 'string' ? model : String(model?.modelId || '');
  const rawCaps =
    typeof model === 'object' && model !== null && Array.isArray(model.capabilities)
      ? model.capabilities
      : [];
  const caps = (
    rawCaps.length ? rawCaps : inferModelCapabilitiesFromSlug(modelId).capabilities
  ).map((c) =>
    String(c || '')
      .trim()
      .toUpperCase(),
  );

  if (caps.includes('RERANKER')) return 'RERANKER';
  if (caps.includes('EMBEDDING')) return 'EMBEDDING';
  if (caps.includes('VISION')) return 'VISION';
  if (caps.includes('CHAT_FAST')) return 'CHAT_FAST';
  return 'CHAT_MAIN';
}

export function modelMatchesCapabilitySlot(
  model: Pick<AiProviderModelResponseDTO, 'modelId' | 'capabilities'>,
  capability: AiCapability,
): boolean {
  const rawCaps =
    Array.isArray(model.capabilities) && model.capabilities.length
      ? model.capabilities
      : inferModelCapabilitiesFromSlug(model.modelId).capabilities;
  const caps = rawCaps.map((c) =>
    String(c || '')
      .trim()
      .toUpperCase(),
  );
  if (capability === 'EMBEDDING') return caps.includes('EMBEDDING');
  if (capability === 'RERANKER') return caps.includes('RERANKER');
  if (capability === 'VISION') return caps.includes('VISION');
  if (capability === 'CHAT_FAST') {
    return (
      caps.includes('CHAT_FAST') ||
      (caps.includes('CHAT_MAIN') &&
        !caps.includes('REASONING') &&
        !caps.includes('EMBEDDING') &&
        !caps.includes('RERANKER'))
    );
  }
  return (
    caps.includes('CHAT_MAIN') ||
    caps.includes('REASONING') ||
    caps.includes('CHAT_FAST') ||
    (!caps.includes('EMBEDDING') && !caps.includes('RERANKER'))
  );
}

export interface ModelCatalogGroup {
  key: string;
  label: string;
  mode: 'vendor' | 'capability';
  models: AiProviderModelResponseDTO[];
}

export function groupCatalogModels(
  models: readonly AiProviderModelResponseDTO[] | null | undefined,
): ModelCatalogGroup[] {
  const list = [...(models || [])];
  if (!list.length) return [];

  const slashCount = list.filter((m) => String(m.modelId || '').includes('/')).length;
  if (slashCount >= 8) {
    const byVendor = new Map<string, AiProviderModelResponseDTO[]>();
    for (const m of list) {
      const id = String(m.modelId || '').trim();
      const slashIdx = id.indexOf('/');
      const vendor =
        slashIdx > 0 ? id.slice(0, slashIdx).trim() : String(m.ownedBy || '').trim() || '其他';
      const bucket = byVendor.get(vendor) || [];
      bucket.push(m);
      byVendor.set(vendor, bucket);
    }
    return [...byVendor.entries()]
      .sort((a, b) => {
        if (a[0] === '其他') return 1;
        if (b[0] === '其他') return -1;
        if (b[1].length !== a[1].length) return b[1].length - a[1].length;
        return a[0].localeCompare(b[0]);
      })
      .map(([vendor, items]) => ({
        key: `vendor:${vendor}`,
        label: vendor,
        mode: 'vendor' as const,
        models: items,
      }));
  }

  const buckets: Record<'对话' | '推理' | '识图' | '向量' | '精排', AiProviderModelResponseDTO[]> =
    {
      对话: [],
      推理: [],
      识图: [],
      向量: [],
      精排: [],
    };

  for (const m of list) {
    const rawCaps =
      Array.isArray(m.capabilities) && m.capabilities.length
        ? m.capabilities
        : inferModelCapabilitiesFromSlug(m.modelId).capabilities;
    const caps = rawCaps.map((c) =>
      String(c || '')
        .trim()
        .toUpperCase(),
    );
    if (caps.includes('RERANKER')) buckets['精排'].push(m);
    else if (caps.includes('EMBEDDING')) buckets['向量'].push(m);
    else if (caps.includes('VISION')) buckets['识图'].push(m);
    else if (caps.includes('REASONING')) buckets['推理'].push(m);
    else buckets['对话'].push(m);
  }

  const order: Array<keyof typeof buckets> = ['对话', '推理', '识图', '向量', '精排'];
  return order
    .filter((label) => buckets[label].length > 0)
    .map((label) => ({
      key: `capability:${label}`,
      label,
      mode: 'capability' as const,
      models: buckets[label],
    }));
}

export interface StatusBadgeMeta {
  label: string;
  badgeClass: string;
}

export function resolveProviderStatusMeta(status: AiProviderStatus | string): StatusBadgeMeta {
  return String(status || '').toUpperCase() === 'ENABLED'
    ? { label: '已启用', badgeClass: 'tone-ok' }
    : { label: '已停用', badgeClass: 'tone-muted' };
}

export function resolveKeyStatusMeta(status: AiKeyStatus | string): StatusBadgeMeta {
  const normalized = String(status || '').toUpperCase();
  if (normalized === 'ACTIVE') return { label: '启用中', badgeClass: 'tone-ok' };
  if (normalized === 'EXHAUSTED') return { label: '额度耗尽', badgeClass: 'tone-danger' };
  return { label: '已停用', badgeClass: 'tone-muted' };
}

export interface RuntimeHealthBadgeMeta {
  state: AiHealthState | 'DISABLED';
  label: string;
  badgeClass: string;
  dotClass: string;
  detail: string;
}

export function resolveKeyRuntimeHealthMeta(
  runtimeHealth?: AiKeyRuntimeHealthDTO | null,
  keyStatus?: AiKeyStatus | string,
  overrideCooldownSec?: number | null,
): RuntimeHealthBadgeMeta {
  const normStatus = String(keyStatus || 'ACTIVE').toUpperCase();
  if (normStatus === 'DISABLED') {
    return {
      state: 'DISABLED',
      label: '已停用',
      badgeClass: 'tone-muted',
      dotClass: 'is-muted',
      detail: '该密钥已由管理员停用，不参与线上路由选路',
    };
  }

  const state = String(runtimeHealth?.state || '').toUpperCase() as AiHealthState;
  const rawCooldown =
    overrideCooldownSec != null
      ? Number(overrideCooldownSec)
      : Number(runtimeHealth?.cooldownRemainingSec || 0);
  const cooldown = Math.max(0, Math.round(Number.isFinite(rawCooldown) ? rawCooldown : 0));
  const cooldownText = formatCooldownCountdown(cooldown);
  const lastHttp = Number(runtimeHealth?.lastHttpStatus || 0);

  if (state === 'EXHAUSTED' || normStatus === 'EXHAUSTED') {
    const label =
      lastHttp === 402
        ? '402 余额耗尽'
        : lastHttp === 401
          ? '401 鉴权失效'
          : lastHttp === 403
            ? '403 权限拒绝'
            : '402 余额耗尽';
    return {
      state: 'EXHAUSTED',
      label,
      badgeClass: 'tone-danger',
      dotClass: 'is-danger',
      detail:
        cooldown > 0
          ? `触发账单或鉴权隔离，剩余长冷却 ${cooldownText}（轮换密钥或复位可立即恢复）`
          : '触发账单或鉴权长冷却隔离，请充值或轮换密钥后复位',
    };
  }

  if (state === 'CIRCUIT_OPEN') {
    return {
      state: 'CIRCUIT_OPEN',
      label: cooldown > 0 ? `熔断打开 ${cooldownText}` : '熔断打开',
      badgeClass: 'tone-danger',
      dotClass: 'is-danger',
      detail: '连续瞬态故障达到阈值，熔断器已暂时隔离该节点',
    };
  }

  if (state === 'COOLDOWN') {
    return {
      state: 'COOLDOWN',
      label: cooldown > 0 ? `冷却中 ${cooldownText}` : '冷却中',
      badgeClass: 'tone-warn',
      dotClass: 'is-warn',
      detail:
        lastHttp === 429
          ? '上游 429 限流短退避冷却中，期满后自动恢复'
          : '节点处于短退避冷却窗口，期满后自动恢复选路',
    };
  }

  if (state === 'HEALTHY') {
    return {
      state: 'HEALTHY',
      label: '健康',
      badgeClass: 'tone-ok',
      dotClass: 'is-ok',
      detail: `成功 ${Number(runtimeHealth?.successCount || 0)} 次 · 故障转移 ${Number(runtimeHealth?.failoverCount || 0)} 次`,
    };
  }

  return {
    state: 'UNKNOWN',
    label: '待探测',
    badgeClass: 'tone-info',
    dotClass: 'is-info',
    detail: '尚未产生线上流量样本，可执行测速探活验证连通性',
  };
}

export function resolveTargetHealthMeta(healthState?: AiHealthState | string | null): {
  state: AiHealthState;
  label: string;
  badgeClass: string;
  dotClass: string;
} {
  const s = String(healthState || 'UNKNOWN').toUpperCase();
  if (s === 'HEALTHY') {
    return { state: 'HEALTHY', label: '健康', badgeClass: 'tone-ok', dotClass: 'is-ok' };
  }
  if (s === 'COOLDOWN') {
    return { state: 'COOLDOWN', label: '冷却中', badgeClass: 'tone-warn', dotClass: 'is-warn' };
  }
  if (s === 'EXHAUSTED') {
    return {
      state: 'EXHAUSTED',
      label: '402 余额耗尽',
      badgeClass: 'tone-danger',
      dotClass: 'is-danger',
    };
  }
  if (s === 'CIRCUIT_OPEN') {
    return {
      state: 'CIRCUIT_OPEN',
      label: '熔断打开',
      badgeClass: 'tone-danger',
      dotClass: 'is-danger',
    };
  }
  if (s === 'DISABLED') {
    return {
      state: 'DISABLED',
      label: '已停用',
      badgeClass: 'tone-muted',
      dotClass: 'is-muted',
    };
  }
  return { state: 'UNKNOWN', label: '待观测', badgeClass: 'tone-info', dotClass: 'is-info' };
}

export function formatLatencyBadge(ms: number | null | undefined): string {
  const n = Number(ms);
  if (ms === null || ms === undefined || !Number.isFinite(n) || n <= 0) return '—';
  return `${Math.round(n)} ms`;
}

export interface SyncBadgeMeta {
  synced: boolean;
  label: string;
  badgeClass: string;
  summary: string;
}

export function resolveSyncStatusMeta(
  syncStatus: AiSyncStatus | string | null | undefined,
  revision: number | null | undefined,
  pythonRevision: number | null | undefined,
): SyncBadgeMeta {
  const rev = Math.max(0, Number(revision || 0));
  const pyRev = Math.max(0, Number(pythonRevision || 0));
  const norm = String(syncStatus || '').toUpperCase();
  if (norm === 'SYNCED' && rev === pyRev) {
    return {
      synced: true,
      label: '已同步',
      badgeClass: 'tone-ok',
      summary: `控制面 v${rev} 与 Python 数据面 v${pyRev} 实时一致`,
    };
  }
  if (norm === 'DEGRADED') {
    return {
      synced: false,
      label: '待同步/降级',
      badgeClass: 'tone-warn',
      summary: `配置已持久化（v${rev}），Python 当前版本 v${pyRev}，可点击「同步快照」重推`,
    };
  }
  if (rev !== pyRev) {
    return {
      synced: false,
      label: '待同步/降级',
      badgeClass: 'tone-warn',
      summary: `控制面版本 v${rev} 与 Python 运行态 v${pyRev} 不一致，建议立即同步`,
    };
  }
  return {
    synced: norm === 'SYNCED',
    label: norm === 'SYNCED' ? '已同步' : '待同步/降级',
    badgeClass: norm === 'SYNCED' ? 'tone-ok' : 'tone-info',
    summary: `控制面版本 v${rev} · Python 运行态 v${pyRev}`,
  };
}

export function summarizeProviderPoolMetrics(
  providers: readonly AiProviderResponseDTO[] | null | undefined,
): {
  totalProviders: number;
  enabledProviders: number;
  totalKeys: number;
  activeKeys: number;
  healthyKeys: number;
  exhaustedKeys: number;
  cooldownOrCircuitKeys: number;
  degradedKeys: number;
} {
  let totalProviders = 0;
  let enabledProviders = 0;
  let totalKeys = 0;
  let activeKeys = 0;
  let healthyKeys = 0;
  let exhaustedKeys = 0;
  let cooldownOrCircuitKeys = 0;

  for (const p of providers || []) {
    totalProviders += 1;
    const providerEnabled = String(p.status || '').toUpperCase() === 'ENABLED';
    if (providerEnabled) enabledProviders += 1;
    const keys = Array.isArray(p.keys) ? p.keys : [];
    for (const k of keys) {
      totalKeys += 1;
      const kStatus = String(k.status || '').toUpperCase();
      const rtState = String(k.runtimeHealth?.state || '').toUpperCase();
      if (kStatus === 'ACTIVE' && providerEnabled) {
        activeKeys += 1;
        if (rtState !== 'EXHAUSTED' && rtState !== 'CIRCUIT_OPEN' && rtState !== 'COOLDOWN') {
          healthyKeys += 1;
        }
      }
      if (kStatus === 'EXHAUSTED' || rtState === 'EXHAUSTED') {
        exhaustedKeys += 1;
      } else if (kStatus !== 'DISABLED' && (rtState === 'COOLDOWN' || rtState === 'CIRCUIT_OPEN')) {
        cooldownOrCircuitKeys += 1;
      }
    }
  }

  return {
    totalProviders,
    enabledProviders,
    totalKeys,
    activeKeys,
    healthyKeys,
    exhaustedKeys,
    cooldownOrCircuitKeys,
    degradedKeys: exhaustedKeys + cooldownOrCircuitKeys,
  };
}

export function validateEmbeddingDimensions(
  capability: AiCapability | string,
  rawDimensions: number | string | null | undefined,
): { valid: boolean; normalized: number | null; error: string } {
  if (String(capability || '').toUpperCase() !== 'EMBEDDING') {
    return { valid: true, normalized: null, error: '' };
  }
  if (
    rawDimensions === null ||
    rawDimensions === undefined ||
    String(rawDimensions).trim() === ''
  ) {
    return { valid: true, normalized: null, error: '' };
  }
  const num = Number(rawDimensions);
  if (!Number.isInteger(num) || num < 0) {
    return {
      valid: false,
      normalized: null,
      error: '向量维度须为留空（默认）或 64 ~ 4096 之间的整数',
    };
  }
  if (num === 0) {
    return { valid: true, normalized: null, error: '' };
  }
  if (num < 64 || num > 4096) {
    return {
      valid: false,
      normalized: null,
      error: '向量维度须介于 64 ~ 4096 之间（或留空使用模型原生维度）',
    };
  }
  return { valid: true, normalized: num, error: '' };
}

export interface EditableRouteTarget {
  localKey: string;
  targetId: string;
  providerId: string;
  providerName: string;
  providerStatus: AiProviderStatus;
  upstreamModel: string;
  priority: number;
  weight: number;
  dimensionsInput: string;
  enabled: boolean;
  activeKeyCount: number;
  healthState: AiHealthState;
  ewmaTtftMs: number | null;
  failoverCount: number;
}

export function detectEmbeddingDimensionConflict(
  targets: readonly Pick<EditableRouteTarget, 'enabled' | 'dimensionsInput' | 'upstreamModel'>[],
): string {
  const explicitDims = new Set<number>();
  let unspecifiedCount = 0;
  let enabledCount = 0;

  for (const t of targets || []) {
    if (!t.enabled) continue;
    enabledCount += 1;
    const check = validateEmbeddingDimensions('EMBEDDING', t.dimensionsInput);
    if (!check.valid) return check.error;
    if (check.normalized !== null) {
      explicitDims.add(check.normalized);
    } else {
      unspecifiedCount += 1;
    }
  }

  if (explicitDims.size > 1) {
    const dimsText = [...explicitDims].sort((a, b) => a - b).join(' / ');
    return `当前启用目标声明了不一致的向量维度（${dimsText}），故障切换时会导致 Milvus 向量空间错位，请统一维度后再保存`;
  }
  if (enabledCount > 1 && explicitDims.size === 1 && unspecifiedCount > 0) {
    const dim = [...explicitDims][0];
    return `部分启用目标未显式声明向量维度（其余目标为 ${dim} 维），请确认各备用模型输出维度与现有索引完全一致`;
  }
  return '';
}

export function sortEditableRouteTargets<T extends { priority: number; weight: number }>(
  targets: readonly T[],
): T[] {
  return [...(targets || [])]
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => {
      const pa = Number(a.item.priority ?? 10);
      const pb = Number(b.item.priority ?? 10);
      if (pa !== pb) return pa - pb;
      const wa = Number(a.item.weight ?? 100);
      const wb = Number(b.item.weight ?? 100);
      if (wa !== wb) return wb - wa;
      return a.idx - b.idx;
    })
    .map((entry) => entry.item);
}

export function moveRouteTarget<T extends { priority: number }>(
  targets: readonly T[],
  index: number,
  direction: 'up' | 'down',
): T[] {
  const list = (targets || []).map((item) => ({ ...item }));
  const swapIdx = direction === 'up' ? index - 1 : index + 1;
  if (index < 0 || index >= list.length || swapIdx < 0 || swapIdx >= list.length) {
    return list;
  }

  const firstIdx = Math.min(index, swapIdx);
  const secondIdx = Math.max(index, swapIdx);
  const first = list[firstIdx];
  const second = list[secondIdx];
  const pFirst = Math.max(1, Math.min(1000, Math.round(Number(first.priority || 10))));
  const pSecond = Math.max(1, Math.min(1000, Math.round(Number(second.priority || 10))));

  list[firstIdx] = second;
  list[secondIdx] = first;

  if (pFirst < pSecond) {
    list[firstIdx].priority = pFirst;
    list[secondIdx].priority = pSecond;
  } else {
    // 若原相邻两项优先级相同，则重新拉开 10 步长，保证上移/下移后选路先后顺序真实改变。
    list[firstIdx].priority = pFirst;
    const minNext = Math.min(1000, pFirst + 10);
    list[secondIdx].priority = Math.min(1000, Math.max(minNext, pSecond + 10));
    for (let i = secondIdx + 1; i < list.length; i += 1) {
      const prevP = list[i - 1].priority;
      if (Number(list[i].priority || 10) < prevP) {
        list[i].priority = prevP;
      }
    }
  }
  return list;
}

export interface FailoverChainNodePreview {
  targetKey: string;
  providerId: string;
  providerName: string;
  presetCode: string;
  upstreamModel: string;
  priority: number;
  weight: number;
  providerEnabled: boolean;
  activeKeyCount: number;
  healthState: AiHealthState;
  healthLabel: string;
  healthDotClass: string;
  ewmaTtftMs: number | null;
  latencyText: string;
}

export interface FailoverChainStagePreview {
  tierIndex: number;
  tierCode: string;
  tierTitle: string;
  priority: number | null;
  kind: 'route_tier' | 'chat_main_reuse' | 'env_fallback';
  nodes: FailoverChainNodePreview[];
  note: string;
}

function tierRoleTitle(tierIndex: number): string {
  if (tierIndex === 1) return 'P1 主力';
  if (tierIndex === 2) return 'P2 备用';
  if (tierIndex === 3) return 'P3 兜底';
  return `P${tierIndex} 扩展`;
}

export function buildFailoverChainPreview(options: {
  capability: AiCapability;
  fallbackToEnv: boolean;
  envFallbackAvailable?: boolean;
  targets: readonly EditableRouteTarget[];
  providers?: readonly AiProviderResponseDTO[];
}): FailoverChainStagePreview[] {
  const providerById = new Map<string, AiProviderResponseDTO>();
  for (const p of options.providers || []) {
    providerById.set(p.providerId, p);
  }

  const enabledTargets = sortEditableRouteTargets(
    (options.targets || []).filter(
      (t) => t.enabled && String(t.providerId || '').trim() && String(t.upstreamModel || '').trim(),
    ),
  );

  const buckets = new Map<number, EditableRouteTarget[]>();
  for (const target of enabledTargets) {
    const p = Math.max(1, Math.min(1000, Math.round(Number(target.priority || 10))));
    const group = buckets.get(p) || [];
    group.push(target);
    buckets.set(p, group);
  }

  const stages: FailoverChainStagePreview[] = [];
  const sortedPriorities = [...buckets.keys()].sort((a, b) => a - b);
  sortedPriorities.forEach((prio, idx) => {
    const tierIndex = idx + 1;
    const items = buckets.get(prio) || [];
    const nodes: FailoverChainNodePreview[] = items.map((t) => {
      const liveProvider = providerById.get(t.providerId);
      const providerName = liveProvider?.name || t.providerName || t.providerId;
      const presetCode = liveProvider?.presetCode || 'custom';
      const providerEnabled = liveProvider
        ? String(liveProvider.status || '').toUpperCase() === 'ENABLED'
        : String(t.providerStatus || 'ENABLED').toUpperCase() === 'ENABLED';
      const activeKeyCount = liveProvider
        ? Number(liveProvider.activeKeyCount ?? 0)
        : Number(t.activeKeyCount ?? 0);
      const health = resolveTargetHealthMeta(t.healthState);
      return {
        targetKey: t.localKey || t.targetId || `${t.providerId}:${t.upstreamModel}`,
        providerId: t.providerId,
        providerName,
        presetCode,
        upstreamModel: t.upstreamModel,
        priority: prio,
        weight: Math.max(1, Math.round(Number(t.weight || 100))),
        providerEnabled,
        activeKeyCount,
        healthState: health.state,
        healthLabel: !providerEnabled
          ? '供应商已停用'
          : activeKeyCount <= 0
            ? '无启用 Key'
            : health.label,
        healthDotClass: !providerEnabled || activeKeyCount <= 0 ? 'is-muted' : health.dotClass,
        ewmaTtftMs: t.ewmaTtftMs,
        latencyText: formatLatencyBadge(t.ewmaTtftMs),
      };
    });

    stages.push({
      tierIndex,
      tierCode: `P${tierIndex}`,
      tierTitle: tierRoleTitle(tierIndex),
      priority: prio,
      kind: 'route_tier',
      nodes,
      note: `优先级 ${prio}${nodes.length > 1 ? `（同级 ${nodes.length} 节点按策略分流）` : ''}`,
    });
  });

  if (stages.length === 0 && options.capability === 'CHAT_FAST') {
    stages.push({
      tierIndex: 1,
      tierCode: 'AUTO',
      tierTitle: '复用 CHAT_MAIN',
      priority: null,
      kind: 'chat_main_reuse',
      nodes: [],
      note: '当前未配置独立快速意图目标，运行时自动复用主对话路由池',
    });
  }

  if (options.fallbackToEnv) {
    stages.push({
      tierIndex: stages.length + 1,
      tierCode: 'ENV',
      tierTitle: '.env 基线',
      priority: null,
      kind: 'env_fallback',
      nodes: [],
      note:
        options.envFallbackAvailable === false
          ? '已开启 .env 兜底（检测到环境变量基线未配置）'
          : '当无启用数据库路线时平滑回退启动 .env 配置',
    });
  }

  return stages;
}

export interface PolicyDraftInput {
  capability: AiCapability;
  strategy: AiRoutingStrategy;
  maxAttempts: number;
  firstTokenTimeoutMs: number;
  fallbackToEnv: boolean;
  cbFailureThreshold: number;
  cbCooldownSeconds: number;
  targets: readonly EditableRouteTarget[];
}

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function normalizeRoutingPolicyPayload(draft: PolicyDraftInput): {
  valid: boolean;
  error: string;
  warning: string;
  payload: UpdateAiRoutingPolicyRequestDTO | null;
} {
  const targets: UpdateAiRouteTargetRequestDTO[] = [];
  for (let i = 0; i < (draft.targets || []).length; i += 1) {
    const row = draft.targets[i];
    const providerId = String(row.providerId || '').trim();
    const upstreamModel = String(row.upstreamModel || '').trim();
    if (!providerId) {
      return {
        valid: false,
        error: `第 ${i + 1} 条路由目标尚未选择供应商`,
        warning: '',
        payload: null,
      };
    }
    if (!upstreamModel) {
      return {
        valid: false,
        error: `第 ${i + 1} 条路由目标尚未填写上游模型名称`,
        warning: '',
        payload: null,
      };
    }
    const dimCheck = validateEmbeddingDimensions(draft.capability, row.dimensionsInput);
    if (!dimCheck.valid) {
      return {
        valid: false,
        error: `第 ${i + 1} 条路由目标：${dimCheck.error}`,
        warning: '',
        payload: null,
      };
    }

    targets.push({
      targetId: String(row.targetId || '').trim(),
      providerId,
      upstreamModel,
      priority: clampInt(row.priority, 1, 1000, Math.min(1000, (i + 1) * 10)),
      weight: clampInt(row.weight, 1, 1000, 100),
      dimensions: dimCheck.normalized,
      enabled: Boolean(row.enabled),
    });
  }

  let warning = '';
  if (draft.capability === 'EMBEDDING') {
    const conflict = detectEmbeddingDimensionConflict(draft.targets);
    if (conflict.includes('不一致的向量维度')) {
      return {
        valid: false,
        error: conflict,
        warning: '',
        payload: null,
      };
    }
    warning = conflict;
  }

  return {
    valid: true,
    error: '',
    warning,
    payload: {
      strategy: draft.strategy || 'PRIORITY_FAILOVER',
      maxAttempts: clampInt(draft.maxAttempts, 1, 10, 3),
      firstTokenTimeoutMs: clampInt(draft.firstTokenTimeoutMs, 1000, 120000, 15000),
      fallbackToEnv: Boolean(draft.fallbackToEnv),
      cbFailureThreshold: clampInt(draft.cbFailureThreshold, 1, 20, 3),
      cbCooldownSeconds: clampInt(draft.cbCooldownSeconds, 5, 3600, 20),
      targets,
    },
  };
}

export function createDefaultRoutingPolicy(capability: AiCapability): AiRoutingPolicyResponseDTO {
  return {
    capability,
    strategy: 'PRIORITY_FAILOVER',
    maxAttempts: 3,
    firstTokenTimeoutMs: 15000,
    fallbackToEnv: true,
    cbFailureThreshold: 3,
    cbCooldownSeconds: 20,
    revision: 1,
    updatedAt: '',
    envFallbackAvailable: true,
    targets: [],
  };
}

export function ensureAllCapabilityPolicies(
  policies?: readonly AiRoutingPolicyResponseDTO[] | null,
): AiRoutingPolicyResponseDTO[] {
  const byCap = new Map<AiCapability, AiRoutingPolicyResponseDTO>();
  for (const p of policies || []) {
    const cap = String(p?.capability || '').toUpperCase() as AiCapability;
    if (AI_CAPABILITY_ORDER.includes(cap)) {
      byCap.set(cap, {
        ...createDefaultRoutingPolicy(cap),
        ...p,
        capability: cap,
        targets: Array.isArray(p.targets) ? p.targets : [],
      });
    }
  }
  return AI_CAPABILITY_ORDER.map((cap) => byCap.get(cap) || createDefaultRoutingPolicy(cap));
}

export function buildDemoAiProvidersData(): {
  providers: AiProviderListResponseDTO;
  routing: AiRoutingOverviewResponseDTO;
  observability: AiRoutingObservabilityResponseDTO;
} {
  const dsModels: AiProviderModelResponseDTO[] = [
    {
      modelId: 'deepseek-chat',
      displayName: 'DeepSeek-V3 (deepseek-chat)',
      ownedBy: 'deepseek',
      capabilities: ['CHAT_MAIN', 'CHAT_FAST'],
      suggestedDimensions: null,
      contextLength: 65536,
      source: 'DISCOVERED',
      manualOverride: false,
      enabled: true,
      updatedAt: '2026-12-14T06:08:00Z',
    },
    {
      modelId: 'deepseek-reasoner',
      displayName: 'DeepSeek-R1 (deepseek-reasoner)',
      ownedBy: 'deepseek',
      capabilities: ['CHAT_MAIN', 'REASONING'],
      suggestedDimensions: null,
      contextLength: 65536,
      source: 'DISCOVERED',
      manualOverride: false,
      enabled: true,
      updatedAt: '2026-12-14T06:08:00Z',
    },
  ];

  const qwenModels: AiProviderModelResponseDTO[] = [
    {
      modelId: 'qwen-plus',
      displayName: '通义千问 Plus',
      ownedBy: 'alibaba',
      capabilities: ['CHAT_MAIN'],
      suggestedDimensions: null,
      contextLength: 131072,
      source: 'DISCOVERED',
      manualOverride: false,
      enabled: true,
      updatedAt: '2026-12-14T06:09:00Z',
    },
    {
      modelId: 'qwen-turbo',
      displayName: '通义千问 Turbo',
      ownedBy: 'alibaba',
      capabilities: ['CHAT_MAIN', 'CHAT_FAST'],
      suggestedDimensions: null,
      contextLength: 131072,
      source: 'DISCOVERED',
      manualOverride: false,
      enabled: true,
      updatedAt: '2026-12-14T06:09:00Z',
    },
    {
      modelId: 'qwen-vl-plus',
      displayName: '通义千问 VL 视觉',
      ownedBy: 'alibaba',
      capabilities: ['VISION', 'CHAT_MAIN'],
      suggestedDimensions: null,
      contextLength: 32768,
      source: 'DISCOVERED',
      manualOverride: false,
      enabled: true,
      updatedAt: '2026-12-14T06:09:00Z',
    },
    {
      modelId: 'text-embedding-v3',
      displayName: '通用向量 v3',
      ownedBy: 'alibaba',
      capabilities: ['EMBEDDING'],
      suggestedDimensions: 1024,
      contextLength: 8192,
      source: 'DISCOVERED',
      manualOverride: false,
      enabled: true,
      updatedAt: '2026-12-14T06:09:00Z',
    },
    {
      modelId: 'gte-rerank',
      displayName: '百炼 GTE 语义精排',
      ownedBy: 'alibaba',
      capabilities: ['RERANKER'],
      suggestedDimensions: null,
      contextLength: 4096,
      source: 'MANUAL',
      manualOverride: true,
      enabled: true,
      updatedAt: '2026-12-14T06:09:00Z',
    },
  ];

  const defaultCompat: AiProviderCompatOptionsDTO = {
    rerankAdapter: 'OPENAI_COMPAT',
    tokenParam: 'AUTO',
    supportsJsonMode: true,
    supportsStreamUsage: true,
  };

  const providers: AiProviderListResponseDTO = {
    revision: 6,
    pythonRevision: 6,
    syncStatus: 'SYNCED',
    items: [
      {
        providerId: 'demo-deepseek-primary',
        name: 'DeepSeek 主力集群',
        presetCode: 'deepseek',
        protocol: 'OPENAI_COMPAT',
        baseUrl: 'https://api.deepseek.com/v1',
        egressProxyUrl: '',
        connectTimeoutMs: 8000,
        readTimeoutMs: 60000,
        status: 'ENABLED',
        remark: '主力高性价比导购生成式对话线路',
        extraHeaders: {},
        endpointPaths: { chatPath: '', embeddingPath: '', rerankPath: '', modelsPath: '' },
        compatOptions: defaultCompat,
        modelsSyncedAt: '2026-12-14T06:08:00Z',
        enabledModelCount: 2,
        totalModelCount: 2,
        models: dsModels,
        createdAt: '2026-12-14T06:00:00Z',
        updatedAt: '2026-12-14T06:10:00Z',
        activeKeyCount: 2,
        keys: [
          {
            keyId: 'demo-key-ds-1',
            providerId: 'demo-deepseek-primary',
            label: '生产主号 A',
            keyMask: 'sk-****a1b2',
            hasKey: true,
            weight: 100,
            status: 'ACTIVE',
            lastProbeOk: true,
            lastProbeHttpStatus: 200,
            lastProbeLatencyMs: 340,
            lastProbeError: '',
            lastProbeAt: '2026-12-14T06:08:00Z',
            runtimeHealth: {
              state: 'HEALTHY',
              cooldownRemainingSec: 0,
              ewmaTtftMs: 325,
              lastErrorCategory: '',
              lastHttpStatus: 200,
              successCount: 128,
              failureCount: 0,
              failoverCount: 0,
              circuitState: 'CLOSED',
              failuresInWindow: 0,
              promptTokens: 38200,
              completionTokens: 21500,
              totalTokens: 59700,
            },
            createdAt: '2026-12-14T06:00:00Z',
            updatedAt: '2026-12-14T06:08:00Z',
          },
          {
            keyId: 'demo-key-ds-2',
            providerId: 'demo-deepseek-primary',
            label: '生产备号 B',
            keyMask: 'sk-****c9d8',
            hasKey: true,
            weight: 80,
            status: 'ACTIVE',
            lastProbeOk: true,
            lastProbeHttpStatus: 200,
            lastProbeLatencyMs: 390,
            lastProbeError: '',
            lastProbeAt: '2026-12-14T06:05:00Z',
            runtimeHealth: {
              state: 'COOLDOWN',
              cooldownRemainingSec: 18,
              ewmaTtftMs: 410,
              lastErrorCategory: 'RATE_LIMIT',
              lastHttpStatus: 429,
              successCount: 42,
              failureCount: 1,
              failoverCount: 1,
              circuitState: 'CLOSED',
              failuresInWindow: 1,
              promptTokens: 12400,
              completionTokens: 6900,
              totalTokens: 19300,
            },
            createdAt: '2026-12-14T06:00:00Z',
            updatedAt: '2026-12-14T06:05:00Z',
          },
        ],
      },
      {
        providerId: 'demo-qwen-backup',
        name: '通义千问百炼',
        presetCode: 'qwen',
        protocol: 'OPENAI_COMPAT',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        egressProxyUrl: '',
        connectTimeoutMs: 8000,
        readTimeoutMs: 60000,
        status: 'ENABLED',
        remark: '跨厂商全模态兜底与向量线路',
        extraHeaders: {},
        endpointPaths: { chatPath: '', embeddingPath: '', rerankPath: '', modelsPath: '' },
        compatOptions: {
          rerankAdapter: 'DASHSCOPE',
          tokenParam: 'AUTO',
          supportsJsonMode: true,
          supportsStreamUsage: true,
        },
        modelsSyncedAt: '2026-12-14T06:09:00Z',
        enabledModelCount: 5,
        totalModelCount: 5,
        models: qwenModels,
        createdAt: '2026-12-14T06:00:00Z',
        updatedAt: '2026-12-14T06:10:00Z',
        activeKeyCount: 1,
        keys: [
          {
            keyId: 'demo-key-qwen-1',
            providerId: 'demo-qwen-backup',
            label: '百炼企业主号',
            keyMask: 'sk-****7f3e',
            hasKey: true,
            weight: 100,
            status: 'ACTIVE',
            lastProbeOk: true,
            lastProbeHttpStatus: 200,
            lastProbeLatencyMs: 285,
            lastProbeError: '',
            lastProbeAt: '2026-12-14T06:09:00Z',
            runtimeHealth: {
              state: 'HEALTHY',
              cooldownRemainingSec: 0,
              ewmaTtftMs: 290,
              lastErrorCategory: '',
              lastHttpStatus: 200,
              successCount: 64,
              failureCount: 0,
              failoverCount: 0,
              circuitState: 'CLOSED',
              failuresInWindow: 0,
              promptTokens: 19600,
              completionTokens: 11200,
              totalTokens: 30800,
            },
            createdAt: '2026-12-14T06:00:00Z',
            updatedAt: '2026-12-14T06:09:00Z',
          },
        ],
      },
    ],
  };

  const routing: AiRoutingOverviewResponseDTO = {
    revision: 6,
    pythonRevision: 6,
    syncStatus: 'SYNCED',
    policies: ensureAllCapabilityPolicies([
      {
        capability: 'CHAT_MAIN',
        strategy: 'PRIORITY_FAILOVER',
        maxAttempts: 3,
        firstTokenTimeoutMs: 15000,
        fallbackToEnv: true,
        cbFailureThreshold: 3,
        cbCooldownSeconds: 20,
        revision: 6,
        updatedAt: '2026-12-14T06:10:00Z',
        envFallbackAvailable: true,
        targets: [
          {
            targetId: 'demo-t-1',
            capability: 'CHAT_MAIN',
            providerId: 'demo-deepseek-primary',
            providerName: 'DeepSeek 主力集群',
            providerStatus: 'ENABLED',
            upstreamModel: 'deepseek-chat',
            priority: 10,
            weight: 100,
            dimensions: null,
            enabled: true,
            activeKeyCount: 2,
            healthState: 'HEALTHY',
            ewmaTtftMs: 325,
            failoverCount: 1,
          },
          {
            targetId: 'demo-t-2',
            capability: 'CHAT_MAIN',
            providerId: 'demo-qwen-backup',
            providerName: '通义千问百炼',
            providerStatus: 'ENABLED',
            upstreamModel: 'qwen-plus',
            priority: 20,
            weight: 100,
            dimensions: null,
            enabled: true,
            activeKeyCount: 1,
            healthState: 'HEALTHY',
            ewmaTtftMs: 290,
            failoverCount: 0,
          },
        ],
      },
      {
        capability: 'EMBEDDING',
        strategy: 'PRIORITY_FAILOVER',
        maxAttempts: 2,
        firstTokenTimeoutMs: 10000,
        fallbackToEnv: true,
        cbFailureThreshold: 3,
        cbCooldownSeconds: 20,
        revision: 6,
        updatedAt: '2026-12-14T06:10:00Z',
        envFallbackAvailable: true,
        targets: [
          {
            targetId: 'demo-t-emb-1',
            capability: 'EMBEDDING',
            providerId: 'demo-qwen-backup',
            providerName: '通义千问百炼',
            providerStatus: 'ENABLED',
            upstreamModel: 'text-embedding-v3',
            priority: 10,
            weight: 100,
            dimensions: 1024,
            enabled: true,
            activeKeyCount: 1,
            healthState: 'HEALTHY',
            ewmaTtftMs: 145,
            failoverCount: 0,
          },
        ],
      },
    ]),
  };

  const observability: AiRoutingObservabilityResponseDTO = {
    revision: 6,
    pythonRevision: 6,
    syncStatus: 'SYNCED',
    windowSeconds: 3600,
    summary: {
      totalRequests: 234,
      successRequests: 232,
      failedRequests: 2,
      failoverSuccessCount: 5,
      successRate: 99.1,
      avgTtftMs: 318,
      p50TtftMs: 298,
      p95TtftMs: 560,
      promptTokens: 70200,
      completionTokens: 39600,
      totalTokens: 109800,
      activeCooldownCount: 1,
      circuitOpenCount: 0,
      exhaustedKeyCount: 0,
    },
    errorBreakdown: [
      { category: 'RATE_LIMIT', count: 4 },
      { category: 'TIMEOUT', count: 1 },
    ],
    degradedItems: [
      {
        capability: 'CHAT_MAIN',
        providerId: 'demo-deepseek-primary',
        providerName: 'DeepSeek 主力集群',
        keyId: 'demo-key-ds-2',
        keyLabel: '生产备号 B',
        keyMask: 'sk-****c9d8',
        state: 'COOLDOWN',
        circuitState: 'CLOSED',
        cooldownRemainingSec: 18,
        lastErrorCategory: 'RATE_LIMIT',
        lastHttpStatus: 429,
        failureCount: 1,
      },
    ],
    recentEvents: [
      {
        eventId: 'evt-demo-1',
        timestamp: '2026-12-14T07:35:10Z',
        capability: 'CHAT_MAIN',
        strategy: 'PRIORITY_FAILOVER',
        outcome: 'FAILOVER_OK',
        failoverOccurred: true,
        totalMs: 1260,
        ttftMs: 292,
        promptTokens: 210,
        completionTokens: 146,
        winningProviderName: '通义千问百炼',
        winningKeyMask: 'sk-****7f3e',
        winningModel: 'qwen-plus',
        errorCategory: '',
        attemptsCount: 2,
        hopsSummary: 'DeepSeek 主力集群(429) → 通义千问百炼(200)',
      },
      {
        eventId: 'evt-demo-2',
        timestamp: '2026-12-14T07:34:42Z',
        capability: 'CHAT_MAIN',
        strategy: 'PRIORITY_FAILOVER',
        outcome: 'OK',
        failoverOccurred: false,
        totalMs: 980,
        ttftMs: 315,
        promptTokens: 164,
        completionTokens: 118,
        winningProviderName: 'DeepSeek 主力集群',
        winningKeyMask: 'sk-****a1b2',
        winningModel: 'deepseek-chat',
        errorCategory: '',
        attemptsCount: 1,
        hopsSummary: 'DeepSeek 主力集群(200)',
      },
      {
        eventId: 'evt-demo-3',
        timestamp: '2026-12-14T07:33:15Z',
        capability: 'EMBEDDING',
        strategy: 'PRIORITY_FAILOVER',
        outcome: 'OK',
        failoverOccurred: false,
        totalMs: 148,
        ttftMs: 148,
        promptTokens: 58,
        completionTokens: 0,
        winningProviderName: '通义千问百炼',
        winningKeyMask: 'sk-****7f3e',
        winningModel: 'text-embedding-v3',
        errorCategory: '',
        attemptsCount: 1,
        hopsSummary: '通义千问百炼(200)',
      },
    ],
  };

  return { providers, routing, observability };
}
