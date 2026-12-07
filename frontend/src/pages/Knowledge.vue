<script>
import KnowledgeDocumentList from '../components/KnowledgeDocumentList.vue';
import StatusPanel from '../components/StatusPanel.vue';
import { requestScope } from '../services/request-scope.js';
import BackofficeShell from '../components/BackofficeShell.vue';
import { api } from '../services/api.js';
import { store, go, preview, notify, hasPermission } from '../services/store.js';
import { DEMO_BASES } from '../services/pages-demo.js';
import { knowledgeVisibilityLabel } from '../services/page-utils.js';
import { ref, computed, onMounted, onUnmounted, watch } from 'vue';

export default {
  name: 'Knowledge',
  components: { BackofficeShell, StatusPanel, KnowledgeDocumentList },
  setup() {
    const scope = requestScope();
    const role = computed(() => (store.route.startsWith('/admin') ? 'admin' : 'merchant'));
    const bases = ref([]),
      active = ref(''),
      baseError = ref(''),
      loadingBases = ref(false),
      baseBusy = ref(false),
      docBusy = ref(false),
      newBase = ref(false),
      uploading = ref(false),
      baseName = ref(''),
      visibility = ref('PUBLIC');
    let baseEpoch = 0,
      mutationEpoch = 0;

    const busy = computed(() => baseBusy.value || docBusy.value);
    const current = computed(() => bases.value.find((b) => b.id === active.value));
    const canRead = computed(
      () =>
        preview ||
        (role.value === 'admin'
          ? store.workspace?.platformAdmin === true
          : hasPermission('knowledge.read')),
    );
    const canManage = computed(
      () =>
        preview ||
        (role.value === 'admin'
          ? store.workspace?.platformAdmin === true
          : hasPermission('knowledge.manage')),
    );
    const sameContext = (targetRole, targetMid, targetActor) =>
      targetRole === role.value &&
      targetMid === store.merchantId &&
      targetActor === (store.user?.userId || '');

    async function load() {
      const request = scope.begin(),
        stamp = ++baseEpoch,
        currentRole = role.value,
        mid = store.merchantId,
        actor = store.user?.userId || '';
      baseError.value = '';
      bases.value = [];
      loadingBases.value = true;
      // 平台知识库可直接访问 URL，不能根据 /admin 路径推断管理员身份。
      if (currentRole === 'admin' && !preview && !store.workspace?.platformAdmin) {
        try {
          const [user, workspace] = await Promise.all([
            api('/auth/me', { signal: request.signal }),
            api('/workspace', { signal: request.signal }),
          ]);
          if (!request.current() || stamp !== baseEpoch || !sameContext(currentRole, mid, actor))
            return;
          store.user = user;
          store.workspace = workspace;
        } catch (e) {
          if (request.current() && stamp === baseEpoch && sameContext(currentRole, mid, actor)) {
            baseError.value = e.message;
            loadingBases.value = false;
          }
          return;
        }
      }
      if (!canRead.value) {
        active.value = '';
        loadingBases.value = false;
        return;
      }
      try {
        const result = preview
          ? DEMO_BASES
          : await api('/knowledge/bases', { signal: request.signal });
        if (!request.current() || stamp !== baseEpoch || !sameContext(currentRole, mid, actor))
          return;
        // Java 返回当前登录主体有权管理的全集，商户页面只呈现正在经营的商户。
        bases.value = (result || []).filter((b) =>
          currentRole === 'admin' ? b.merchantId == null : b.merchantId === mid,
        );
        if (!bases.value.some((b) => b.id === active.value))
          active.value = bases.value[0]?.id || '';
      } catch (e) {
        if (request.current() && stamp === baseEpoch && sameContext(currentRole, mid, actor))
          baseError.value = e.message;
      } finally {
        if (stamp === baseEpoch) loadingBases.value = false;
      }
    }

    onMounted(load);
    onUnmounted(() => {
      ++baseEpoch;
      ++mutationEpoch;
    });
    watch([() => store.identityVersion, () => store.merchantId, role], () => {
      ++mutationEpoch;
      baseBusy.value = false;
      docBusy.value = false;
      newBase.value = false;
      uploading.value = false;
      baseName.value = '';
      active.value = '';
      load();
    });

    function selectBase(id) {
      if (busy.value) return;
      active.value = id;
    }

    function toggleUpload() {
      if (busy.value || !active.value) return;
      uploading.value = !uploading.value;
    }

    async function create() {
      if (preview || busy.value || loadingBases.value || !canManage.value || !baseName.value.trim())
        return;
      const valid = scope.capture(),
        mutStamp = ++mutationEpoch,
        targetRole = role.value,
        targetMid = store.merchantId,
        actor = store.user?.userId || '';
      const stillCurrent = () =>
        valid() && mutStamp === mutationEpoch && sameContext(targetRole, targetMid, actor);
      baseBusy.value = true;
      try {
        await api('/knowledge/bases', {
          method: 'POST',
          body: {
            merchantId: targetRole === 'admin' ? null : targetMid,
            name: baseName.value.trim(),
            visibility: visibility.value,
          },
        });
        if (!stillCurrent()) return;
        newBase.value = false;
        baseName.value = '';
        await load();
        if (stillCurrent()) notify('已创建知识库');
      } catch (e) {
        if (stillCurrent()) notify(e.message);
      } finally {
        if (mutStamp === mutationEpoch) baseBusy.value = false;
      }
    }

    return {
      role,
      canRead,
      canManage,
      bases,
      active,
      baseError,
      loadingBases,
      baseBusy,
      docBusy,
      busy,
      newBase,
      uploading,
      baseName,
      visibility,
      current,
      preview,
      knowledgeVisibilityLabel,
      load,
      selectBase,
      toggleUpload,
      create,
      go,
    };
  },
};
</script>

<template>
  <BackofficeShell :role="role" title="知识库">
    <template #actions>
      <div v-if="canRead" class="head-actions">
        <button
          class="outline-button small"
          @click="go(role === 'admin' ? '/admin/knowledge/debug' : '/merchant/knowledge/debug')"
        >
          <Icon name="search" :size="15" />检索测试
        </button>
        <button
          v-if="canManage"
          class="outline-button small"
          :disabled="!canManage || busy || loadingBases"
          @click="newBase = !newBase"
        >
          <Icon name="plus" :size="16" />新建知识库
        </button>
        <button
          v-if="canManage"
          class="teal-button"
          :disabled="!canManage || !active || busy || loadingBases"
          @click="toggleUpload"
        >
          <Icon name="plus" :size="17" />上传文档
        </button>
      </div>
    </template>
    <div v-if="!canRead" class="ops-card access-denied">当前账号没有知识库查看权限。</div>
    <StatusPanel v-else-if="loadingBases" state="loading" message="正在加载知识库…" />
    <StatusPanel
      v-else-if="baseError"
      state="error"
      :message="baseError"
      action-label="重新加载"
      :busy="loadingBases || busy"
      @retry="load"
    />
    <KnowledgeDocumentList
      v-else
      v-model:uploading="uploading"
      v-model:doc-busy="docBusy"
      :role="role"
      :active-base-id="active"
      :base-name="current?.name || ''"
      :new-base="newBase"
      :parent-busy="baseBusy"
      :can-manage="canManage"
      :preview="preview"
    >
      <template #base-form>
        <form
          v-if="newBase"
          class="ops-card ops-sideform"
          @submit.prevent="create"
          @keydown.escape.stop="!busy && (newBase = false)"
        >
          <h2>新建知识库</h2>
          <label class="field-label" for="knowledge-field-1">名称</label>
          <input
            id="knowledge-field-1"
            v-model="baseName"
            class="admin-input"
            maxlength="100"
            required
          />
          <label class="field-label" for="knowledge-field-2">可见范围</label>
          <select id="knowledge-field-2" v-model="visibility" class="admin-input">
            <option value="PUBLIC">公开</option>
            <option :value="role === 'admin' ? 'PLATFORM_INTERNAL' : 'MERCHANT_INTERNAL'">
              内部
            </option>
          </select>
          <button class="teal-button" type="submit" :disabled="busy || preview">创建</button>
        </form>
      </template>
      <template #base-list>
        <section class="ops-card kb-list">
          <div class="ops-card-header">
            <h2>知识库</h2>
            <span>{{ bases.length }}</span>
          </div>
          <button
            v-for="b in bases"
            :key="b.id"
            class="kb-base"
            :class="{ active: active === b.id }"
            :disabled="busy"
            :aria-pressed="active === b.id"
            @click="selectBase(b.id)"
          >
            <span class="mini-icon"><Icon name="book" /></span>
            <div>
              <strong>{{ b.name }}</strong
              ><small>{{ knowledgeVisibilityLabel(b.visibility) }}</small>
            </div>
            <Icon name="chevronRight" :size="16" />
          </button>
          <div v-if="!bases.length" class="admin-empty">暂无知识库</div>
        </section>
      </template>
    </KnowledgeDocumentList>
  </BackofficeShell>
</template>
