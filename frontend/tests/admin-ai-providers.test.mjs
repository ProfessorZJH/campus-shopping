import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { registerSfcTestHooks } from './sfc-loader.mjs';

registerSfcTestHooks();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_SRC = path.resolve(__dirname, '../src');

const { createAiProviderApi } = await import('../src/services/ai-provider-api.ts');
const {
  AI_CAPABILITY_ORDER,
  BUILTIN_AI_PROVIDER_PRESETS,
  applyPresetToProviderDraft,
  buildDemoAiProvidersData,
  buildFailoverChainPreview,
  createEmptyProviderDraft,
  detectEmbeddingDimensionConflict,
  ensureAllCapabilityPolicies,
  findPresetByCode,
  formatCooldownCountdown,
  formatKeyMaskDisplay,
  formatLatencyBadge,
  getSuggestedModelsForCapability,
  groupCatalogModels,
  mergeAiProviderPresets,
  moveRouteTarget,
  normalizeRoutingPolicyPayload,
  parseBatchKeyLines,
  resolveKeyRuntimeHealthMeta,
  resolveKeyStatusMeta,
  resolvePrimaryCapabilityForModel,
  resolveSyncStatusMeta,
  summarizeProviderPoolMetrics,
  validateEmbeddingDimensions,
  validateEndpointPaths,
  validateExtraHeaders,
  validateProviderEndpointUrl,
} = await import('../src/services/ai-provider-helpers.ts');
const { adminNav, backofficeRoutes, backofficeTitles } =
  await import('../src/services/backoffice-metadata.js');

function walkFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
}

test('AI provider presets cover all 8 required providers and auto-fill draft without clobbering custom names', () => {
  const codes = BUILTIN_AI_PROVIDER_PRESETS.map((p) => p.presetCode);
  for (const expected of [
    'deepseek',
    'qwen',
    'siliconflow',
    'openrouter',
    'openai',
    'gemini_openai',
    'zhipu',
    'custom',
  ]) {
    assert.ok(codes.includes(expected), `missing built-in preset ${expected}`);
  }

  const merged = mergeAiProviderPresets([
    {
      presetCode: 'deepseek',
      displayName: 'DeepSeek 官方',
      protocol: 'OPENAI_COMPAT',
      defaultBaseUrl: 'https://api.deepseek.com/v1',
      suggestedChatModels: ['deepseek-chat'],
      suggestedEmbeddingModels: [],
      suggestedVisionModels: [],
      suggestedRerankerModels: [],
      description: 'override',
    },
  ]);
  assert.equal(merged[0].displayName, 'DeepSeek 官方');
  assert.equal(merged.length, BUILTIN_AI_PROVIDER_PRESETS.length);

  const ds = findPresetByCode(BUILTIN_AI_PROVIDER_PRESETS, 'deepseek');
  const qwen = findPresetByCode(BUILTIN_AI_PROVIDER_PRESETS, 'qwen');
  const custom = findPresetByCode(BUILTIN_AI_PROVIDER_PRESETS, 'custom');

  let draft = createEmptyProviderDraft(ds);
  draft = applyPresetToProviderDraft(draft, ds, null);
  assert.equal(draft.name, 'DeepSeek');
  assert.equal(draft.baseUrl, 'https://api.deepseek.com/v1');
  assert.equal(draft.probeModel, 'deepseek-chat');

  // 切换预设时，若名称仍为上一预设默认名则自动跟随替换。
  draft = applyPresetToProviderDraft(draft, qwen, ds);
  assert.equal(draft.name, '通义千问');
  assert.equal(draft.baseUrl, 'https://dashscope.aliyuncs.com/compatible-mode/v1');
  assert.equal(draft.probeModel, 'qwen-plus');
  assert.equal(draft.compatOptions.rerankAdapter, 'DASHSCOPE');

  // 用户手动修改过供应商名称后，切换预设不得覆盖自定义名称。
  draft.name = '校园导购百炼主池';
  draft = applyPresetToProviderDraft(draft, custom, qwen);
  assert.equal(draft.name, '校园导购百炼主池');
  assert.equal(draft.baseUrl, '');

  assert.deepEqual(getSuggestedModelsForCapability(qwen, 'EMBEDDING'), ['text-embedding-v3']);
  assert.deepEqual(getSuggestedModelsForCapability(qwen, 'VISION'), ['qwen-vl-plus']);
  assert.deepEqual(getSuggestedModelsForCapability(qwen, 'RERANKER'), ['gte-rerank']);
});

test('Endpoint URL, custom extraHeaders, and relative endpointPaths validators enforce security rules', () => {
  const valid = validateProviderEndpointUrl('https://api.deepseek.com/v1/');
  assert.equal(valid.valid, true);
  assert.equal(valid.normalized, 'https://api.deepseek.com/v1');

  assert.equal(validateProviderEndpointUrl('', { allowEmpty: true }).valid, true);
  assert.equal(validateProviderEndpointUrl('', { allowEmpty: false }).valid, false);
  assert.equal(
    validateProviderEndpointUrl('https://user:secret@api.openai.com/v1').valid,
    false,
    'must reject inline credentials',
  );
  assert.equal(
    validateProviderEndpointUrl('https://api.openai.com/v1?api_key=leak').valid,
    false,
    'must reject query parameters',
  );
  assert.equal(
    validateProviderEndpointUrl('https://api.openai.com/v1/../internal').valid,
    false,
    'must reject path traversal',
  );
  assert.equal(
    validateProviderEndpointUrl('http://169.254.169.254/latest/meta-data').valid,
    false,
    'must reject cloud metadata SSRF IP',
  );

  // 自定义请求头安全校验：允许合法头、拒绝 Authorization/Host/Cookie 等保护头与换行注入
  const goodHeaders = validateExtraHeaders([
    { key: 'HTTP-Referer', value: 'https://campus-shopping.local' },
    { key: 'X-Title', value: 'Campus Shopping AI' },
  ]);
  assert.equal(goodHeaders.valid, true);
  assert.deepEqual(goodHeaders.headers, {
    'HTTP-Referer': 'https://campus-shopping.local',
    'X-Title': 'Campus Shopping AI',
  });
  assert.equal(validateExtraHeaders([{ key: 'Authorization', value: 'Bearer evil' }]).valid, false);
  assert.equal(validateExtraHeaders([{ key: 'Host', value: 'evil.local' }]).valid, false);
  assert.equal(validateExtraHeaders([{ key: 'X-Bad', value: 'line1\r\nline2' }]).valid, false);

  // 相对端点路径校验
  const goodPaths = validateEndpointPaths({
    chatPath: '/v2/chat/completions',
    embeddingPath: '',
    rerankPath: '/rerank',
    modelsPath: '/models',
  });
  assert.equal(goodPaths.valid, true);
  assert.equal(goodPaths.normalized.chatPath, '/v2/chat/completions');
  assert.equal(validateEndpointPaths({ chatPath: 'chat/completions' }).valid, false);
  assert.equal(validateEndpointPaths({ rerankPath: '/v1/../admin' }).valid, false);
  assert.equal(validateEndpointPaths({ modelsPath: '/models?foo=1' }).valid, false);
});

test('Key mask, cooldown formatter, runtime health badges, sync status badges, and pool KPI summary map edge cases accurately', () => {
  assert.equal(formatKeyMaskDisplay('sk-****a1b2', true), 'sk-****a1b2');
  assert.equal(formatKeyMaskDisplay('sk-live-9876543210abcd', true), 'sk-****abcd');
  assert.equal(formatKeyMaskDisplay('short', true), '****');
  assert.equal(formatKeyMaskDisplay('', false), '未配置密钥');

  assert.equal(formatCooldownCountdown(0), '0s');
  assert.equal(formatCooldownCountdown(18), '18s');
  assert.equal(formatCooldownCountdown(60), '1m 00s');
  assert.equal(formatCooldownCountdown(725), '12m 05s');

  assert.equal(resolveKeyStatusMeta('ACTIVE').badgeClass, 'tone-ok');
  assert.equal(resolveKeyStatusMeta('EXHAUSTED').badgeClass, 'tone-danger');
  assert.equal(resolveKeyStatusMeta('DISABLED').badgeClass, 'tone-muted');

  const healthy = resolveKeyRuntimeHealthMeta(
    {
      state: 'HEALTHY',
      cooldownRemainingSec: 0,
      ewmaTtftMs: 310,
      lastErrorCategory: '',
      lastHttpStatus: 200,
      successCount: 10,
      failureCount: 0,
      failoverCount: 0,
    },
    'ACTIVE',
  );
  assert.equal(healthy.label, '健康');
  assert.equal(healthy.badgeClass, 'tone-ok');

  const cooldown = resolveKeyRuntimeHealthMeta(
    {
      state: 'COOLDOWN',
      cooldownRemainingSec: 25,
      ewmaTtftMs: 420,
      lastErrorCategory: 'RATE_LIMIT',
      lastHttpStatus: 429,
      successCount: 5,
      failureCount: 1,
      failoverCount: 1,
    },
    'ACTIVE',
  );
  assert.equal(cooldown.label, '冷却中 25s');
  assert.equal(cooldown.badgeClass, 'tone-warn');

  const longCooldown = resolveKeyRuntimeHealthMeta(
    {
      state: 'COOLDOWN',
      cooldownRemainingSec: 725,
      ewmaTtftMs: 420,
      lastErrorCategory: 'RATE_LIMIT',
      lastHttpStatus: 429,
      successCount: 5,
      failureCount: 1,
      failoverCount: 1,
    },
    'ACTIVE',
  );
  assert.equal(longCooldown.label, '冷却中 12m 05s');

  const exhausted = resolveKeyRuntimeHealthMeta(
    {
      state: 'EXHAUSTED',
      cooldownRemainingSec: 1750,
      ewmaTtftMs: null,
      lastErrorCategory: 'AUTH_OR_BILLING',
      lastHttpStatus: 402,
      successCount: 2,
      failureCount: 1,
      failoverCount: 1,
    },
    'EXHAUSTED',
  );
  assert.equal(exhausted.label, '402 余额耗尽');
  assert.equal(exhausted.badgeClass, 'tone-danger');

  const circuit = resolveKeyRuntimeHealthMeta(
    {
      state: 'CIRCUIT_OPEN',
      cooldownRemainingSec: 15,
      ewmaTtftMs: null,
      lastErrorCategory: 'TRANSIENT',
      lastHttpStatus: 503,
      successCount: 0,
      failureCount: 3,
      failoverCount: 3,
    },
    'ACTIVE',
  );
  assert.equal(circuit.label, '熔断打开 15s');

  const disabledKey = resolveKeyRuntimeHealthMeta({ state: 'HEALTHY' }, 'DISABLED');
  assert.equal(disabledKey.label, '已停用');

  assert.equal(formatLatencyBadge(324.6), '325 ms');
  assert.equal(formatLatencyBadge(null), '—');
  assert.equal(formatLatencyBadge(0), '—');

  assert.equal(resolveSyncStatusMeta('SYNCED', 7, 7).label, '已同步');
  assert.equal(resolveSyncStatusMeta('DEGRADED', 7, 6).label, '待同步/降级');
  assert.equal(resolveSyncStatusMeta('SYNCED', 8, 6).label, '待同步/降级');

  const demo = buildDemoAiProvidersData();
  const summary = summarizeProviderPoolMetrics(demo.providers.items);
  assert.equal(summary.totalProviders, 2);
  assert.equal(summary.enabledProviders, 2);
  assert.equal(summary.totalKeys, 3);
  assert.equal(summary.activeKeys, 3);
  assert.equal(summary.healthyKeys, 2);
  assert.equal(summary.cooldownOrCircuitKeys, 1);
  assert.equal(summary.degradedKeys, 1);
  assert.ok(Array.isArray(demo.observability.recentEvents));
  assert.ok(demo.providers.items[0].models.length >= 2);
});

test('V2 helpers: parseBatchKeyLines, groupCatalogModels, and resolvePrimaryCapabilityForModel cover all formats', () => {
  const parsed = parseBatchKeyLines(
    [
      'sk-alpha-111111',
      '主力二号, sk-beta-222222, 120',
      'sk-gamma-333333 # 夜间备用号',
      'sk-alpha-111111',
      'bad key with spaces',
      '',
    ].join('\n'),
    '池号',
    90,
  );
  assert.equal(parsed.items.length, 3);
  assert.equal(parsed.duplicateCount, 1);
  assert.equal(parsed.invalidLines.length, 1);
  assert.deepEqual(parsed.items[0], {
    label: '池号 #1',
    apiKey: 'sk-alpha-111111',
    weight: 90,
    status: 'ACTIVE',
  });
  assert.deepEqual(parsed.items[1], {
    label: '主力二号',
    apiKey: 'sk-beta-222222',
    weight: 120,
    status: 'ACTIVE',
  });
  assert.deepEqual(parsed.items[2], {
    label: '夜间备用号',
    apiKey: 'sk-gamma-333333',
    weight: 90,
    status: 'ACTIVE',
  });

  // < 8 个带 / 模型时按主能力分桶（对话 / 推理 / 识图 / 向量 / 精排）
  const smallCatalog = [
    { modelId: 'qwen-plus', displayName: 'qwen-plus', capabilities: ['CHAT_MAIN'] },
    { modelId: 'deepseek-reasoner', displayName: 'r1', capabilities: ['CHAT_MAIN', 'REASONING'] },
    { modelId: 'qwen-vl-plus', displayName: 'vl', capabilities: ['VISION', 'CHAT_MAIN'] },
    { modelId: 'text-embedding-v3', displayName: 'emb', capabilities: ['EMBEDDING'] },
    { modelId: 'gte-rerank', displayName: 'rerank', capabilities: ['RERANKER'] },
  ];
  const capGroups = groupCatalogModels(smallCatalog);
  assert.equal(capGroups[0].mode, 'capability');
  assert.deepEqual(
    capGroups.map((g) => g.label),
    ['对话', '推理', '识图', '向量', '精排'],
  );

  // >= 8 个带 / 模型时自动切换按厂商前缀分组（Qwen / deepseek-ai / BAAI）
  const largeSlashCatalog = [
    'Qwen/Qwen2.5-72B-Instruct',
    'Qwen/Qwen2.5-32B-Instruct',
    'Qwen/Qwen2.5-7B-Instruct',
    'Qwen/Qwen2.5-VL-72B-Instruct',
    'deepseek-ai/DeepSeek-V3',
    'deepseek-ai/DeepSeek-R1',
    'BAAI/bge-m3',
    'BAAI/bge-reranker-v2-m3',
  ].map((modelId) => ({
    modelId,
    displayName: modelId,
    capabilities: ['CHAT_MAIN'],
    suggestedDimensions: null,
    contextLength: 65536,
  }));
  const vendorGroups = groupCatalogModels(largeSlashCatalog);
  assert.equal(vendorGroups[0].mode, 'vendor');
  assert.deepEqual(
    vendorGroups.map((g) => g.label),
    ['Qwen', 'BAAI', 'deepseek-ai'],
  );

  // 模型探活能力推导优先级：RERANKER > EMBEDDING > VISION > CHAT_FAST > CHAT_MAIN
  assert.equal(
    resolvePrimaryCapabilityForModel({ modelId: 'gte-rerank', capabilities: ['RERANKER'] }),
    'RERANKER',
  );
  assert.equal(
    resolvePrimaryCapabilityForModel({ modelId: 'bge-m3', capabilities: ['EMBEDDING'] }),
    'EMBEDDING',
  );
  assert.equal(
    resolvePrimaryCapabilityForModel({
      modelId: 'qwen-vl-plus',
      capabilities: ['CHAT_MAIN', 'VISION'],
    }),
    'VISION',
  );
  assert.equal(
    resolvePrimaryCapabilityForModel({
      modelId: 'gpt-4o-mini',
      capabilities: ['CHAT_MAIN', 'CHAT_FAST'],
    }),
    'CHAT_FAST',
  );
  assert.equal(
    resolvePrimaryCapabilityForModel({
      modelId: 'deepseek-reasoner',
      capabilities: ['CHAT_MAIN', 'REASONING'],
    }),
    'CHAT_MAIN',
  );
  assert.equal(resolvePrimaryCapabilityForModel('BAAI/bge-m3'), 'EMBEDDING');
});

test('Failover chain preview, priority sorting, unified bounds, and embedding dimension checks uphold routing invariants', () => {
  const allPolicies = ensureAllCapabilityPolicies([]);
  assert.deepEqual(
    allPolicies.map((p) => p.capability),
    [...AI_CAPABILITY_ORDER],
  );

  // CHAT_FAST 无目标时预览自动复用 CHAT_MAIN + .env 基线。
  const fastStages = buildFailoverChainPreview({
    capability: 'CHAT_FAST',
    fallbackToEnv: true,
    envFallbackAvailable: true,
    targets: [],
    providers: [],
  });
  assert.deepEqual(
    fastStages.map((s) => s.tierTitle),
    ['复用 CHAT_MAIN', '.env 基线'],
  );

  const targets = [
    {
      localKey: 'k2',
      targetId: 't2',
      providerId: 'p2',
      providerName: '通义千问',
      providerStatus: 'ENABLED',
      upstreamModel: 'qwen-plus',
      priority: 20,
      weight: 100,
      dimensionsInput: '',
      enabled: true,
      activeKeyCount: 1,
      healthState: 'HEALTHY',
      ewmaTtftMs: 290,
      failoverCount: 0,
    },
    {
      localKey: 'k1',
      targetId: 't1',
      providerId: 'p1',
      providerName: 'DeepSeek',
      providerStatus: 'ENABLED',
      upstreamModel: 'deepseek-chat',
      priority: 10,
      weight: 100,
      dimensionsInput: '',
      enabled: true,
      activeKeyCount: 2,
      healthState: 'HEALTHY',
      ewmaTtftMs: 340,
      failoverCount: 0,
    },
    {
      localKey: 'k3',
      targetId: 't3',
      providerId: 'p3',
      providerName: 'OpenRouter',
      providerStatus: 'ENABLED',
      upstreamModel: 'openai/gpt-4o-mini',
      priority: 30,
      weight: 80,
      dimensionsInput: '',
      enabled: true,
      activeKeyCount: 1,
      healthState: 'COOLDOWN',
      ewmaTtftMs: 510,
      failoverCount: 2,
    },
  ];

  const stages = buildFailoverChainPreview({
    capability: 'CHAT_MAIN',
    fallbackToEnv: true,
    envFallbackAvailable: true,
    targets,
  });
  assert.deepEqual(
    stages.map((s) => s.tierTitle),
    ['P1 主力', 'P2 备用', 'P3 兜底', '.env 基线'],
  );
  assert.equal(stages[0].nodes[0].providerName, 'DeepSeek');
  assert.equal(stages[1].nodes[0].providerName, '通义千问');
  assert.equal(stages[2].nodes[0].providerName, 'OpenRouter');

  // 测试优先级相同两项执行上移时自动拉开优先级步长，确保排序真实生效。
  const tied = [
    { id: 'a', priority: 10 },
    { id: 'b', priority: 10 },
  ];
  const movedUp = moveRouteTarget(tied, 1, 'up');
  assert.equal(movedUp[0].id, 'b');
  assert.equal(movedUp[1].id, 'a');
  assert.ok(movedUp[0].priority < movedUp[1].priority);

  // EMBEDDING 向量维度校验与冲突阻断。
  assert.equal(validateEmbeddingDimensions('EMBEDDING', '').normalized, null);
  assert.equal(validateEmbeddingDimensions('EMBEDDING', 1024).normalized, 1024);
  assert.equal(validateEmbeddingDimensions('EMBEDDING', 32).valid, false);
  assert.equal(validateEmbeddingDimensions('EMBEDDING', 8192).valid, false);
  assert.equal(validateEmbeddingDimensions('CHAT_MAIN', 1024).normalized, null);

  const conflictMsg = detectEmbeddingDimensionConflict([
    { enabled: true, dimensionsInput: '1024', upstreamModel: 'text-embedding-v3' },
    { enabled: true, dimensionsInput: '1536', upstreamModel: 'text-embedding-3-small' },
  ]);
  assert.match(conflictMsg, /不一致的向量维度/);

  const badPolicy = normalizeRoutingPolicyPayload({
    capability: 'EMBEDDING',
    strategy: 'PRIORITY_FAILOVER',
    maxAttempts: 3,
    firstTokenTimeoutMs: 15000,
    fallbackToEnv: true,
    cbFailureThreshold: 3,
    cbCooldownSeconds: 20,
    targets: [
      { ...targets[0], dimensionsInput: '1024' },
      { ...targets[1], dimensionsInput: '1536' },
    ],
  });
  assert.equal(badPolicy.valid, false);

  // 验证统一参数上界：priority <= 1000, cbCooldownSeconds <= 3600
  const goodPolicy = normalizeRoutingPolicyPayload({
    capability: 'EMBEDDING',
    strategy: 'LOWEST_LATENCY',
    maxAttempts: 99,
    firstTokenTimeoutMs: 500,
    fallbackToEnv: false,
    cbFailureThreshold: 3,
    cbCooldownSeconds: 3600,
    targets: [
      {
        ...targets[0],
        priority: 9999,
        dimensionsInput: '1024',
      },
    ],
  });
  assert.equal(goodPolicy.valid, true);
  assert.equal(goodPolicy.payload.maxAttempts, 10);
  assert.equal(goodPolicy.payload.firstTokenTimeoutMs, 1000);
  assert.equal(goodPolicy.payload.cbCooldownSeconds, 3600);
  assert.equal(goodPolicy.payload.targets[0].priority, 1000);
  assert.equal(goodPolicy.payload.targets[0].dimensions, 1024);
});

test('Typed aiProviderApi client matches all 18 V1 + V2 SHARED-CONTRACT endpoints and HTTP methods', async () => {
  const calls = [];
  const client = createAiProviderApi(async (reqPath, opts = {}) => {
    calls.push({ path: reqPath, method: opts.method, body: opts.body });
    return { ok: true };
  });

  await client.listPresets();
  await client.listProviders();
  await client.createProvider({
    name: 'DeepSeek',
    presetCode: 'deepseek',
    protocol: 'OPENAI_COMPAT',
    baseUrl: 'https://api.deepseek.com/v1',
    egressProxyUrl: '',
    connectTimeoutMs: 8000,
    readTimeoutMs: 60000,
    status: 'ENABLED',
    remark: '',
    initialKeyLabel: '主号',
    initialApiKey: 'sk-test',
    initialKeyWeight: 100,
  });
  await client.updateProvider('prov/1', {
    name: 'DeepSeek',
    presetCode: 'deepseek',
    protocol: 'OPENAI_COMPAT',
    baseUrl: 'https://api.deepseek.com/v1',
    egressProxyUrl: '',
    connectTimeoutMs: 8000,
    readTimeoutMs: 60000,
    status: 'DISABLED',
    remark: '',
  });
  await client.deleteProvider('prov/1');
  await client.discoverModels({
    providerId: 'prov-1',
    protocol: 'OPENAI_COMPAT',
  });
  await client.saveProviderModels('prov-1', { models: [] });
  await client.createProviderKey('prov-1', {
    label: '备号',
    apiKey: 'sk-2',
    weight: 80,
    status: 'ACTIVE',
  });
  await client.batchCreateProviderKeys('prov-1', { items: [] });
  await client.updateProviderKey('prov-1', 'key-1', {
    label: '备号',
    apiKey: '',
    weight: 90,
    status: 'ACTIVE',
  });
  await client.deleteProviderKey('prov-1', 'key-1');
  await client.probeProvider({
    capability: 'CHAT_MAIN',
    providerId: 'prov-1',
    keyId: 'key-1',
    protocol: 'OPENAI_COMPAT',
    baseUrl: 'https://api.deepseek.com/v1',
    egressProxyUrl: '',
    apiKey: '',
    model: 'deepseek-chat',
    timeoutMs: 10000,
  });
  await client.getRoutingOverview();
  await client.updateRoutingPolicy('CHAT_MAIN', {
    strategy: 'PRIORITY_FAILOVER',
    maxAttempts: 3,
    firstTokenTimeoutMs: 15000,
    fallbackToEnv: true,
    cbFailureThreshold: 3,
    cbCooldownSeconds: 20,
    targets: [],
  });
  await client.resetRoutingHealth('CHAT_MAIN', { providerId: '', keyId: '' });
  await client.syncRoutingSnapshot();
  await client.runRoutingPlayground('CHAT_MAIN', {
    prompt: '测试',
    simulatePrimaryFailure: true,
  });
  await client.getRoutingObservability();

  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.path}`),
    [
      'GET /admin/ai/providers/presets',
      'GET /admin/ai/providers',
      'POST /admin/ai/providers',
      'PUT /admin/ai/providers/prov%2F1',
      'DELETE /admin/ai/providers/prov%2F1',
      'POST /admin/ai/providers/models/discover',
      'PUT /admin/ai/providers/prov-1/models',
      'POST /admin/ai/providers/prov-1/keys',
      'POST /admin/ai/providers/prov-1/keys/batch',
      'PUT /admin/ai/providers/prov-1/keys/key-1',
      'DELETE /admin/ai/providers/prov-1/keys/key-1',
      'POST /admin/ai/providers/probe',
      'GET /admin/ai/routing',
      'PUT /admin/ai/routing/CHAT_MAIN',
      'POST /admin/ai/routing/CHAT_MAIN/reset-health',
      'POST /admin/ai/routing/sync',
      'POST /admin/ai/routing/CHAT_MAIN/playground',
      'GET /admin/ai/routing/observability',
    ],
  );

  assert.throws(() => client.deleteProvider('   '), /缺少必填路径参数/);
});

test('Static guardrails: route wiring, zero v-html, zero !important in .ai-provider-* CSS, valid Icon names, SVG brand logos, zero window.confirm, and password secret hygiene', () => {
  // 1. 后台路由与导航元数据接线校验
  assert.ok(
    adminNav.some(([, , routePath]) => routePath === '/admin/ai-providers'),
    'adminNav must include /admin/ai-providers',
  );
  assert.ok(
    backofficeRoutes.includes('/admin/ai-providers'),
    'backofficeRoutes must include /admin/ai-providers',
  );
  assert.equal(backofficeTitles['/admin/ai-providers'], 'AI 供应商与路由');

  const appSource = readFileSync(path.join(FRONTEND_SRC, 'App.vue'), 'utf8');
  const aiRouteIdx = appSource.indexOf("if (r === '/admin/ai-providers') return 'AiProviders'");
  const genericAdminIdx = appSource.indexOf("r.startsWith('/admin')) return 'Platform'");
  assert.ok(aiRouteIdx > 0, 'App.vue must resolve /admin/ai-providers to AiProviders');
  assert.ok(
    aiRouteIdx < genericAdminIdx,
    'App.vue must match /admin/ai-providers before generic /admin Platform fallback',
  );

  // 2. 全量 frontend/src 严禁出现 v-html
  const allSrcFiles = walkFiles(FRONTEND_SRC).filter((f) => /\.(?:vue|js|ts)$/i.test(f));
  const vHtmlViolations = allSrcFiles.filter((file) =>
    /\bv-html\b/.test(readFileSync(file, 'utf8')),
  );
  assert.deepEqual(vHtmlViolations, [], 'frontend/src must contain zero v-html directives');

  // 3. 新增 .ai-provider-* CSS 规则严禁使用 !important
  const backofficeCss = readFileSync(path.join(FRONTEND_SRC, 'styles/backoffice.css'), 'utf8');
  const aiCssSection = backofficeCss.split('10. AI 供应商与多 Key 池')[1] || '';
  assert.ok(
    aiCssSection.includes('.ai-provider-summary-bar'),
    'expected .ai-provider-* CSS section',
  );
  assert.ok(
    aiCssSection.includes('.ai-provider-logo'),
    'expected V2 .ai-provider-logo CSS rules in Section 10',
  );
  assert.ok(
    !aiCssSection.includes('!important'),
    'new .ai-provider-* CSS rules must have zero !important',
  );

  // 4. 离线矢量品牌 Logo 必须覆盖全部 8 类预设且采用声明式 <svg>
  const logoSrc = readFileSync(path.join(FRONTEND_SRC, 'components/AiProviderLogo.vue'), 'utf8');
  for (const presetCode of [
    'deepseek',
    'qwen',
    'siliconflow',
    'openrouter',
    'openai',
    'gemini_openai',
    'zhipu',
    'custom',
  ]) {
    assert.ok(logoSrc.includes(presetCode), `AiProviderLogo.vue must cover preset "${presetCode}"`);
  }
  const svgTagMatches = [...logoSrc.matchAll(/<svg\b/g)];
  assert.ok(
    svgTagMatches.length >= 8,
    `AiProviderLogo.vue must render declarative <svg> for all 8 presets (found ${svgTagMatches.length})`,
  );

  // 5. 密钥输入框必须使用 type="password" 且轮换模式提供明确留空占位文案
  const providerModalSrc = readFileSync(
    path.join(FRONTEND_SRC, 'components/AiProviderModal.vue'),
    'utf8',
  );
  const keyModalSrc = readFileSync(
    path.join(FRONTEND_SRC, 'components/AiProviderKeyModal.vue'),
    'utf8',
  );
  assert.match(providerModalSrc, /type="password"/, 'AiProviderModal must use type="password"');
  assert.match(keyModalSrc, /type="password"/, 'AiProviderKeyModal must use type="password"');
  assert.ok(
    keyModalSrc.includes('留空则保持当前密钥不变'),
    'AiProviderKeyModal must show explicit placeholder for preserving existing secret',
  );

  // 6. 校验全部 AI 控制面 Vue 组件：零 window.confirm，且所有静态 <Icon name="..." /> 均在 Icon.js 中真实存在
  const iconJs = readFileSync(path.join(FRONTEND_SRC, 'components/Icon.js'), 'utf8');
  const aiVueFiles = [
    'pages/AiProviders.vue',
    'components/AiProviderWorkbenchPane.vue',
    'components/AiProviderLogo.vue',
    'components/AiProviderModelDrawer.vue',
    'components/AiModelCombobox.vue',
    'components/AiRoutingPlaygroundDrawer.vue',
    'components/AiRoutingObservabilityPanel.vue',
    'components/AiProviderModal.vue',
    'components/AiProviderKeyModal.vue',
    'components/AiRoutingEditor.vue',
    'components/ObservabilityPanel.vue',
  ];
  for (const rel of aiVueFiles) {
    const content = readFileSync(path.join(FRONTEND_SRC, rel), 'utf8');
    assert.ok(!content.includes('window.confirm'), `${rel} must not use native window.confirm`);
    for (const match of content.matchAll(/<Icon\s+name="([a-zA-Z0-9_]+)"/g)) {
      const iconName = match[1];
      assert.match(
        iconJs,
        new RegExp(`\\b${iconName}\\s*:`),
        `${rel} references missing Icon "${iconName}" not defined in Icon.js`,
      );
    }
  }
});
