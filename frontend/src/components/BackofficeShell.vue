<script>
import {
  store,
  go,
  preview,
  loadMerchant,
  notify,
  switchMerchantContext,
  hasPermission,
  replaceSession,
} from '../services/store.js';
import { api } from '../services/api.js';
import {
  formatErrorWithTrace,
  isAccountDisabledError,
  isUnauthenticatedError,
} from '../services/api-error.js';
import { realtimeHub } from '../services/realtime-hub.ts';
import AuthDialog from './AuthDialog.vue';
import { designTheme, toggleColorMode } from '../services/design-theme.js';
import { merchantNav, adminNav, merchantPermissions } from '../services/backoffice-metadata.js';
import { ref, computed, watch, nextTick, onMounted, onUnmounted } from 'vue';

export function isBackofficeNavActive(currentPath, targetPath) {
  const current = String(currentPath || '/');
  const target = String(targetPath || '');
  return current === target || (target.endsWith('/knowledge') && current === target + '/debug');
}

export function backofficeNavAriaCurrent(currentPath, targetPath) {
  return isBackofficeNavActive(currentPath, targetPath) ? 'page' : undefined;
}

function playOrderChime() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    [587.33, 880].forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + idx * 0.14);
      gain.gain.setValueAtTime(0.08, now + idx * 0.14);
      gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.14 + 0.25);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.14);
      osc.stop(now + idx * 0.14 + 0.26);
    });
    setTimeout(() => ctx.close().catch(() => {}), 800);
  } catch {}
}

export default {
  name: 'BackofficeShell',
  props: {
    role: { type: String, default: 'merchant' },
    title: String,
    suppressStoreError: { type: Boolean, default: false },
  },
  components: { AuthDialog },
  setup(props) {
    const loginOpen = ref(false),
      mobileNav = ref(null),
      soundOn = ref(true);
    const adminTheme = computed(() => designTheme.admin || 'antd');
    const currentPath = computed(() => store.route.split('?')[0] || '/');
    const currentActorId = () => store.user?.userId || store.user?.id || store.user?.username || '';
    const isAuthorizedAdmin = computed(() => preview || Boolean(store.workspace?.platformAdmin));
    const hasAuthorizedMerchant = computed(() => preview || Boolean(store.merchants?.length));
    const visibleAdminNav = computed(() => (isAuthorizedAdmin.value ? adminNav : []));
    const visibleMerchantNav = computed(() =>
      hasAuthorizedMerchant.value
        ? merchantNav.filter(([, , path]) => hasPermission(merchantPermissions[path]))
        : [],
    );
    const alignMobileNav = () => {
      const nav = mobileNav.value;
      if (nav?.clientWidth)
        nav.querySelector('button.active')?.scrollIntoView({ inline: 'center', block: 'nearest' });
    };
    const realtimeSub = realtimeHub.subscribe({
      merchantId: () => store.merchantId,
      userId: currentActorId,
      canConnect: () =>
        props.role === 'merchant' &&
        !preview &&
        Boolean(currentActorId()) &&
        Boolean(store.merchantId),
      onEvent: (frame) => {
        if (frame.event !== 'ORDER_PAID') return;
        notify('收到新订单，请前往履约/订单台处理');
        if (soundOn.value) playOrderChime();
      },
    });
    function onDocKey(event) {
      if (event.key === 'Escape' && loginOpen.value) {
        loginOpen.value = false;
      }
    }
    watch(
      [() => store.route, () => visibleMerchantNav.value.map((item) => item[2]).join('|')],
      async () => {
        await nextTick();
        alignMobileNav();
      },
      { immediate: true, flush: 'post' },
    );
    watch(
      [() => props.role, () => store.merchantId, currentActorId, () => store.identityVersion],
      ([, nextMid, nextActor, nextVer], [, prevMid, prevActor, prevVer] = []) => {
        const identityChanged =
          nextVer !== prevVer || nextActor !== prevActor || nextMid !== prevMid;
        realtimeSub.refreshContext({ resetIdentity: identityChanged });
      },
      { immediate: true },
    );
    onMounted(() => {
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('resize', alignMobileNav);
      }
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('keydown', onDocKey);
      }
    });
    onUnmounted(() => {
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('resize', alignMobileNav);
      }
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('keydown', onDocKey);
      }
      realtimeSub.unsubscribe();
    });
    async function switchShop(e) {
      if (preview) {
        notify('演示模式不能切换真实商户');
        return;
      }
      switchMerchantContext(e.target.value);
    }
    function toggleSound() {
      soundOn.value = !soundOn.value;
      if (soundOn.value) {
        playOrderChime();
        notify('新单提醒音已开启');
      } else {
        notify('新单提醒音已关闭');
      }
    }
    async function logout() {
      if (preview) {
        go('/');
        return;
      }
      realtimeHub.resetIdentity();
      try {
        await api('/auth/logout', { method: 'POST' });
      } catch (err) {
        if (
          !isUnauthenticatedError(err) &&
          !isAccountDisabledError(err) &&
          err?.code !== 'IDENTITY_CHANGED'
        ) {
          realtimeSub.refreshContext();
          notify(formatErrorWithTrace(err));
          return;
        }
      }
      replaceSession(null);
      notify('已退出登录');
      go('/');
    }
    const groupedNav = computed(() => {
      const list = props.role === 'admin' ? visibleAdminNav.value : visibleMerchantNav.value;
      const groupTitleOf = (path) => {
        if (props.role === 'admin') {
          if (path === '/admin') return '概览';
          if (['/admin/applications', '/admin/merchants', '/admin/products'].includes(path))
            return '商户与商品';
          if (['/admin/orders', '/admin/disputes'].includes(path)) return '交易与售后';
          return '系统设置';
        }
        if (path === '/merchant') return '概览';
        if (['/merchant/orders', '/merchant/pickup', '/merchant/aftersales'].includes(path))
          return '订单处理';
        if (['/merchant/products', '/merchant/inventory'].includes(path)) return '商品与库存';
        return '门店管理';
      };
      const out = [];
      let lastGroup = '';
      for (const item of list) {
        const g = groupTitleOf(item[2]);
        if (g !== lastGroup) {
          out.push({ kind: 'group', label: g });
          lastGroup = g;
        }
        out.push({ kind: 'item', ico: item[0], label: item[1], path: item[2] });
      }
      return out;
    });
    return {
      store,
      go,
      preview,
      loadMerchant,
      designTheme,
      toggleColorMode,
      adminTheme,
      loginOpen,
      mobileNav,
      soundOn,
      toggleSound,
      logout,
      merchantNav,
      isAuthorizedAdmin,
      hasAuthorizedMerchant,
      visibleAdminNav,
      visibleMerchantNav,
      adminNav,
      groupedNav,
      currentPath,
      switchShop,
      isBackofficeNavActive,
      backofficeNavAriaCurrent,
    };
  },
};
</script>

<template>
  <div class="merchant-shell" :class="'shell-' + adminTheme">
    <header class="merchant-topbar">
      <div class="topbar-left">
        <button
          v-if="adminTheme !== 'meituan'"
          type="button"
          class="topbar-brand-btn"
          @click="go('/')"
        >
          <BrandLogo :size="28" />
          <span class="topbar-brand-word">青柠校园</span>
          <span class="topbar-brand-divider" aria-hidden="true"></span>
          <span
            class="crumb-role-badge"
            :class="role === 'admin' ? 'role-badge-admin' : 'role-badge-merchant'"
          >
            {{ role === 'admin' ? '平台管理' : '商家工作台' }}
          </span>
        </button>
        <div v-if="adminTheme === 'arco'" class="topbar-crumb arco-crumb">
          <Icon name="chevronRight" :size="13" />
          <strong>{{ title }}</strong>
        </div>
        <div v-if="adminTheme === 'meituan'" class="topbar-crumb">
          <span
            class="crumb-role-badge"
            :class="role === 'admin' ? 'role-badge-admin' : 'role-badge-merchant'"
          >
            {{ role === 'admin' ? '平台管理' : '商家工作台' }}
          </span>
          <Icon name="chevronRight" :size="13" />
          <strong>{{ title }}</strong>
        </div>
      </div>

      <div class="merchant-topbar-actions merchant-topbar-tools">
        <DesignVariantSwitcher compact />
        <span
          v-if="role === 'merchant' && hasAuthorizedMerchant && adminTheme === 'meituan'"
          class="merchant-live-status is-meituan"
        >
          <i class="live-dot" aria-hidden="true"></i>营业中 · 接单正常
        </span>
        <span
          v-else-if="role === 'merchant' && hasAuthorizedMerchant && !preview"
          class="merchant-live-status"
        >
          <i class="live-dot" aria-hidden="true"></i>营业中
        </span>
        <span v-if="preview" class="admin-preview-tag">设计预览</span>
        <button
          v-if="
            role === 'merchant' && hasAuthorizedMerchant && (!preview || adminTheme === 'meituan')
          "
          type="button"
          class="topbar-chime-btn"
          :class="{ active: soundOn }"
          :aria-pressed="soundOn"
          :title="soundOn ? '点击关闭新单提醒' : '点击开启新单提醒'"
          @click="toggleSound"
        >
          <Icon name="volume" :size="14" />
          <span>{{ soundOn ? '提醒音开启' : '已静音' }}</span>
        </button>
        <label v-if="role === 'merchant' && hasAuthorizedMerchant" class="topbar-merchant-select">
          <Icon name="store" :size="15" />
          <select
            :value="store.merchantId"
            :disabled="preview"
            aria-label="切换当前商户"
            @change="switchShop"
          >
            <option v-for="m in store.merchants" :key="m.merchantId" :value="m.merchantId">
              {{ m.name }}
            </option>
          </select>
        </label>
        <button
          type="button"
          class="theme-mode-toggle"
          :aria-label="designTheme.colorMode === 'dark' ? '切换浅色模式' : '切换夜间模式'"
          :title="designTheme.colorMode === 'dark' ? '切换浅色模式' : '切换夜间模式'"
          @click="toggleColorMode"
        >
          <Icon :name="designTheme.colorMode === 'dark' ? 'sun' : 'moon'" :size="14" />
        </button>
        <button type="button" class="topbar-avatar" title="切换账号" @click="loginOpen = true">
          <Icon name="user" :size="15" />
          <span class="admin-user">{{
            store.user?.displayName || (role === 'admin' ? '平台管理员' : '演示店长')
          }}</span>
        </button>
        <button
          v-if="store.user && !preview"
          type="button"
          class="topbar-ghost-btn topbar-logout-btn"
          title="退出当前账号"
          @click="logout"
        >
          退出
        </button>
      </div>
    </header>

    <aside
      class="merchant-sidebar"
      :aria-label="role === 'admin' ? '平台管理侧边栏' : '商家工作台侧边栏'"
    >
      <button v-if="adminTheme === 'meituan'" type="button" class="merchant-brand" @click="go('/')">
        <BrandLogo :size="32" />
        <span class="brand-word-stack">
          <span class="brand-word">青柠校园</span>
          <span
            class="brand-suffix"
            :class="role === 'admin' ? 'role-badge-admin' : 'role-badge-merchant'"
          >
            {{ role === 'admin' ? '平台管理' : '商家工作台' }}
          </span>
        </span>
      </button>
      <nav
        class="merchant-nav"
        :aria-label="role === 'admin' ? '平台管理主导航' : '商家工作台主导航'"
      >
        <template v-for="(entry, idx) in groupedNav" :key="entry.path || 'g-' + idx">
          <div v-if="entry.kind === 'group'" class="nav-group-title">{{ entry.label }}</div>
          <button
            v-else
            type="button"
            :title="entry.label"
            :aria-label="entry.label"
            :aria-current="backofficeNavAriaCurrent(currentPath, entry.path)"
            :class="{
              active: isBackofficeNavActive(currentPath, entry.path),
            }"
            @click="go(entry.path)"
          >
            <Icon :name="entry.ico" :size="17" />
            <span>{{ entry.label }}</span>
          </button>
        </template>
      </nav>
      <div class="merchant-sidebar-bottom">
        <button
          type="button"
          class="sidebar-back"
          title="返回购物端"
          aria-label="返回购物端"
          @click="go('/')"
        >
          <Icon name="arrowLeft" :size="15" />
          <span>返回商城</span>
        </button>
      </div>
    </aside>

    <div class="merchant-content-shell merchant-content">
      <nav ref="mobileNav" class="merchant-mobile-nav" aria-label="工作台导航">
        <button type="button" aria-label="返回购物端" @click="go('/')">
          <Icon name="arrowLeft" :size="15" />商城
        </button>
        <button
          v-for="[ico, label, path] in role === 'admin' ? visibleAdminNav : visibleMerchantNav"
          :key="path"
          type="button"
          :aria-current="backofficeNavAriaCurrent(currentPath, path)"
          :class="{
            active: isBackofficeNavActive(currentPath, path),
          }"
          @click="go(path)"
        >
          <Icon :name="ico" :size="15" />{{ label }}
        </button>
      </nav>

      <section v-if="adminTheme === 'antd'" class="antd-page-header" aria-label="页面路径与标题">
        <nav class="antd-breadcrumb" aria-label="面包屑">
          <button type="button" class="antd-crumb-link" @click="go('/')">首页</button>
          <span class="antd-crumb-sep" aria-hidden="true">/</span>
          <button
            type="button"
            class="antd-crumb-link"
            @click="go(role === 'admin' ? '/admin' : '/merchant')"
          >
            {{ role === 'admin' ? '平台管理' : '商家工作台' }}
          </button>
          <span class="antd-crumb-sep" aria-hidden="true">/</span>
          <span class="antd-crumb-current" aria-current="page">{{ title }}</span>
        </nav>
        <div class="merchant-page-heading antd-heading-row">
          <div>
            <h1>{{ title }}</h1>
          </div>
          <slot name="actions" />
        </div>
      </section>

      <main class="merchant-main">
        <div v-if="adminTheme !== 'antd'" class="merchant-page-heading">
          <div>
            <h1>{{ title }}</h1>
          </div>
          <slot name="actions" />
        </div>
        <div v-if="store.error && !suppressStoreError" class="inline-error merchant-error">
          {{ store.error }}
        </div>
        <slot />
      </main>
    </div>

    <AuthDialog
      v-if="loginOpen"
      @close="loginOpen = false"
      @success="role === 'merchant' ? loadMerchant() : null"
    />
  </div>
</template>
