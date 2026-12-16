<script>
import { go, store, preview, notify, replaceSession } from '../services/store.js';
import { api } from '../services/api.js';
import { designTheme, toggleColorMode } from '../services/design-theme.js';
import { AUTH_PROMPTS, openAuthModal } from '../services/auth-prompt';
import { ref, computed, provide, watch, onMounted, onUnmounted } from 'vue';

const CAMPUS_ZONES = ['全校门店', '学一食堂', '图书馆南门', '北苑宿舍区', '南区活动中心'];

export function isConsumerNavActive(active, targetKey) {
  return String(active || 'home') === String(targetKey || '');
}

export function consumerNavAriaCurrent(active, targetKey) {
  return isConsumerNavActive(active, targetKey) ? 'page' : undefined;
}

export default {
  name: 'ConsumerShell',
  props: { active: { type: String, default: 'home' } },
  setup() {
    const menuOpen = ref(false);
    const zoneIndex = ref(0);
    const menuWrap = ref(null);
    const isDesktopXhs = ref(typeof window !== 'undefined' ? window.innerWidth >= 960 : true);

    function openConsumerLogin(options) {
      openAuthModal(options);
    }

    function navigateProtected(path, reason) {
      if (preview || store.user) {
        go(path);
        return;
      }
      openConsumerLogin({
        reason,
        onSuccess: () => {
          go(path);
        },
      });
    }

    provide('openConsumerLogin', openConsumerLogin);

    const consumerMode = computed(() => designTheme.consumer || 'taobao');

    async function logout() {
      menuOpen.value = false;
      try {
        await api('/auth/logout', { method: 'POST' });
      } catch (err) {
        if (err?.status !== 401 && err?.code !== 'A0004' && err?.code !== 'IDENTITY_CHANGED') {
          notify(err.message);
          return;
        }
      }
      replaceSession(null);
      notify('已退出登录');
      go('/');
    }

    function cycleZone() {
      zoneIndex.value = (zoneIndex.value + 1) % CAMPUS_ZONES.length;
      notify('已切换取货范围：' + CAMPUS_ZONES[zoneIndex.value]);
    }

    function navigateFromMenu(path) {
      menuOpen.value = false;
      go(path);
    }

    function goHome() {
      designTheme.searchDraft = '';
      go('/');
    }

    function submitQuickSearch() {
      const q = String(designTheme.searchDraft || '').trim();
      designTheme.searchDraft = q;
      go(q ? '/?q=' + encodeURIComponent(q) : '/');
    }

    function clearQuickSearch() {
      designTheme.searchDraft = '';
    }

    function onDocClick(event) {
      if (!menuOpen.value) return;
      if (menuWrap.value && !menuWrap.value.contains(event.target)) {
        menuOpen.value = false;
      }
    }

    function onDocKey(event) {
      if (!menuOpen.value) return;
      if (event.key === 'Escape') {
        const shouldRestoreFocus = Boolean(
          typeof document !== 'undefined' && menuWrap.value?.contains?.(document.activeElement),
        );
        menuOpen.value = false;
        event.stopPropagation?.();
        if (shouldRestoreFocus) {
          menuWrap.value?.querySelector?.('.user-menu-btn')?.focus?.();
        }
        return;
      }
      if (
        ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) &&
        typeof document !== 'undefined' &&
        menuWrap.value?.contains?.(document.activeElement)
      ) {
        const items = Array.from(
          menuWrap.value.querySelectorAll?.('[role="menuitem"]:not(:disabled)') || [],
        );
        if (!items.length) return;
        event.preventDefault?.();
        const idx = items.indexOf(document.activeElement);
        let nextIdx = 0;
        if (event.key === 'Home') nextIdx = 0;
        else if (event.key === 'End') nextIdx = items.length - 1;
        else if (event.key === 'ArrowDown') nextIdx = idx < 0 ? 0 : (idx + 1) % items.length;
        else nextIdx = idx <= 0 ? items.length - 1 : idx - 1;
        items[nextIdx]?.focus?.();
      }
    }

    function onResize() {
      isDesktopXhs.value = window.innerWidth >= 960;
    }

    watch([() => store.route, () => store.identityVersion], () => {
      menuOpen.value = false;
    });

    onMounted(() => {
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('click', onDocClick);
        document.addEventListener('keydown', onDocKey);
      }
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('resize', onResize, { passive: true });
        onResize();
      }
    });

    onUnmounted(() => {
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('click', onDocClick);
        document.removeEventListener('keydown', onDocKey);
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('resize', onResize);
      }
    });

    const hasWorkbench = computed(
      () =>
        preview || !!store.workspace?.platformAdmin || Boolean(store.workspace?.merchants?.length),
    );
    const workbenchPath = computed(() =>
      store.workspace?.merchants?.length ? '/merchant' : '/admin',
    );
    const workbenchLabel = computed(() =>
      store.workspace?.merchants?.length ? '商家后台' : '管理后台',
    );
    const currentZone = computed(() => CAMPUS_ZONES[zoneIndex.value]);
    const userInitial = computed(() =>
      (store.user?.displayName || store.user?.username || '同').slice(0, 1).toUpperCase(),
    );
    const xhsSwitcherAlign = computed(() => (isDesktopXhs.value ? 'up-left' : 'right'));

    return {
      go,
      store,
      preview,
      designTheme,
      toggleColorMode,
      consumerMode,
      AUTH_PROMPTS,
      openConsumerLogin,
      navigateProtected,
      menuOpen,
      menuWrap,
      currentZone,
      cycleZone,
      logout,
      navigateFromMenu,
      goHome,
      submitQuickSearch,
      clearQuickSearch,
      hasWorkbench,
      workbenchPath,
      workbenchLabel,
      userInitial,
      xhsSwitcherAlign,
      consumerNavAriaCurrent,
    };
  },
};
</script>

<template>
  <div
    :class="[
      'consumer-shell',
      'consumer-mode-' + consumerMode,
      { 'consumer-page-ai': active === 'ai', 'is-subpage-view': active !== 'home' },
    ]"
  >
    <!-- ==================== AI 导购全屏模式：100dvh × 100vw ChatGPT Web + Shopping Canvas 沉浸画布 ==================== -->
    <main v-if="active === 'ai'" class="consumer-ai-fullbleed">
      <slot />
    </main>

    <!-- ==================== 模式 4：小红书 Web 双栏骨架 (左侧固定白底竖向导航 + 右侧纯白吸顶搜索流) ==================== -->
    <div v-else-if="consumerMode === 'xiaohongshu'" class="xhs-app-frame">
      <aside class="xhs-left-sidebar" aria-label="小红书侧边栏">
        <div class="xhs-sidebar-top">
          <button type="button" class="campus-location xhs-logo-btn" @click="goHome">
            <BrandLogo :size="34" />
            <div class="brand-wordmark-col">
              <span class="location-name">青柠校园</span>
              <small class="brand-sub-en">LIME CAMPUS</small>
            </div>
          </button>

          <div class="xhs-mobile-tools">
            <span v-if="store.preview" class="demo-pill" title="仅用于视觉预览">设计预览</span>
            <button
              v-else-if="!store.user"
              type="button"
              class="header-login xhs-login-pill"
              @click="openConsumerLogin()"
            >
              登录
            </button>
            <div v-else ref="menuWrap" class="user-menu-wrap xhs-user-menu">
              <button
                type="button"
                class="user-menu-btn"
                :aria-expanded="menuOpen"
                aria-haspopup="menu"
                @click.stop="menuOpen = !menuOpen"
              >
                <span class="user-avatar-chip">{{ userInitial }}</span>
                <span class="user-menu-name">{{
                  store.user.displayName || store.user.username || '同学'
                }}</span>
                <Icon name="chevronDown" :size="13" />
              </button>
              <button
                type="button"
                class="account-pill"
                title="退出登录"
                aria-label="退出登录"
                @click="logout"
              >
                <Icon name="logout" :size="13" />
              </button>
              <div v-if="menuOpen" class="user-menu-popover xhs-user-popover" role="menu">
                <div class="user-menu-header">
                  <strong>{{ store.user.displayName || '校园同学' }}</strong>
                  <small>{{ store.user.username || '' }}</small>
                </div>
                <button type="button" role="menuitem" @click="navigateFromMenu('/account')">
                  <Icon name="heart" :size="15" /><span>我的收藏与足迹</span>
                </button>
                <button type="button" role="menuitem" @click="navigateFromMenu('/orders')">
                  <Icon name="order" :size="15" /><span>我的订单</span>
                </button>
                <button
                  v-if="hasWorkbench"
                  type="button"
                  role="menuitem"
                  @click="navigateFromMenu(workbenchPath)"
                >
                  <Icon name="store" :size="15" /><span>{{ workbenchLabel }}</span>
                </button>
                <button type="button" role="menuitem" class="menu-danger" @click="logout">
                  <Icon name="logout" :size="15" /><span>退出登录</span>
                </button>
              </div>
            </div>
            <div class="xhs-switcher-slot">
              <DesignVariantSwitcher :align="xhsSwitcherAlign" />
            </div>
          </div>
        </div>

        <nav class="desktop-consumer-nav mobile-tabbar xhs-vertical-nav" aria-label="主导航">
          <div class="mobile-tabbar-inner">
            <button
              type="button"
              :class="{ selected: active === 'home' }"
              :aria-current="consumerNavAriaCurrent(active, 'home')"
              aria-label="首页"
              @click="goHome"
            >
              <Icon name="home" :size="19" /><span>首页</span>
            </button>
            <button
              type="button"
              :class="{ selected: active === 'ai' }"
              :aria-current="consumerNavAriaCurrent(active, 'ai')"
              @click="go('/ai')"
            >
              <Icon name="sparkles" :size="19" /><span>AI 导购</span>
            </button>
            <button
              type="button"
              :class="{ selected: active === 'cart' }"
              :aria-current="consumerNavAriaCurrent(active, 'cart')"
              aria-label="购物车"
              @click="navigateProtected('/cart', AUTH_PROMPTS.navCart)"
            >
              <Icon name="cart" :size="19" /><span>购物车</span>
              <span v-if="store.cartCount > 0" class="nav-cart-badge">{{ store.cartCount }}</span>
            </button>
            <button
              type="button"
              :class="{ selected: active === 'orders' }"
              :aria-current="consumerNavAriaCurrent(active, 'orders')"
              aria-label="订单"
              @click="navigateProtected('/orders', AUTH_PROMPTS.navOrders)"
            >
              <Icon name="order" :size="19" /><span>订单</span>
            </button>
            <button
              type="button"
              :class="{ selected: active === 'account' }"
              :aria-current="consumerNavAriaCurrent(active, 'account')"
              aria-label="我的"
              @click="navigateProtected('/account', AUTH_PROMPTS.navAccount)"
            >
              <Icon name="user" :size="19" /><span>我的</span>
            </button>
          </div>
        </nav>
      </aside>

      <div class="xhs-main-column">
        <header class="consumer-header header-xiaohongshu">
          <div class="consumer-header-inner xhs-header-inner">
            <div class="header-search-col xhs-search-col">
              <slot name="header-search">
                <div class="big-search is-subpage">
                  <Icon name="search" :size="16" class="big-search-icon" />
                  <input
                    v-model="designTheme.searchDraft"
                    placeholder="搜索校内种草好物、饮品、零食…"
                    aria-label="搜索校园商品"
                    @keydown.enter="submitQuickSearch"
                  />
                  <button
                    v-if="designTheme.searchDraft"
                    type="button"
                    class="big-search-clear"
                    aria-label="清空搜索词"
                    @click="clearQuickSearch"
                  >
                    <Icon name="x" :size="14" />
                  </button>
                  <button type="button" @click="submitQuickSearch">搜索</button>
                </div>
              </slot>
            </div>
            <div class="xhs-header-right">
              <button
                type="button"
                class="header-zone-pill xhs-zone-pill"
                aria-label="切换取货区域"
                @click="cycleZone"
              >
                <Icon name="pin" :size="13" class="zone-pin-icon" />
                <span>{{ currentZone }}</span>
              </button>
              <a
                v-if="hasWorkbench && !store.preview"
                :href="'#' + workbenchPath"
                class="header-workbench-btn xhs-workbench-link"
                @click.prevent="go(workbenchPath)"
              >
                <Icon name="store" :size="14" /><span>{{ workbenchLabel }}</span>
              </a>
            </div>
          </div>
        </header>

        <div class="consumer-width xhs-content-width">
          <main class="consumer-main"><slot /></main>
        </div>
      </div>
    </div>

    <!-- ==================== 模式 1 / 2 / 3：淘宝 2025 PC · 京东 PC · 小米有品 PC 经典双层顶栏骨架 ==================== -->
    <template v-else>
      <div :class="['bt-utility-bar', 'bt-utility-' + consumerMode]">
        <div class="bt-utility-inner">
          <div class="bt-utility-left">
            <button
              type="button"
              class="bt-zone-trigger"
              aria-label="切换取货区域"
              @click="cycleZone"
            >
              <Icon name="pin" :size="12" class="zone-pin-icon" />
              <span>{{ currentZone }}</span>
              <Icon name="chevronDown" :size="11" class="zone-chevron-icon" />
            </button>

            <!-- 淘宝 2025 经典左置亲切登录位 -->
            <template v-if="consumerMode === 'taobao'">
              <span v-if="store.preview" class="demo-pill" title="仅用于视觉预览">设计预览</span>
              <button
                v-else-if="!store.user"
                type="button"
                class="header-login bt-taobao-login"
                @click="openConsumerLogin()"
              >
                登录
              </button>
              <div v-else ref="menuWrap" class="user-menu-wrap bt-user-menu">
                <button
                  type="button"
                  class="user-menu-btn"
                  :aria-expanded="menuOpen"
                  aria-haspopup="menu"
                  @click.stop="menuOpen = !menuOpen"
                >
                  <span class="user-avatar-chip">{{ userInitial }}</span>
                  <span class="user-menu-name">{{
                    store.user.displayName || store.user.username || '同学'
                  }}</span>
                  <Icon name="chevronDown" :size="12" />
                </button>
                <button
                  type="button"
                  class="account-pill"
                  title="退出登录"
                  aria-label="退出登录"
                  @click="logout"
                >
                  <Icon name="logout" :size="13" />
                </button>
                <div v-if="menuOpen" class="user-menu-popover bt-popover-left" role="menu">
                  <div class="user-menu-header">
                    <strong>{{ store.user.displayName || '校园同学' }}</strong>
                    <small>{{ store.user.username || '' }}</small>
                  </div>
                  <button type="button" role="menuitem" @click="navigateFromMenu('/account')">
                    <Icon name="heart" :size="15" /><span>我的收藏与足迹</span>
                  </button>
                  <button type="button" role="menuitem" @click="navigateFromMenu('/orders')">
                    <Icon name="order" :size="15" /><span>我的订单</span>
                  </button>
                  <button
                    v-if="hasWorkbench"
                    type="button"
                    role="menuitem"
                    @click="navigateFromMenu(workbenchPath)"
                  >
                    <Icon name="store" :size="15" /><span>{{ workbenchLabel }}</span>
                  </button>
                  <button type="button" role="menuitem" class="menu-danger" @click="logout">
                    <Icon name="logout" :size="15" /><span>退出登录</span>
                  </button>
                </div>
              </div>
            </template>
          </div>

          <div class="bt-utility-right">
            <!-- 京东 / 有品模式右置登录位；顶栏仅保留辅助工具，订单/购物车/AI 导购统一收敛至主导航 -->
            <template v-if="consumerMode !== 'taobao'">
              <span v-if="store.preview" class="demo-pill" title="仅用于视觉预览">设计预览</span>
              <button
                v-else-if="!store.user"
                type="button"
                :class="['header-login', 'bt-' + consumerMode + '-login']"
                @click="openConsumerLogin()"
              >
                登录
              </button>
              <div v-else ref="menuWrap" class="user-menu-wrap bt-user-menu">
                <button
                  type="button"
                  class="user-menu-btn"
                  :aria-expanded="menuOpen"
                  aria-haspopup="menu"
                  @click.stop="menuOpen = !menuOpen"
                >
                  <span class="user-avatar-chip">{{ userInitial }}</span>
                  <span class="user-menu-name">{{
                    store.user.displayName || store.user.username || '同学'
                  }}</span>
                  <Icon name="chevronDown" :size="12" />
                </button>
                <button
                  type="button"
                  class="account-pill"
                  title="退出登录"
                  aria-label="退出登录"
                  @click="logout"
                >
                  <Icon name="logout" :size="13" />
                </button>
                <div v-if="menuOpen" class="user-menu-popover" role="menu">
                  <div class="user-menu-header">
                    <strong>{{ store.user.displayName || '校园同学' }}</strong>
                    <small>{{ store.user.username || '' }}</small>
                  </div>
                  <button type="button" role="menuitem" @click="navigateFromMenu('/account')">
                    <Icon name="heart" :size="15" /><span>我的收藏与足迹</span>
                  </button>
                  <button type="button" role="menuitem" @click="navigateFromMenu('/orders')">
                    <Icon name="order" :size="15" /><span>我的订单</span>
                  </button>
                  <button
                    v-if="hasWorkbench"
                    type="button"
                    role="menuitem"
                    @click="navigateFromMenu(workbenchPath)"
                  >
                    <Icon name="store" :size="15" /><span>{{ workbenchLabel }}</span>
                  </button>
                  <button type="button" role="menuitem" class="menu-danger" @click="logout">
                    <Icon name="logout" :size="15" /><span>退出登录</span>
                  </button>
                </div>
              </div>
              <span class="bt-util-sep" aria-hidden="true"></span>
            </template>

            <a
              v-if="hasWorkbench && !store.preview"
              :href="'#' + workbenchPath"
              class="bt-util-link bt-util-desktop header-workbench-link"
              @click.prevent="go(workbenchPath)"
            >
              <Icon name="store" :size="12" /><span>{{ workbenchLabel }}</span>
            </a>
            <button
              type="button"
              class="theme-mode-toggle"
              :aria-label="designTheme.colorMode === 'dark' ? '切换浅色模式' : '切换夜间模式'"
              :title="designTheme.colorMode === 'dark' ? '切换浅色模式' : '切换夜间模式'"
              @click="toggleColorMode"
            >
              <Icon :name="designTheme.colorMode === 'dark' ? 'sun' : 'moon'" :size="13" />
              <span class="bt-util-desktop">{{
                designTheme.colorMode === 'dark' ? '浅色' : '夜间'
              }}</span>
            </button>
            <DesignVariantSwitcher />
          </div>
        </div>
      </div>

      <header :class="['consumer-header', 'header-' + consumerMode]">
        <div :class="['consumer-header-inner', consumerMode + '-header-inner']">
          <div class="header-brand-group">
            <button type="button" class="campus-location" @click="goHome">
              <BrandLogo :size="consumerMode === 'youpin' ? 32 : 34" />
              <div class="brand-wordmark-col">
                <span class="location-name">{{
                  consumerMode === 'jd'
                    ? '青柠自营'
                    : consumerMode === 'youpin'
                      ? '青柠严选'
                      : '青柠校园'
                }}</span>
                <small class="brand-sub-en">{{
                  consumerMode === 'jd'
                    ? 'LIME SELECT'
                    : consumerMode === 'youpin'
                      ? 'LIME LIFE'
                      : 'LIME CAMPUS'
                }}</small>
              </div>
            </button>
            <slot name="header-store" />
          </div>

          <!-- 小米有品：居中极简水平频道主导航，右侧底线细搜索框 -->
          <template v-if="consumerMode === 'youpin'">
            <nav class="desktop-consumer-nav mobile-tabbar youpin-center-nav" aria-label="主导航">
              <div class="mobile-tabbar-inner">
                <button
                  type="button"
                  :class="{ selected: active === 'home' }"
                  :aria-current="consumerNavAriaCurrent(active, 'home')"
                  aria-label="首页"
                  @click="goHome"
                >
                  <Icon name="home" :size="18" /><span>首页</span>
                </button>
                <button
                  type="button"
                  :class="{ selected: active === 'ai' }"
                  :aria-current="consumerNavAriaCurrent(active, 'ai')"
                  @click="go('/ai')"
                >
                  <Icon name="sparkles" :size="18" /><span>AI 导购</span>
                </button>
                <button
                  type="button"
                  :class="{ selected: active === 'cart' }"
                  :aria-current="consumerNavAriaCurrent(active, 'cart')"
                  aria-label="购物车"
                  @click="navigateProtected('/cart', AUTH_PROMPTS.navCart)"
                >
                  <Icon name="cart" :size="18" /><span>购物车</span>
                  <span v-if="store.cartCount > 0" class="nav-cart-badge">{{
                    store.cartCount
                  }}</span>
                </button>
                <button
                  type="button"
                  :class="{ selected: active === 'orders' }"
                  :aria-current="consumerNavAriaCurrent(active, 'orders')"
                  aria-label="订单"
                  @click="navigateProtected('/orders', AUTH_PROMPTS.navOrders)"
                >
                  <Icon name="order" :size="18" /><span>订单</span>
                </button>
                <button
                  type="button"
                  :class="{ selected: active === 'account' }"
                  :aria-current="consumerNavAriaCurrent(active, 'account')"
                  aria-label="我的"
                  @click="navigateProtected('/account', AUTH_PROMPTS.navAccount)"
                >
                  <Icon name="user" :size="18" /><span>我的</span>
                </button>
              </div>
            </nav>

            <div class="header-search-col youpin-search-col">
              <slot name="header-search">
                <div class="big-search is-subpage">
                  <Icon name="search" :size="16" class="big-search-icon" />
                  <input
                    v-model="designTheme.searchDraft"
                    placeholder="搜有品校园严选…"
                    aria-label="搜索校园商品"
                    @keydown.enter="submitQuickSearch"
                  />
                  <button
                    v-if="designTheme.searchDraft"
                    type="button"
                    class="big-search-clear"
                    aria-label="清空搜索词"
                    @click="clearQuickSearch"
                  >
                    <Icon name="x" :size="14" />
                  </button>
                  <button type="button" @click="submitQuickSearch">搜索</button>
                </div>
              </slot>
            </div>
          </template>

          <!-- 淘宝 2025 PC & 京东 PC：居中标志性大搜索框 + 右侧购物车盒/紧凑主导航 -->
          <template v-else>
            <div :class="['header-search-col', consumerMode + '-search-col']">
              <slot name="header-search">
                <div class="big-search is-subpage">
                  <Icon name="search" :size="17" class="big-search-icon" />
                  <input
                    v-model="designTheme.searchDraft"
                    placeholder="搜索饮品、零食、水果、文具…"
                    aria-label="搜索校园商品"
                    @keydown.enter="submitQuickSearch"
                  />
                  <button
                    v-if="designTheme.searchDraft"
                    type="button"
                    class="big-search-clear"
                    aria-label="清空搜索词"
                    @click="clearQuickSearch"
                  >
                    <Icon name="x" :size="14" />
                  </button>
                  <button type="button" @click="submitQuickSearch">搜索</button>
                </div>
              </slot>
            </div>

            <div class="header-trailing">
              <a
                v-if="consumerMode === 'jd'"
                href="#/cart"
                class="jd-cart-box"
                :aria-current="consumerNavAriaCurrent(active, 'cart')"
                @click.prevent="navigateProtected('/cart', AUTH_PROMPTS.navCart)"
              >
                <Icon name="cart" :size="16" />
                <span>我的购物车</span>
                <em class="jd-cart-count">{{ store.cartCount || 0 }}</em>
              </a>

              <nav class="desktop-consumer-nav mobile-tabbar" aria-label="主导航">
                <div class="mobile-tabbar-inner">
                  <button
                    type="button"
                    :class="{ selected: active === 'home' }"
                    :aria-current="consumerNavAriaCurrent(active, 'home')"
                    aria-label="首页"
                    @click="goHome"
                  >
                    <Icon name="home" :size="18" /><span>首页</span>
                  </button>
                  <button
                    type="button"
                    class="nav-ai-featured"
                    :class="{ selected: active === 'ai' }"
                    :aria-current="consumerNavAriaCurrent(active, 'ai')"
                    @click="go('/ai')"
                  >
                    <Icon name="sparkles" :size="17" /><span>AI 导购</span>
                  </button>
                  <button
                    type="button"
                    :class="{ selected: active === 'cart' }"
                    :aria-current="consumerNavAriaCurrent(active, 'cart')"
                    aria-label="购物车"
                    @click="navigateProtected('/cart', AUTH_PROMPTS.navCart)"
                  >
                    <Icon name="cart" :size="18" /><span>购物车</span>
                    <span v-if="store.cartCount > 0" class="nav-cart-badge">{{
                      store.cartCount
                    }}</span>
                  </button>
                  <button
                    type="button"
                    :class="{ selected: active === 'orders' }"
                    :aria-current="consumerNavAriaCurrent(active, 'orders')"
                    aria-label="订单"
                    @click="navigateProtected('/orders', AUTH_PROMPTS.navOrders)"
                  >
                    <Icon name="order" :size="18" /><span>订单</span>
                  </button>
                  <button
                    type="button"
                    :class="{ selected: active === 'account' }"
                    :aria-current="consumerNavAriaCurrent(active, 'account')"
                    aria-label="我的"
                    @click="navigateProtected('/account', AUTH_PROMPTS.navAccount)"
                  >
                    <Icon name="user" :size="18" /><span>我的</span>
                  </button>
                </div>
              </nav>
            </div>
          </template>
        </div>
      </header>

      <div class="consumer-width">
        <main class="consumer-main"><slot /></main>
      </div>
    </template>
  </div>
</template>
