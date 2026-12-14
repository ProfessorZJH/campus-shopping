<script>
import BackofficeShell from '../components/BackofficeShell.vue';
import StatusPanel from '../components/StatusPanel.vue';
import { api } from '../services/api.js';
import { store, go, preview, loadMerchant, hasPermission } from '../services/store.js';
import { ref, computed, onMounted, watch } from 'vue';

export function formatRetrievalScore(score) {
  const num = Number(score);
  if (!Number.isFinite(num)) return '—';
  return num.toFixed(4);
}

export function formatScoreTypeLabel(scoreType) {
  const raw = String(scoreType || '').trim();
  if (!raw) return '';
  const labels = {
    RRF: 'RRF 融合',
    COSINE: '向量余弦',
    BM25: '关键词 BM25',
    HYBRID: '混合检索',
  };
  return labels[raw.toUpperCase()] || raw;
}

export function stripMarkdownPreview(text) {
  return String(text || '')
    .replace(/^\s{0,3}#{1,6}[ \t]+/gm, '')
    .replace(/[ \t]+#+[ \t]*$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function canAccessKnowledgeDebug({
  role,
  isPreview = false,
  platformAdmin = false,
  hasKnowledgeRead = false,
}) {
  if (isPreview) return true;
  if (platformAdmin) return true;
  return role === 'merchant' && Boolean(hasKnowledgeRead);
}

export default {
  name: 'KnowledgeDebug',
  components: { BackofficeShell, StatusPanel },
  setup() {
    const question = ref(''),
      previewAnswer = ref(false),
      busy = ref(false),
      checkingAccess = ref(false),
      error = ref(''),
      result = ref(null);
    const role = computed(() => (store.route.startsWith('/admin') ? 'admin' : 'merchant'));
    const canRead = computed(() =>
      canAccessKnowledgeDebug({
        role: role.value,
        isPreview: preview,
        platformAdmin: Boolean(store.workspace?.platformAdmin),
        hasKnowledgeRead: hasPermission('knowledge.read'),
      }),
    );
    const primaryScoreType = computed(() => {
      const hit = (result.value?.hits || []).find((item) => item?.scoreType);
      return hit?.scoreType || '';
    });
    const cleanAnswerPreview = computed(() => stripMarkdownPreview(result.value?.answerPreview));

    let accessEpoch = 0;
    async function ensureAccessContext() {
      const stamp = ++accessEpoch;
      if (preview) {
        checkingAccess.value = false;
        return;
      }
      if (role.value === 'admin') {
        if (store.workspace?.platformAdmin) {
          checkingAccess.value = false;
          return;
        }
        checkingAccess.value = true;
        try {
          const [user, workspace] = await Promise.all([
            store.user ? Promise.resolve(store.user) : api('/auth/me').catch(() => null),
            api('/workspace'),
          ]);
          if (stamp !== accessEpoch) return;
          if (user) store.user = user;
          store.workspace = workspace;
        } catch {
          // 无权或未登录时保持 canRead = false，展示拒绝访问卡
        } finally {
          if (stamp === accessEpoch) checkingAccess.value = false;
        }
        return;
      }
      if (!store.merchants.length && !store.workspace) {
        checkingAccess.value = true;
        try {
          await loadMerchant({ contextOnly: true });
        } finally {
          if (stamp === accessEpoch) checkingAccess.value = false;
        }
      }
    }

    onMounted(ensureAccessContext);
    watch([() => store.identityVersion, () => store.merchantId, role], () => {
      result.value = null;
      error.value = '';
      ensureAccessContext();
    });

    async function run() {
      if (!canRead.value) return;
      const q = question.value.trim();
      if (!q || q.length > 1000 || busy.value) return;
      busy.value = true;
      error.value = '';
      try {
        result.value = await api('/ai/debug/retrieval', {
          method: 'POST',
          body: { question: q, answerPreview: previewAnswer.value },
        });
      } catch (e) {
        error.value = e.message;
      } finally {
        busy.value = false;
      }
    }
    return {
      question,
      preview: previewAnswer,
      busy,
      checkingAccess,
      canRead,
      error,
      result,
      primaryScoreType,
      cleanAnswerPreview,
      role,
      go,
      run,
      formatRetrievalScore,
      formatScoreTypeLabel,
    };
  },
};
</script>

<template>
  <BackofficeShell :role="role" title="问答检索测试" :suppress-store-error="!canRead"
    ><template #actions
      ><button
        v-if="canRead"
        class="outline-button small"
        @click="go(role === 'admin' ? '/admin/knowledge' : '/merchant/knowledge')"
      >
        <Icon name="arrowLeft" :size="15" />返回知识库
      </button></template
    >
    <StatusPanel v-if="checkingAccess" state="loading" message="正在校验知识库检索权限…" />
    <section v-else-if="!canRead" class="ops-card access-denied">
      <Icon name="shield" :size="36" />
      <h2>无权限访问</h2>
      <p>
        {{
          role === 'admin'
            ? '当前账号不具备平台管理员权限，无法执行全站知识库检索测试。'
            : '当前账号缺少知识库查看权限（knowledge.read），无法使用问答检索测试。'
        }}
      </p>
      <div class="access-denied-actions">
        <button type="button" class="outline-button" @click="go('/')">返回校园商城</button>
      </div>
    </section>
    <section v-else class="ops-card knowledge-debug-page">
      <p class="kb-debug-desc">
        输入顾客常问的问题，验证当前已发布知识文档能否准确命中（仅做测试，不会写入导购记录）。
      </p>
      <textarea
        class="admin-input kb-debug-input"
        v-model="question"
        maxlength="1000"
        rows="3"
        placeholder="例如：门店几点打烊？未提货怎么申请退款？"
      ></textarea>
      <div class="kb-debug-controls">
        <label class="check-line"
          ><input type="checkbox" v-model="preview" /> 同时生成回答预览</label
        ><button class="teal-button" :disabled="busy || !question.trim()" @click="run">
          {{ busy ? '检索中…' : '开始检索' }}
        </button>
      </div>
      <p v-if="error" class="inline-error">{{ error }}</p>
      <div v-if="result" class="knowledge-debug-result">
        <div class="stat-row">
          <span
            >测试问题：<strong>{{ result.query }}</strong></span
          ><span>检索方式：{{ result.retrievalMode || '默认' }}</span
          ><span v-if="result.answerMode">回答方式：{{ result.answerMode }}</span>
          <span v-if="primaryScoreType" class="kb-meta-badge">
            评分模型：{{ formatScoreTypeLabel(primaryScoreType) }}
          </span>
          <span v-if="result.latencyMs != null" class="kb-meta-badge is-latency">
            耗时 {{ Math.round(Number(result.latencyMs)) }} ms
          </span>
        </div>
        <p v-if="result.warning" class="kb-debug-warn">{{ result.warning }}</p>
        <blockquote v-if="cleanAnswerPreview" class="kb-debug-answer">
          {{ cleanAnswerPreview }}
        </blockquote>
        <div v-if="result.hits?.length" class="ops-table-wrap">
          <table class="ops-table">
            <thead>
              <tr>
                <th>排序</th>
                <th>命中文档</th>
                <th>匹配片段</th>
                <th>相关度</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="hit in result.hits" :key="hit.documentId + '-' + hit.rank">
                <td>#{{ hit.rank }}</td>
                <td>
                  <strong>{{ hit.title }}</strong
                  ><small>v{{ hit.version }}</small>
                </td>
                <td class="kb-hit-snippet">{{ hit.snippet }}</td>
                <td class="kb-score-cell">
                  <strong class="kb-score-val">{{ formatRetrievalScore(hit.score) }}</strong>
                  <span v-if="hit.scoreType" class="kb-score-badge">{{ hit.scoreType }}</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <p v-else class="admin-empty">未匹配到当前可见的已发布文档</p>
      </div>
    </section></BackofficeShell
  >
</template>
