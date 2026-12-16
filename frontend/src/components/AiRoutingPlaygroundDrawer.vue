<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import AiProviderLogo from './AiProviderLogo.vue';
import {
  aiProviderApi,
  type AiCapability,
  type AiProviderResponseDTO,
  type AiRoutingPlaygroundResponseDTO,
  type AiRoutingPolicyResponseDTO,
} from '../services/ai-provider-api';
import {
  AI_CAPABILITY_OPTIONS,
  formatCapabilityShortLabel,
  formatErrorCategoryLabel,
  formatKeyMaskDisplay,
  formatStrategyShortLabel,
} from '../services/ai-provider-helpers';
import { requestScope } from '../services/request-scope.js';

// 1×1 清爽青蓝色 PNG Data URI，零外链且能真实通过多模态视觉接口校验
const SAMPLE_CAMPUS_PNG_DATA_URI =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const CHAT_PRESETS = [
  { label: '宿舍护眼台灯', text: '预算300元以内的宿舍充电护眼台灯推荐，断电后续航要久' },
  { label: '夜宵自提速饮', text: '教学楼附近今晚还能自提的低糖饮品和轻食零食推荐' },
  { label: '二手显示器对比', text: '毕业季校内自提24寸与27寸办公显示器怎么选更划算？' },
] as const;

const props = defineProps<{
  initialCapability: AiCapability;
  providers: readonly AiProviderResponseDTO[];
  policies: readonly AiRoutingPolicyResponseDTO[];
  expectedEmbeddingDim?: number | null;
  preview: boolean;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'ran'): void;
}>();

const scope = requestScope();
const activeCapability = ref<AiCapability>(props.initialCapability || 'CHAT_MAIN');
const simulatePrimaryFailure = ref(false);
const running = ref(false);
const runError = ref('');
const result = ref<AiRoutingPlaygroundResponseDTO | null>(null);

const form = reactive({
  chatPrompt: String(CHAT_PRESETS[0].text),
  maxTokens: 256,
  embedText1: '宿舍静音桌面小风扇 USB 长续航',
  embedText2: '寝室床头超静音充电便携电风扇',
  visionPrompt: '识别商品所属校园导购类目、核心卖点与检索关键词',
  visionImageDataUri: SAMPLE_CAMPUS_PNG_DATA_URI,
  visionImageLabel: '内置校园商品测试样本 (1×1 PNG)',
  rerankQuery: '宿舍断电可用长续航护眼台灯',
  rerankDocsText: [
    '宿舍磁吸充电护眼灯 4000mAh 断电续航12小时 无频闪三档调光',
    '校园超市现烤全麦三明治早餐套餐 东区自提柜即取',
    '折叠桌面立式台灯 插电款60W高显指适合考研自习桌面',
    '寝室上下铺夹式阅读小夜灯 Type-C快充 柔光不扰室友',
  ].join('\n'),
});

watch(
  () => props.initialCapability,
  (next) => {
    if (next) {
      activeCapability.value = next;
      result.value = null;
      runError.value = '';
    }
  },
);

const providerById = computed(() => {
  const map = new Map<string, AiProviderResponseDTO>();
  for (const p of props.providers || []) {
    map.set(p.providerId, p);
  }
  return map;
});

function presetCodeForHop(providerId: string, providerName = ''): string {
  const found = providerById.value.get(providerId);
  if (found?.presetCode) return found.presetCode;
  const lower = `${providerId} ${providerName}`.toLowerCase();
  if (lower.includes('deepseek')) return 'deepseek';
  if (lower.includes('qwen') || lower.includes('千问') || lower.includes('百炼')) return 'qwen';
  if (lower.includes('silicon') || lower.includes('硅基')) return 'siliconflow';
  if (lower.includes('openrouter')) return 'openrouter';
  if (lower.includes('gemini')) return 'gemini_openai';
  if (lower.includes('zhipu') || lower.includes('智谱')) return 'zhipu';
  if (lower.includes('openai')) return 'openai';
  return 'custom';
}

const activeEmbeddingPolicyDim = computed<number | null>(() => {
  if (props.expectedEmbeddingDim && props.expectedEmbeddingDim > 0) {
    return props.expectedEmbeddingDim;
  }
  const embPolicy = (props.policies || []).find((p) => p.capability === 'EMBEDDING');
  for (const t of embPolicy?.targets || []) {
    if (t.enabled && t.dimensions && t.dimensions > 0) {
      return t.dimensions;
    }
  }
  return null;
});

const dimensionConsistency = computed(() => {
  const detected = result.value?.detectedDimensions;
  if (!detected || activeCapability.value !== 'EMBEDDING') return null;
  const expected = activeEmbeddingPolicyDim.value;
  if (!expected) {
    return {
      ok: true,
      label: `实测输出 ${detected} 维（当前槽位采用原生默认维度）`,
    };
  }
  if (detected === expected) {
    return {
      ok: true,
      label: `Milvus 维度校验通过（实测 ${detected} 维 = 策略声明 ${expected} 维）`,
    };
  }
  return {
    ok: false,
    label: `维度不匹配警告：实测 ${detected} 维 ≠ 策略声明 ${expected} 维`,
  };
});

function selectCapability(cap: AiCapability) {
  if (running.value) return;
  activeCapability.value = cap;
  result.value = null;
  runError.value = '';
}

function useSampleVisionImage() {
  form.visionImageDataUri = SAMPLE_CAMPUS_PNG_DATA_URI;
  form.visionImageLabel = '内置校园商品测试样本 (1×1 PNG)';
  runError.value = '';
}

function onVisionFileChange(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  if (file.size > 1536 * 1024) {
    runError.value = '演练测试图片请控制在 1.5 MB 以内';
    input.value = '';
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    const dataUrl = typeof reader.result === 'string' ? reader.result : '';
    if (dataUrl.startsWith('data:image/')) {
      form.visionImageDataUri = dataUrl;
      form.visionImageLabel = `${file.name} (${Math.max(1, Math.round(file.size / 1024))} KB)`;
      runError.value = '';
    } else {
      runError.value = '请选择 PNG / JPEG / WebP 格式图片';
    }
  };
  reader.readAsDataURL(file);
}

function handleClose() {
  if (running.value) return;
  emit('close');
}

function buildSimulatedPreviewResponse(): AiRoutingPlaygroundResponseDTO {
  const cap = activeCapability.value;
  const p1 = props.providers[0];
  const p2 = props.providers[1] || p1;
  const dryFail = simulatePrimaryFailure.value;

  const hops = [];
  if (dryFail && p1) {
    hops.push({
      attempt: 1,
      tierCode: 'P1',
      providerId: p1.providerId,
      providerName: p1.name,
      keyMask: p1.keys?.[0]?.keyMask || 'sk-****a1b2',
      model: cap === 'EMBEDDING' ? 'text-embedding-v3' : 'deepseek-chat',
      ok: false,
      httpStatus: 503,
      errorCategory: 'SIMULATED_FAILURE',
      safeMessage: '已按演练配置模拟首跳故障并触发自动故障转移',
      ttftMs: null,
      totalMs: 1,
      simulated: true,
    });
  }

  const winner = dryFail ? p2 : p1;
  const winModel =
    cap === 'EMBEDDING'
      ? 'text-embedding-v3'
      : cap === 'VISION'
        ? 'qwen-vl-plus'
        : cap === 'RERANKER'
          ? 'gte-rerank'
          : winner?.presetCode === 'qwen'
            ? 'qwen-plus'
            : 'deepseek-chat';

  hops.push({
    attempt: hops.length + 1,
    tierCode: dryFail ? 'P2' : 'P1',
    providerId: winner?.providerId || 'demo-qwen-backup',
    providerName: winner?.name || '通义千问百炼',
    keyMask: winner?.keys?.[0]?.keyMask || 'sk-****7f3e',
    model: winModel,
    ok: true,
    httpStatus: 200,
    errorCategory: '',
    safeMessage: '响应正常',
    ttftMs: cap === 'EMBEDDING' ? 136 : 294,
    totalMs: cap === 'EMBEDDING' ? 142 : 960,
    simulated: false,
  });

  const docs = form.rerankDocsText
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  return {
    ok: true,
    capability: cap,
    strategy: 'PRIORITY_FAILOVER',
    winningProviderId: winner?.providerId || 'demo-qwen-backup',
    winningProviderName: winner?.name || '通义千问百炼',
    winningKeyMask: winner?.keys?.[0]?.keyMask || 'sk-****7f3e',
    winningModel: winModel,
    usedEnvFallback: !winner,
    ttftMs: cap === 'EMBEDDING' || cap === 'RERANKER' ? 136 : 294,
    totalMs: cap === 'EMBEDDING' || cap === 'RERANKER' ? 148 : 960,
    tokensPerSec: cap === 'CHAT_MAIN' || cap === 'CHAT_FAST' ? 46.8 : null,
    promptTokens: 28,
    completionTokens: cap === 'EMBEDDING' || cap === 'RERANKER' ? 0 : 64,
    totalTokens: cap === 'EMBEDDING' || cap === 'RERANKER' ? 28 : 92,
    outputPreview:
      cap === 'VISION'
        ? '识别结果：桌面充电护眼台灯（数码小家电），关键词：磁吸便携、无频闪、宿舍长续航。'
        : cap === 'CHAT_MAIN' || cap === 'CHAT_FAST'
          ? '为您挑选两款适合宿舍断电场景的高口碑护眼台灯：1）4000mAh 磁吸长条灯（续航约 12 小时，支持三档色温）；2）折叠立式双光源台灯（带国 AA 级照度认证，校内东区数码店可当日自提）。'
          : '',
    detectedDimensions: cap === 'EMBEDDING' ? (activeEmbeddingPolicyDim.value ?? 1024) : null,
    embeddingSimilarity: cap === 'EMBEDDING' && form.embedText2.trim() ? 0.9142 : null,
    rerankResults:
      cap === 'RERANKER'
        ? docs
            .map((text, idx) => ({
              index: idx,
              score: idx === 0 ? 0.964 : idx === 3 ? 0.842 : idx === 2 ? 0.518 : 0.084,
              text,
            }))
            .sort((a, b) => b.score - a.score)
        : [],
    errorCategory: '',
    safeMessage: dryFail ? '首跳模拟故障后已成功秒切备用线路' : '演练调用成功',
    hops,
  };
}

async function runPlayground() {
  if (running.value) return;
  runError.value = '';

  const cap = activeCapability.value;
  let prompt = '';
  let secondText = '';
  let documents: string[] = [];
  let imageBase64 = '';

  if (cap === 'CHAT_MAIN' || cap === 'CHAT_FAST') {
    prompt = form.chatPrompt.trim();
    if (!prompt) {
      runError.value = '请输入测试提示词';
      return;
    }
  } else if (cap === 'EMBEDDING') {
    prompt = form.embedText1.trim();
    secondText = form.embedText2.trim();
    if (!prompt) {
      runError.value = '请输入用于向量编码的文本 1';
      return;
    }
  } else if (cap === 'VISION') {
    prompt = form.visionPrompt.trim() || '提取图片商品特征';
    imageBase64 = form.visionImageDataUri;
    if (!imageBase64) {
      runError.value = '请选择或使用内置示例图片';
      return;
    }
  } else if (cap === 'RERANKER') {
    prompt = form.rerankQuery.trim();
    documents = form.rerankDocsText
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!prompt) {
      runError.value = '请输入精排检索词 (Query)';
      return;
    }
    if (documents.length < 2) {
      runError.value = '请至少填写 2 条候选文档（每行一条）以便对比精排得分';
      return;
    }
  }

  if (props.preview) {
    result.value = buildSimulatedPreviewResponse();
    return;
  }

  running.value = true;
  const req = scope.begin();
  try {
    const res = await aiProviderApi.runRoutingPlayground(
      cap,
      {
        prompt,
        secondText,
        documents,
        imageBase64,
        simulatePrimaryFailure: simulatePrimaryFailure.value,
        maxTokens: Math.max(16, Math.min(1024, Math.round(Number(form.maxTokens || 256)))),
        timeoutMs: 25000,
      },
      { signal: req.signal },
    );
    if (!req.current()) return;
    result.value = res;
    emit('ran');
  } catch (err: unknown) {
    if (!req.current()) return;
    const e = err as { message?: string };
    runError.value = e?.message || '路由演练请求失败，请确认 AI 服务在线';
  } finally {
    if (req.current()) running.value = false;
  }
}
</script>

<template>
  <div v-modal="handleClose" class="ui-overlay is-drawer" @click.self="handleClose">
    <aside
      class="ai-slide-drawer ai-playground-drawer"
      role="dialog"
      aria-modal="true"
      aria-label="多能力实时路由演练台"
    >
      <header class="ai-drawer-header">
        <div class="ai-drawer-header-brand">
          <span class="ai-playground-badge-icon">
            <Icon name="sparkles" :size="18" />
          </span>
          <div class="ai-drawer-header-copy">
            <h2>实时路由演练与容灾追踪</h2>
            <p>直连真实路由器验证首字延迟、多跳故障转移与向量/精排输出，零提示词落盘</p>
          </div>
        </div>

        <button
          type="button"
          class="ai-icon-btn"
          aria-label="关闭路由演练抽屉"
          :disabled="running"
          @click="handleClose"
        >
          <Icon name="x" :size="16" />
        </button>
      </header>

      <!-- 5 能力槽位快速切换 -->
      <div class="ai-drawer-toolbar">
        <div class="ai-drawer-filter-pills" role="tablist" aria-label="演练能力槽位">
          <button
            v-for="cap in AI_CAPABILITY_OPTIONS"
            :key="cap.code"
            type="button"
            role="tab"
            class="ai-drawer-filter-pill"
            :class="{ active: activeCapability === cap.code }"
            :aria-selected="activeCapability === cap.code"
            @click="selectCapability(cap.code)"
          >
            <Icon :name="cap.icon" :size="13" />
            <span>{{ cap.shortLabel }}</span>
          </button>
        </div>
      </div>

      <div class="ai-drawer-body">
        <!-- 1. 按能力自适应的演练输入区 -->
        <section class="ai-playground-input-card">
          <template v-if="activeCapability === 'CHAT_MAIN' || activeCapability === 'CHAT_FAST'">
            <div class="ai-playground-presets">
              <span>校园场景预设：</span>
              <button
                v-for="item in CHAT_PRESETS"
                :key="item.label"
                type="button"
                class="ai-provider-model-chip"
                :class="{ active: form.chatPrompt === item.text }"
                @click="form.chatPrompt = item.text"
              >
                {{ item.label }}
              </button>
            </div>

            <label class="ai-provider-field">
              <span>测试提问内容</span>
              <textarea
                v-model="form.chatPrompt"
                rows="3"
                class="admin-input ai-playground-textarea"
                maxlength="1000"
                placeholder="输入导购对话或意图改写测试语句…"
              ></textarea>
            </label>
          </template>

          <template v-else-if="activeCapability === 'EMBEDDING'">
            <label class="ai-provider-field">
              <span>文本 1（主编码文本）<em>*</em></span>
              <input
                v-model="form.embedText1"
                type="text"
                class="admin-input"
                maxlength="500"
                placeholder="如：宿舍静音桌面小风扇"
              />
            </label>
            <label class="ai-provider-field">
              <span>文本 2（可选，自动计算余弦相似度）</span>
              <input
                v-model="form.embedText2"
                type="text"
                class="admin-input"
                maxlength="500"
                placeholder="输入对比文本以验证语义向量余弦相似度"
              />
            </label>
          </template>

          <template v-else-if="activeCapability === 'VISION'">
            <div class="ai-vision-sample-bar">
              <div class="ai-vision-file-pill">
                <Icon name="camera" :size="14" />
                <span>{{ form.visionImageLabel }}</span>
              </div>
              <div class="ai-vision-actions">
                <button type="button" class="outline-button small" @click="useSampleVisionImage">
                  使用内置示例图
                </button>
                <label class="outline-button small ai-file-upload-btn">
                  <Icon name="upload" :size="13" />上传本地图
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    hidden
                    @change="onVisionFileChange"
                  />
                </label>
              </div>
            </div>

            <label class="ai-provider-field">
              <span>多模态识图指令</span>
              <input
                v-model="form.visionPrompt"
                type="text"
                class="admin-input"
                maxlength="400"
                placeholder="识别图中商品核心特征…"
              />
            </label>
          </template>

          <template v-else-if="activeCapability === 'RERANKER'">
            <label class="ai-provider-field">
              <span>检索词 (Query) <em>*</em></span>
              <input
                v-model="form.rerankQuery"
                type="text"
                class="admin-input"
                maxlength="300"
                placeholder="如：宿舍断电可用护眼台灯"
              />
            </label>
            <label class="ai-provider-field">
              <span>候选商品/知识切片（每行一条）<em>*</em></span>
              <textarea
                v-model="form.rerankDocsText"
                rows="4"
                class="admin-input ai-playground-textarea"
                maxlength="2400"
                placeholder="每行输入一条候选文档…"
              ></textarea>
            </label>
          </template>

          <!-- Dry-Fail 首跳故障模拟开关 -->
          <div class="ai-dry-fail-bar">
            <div class="ai-dry-fail-copy">
              <strong>模拟首跳故障 (Dry-Fail P1)</strong>
              <span>仅演练模拟，不影响线上熔断状态</span>
            </div>
            <button
              type="button"
              role="switch"
              class="ai-switch"
              :class="{ 'is-on': simulatePrimaryFailure }"
              :aria-checked="simulatePrimaryFailure"
              aria-label="模拟首跳故障"
              @click="simulatePrimaryFailure = !simulatePrimaryFailure"
            >
              <span class="ai-switch-thumb"></span>
            </button>
          </div>
        </section>

        <div v-if="runError" class="ai-provider-probe-feedback is-error" role="alert">
          <Icon name="alert" :size="15" />
          <span>{{ runError }}</span>
        </div>

        <div v-if="!result && !running && !runError" class="ai-playground-placeholder">
          <span class="ai-playground-placeholder-icon">
            <Icon name="activity" :size="20" />
          </span>
          <strong>准备就绪 · 实时链路验证</strong>
          <p>
            点击下方执行按钮后，请求将直接流经实时路由引擎（含选路策略、多 Key
            池、超时与故障转移），此处将完整回放逐跳耗时、状态码、Token 吞吐及实际结果。
          </p>
          <div class="ai-playground-placeholder-pills">
            <span>首字延迟 TTFT</span>
            <span>逐跳故障切换</span>
            <span>零落库安全演练</span>
          </div>
        </div>

        <!-- 2. 逐跳故障转移瀑布流 (Hop-by-Hop Failover Trace) -->
        <section v-if="result" class="ai-playground-trace-section">
          <div class="ai-playground-section-head">
            <strong>逐跳选路与故障转移轨迹 ({{ result.hops?.length || 0 }} 跳)</strong>
            <span class="ai-panel-hint-tag">
              {{ formatStrategyShortLabel(result.strategy) }}
            </span>
          </div>

          <div v-if="result.hops && result.hops.length" class="ai-hop-waterfall">
            <div
              v-for="hop in result.hops"
              :key="hop.attempt"
              class="ai-hop-card"
              :class="[hop.ok ? 'is-ok' : hop.simulated ? 'is-simulated' : 'is-failed']"
            >
              <div class="ai-hop-card-top">
                <div class="ai-hop-brand">
                  <span class="ai-hop-step">#{{ hop.attempt }}</span>
                  <span v-if="hop.tierCode" class="ai-provider-tier-badge">
                    {{ hop.tierCode }}
                  </span>
                  <AiProviderLogo
                    :preset-code="presetCodeForHop(hop.providerId, hop.providerName)"
                    :size="24"
                  />
                  <strong>{{ hop.providerName || hop.providerId || '.env 基线' }}</strong>
                  <code v-if="hop.keyMask" class="ai-provider-key-mask">
                    {{ formatKeyMaskDisplay(hop.keyMask) }}
                  </code>
                </div>

                <div class="ai-hop-badges">
                  <span v-if="hop.simulated" class="ai-provider-key-health tone-info">
                    演练模拟故障
                  </span>
                  <span
                    v-if="hop.httpStatus"
                    class="ai-provider-key-health"
                    :class="hop.ok ? 'tone-ok' : 'tone-danger'"
                  >
                    HTTP {{ hop.httpStatus }}
                  </span>
                  <span v-if="hop.ttftMs != null" class="ai-provider-latency-pill">
                    首字 {{ hop.ttftMs }} ms
                  </span>
                  <span v-else-if="hop.totalMs != null" class="ai-provider-key-health">
                    {{ hop.totalMs }} ms
                  </span>
                </div>
              </div>

              <div class="ai-hop-card-bottom">
                <code class="ai-hop-model">{{ hop.model }}</code>
                <span class="ai-hop-msg">
                  <template v-if="!hop.ok && hop.errorCategory && !hop.simulated">
                    [{{ formatErrorCategoryLabel(hop.errorCategory).label }}]
                  </template>
                  {{ hop.safeMessage || (hop.ok ? '命中并成功返回' : '节点失败，自动切往下一跳') }}
                </span>
              </div>
            </div>
          </div>

          <!-- 3. 最终响应与性能指标卡 -->
          <div class="ai-playground-result-card" :class="result.ok ? 'is-ok' : 'is-failed'">
            <div class="ai-playground-result-head">
              <div class="ai-playground-winner">
                <Icon :name="result.ok ? 'circleCheck' : 'alert'" :size="16" />
                <strong>{{
                  result.ok
                    ? `最终命中：${result.usedEnvFallback ? '.env 基线' : result.winningProviderName || '默认路线'}`
                    : '全链路演练未成功'
                }}</strong>
                <code v-if="result.winningModel">{{ result.winningModel }}</code>
                <code v-if="result.winningKeyMask" class="ai-provider-key-mask">
                  {{ formatKeyMaskDisplay(result.winningKeyMask) }}
                </code>
              </div>
            </div>

            <div class="ai-playground-kpi-row">
              <div class="ai-playground-kpi">
                <span>首字延迟 (TTFT)</span>
                <strong>{{ result.ttftMs != null ? `${result.ttftMs} ms` : '—' }}</strong>
              </div>
              <div class="ai-playground-kpi">
                <span>总耗时</span>
                <strong>{{ result.totalMs != null ? `${result.totalMs} ms` : '—' }}</strong>
              </div>
              <div class="ai-playground-kpi">
                <span>吞吐速率</span>
                <strong>{{
                  result.tokensPerSec != null && result.tokensPerSec > 0
                    ? `${result.tokensPerSec.toFixed(1)} tok/s`
                    : '—'
                }}</strong>
              </div>
              <div class="ai-playground-kpi">
                <span>Token (输入/输出)</span>
                <strong>{{ result.promptTokens || 0 }} / {{ result.completionTokens || 0 }}</strong>
              </div>
            </div>

            <!-- EMBEDDING 向量维度与余弦相似度 -->
            <div v-if="dimensionConsistency" class="ai-playground-embed-box">
              <div
                class="ai-provider-probe-feedback"
                :class="dimensionConsistency.ok ? 'is-ok' : 'is-error'"
              >
                <Icon :name="dimensionConsistency.ok ? 'circleCheck' : 'alert'" :size="15" />
                <span>{{ dimensionConsistency.label }}</span>
              </div>

              <div v-if="result.embeddingSimilarity != null" class="ai-similarity-meter">
                <div class="ai-similarity-head">
                  <span>文本 1 × 文本 2 余弦相似度</span>
                  <strong>{{ result.embeddingSimilarity.toFixed(4) }}</strong>
                </div>
                <div class="ai-latency-bar-track">
                  <div
                    class="ai-latency-bar-fill is-brand"
                    :style="{
                      width: `${Math.max(2, Math.min(100, Math.round(result.embeddingSimilarity * 100)))}%`,
                    }"
                  ></div>
                </div>
              </div>
            </div>

            <!-- RERANKER 排序得分条 -->
            <div
              v-if="result.rerankResults && result.rerankResults.length"
              class="ai-rerank-result-list"
            >
              <div
                v-for="(item, rIdx) in result.rerankResults"
                :key="item.index + '-' + rIdx"
                class="ai-rerank-item"
              >
                <div class="ai-rerank-item-top">
                  <span class="ai-rerank-rank">Top {{ rIdx + 1 }}</span>
                  <span class="ai-rerank-text">{{ item.text }}</span>
                  <strong class="ai-rerank-score">{{ item.score.toFixed(3) }}</strong>
                </div>
                <div class="ai-latency-bar-track">
                  <div
                    class="ai-latency-bar-fill is-brand"
                    :style="{
                      width: `${Math.max(4, Math.min(100, Math.round(Math.max(0, item.score) * 100)))}%`,
                    }"
                  ></div>
                </div>
              </div>
            </div>

            <!-- 对话 / 识图 输出预览 -->
            <div v-if="result.outputPreview" class="ai-playground-output-box">
              <span class="ai-playground-output-label">
                {{ formatCapabilityShortLabel(result.capability) }}输出摘要
              </span>
              <p>{{ result.outputPreview }}</p>
            </div>
            <p v-else-if="!result.ok && result.safeMessage" class="ai-playground-error-text">
              {{ result.safeMessage }}
            </p>
          </div>
        </section>
      </div>

      <footer class="ai-drawer-footer">
        <span class="ai-drawer-footer-note">
          <Icon name="shield" :size="13" />演练请求不落库、不记录任何提示词与明文凭据
        </span>
        <div class="ai-modal-footer-right">
          <button type="button" class="outline-button" :disabled="running" @click="handleClose">
            关闭
          </button>
          <button type="button" class="teal-button" :disabled="running" @click="runPlayground">
            <Icon name="send" :size="14" />{{
              running ? '正在演练…' : `执行「${formatCapabilityShortLabel(activeCapability)}」演练`
            }}
          </button>
        </div>
      </footer>
    </aside>
  </div>
</template>
