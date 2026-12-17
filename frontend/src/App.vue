<script>
import { ref, onMounted, onUnmounted, watch, computed, defineAsyncComponent } from 'vue';
import { api } from './services/api.js';
import {
  formatErrorWithTrace,
  isAccountDisabledError,
  isForbiddenError,
  isUnauthenticatedError,
} from './services/api-error.js';
import Home from './pages/Home.vue';
import AuthDialog from './components/AuthDialog.vue';
import NotFound from './components/NotFound.vue';
import QuickCommandBar from './components/QuickCommandBar.vue';

const Guide = defineAsyncComponent(() => import('./pages/Guide.vue'));
const ProductDetail = defineAsyncComponent(() => import('./pages/ProductDetail.vue'));
const Shop = defineAsyncComponent(() => import('./pages/Shop.vue'));
const Cart = defineAsyncComponent(() => import('./pages/Cart.vue'));
const Orders = defineAsyncComponent(() => import('./pages/Orders.vue'));
const Account = defineAsyncComponent(() => import('./pages/Account.vue'));
const Merchant = defineAsyncComponent(() => import('./pages/Merchant.vue'));
const MerchantOps = defineAsyncComponent(() => import('./pages/MerchantOps.vue'));
const Knowledge = defineAsyncComponent(() => import('./pages/Knowledge.vue'));
const KnowledgeDebug = defineAsyncComponent(() => import('./pages/KnowledgeDebug.vue'));
const Platform = defineAsyncComponent(() => import('./pages/Platform.vue'));
const RoleManager = defineAsyncComponent(() => import('./pages/RoleManager.vue'));
import { backofficeRoutes } from './services/backoffice-metadata.js';
import {
  AUTH_PROMPTS,
  authModalState,
  closeAuthModal,
  openAuthModal,
} from './services/auth-prompt';
import {
  store,
  go,
  setRoute,
  loadPublic,
  loadMerchant,
  loadSession,
  preview,
} from './services/store.js';

export default {
  name: 'CampusApp',
  components: {
    AuthDialog,
    QuickCommandBar,
    NotFound,
    Home,
    Guide,
    Merchant,
    ProductDetail,
    Shop,
    Cart,
    Orders,
    Account,
    MerchantOps,
    Knowledge,
    KnowledgeDebug,
    Platform,
    RoleManager,
  },
  setup() {
    const current = computed(() => {
      const r = store.route.split('?')[0] || '/';
      if (r === '/merchant/products') return 'Merchant';
      if (r === '/merchant/roles') return 'RoleManager';
      if (r === '/merchant/knowledge' || r === '/admin/knowledge') return 'Knowledge';
      if (r === '/merchant/knowledge/debug' || r === '/admin/knowledge/debug')
        return 'KnowledgeDebug';
      if (backofficeRoutes.includes(r) && r.startsWith('/merchant')) return 'MerchantOps';
      if (backofficeRoutes.includes(r) && r.startsWith('/admin')) return 'Platform';
      if (r.startsWith('/product/') || r.startsWith('/detail/')) return 'ProductDetail';
      if (r.startsWith('/shops/')) return 'Shop';
      if (r === '/cart') return 'Cart';
      if (r === '/orders' || r.startsWith('/orders/')) return 'Orders';
      if (['/account', '/apply', '/invitations'].includes(r)) return 'Account';
      if (r === '/ai') return 'Guide';
      return r === '/' ? 'Home' : 'NotFound';
    });
    const ready = ref(false),
      contextError = ref(''),
      contextForbidden = ref(false),
      authRequired = ref(false),
      loginOpen = ref(false);
    const backoffice = computed(() =>
      [
        'Merchant',
        'MerchantOps',
        'Platform',
        'Knowledge',
        'KnowledgeDebug',
        'RoleManager',
      ].includes(current.value),
    );
    let version = 0,
      restoredIdentity = -1,
      booted = false,
      sessionPending;
    async function refresh() {
      const stamp = ++version;
      const identity = store.identityVersion;
      const needsBlockingGate =
        !booted ||
        (backoffice.value &&
          (restoredIdentity !== identity ||
            (store.route.startsWith('/admin') && !store.workspace) ||
            (store.route.startsWith('/merchant') &&
              (!store.merchants.length || !store.merchantId))));
      if (needsBlockingGate) ready.value = false;
      contextError.value = '';
      contextForbidden.value = false;
      authRequired.value = false;
      try {
        if (!preview) {
          if (restoredIdentity !== identity) {
            restoredIdentity = identity;
            sessionPending = loadSession();
          }
          try {
            await sessionPending;
          } catch (e) {
            if (restoredIdentity === identity) restoredIdentity = -1;
            // 公开页面允许会话服务暂不可用时继续浏览，后台仍须完成身份核验。
            if (backoffice.value) throw e;
          }
        }
        if (stamp !== version) return;
        if (!preview && backoffice.value && !store.user) {
          authRequired.value = true;
          return;
        }
        if (store.route.startsWith('/merchant')) {
          if (preview || !store.merchants.length || !store.merchantId) {
            await loadMerchant({ contextOnly: true });
          }
        } else if (!preview && store.route.startsWith('/admin')) {
          if (!store.workspace) {
            const workspace = await api('/workspace');
            if (stamp !== version) return;
            store.workspace = workspace;
          }
        } else if (preview) await loadPublic();
      } catch (e) {
        if (stamp === version) {
          if (isUnauthenticatedError(e)) {
            authRequired.value = true;
          } else if (isAccountDisabledError(e)) {
            contextForbidden.value = true;
            contextError.value = e?.message || '当前账号已停用，请联系管理员处理';
          } else if (isForbiddenError(e)) {
            contextForbidden.value = true;
            contextError.value = e?.message || '当前账号无权访问此页面';
          } else {
            contextError.value = formatErrorWithTrace(e);
          }
        }
      } finally {
        if (stamp === version) {
          booted = true;
          ready.value = true;
        }
      }
    }
    onMounted(() => {
      window.addEventListener('hashchange', setRoute);
      refresh();
    });
    onUnmounted(() => {
      ++version;
      window.removeEventListener('hashchange', setRoute);
    });
    watch([() => store.route, () => store.identityVersion], refresh);
    function openBackofficeLogin() {
      openAuthModal({ reason: AUTH_PROMPTS.backoffice });
    }
    return {
      store,
      current,
      ready,
      contextError,
      contextForbidden,
      authRequired,
      authModalState,
      openBackofficeLogin,
      closeAuthModal,
      go,
      refresh,
    };
  },
};
</script>

<template>
  <div
    class="application"
    :class="{
      'ai-guide-mode': current === 'Guide',
      'admin-mode':
        current === 'Merchant' ||
        current === 'MerchantOps' ||
        current === 'Platform' ||
        current === 'Knowledge' ||
        current === 'KnowledgeDebug' ||
        current === 'RoleManager',
    }"
  >
    <div v-if="!ready" class="inline-loading" role="status">正在恢复身份与权限…</div>
    <div v-else-if="authRequired" class="mobile-empty">
      <h1>请先登录</h1>
      <p>登录后继续访问当前后台页面</p>
      <button class="teal-button" @click="openBackofficeLogin">登录</button>
    </div>
    <div v-else-if="contextError" class="inline-error">
      {{ contextError }}
      <button v-if="contextForbidden" @click="go('/')">返回首页</button>
      <button @click="refresh">重试</button>
    </div>
    <component
      v-else
      :is="current"
      :key="store.route + ':' + store.identityVersion + ':' + store.merchantId"
    />
    <AuthDialog
      v-if="authModalState.open"
      :prompt-text="authModalState.promptText"
      @close="closeAuthModal(false)"
    />
    <QuickCommandBar />
    <div v-if="store.toast" class="toast" role="status">{{ store.toast }}</div>
  </div>
</template>
