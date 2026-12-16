<script>
import AccountSecurityPanel from '../components/AccountSecurityPanel.vue';
import UiPagination from '../components/UiPagination.vue';
import { requestScope } from '../services/request-scope.js';
import ConsumerShell from '../components/ConsumerShell.vue';
import AuthDialog from '../components/AuthDialog.vue';
import { api, idempotency, query } from '../services/api.js';
import {
  formatErrorWithTrace,
  isAccountDisabledError,
  isUnauthenticatedError,
} from '../services/api-error.js';
import {
  store,
  go,
  preview,
  notify,
  replaceSession,
  setFavoriteIds,
  updateFavoriteId,
} from '../services/store.js';
import { DEMO_APPLICATIONS } from '../services/pages-demo.js';
import { applicationStatusLabel } from '../services/page-utils.js';
import { ref, computed, onMounted, onUnmounted, watch } from 'vue';

export default {
  name: 'Account',
  components: { ConsumerShell, AuthDialog, UiPagination, AccountSecurityPanel },
  setup() {
    const scope = requestScope(),
      loadScope = requestScope();
    const page = ref(1),
      pageInfo = ref({ total: 0, hasNext: false }),
      login = ref(false),
      apps = ref([]),
      invitations = ref([]),
      favorites = ref([]),
      recentProducts = ref([]),
      invitePage = ref(1),
      error = ref(''),
      busy = ref(false),
      loading = ref(false),
      key = ref(''),
      fingerprint = ref('');
    let loadEpoch = 0,
      mutationEpoch = 0,
      resettingPage = false;
    const emptyApplicationForm = () => ({
      merchantName: '',
      category: '便利零售',
      contactName: '',
      contactPhone: '',
      storeName: '',
      location: '',
    });
    const form = ref(emptyApplicationForm());
    const isApply = computed(() => store.route.split('?')[0] === '/apply');
    const isInvite = computed(() => store.route.split('?')[0] === '/invitations');

    function clearUserCollections() {
      apps.value = [];
      pageInfo.value = { total: 0, hasNext: false };
      invitations.value = [];
      favorites.value = [];
      recentProducts.value = [];
      error.value = '';
    }

    async function load() {
      const request = loadScope.begin(),
        stamp = ++loadEpoch,
        actor = store.user?.userId || '';
      error.value = '';
      if (preview) {
        apps.value = DEMO_APPLICATIONS;
        favorites.value = store.products.slice(0, 2);
        recentProducts.value = store.products.slice(0, 3);
        invitations.value = [
          {
            id: 'INV-01',
            merchantId: 'preview-m1',
            status: 'PENDING',
            expiresAt: '2026-10-30T12:00:00Z',
          },
        ];
        loading.value = false;
        return;
      }
      if (isApply.value || !store.user) {
        clearUserCollections();
        loading.value = false;
        return;
      }
      const isValid = () =>
        request.current() && stamp === loadEpoch && (store.user?.userId || '') === actor;
      loading.value = true;
      try {
        const signal = request.signal;
        const [a, i, w, favs, disc] = await Promise.all([
          !isInvite.value
            ? api('/merchant-applications/mine/page' + query({ page: page.value, size: 10 }), {
                signal,
              })
            : Promise.resolve({ items: [], total: 0, hasNext: false }),
          api('/invitations' + query({ page: invitePage.value, size: 20 }), { signal }),
          !isInvite.value
            ? api('/workspace', { signal }).catch(() => store.workspace)
            : Promise.resolve(store.workspace),
          !isInvite.value ? api('/favorites', { signal }).catch(() => []) : Promise.resolve([]),
          !isInvite.value
            ? api('/discovery/home', { signal }).catch(() => null)
            : Promise.resolve(null),
        ]);
        if (!isValid()) return;
        apps.value = a?.items || [];
        pageInfo.value = a || { total: 0, hasNext: false };
        invitations.value = i || [];
        favorites.value = Array.isArray(favs) ? favs : [];
        if (Array.isArray(favs))
          setFavoriteIds(favs.map((item) => item?.productId).filter(Boolean));
        recentProducts.value = Array.isArray(disc?.recentProducts) ? disc.recentProducts : [];
        if (w) store.workspace = w;
      } catch (e) {
        if (isValid()) error.value = formatErrorWithTrace(e);
      } finally {
        if (stamp === loadEpoch) loading.value = false;
      }
    }

    onMounted(load);
    watch(page, () => {
      if (!resettingPage) load();
    });
    watch(invitePage, () => {
      if (!resettingPage) load();
    });
    watch([() => store.identityVersion, () => store.user?.userId || ''], () => {
      ++mutationEpoch;
      busy.value = false;
      key.value = '';
      fingerprint.value = '';
      form.value = emptyApplicationForm();
      resettingPage = true;
      page.value = 1;
      invitePage.value = 1;
      resettingPage = false;
      clearUserCollections();
      load();
    });
    onUnmounted(() => {
      ++loadEpoch;
      ++mutationEpoch;
    });

    function onFavoriteRemoved(productId) {
      favorites.value = favorites.value.filter((p) => p.productId !== productId);
      updateFavoriteId(productId, false);
    }

    async function submit() {
      if (preview || busy.value || !store.user) return;
      const f = { ...form.value },
        current = scope.capture(),
        mutStamp = ++mutationEpoch,
        actor = store.user?.userId || '';
      if (!Object.values(f).every((x) => String(x).trim())) {
        notify('请补全申请资料');
        return;
      }
      const next = actor + ':' + JSON.stringify(f);
      if (!key.value || fingerprint.value !== next) {
        key.value = idempotency();
        fingerprint.value = next;
      }
      busy.value = true;
      try {
        await api('/merchant-applications', { method: 'POST', body: { ...f }, key: key.value });
        if (!current() || mutStamp !== mutationEpoch || (store.user?.userId || '') !== actor)
          return;
        key.value = '';
        fingerprint.value = '';
        notify('申请已提交');
        if (current()) go('/account');
      } catch (e) {
        if (current() && mutStamp === mutationEpoch) notify(formatErrorWithTrace(e));
      } finally {
        if (mutStamp === mutationEpoch) busy.value = false;
      }
    }

    async function logoutAccount() {
      if (preview || busy.value || !store.user) return;
      busy.value = true;
      try {
        await api('/auth/logout', { method: 'POST' });
      } catch (err) {
        if (
          !isUnauthenticatedError(err) &&
          !isAccountDisabledError(err) &&
          err?.code !== 'IDENTITY_CHANGED'
        ) {
          notify(formatErrorWithTrace(err));
          busy.value = false;
          return;
        }
      }
      busy.value = false;
      replaceSession(null);
      notify('已退出登录');
      go('/');
    }

    return {
      store,
      go,
      preview,
      login,
      apps,
      page,
      pageInfo,
      invitations,
      favorites,
      recentProducts,
      invitePage,
      error,
      busy,
      loading,
      form,
      isApply,
      isInvite,
      onFavoriteRemoved,
      logoutAccount,
      submit,
      applicationStatusLabel,
      load,
    };
  },
};
</script>

<template>
  <ConsumerShell active="account">
    <div class="mobile-page-top">
      <button aria-label="返回" @click="go(isApply || isInvite ? '/account' : '/')">
        <Icon name="arrowLeft" />
      </button>
      <b>{{ isApply ? '商户入驻' : isInvite ? '收到的邀请' : '个人中心' }}</b>
      <button
        v-if="!isApply && !isInvite"
        :disabled="busy || loading"
        aria-label="刷新"
        @click="load"
      >
        <Icon name="refresh" />
      </button>
    </div>
    <template v-if="!isApply && !isInvite">
      <AccountSecurityPanel
        mode="overview"
        :user="store.user"
        :workspace="store.workspace"
        :invitations="invitations"
        :favorites="favorites"
        :recent-products="recentProducts"
        :busy="busy"
        :loading="loading"
        :preview="preview"
        @open-login="login = true"
        @favorite-removed="onFavoriteRemoved"
      >
        <template v-if="store.user || preview" #main-extra>
          <section class="detail-card account-apps-card">
            <div class="account-section-head compact">
              <h2>入驻记录</h2>
              <button type="button" @click="go('/apply')">
                申请入驻 <Icon name="chevronRight" :size="15" />
              </button>
            </div>
            <div v-if="error" class="inline-error">{{ error }}</div>
            <div v-for="a in apps" :key="a.applicationId" class="account-application">
              <div>
                <strong>{{ a.merchantName }}</strong
                ><span>{{ a.storeName }} · {{ a.location }}</span>
              </div>
              <b class="status-tag" :class="a.status === 'APPROVED' ? 'published' : 'draft'">{{
                applicationStatusLabel(a.status)
              }}</b>
              <p v-if="a.rejectionReason">{{ a.rejectionReason }}</p>
            </div>
            <div v-if="!loading && !apps.length && !error" class="mobile-empty">暂无入驻记录</div>
            <UiPagination
              v-if="!preview && pageInfo.total > 0"
              :page="page"
              :has-next="pageInfo.hasNext"
              :busy="loading"
              @previous="page--"
              @next="page++"
              >{{ pageInfo.total }} 条</UiPagination
            >
          </section>
          <div v-if="store.user && !preview" class="account-logout-bar">
            <button
              type="button"
              class="outline-button account-logout-btn"
              :disabled="busy"
              @click="logoutAccount"
            >
              <Icon name="logout" :size="15" />
              <span>退出登录</span>
            </button>
          </div>
        </template>
      </AccountSecurityPanel>
    </template>
    <form v-else-if="isApply" class="account-form detail-card" @submit.prevent="submit">
      <div class="account-form-head">
        <h2>申请校内商户入驻</h2>
        <p class="muted-short">提交真实经营资料与校内自提点位置，审核通过后即可开通商家工作台。</p>
      </div>
      <label
        >经营名称<input
          v-model.trim="form.merchantName"
          required
          maxlength="100"
          placeholder="例如：学一便利店"
      /></label>
      <label
        >经营品类<select v-model="form.category">
          <option>便利零售</option>
          <option>水果生鲜</option>
          <option>文具用品</option>
          <option>饮品</option>
          <option>其他</option>
        </select></label
      >
      <label
        >联系人<input
          v-model.trim="form.contactName"
          required
          maxlength="50"
          placeholder="真实姓名"
      /></label>
      <label
        >联系电话<input
          v-model.trim="form.contactPhone"
          required
          maxlength="30"
          placeholder="手机号"
      /></label>
      <label
        >首个门店名称<input
          v-model.trim="form.storeName"
          required
          maxlength="100"
          placeholder="例如：学一食堂店"
      /></label>
      <label
        >自提位置<input
          v-model.trim="form.location"
          required
          maxlength="200"
          placeholder="如：学一食堂一层东侧"
      /></label>
      <button class="teal-button" type="submit" :disabled="preview || busy || !store.user">
        {{ !store.user && !preview ? '请先登录' : '提交入驻申请' }}
      </button>
    </form>
    <AccountSecurityPanel
      v-else
      mode="invitations"
      :user="store.user"
      :invitations="invitations"
      v-model:invite-page="invitePage"
      :error="error"
      :busy="busy"
      :loading="loading"
      :preview="preview"
      @refresh="load"
    />
    <AuthDialog v-if="login" @close="login = false" />
  </ConsumerShell>
</template>
