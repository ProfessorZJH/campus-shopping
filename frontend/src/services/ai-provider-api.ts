import { api } from './api.js';

export type AiProtocol = 'OPENAI_COMPAT';
export type AiProviderStatus = 'ENABLED' | 'DISABLED';
export type AiKeyStatus = 'ACTIVE' | 'DISABLED' | 'EXHAUSTED';
export type AiCapability = 'CHAT_MAIN' | 'CHAT_FAST' | 'EMBEDDING' | 'VISION' | 'RERANKER';
export type AiModelCapabilityTag = AiCapability | 'REASONING';
export type AiRoutingStrategy =
  'PRIORITY_FAILOVER' | 'WEIGHTED_ROUND_ROBIN' | 'LOWEST_LATENCY' | 'DRAIN_QUOTA';
export type AiHealthState =
  'HEALTHY' | 'COOLDOWN' | 'EXHAUSTED' | 'CIRCUIT_OPEN' | 'DISABLED' | 'UNKNOWN';
export type AiSyncStatus = 'SYNCED' | 'DEGRADED' | 'SKIPPED';
export type AiRerankAdapter = 'OPENAI_COMPAT' | 'DASHSCOPE';
export type AiTokenParamMode = 'AUTO' | 'MAX_COMPLETION_TOKENS' | 'MAX_TOKENS';
export type AiModelSource = 'DISCOVERED' | 'MANUAL';

export interface AiProviderEndpointPathsDTO {
  chatPath?: string;
  embeddingPath?: string;
  rerankPath?: string;
  modelsPath?: string;
}

export interface AiProviderCompatOptionsDTO {
  rerankAdapter?: AiRerankAdapter | string;
  tokenParam?: AiTokenParamMode | string;
  supportsJsonMode?: boolean;
  supportsStreamUsage?: boolean;
}

export interface AiProviderModelResponseDTO {
  modelId: string;
  displayName: string;
  ownedBy?: string;
  capabilities: string[];
  suggestedDimensions: number | null;
  contextLength: number | null;
  source?: AiModelSource | string;
  manualOverride?: boolean;
  enabled?: boolean;
  updatedAt?: string | null;
}

export interface AiProviderModelUpsertRequestDTO {
  modelId: string;
  displayName: string;
  capabilities: string[];
  suggestedDimensions: number | null;
  contextLength: number | null;
  source: AiModelSource | string;
  manualOverride: boolean;
  enabled: boolean;
}

export interface DiscoverAiModelsRequestDTO {
  providerId?: string;
  keyId?: string;
  protocol?: AiProtocol;
  baseUrl?: string;
  egressProxyUrl?: string;
  apiKey?: string;
  extraHeaders?: Record<string, string>;
  endpointPaths?: AiProviderEndpointPathsDTO;
  timeoutMs?: number;
  persist?: boolean;
}

export interface AiProviderModelDiscoveryResponseDTO {
  ok: boolean;
  httpStatus: number;
  totalMs: number | null;
  errorCategory: string;
  safeMessage: string;
  persisted?: boolean;
  modelsSyncedAt?: string | null;
  models: AiProviderModelResponseDTO[];
}

export interface SaveAiProviderModelsRequestDTO {
  models: AiProviderModelUpsertRequestDTO[];
}

export interface AiProviderModelCatalogResponseDTO {
  providerId: string;
  modelsSyncedAt: string | null;
  enabledModelCount: number;
  totalModelCount: number;
  models: AiProviderModelResponseDTO[];
}

export interface AiProviderPresetResponseDTO {
  presetCode: string;
  displayName: string;
  protocol: AiProtocol | string;
  defaultBaseUrl: string;
  suggestedChatModels: string[];
  suggestedEmbeddingModels: string[];
  suggestedVisionModels: string[];
  suggestedRerankerModels: string[];
  description: string;
}

export interface AiKeyRuntimeHealthDTO {
  state: AiHealthState;
  cooldownRemainingSec: number;
  ewmaTtftMs: number | null;
  lastErrorCategory: string;
  lastHttpStatus: number | null;
  successCount: number;
  failureCount: number;
  failoverCount: number;
  circuitState?: 'CLOSED' | 'HALF_OPEN' | 'OPEN' | string;
  failuresInWindow?: number;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  lastSuccessAt?: string | null;
  lastFailureAt?: string | null;
}

export interface AiProviderKeyResponseDTO {
  keyId: string;
  providerId: string;
  label: string;
  keyMask: string;
  hasKey: boolean;
  weight: number;
  status: AiKeyStatus;
  lastProbeOk: boolean | null;
  lastProbeHttpStatus: number | null;
  lastProbeLatencyMs: number | null;
  lastProbeError: string;
  lastProbeAt: string | null;
  runtimeHealth?: AiKeyRuntimeHealthDTO | null;
  createdAt: string;
  updatedAt: string;
}

export interface AiProviderResponseDTO {
  providerId: string;
  name: string;
  presetCode: string;
  protocol: AiProtocol | string;
  baseUrl: string;
  egressProxyUrl: string;
  connectTimeoutMs: number;
  readTimeoutMs: number;
  status: AiProviderStatus;
  remark: string;
  extraHeaders?: Record<string, string>;
  endpointPaths?: AiProviderEndpointPathsDTO | null;
  compatOptions?: AiProviderCompatOptionsDTO | null;
  modelsSyncedAt?: string | null;
  enabledModelCount?: number;
  totalModelCount?: number;
  models?: AiProviderModelResponseDTO[];
  createdAt: string;
  updatedAt: string;
  activeKeyCount: number;
  keys: AiProviderKeyResponseDTO[];
}

export interface AiProviderListResponseDTO {
  revision: number;
  syncStatus: AiSyncStatus;
  pythonRevision: number;
  items: AiProviderResponseDTO[];
}

export interface CreateAiProviderRequestDTO {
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
  extraHeaders?: Record<string, string>;
  endpointPaths?: AiProviderEndpointPathsDTO;
  compatOptions?: AiProviderCompatOptionsDTO;
}

export interface UpdateAiProviderRequestDTO {
  name: string;
  presetCode: string;
  protocol: AiProtocol;
  baseUrl: string;
  egressProxyUrl: string;
  connectTimeoutMs: number;
  readTimeoutMs: number;
  status: AiProviderStatus;
  remark: string;
  extraHeaders?: Record<string, string>;
  endpointPaths?: AiProviderEndpointPathsDTO;
  compatOptions?: AiProviderCompatOptionsDTO;
}

export interface AiProviderMutationResponseDTO {
  provider: AiProviderResponseDTO;
  revision: number;
  syncStatus: AiSyncStatus;
}

export interface AiSyncResultResponseDTO {
  revision: number;
  syncStatus: AiSyncStatus;
  pythonRevision: number;
  message: string;
}

export interface CreateAiProviderKeyRequestDTO {
  label: string;
  apiKey: string;
  weight: number;
  status: AiKeyStatus;
}

export interface BatchCreateAiProviderKeysRequestDTO {
  items: CreateAiProviderKeyRequestDTO[];
}

export interface BatchCreateAiProviderKeysResponseDTO {
  createdCount: number;
  skippedCount: number;
  keys: AiProviderKeyResponseDTO[];
  revision: number;
  syncStatus: AiSyncStatus;
}

export interface UpdateAiProviderKeyRequestDTO {
  label: string;
  apiKey: string;
  weight: number;
  status: AiKeyStatus;
}

export interface AiProviderKeyMutationResponseDTO {
  key: AiProviderKeyResponseDTO;
  revision: number;
  syncStatus: AiSyncStatus;
}

export interface ProbeAiProviderRequestDTO {
  capability: AiCapability;
  providerId: string;
  keyId: string;
  protocol: AiProtocol;
  baseUrl: string;
  egressProxyUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  dimensions?: number | null;
  extraHeaders?: Record<string, string>;
  endpointPaths?: AiProviderEndpointPathsDTO;
  compatOptions?: AiProviderCompatOptionsDTO;
}

export interface AiProviderProbeResponseDTO {
  ok: boolean;
  httpStatus: number;
  ttftMs: number | null;
  totalMs: number | null;
  errorCategory: string;
  safeMessage: string;
  detectedDimensions?: number | null;
}

export interface AiRouteTargetResponseDTO {
  targetId: string;
  capability: AiCapability;
  providerId: string;
  providerName: string;
  providerStatus: AiProviderStatus;
  upstreamModel: string;
  priority: number;
  weight: number;
  dimensions: number | null;
  enabled: boolean;
  activeKeyCount: number;
  healthState: AiHealthState;
  ewmaTtftMs: number | null;
  failoverCount: number;
}

export interface AiRoutingPolicyResponseDTO {
  capability: AiCapability;
  strategy: AiRoutingStrategy;
  maxAttempts: number;
  firstTokenTimeoutMs: number;
  fallbackToEnv: boolean;
  cbFailureThreshold: number;
  cbCooldownSeconds: number;
  revision: number;
  updatedAt: string;
  envFallbackAvailable: boolean;
  targets: AiRouteTargetResponseDTO[];
}

export interface AiRoutingOverviewResponseDTO {
  revision: number;
  pythonRevision: number;
  syncStatus: AiSyncStatus;
  policies: AiRoutingPolicyResponseDTO[];
}

export interface UpdateAiRouteTargetRequestDTO {
  targetId: string;
  providerId: string;
  upstreamModel: string;
  priority: number;
  weight: number;
  dimensions: number | null;
  enabled: boolean;
}

export interface UpdateAiRoutingPolicyRequestDTO {
  strategy: AiRoutingStrategy;
  maxAttempts: number;
  firstTokenTimeoutMs: number;
  fallbackToEnv: boolean;
  cbFailureThreshold: number;
  cbCooldownSeconds: number;
  targets: UpdateAiRouteTargetRequestDTO[];
}

export interface AiRoutingMutationResponseDTO {
  policy: AiRoutingPolicyResponseDTO;
  revision: number;
  syncStatus: AiSyncStatus;
}

export interface ResetAiHealthRequestDTO {
  providerId: string;
  keyId: string;
}

export interface AiRoutingPlaygroundRequestDTO {
  prompt?: string;
  secondText?: string;
  documents?: string[];
  imageBase64?: string;
  simulatePrimaryFailure?: boolean;
  maxTokens?: number;
  timeoutMs?: number;
}

export interface AiPlaygroundHopResponseDTO {
  attempt: number;
  tierCode: string;
  providerId: string;
  providerName: string;
  keyMask: string;
  model: string;
  ok: boolean;
  httpStatus: number | null;
  errorCategory: string;
  safeMessage: string;
  ttftMs: number | null;
  totalMs: number | null;
  simulated: boolean;
}

export interface AiPlaygroundRerankItemResponseDTO {
  index: number;
  score: number;
  text: string;
}

export interface AiRoutingPlaygroundResponseDTO {
  ok: boolean;
  capability: AiCapability;
  strategy: AiRoutingStrategy | string;
  winningProviderId: string;
  winningProviderName: string;
  winningKeyMask: string;
  winningModel: string;
  usedEnvFallback: boolean;
  ttftMs: number | null;
  totalMs: number | null;
  tokensPerSec: number | null;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  outputPreview: string;
  detectedDimensions: number | null;
  embeddingSimilarity: number | null;
  rerankResults: AiPlaygroundRerankItemResponseDTO[];
  errorCategory: string;
  safeMessage: string;
  hops: AiPlaygroundHopResponseDTO[];
}

export interface AiObservabilitySummaryResponseDTO {
  totalRequests: number;
  successRequests: number;
  failedRequests: number;
  failoverSuccessCount: number;
  successRate: number;
  avgTtftMs: number | null;
  p50TtftMs: number | null;
  p95TtftMs: number | null;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  activeCooldownCount: number;
  circuitOpenCount: number;
  exhaustedKeyCount: number;
}

export interface AiErrorBreakdownItemResponseDTO {
  category: string;
  count: number;
}

export interface AiDegradedHealthItemResponseDTO {
  capability: AiCapability | string;
  providerId: string;
  providerName: string;
  keyId: string;
  keyLabel: string;
  keyMask: string;
  state: AiHealthState | string;
  circuitState: string;
  cooldownRemainingSec: number;
  lastErrorCategory: string;
  lastHttpStatus: number | null;
  failureCount: number;
}

export interface AiRoutingEventResponseDTO {
  eventId: string;
  timestamp: string;
  capability: AiCapability | string;
  strategy: AiRoutingStrategy | string;
  outcome: string;
  failoverOccurred: boolean;
  totalMs: number | null;
  ttftMs: number | null;
  promptTokens: number;
  completionTokens: number;
  winningProviderName: string;
  winningKeyMask: string;
  winningModel: string;
  errorCategory: string;
  attemptsCount: number;
  hopsSummary: string;
}

export interface AiRoutingObservabilityResponseDTO {
  revision: number;
  pythonRevision?: number;
  syncStatus?: AiSyncStatus;
  windowSeconds: number;
  summary: AiObservabilitySummaryResponseDTO;
  errorBreakdown: AiErrorBreakdownItemResponseDTO[];
  degradedItems: AiDegradedHealthItemResponseDTO[];
  recentEvents: AiRoutingEventResponseDTO[];
}

export interface AiApiRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export type AiApiTransport = (
  path: string,
  options?: {
    method?: string;
    body?: unknown;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
) => Promise<unknown>;

function encodeSegment(raw: string, fieldName: string): string {
  const clean = String(raw ?? '').trim();
  if (!clean) {
    throw new Error(`缺少必填路径参数: ${fieldName}`);
  }
  return encodeURIComponent(clean);
}

export function createAiProviderApi(transport: AiApiTransport = api as AiApiTransport) {
  return {
    listPresets(options: AiApiRequestOptions = {}): Promise<AiProviderPresetResponseDTO[]> {
      return transport('/admin/ai/providers/presets', {
        method: 'GET',
        signal: options.signal,
        timeoutMs: options.timeoutMs,
      }) as Promise<AiProviderPresetResponseDTO[]>;
    },

    listProviders(options: AiApiRequestOptions = {}): Promise<AiProviderListResponseDTO> {
      return transport('/admin/ai/providers', {
        method: 'GET',
        signal: options.signal,
        timeoutMs: options.timeoutMs,
      }) as Promise<AiProviderListResponseDTO>;
    },

    createProvider(
      body: CreateAiProviderRequestDTO,
      options: AiApiRequestOptions = {},
    ): Promise<AiProviderMutationResponseDTO> {
      return transport('/admin/ai/providers', {
        method: 'POST',
        body,
        signal: options.signal,
        timeoutMs: options.timeoutMs,
      }) as Promise<AiProviderMutationResponseDTO>;
    },

    updateProvider(
      providerId: string,
      body: UpdateAiProviderRequestDTO,
      options: AiApiRequestOptions = {},
    ): Promise<AiProviderMutationResponseDTO> {
      const pid = encodeSegment(providerId, 'providerId');
      return transport(`/admin/ai/providers/${pid}`, {
        method: 'PUT',
        body,
        signal: options.signal,
        timeoutMs: options.timeoutMs,
      }) as Promise<AiProviderMutationResponseDTO>;
    },

    deleteProvider(
      providerId: string,
      options: AiApiRequestOptions = {},
    ): Promise<AiSyncResultResponseDTO> {
      const pid = encodeSegment(providerId, 'providerId');
      return transport(`/admin/ai/providers/${pid}`, {
        method: 'DELETE',
        signal: options.signal,
        timeoutMs: options.timeoutMs,
      }) as Promise<AiSyncResultResponseDTO>;
    },

    discoverModels(
      body: DiscoverAiModelsRequestDTO,
      options: AiApiRequestOptions = {},
    ): Promise<AiProviderModelDiscoveryResponseDTO> {
      return transport('/admin/ai/providers/models/discover', {
        method: 'POST',
        body,
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? 25000,
      }) as Promise<AiProviderModelDiscoveryResponseDTO>;
    },

    saveProviderModels(
      providerId: string,
      body: SaveAiProviderModelsRequestDTO,
      options: AiApiRequestOptions = {},
    ): Promise<AiProviderModelCatalogResponseDTO> {
      const pid = encodeSegment(providerId, 'providerId');
      return transport(`/admin/ai/providers/${pid}/models`, {
        method: 'PUT',
        body,
        signal: options.signal,
        timeoutMs: options.timeoutMs,
      }) as Promise<AiProviderModelCatalogResponseDTO>;
    },

    createProviderKey(
      providerId: string,
      body: CreateAiProviderKeyRequestDTO,
      options: AiApiRequestOptions = {},
    ): Promise<AiProviderKeyMutationResponseDTO> {
      const pid = encodeSegment(providerId, 'providerId');
      return transport(`/admin/ai/providers/${pid}/keys`, {
        method: 'POST',
        body,
        signal: options.signal,
        timeoutMs: options.timeoutMs,
      }) as Promise<AiProviderKeyMutationResponseDTO>;
    },

    batchCreateProviderKeys(
      providerId: string,
      body: BatchCreateAiProviderKeysRequestDTO,
      options: AiApiRequestOptions = {},
    ): Promise<BatchCreateAiProviderKeysResponseDTO> {
      const pid = encodeSegment(providerId, 'providerId');
      return transport(`/admin/ai/providers/${pid}/keys/batch`, {
        method: 'POST',
        body,
        signal: options.signal,
        timeoutMs: options.timeoutMs,
      }) as Promise<BatchCreateAiProviderKeysResponseDTO>;
    },

    updateProviderKey(
      providerId: string,
      keyId: string,
      body: UpdateAiProviderKeyRequestDTO,
      options: AiApiRequestOptions = {},
    ): Promise<AiProviderKeyMutationResponseDTO> {
      const pid = encodeSegment(providerId, 'providerId');
      const kid = encodeSegment(keyId, 'keyId');
      return transport(`/admin/ai/providers/${pid}/keys/${kid}`, {
        method: 'PUT',
        body,
        signal: options.signal,
        timeoutMs: options.timeoutMs,
      }) as Promise<AiProviderKeyMutationResponseDTO>;
    },

    deleteProviderKey(
      providerId: string,
      keyId: string,
      options: AiApiRequestOptions = {},
    ): Promise<AiSyncResultResponseDTO> {
      const pid = encodeSegment(providerId, 'providerId');
      const kid = encodeSegment(keyId, 'keyId');
      return transport(`/admin/ai/providers/${pid}/keys/${kid}`, {
        method: 'DELETE',
        signal: options.signal,
        timeoutMs: options.timeoutMs,
      }) as Promise<AiSyncResultResponseDTO>;
    },

    probeProvider(
      body: ProbeAiProviderRequestDTO,
      options: AiApiRequestOptions = {},
    ): Promise<AiProviderProbeResponseDTO> {
      return transport('/admin/ai/providers/probe', {
        method: 'POST',
        body,
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? 25000,
      }) as Promise<AiProviderProbeResponseDTO>;
    },

    getRoutingOverview(options: AiApiRequestOptions = {}): Promise<AiRoutingOverviewResponseDTO> {
      return transport('/admin/ai/routing', {
        method: 'GET',
        signal: options.signal,
        timeoutMs: options.timeoutMs,
      }) as Promise<AiRoutingOverviewResponseDTO>;
    },

    updateRoutingPolicy(
      capability: AiCapability,
      body: UpdateAiRoutingPolicyRequestDTO,
      options: AiApiRequestOptions = {},
    ): Promise<AiRoutingMutationResponseDTO> {
      const cap = encodeSegment(capability, 'capability');
      return transport(`/admin/ai/routing/${cap}`, {
        method: 'PUT',
        body,
        signal: options.signal,
        timeoutMs: options.timeoutMs,
      }) as Promise<AiRoutingMutationResponseDTO>;
    },

    resetRoutingHealth(
      capability: AiCapability | 'ALL',
      body: ResetAiHealthRequestDTO = { providerId: '', keyId: '' },
      options: AiApiRequestOptions = {},
    ): Promise<AiSyncResultResponseDTO> {
      const cap = encodeSegment(capability, 'capability');
      return transport(`/admin/ai/routing/${cap}/reset-health`, {
        method: 'POST',
        body,
        signal: options.signal,
        timeoutMs: options.timeoutMs,
      }) as Promise<AiSyncResultResponseDTO>;
    },

    syncRoutingSnapshot(options: AiApiRequestOptions = {}): Promise<AiSyncResultResponseDTO> {
      return transport('/admin/ai/routing/sync', {
        method: 'POST',
        body: {},
        signal: options.signal,
        timeoutMs: options.timeoutMs,
      }) as Promise<AiSyncResultResponseDTO>;
    },

    runRoutingPlayground(
      capability: AiCapability,
      body: AiRoutingPlaygroundRequestDTO,
      options: AiApiRequestOptions = {},
    ): Promise<AiRoutingPlaygroundResponseDTO> {
      const cap = encodeSegment(capability, 'capability');
      return transport(`/admin/ai/routing/${cap}/playground`, {
        method: 'POST',
        body,
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? 30000,
      }) as Promise<AiRoutingPlaygroundResponseDTO>;
    },

    getRoutingObservability(
      options: AiApiRequestOptions = {},
    ): Promise<AiRoutingObservabilityResponseDTO> {
      return transport('/admin/ai/routing/observability', {
        method: 'GET',
        signal: options.signal,
        timeoutMs: options.timeoutMs,
      }) as Promise<AiRoutingObservabilityResponseDTO>;
    },
  };
}

export const aiProviderApi = createAiProviderApi();
