<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { adminNav, merchantNav, merchantPermissions } from '../services/backoffice-metadata.js';
import { go, preview, store } from '../services/store.js';

export interface CommandShortcut {
  id: string;
  label: string;
  path: string;
  icon: string;
  group: '校园商城' | '商家工作台' | '平台治理';
  keywords: string;
}

interface WorkspaceState {
  platformAdmin?: boolean;
  merchants?: Array<{ merchantId: string; name?: string }>;
  memberships?: Array<{ merchantId: string; userId?: string; role?: string; status?: string }>;
  merchantPermissions?: Record<string, string[]>;
}

const MERCHANT_KEYWORDS: Record<string, string> = {
  '/merchant': 'merchant workbench overview 工作台 经营概览 看板 gzt jygl',
  '/merchant/products': 'merchant products 商品管理 上架 价格 spgl',
  '/merchant/inventory': 'merchant inventory stock 库存管理 补货 流水 kcgl bh',
  '/merchant/orders': 'merchant orders 订单管理 备货 履约 ddgl',
  '/merchant/pickup': 'merchant pickup verify 自提核销 取件码 扫码 zthx',
  '/merchant/aftersales': 'merchant aftersales refund 售后处理 退款审核 shcl',
  '/merchant/team': 'merchant team members 店员管理 成员 邀请 dygl',
  '/merchant/roles': 'merchant roles rbac 角色权限 授权 jsqx',
  '/merchant/knowledge': 'merchant knowledge 知识库 文档 索引 zsk',
  '/merchant/settings': 'merchant settings profile 门店设置 资料 营业时间 mdsz',
};

const ADMIN_KEYWORDS: Record<string, string> = {
  '/admin': 'admin platform overview 平台总览 可观测性 审计 ptzl',
  '/admin/applications': 'admin applications review 商户审核 入驻审批 shsh',
  '/admin/merchants': 'admin merchants 商户监管 停用 恢复 shjg',
  '/admin/products': 'admin products 商品监管 巡检 下架 spjg',
  '/admin/orders': 'admin orders 订单监管 全局订单 ddjg',
  '/admin/disputes': 'admin disputes 争议处理 平台介入 裁决 zycl',
  '/admin/knowledge': 'admin knowledge 平台知识库 规则文档 ptzsk',
  '/admin/categories': 'admin categories 分类管理 类目 flgl',
};

const open = ref(false);
const queryText = ref('');
const activeIndex = ref(0);
const dialogRef = ref<HTMLElement | null>(null);
const inputRef = ref<HTMLInputElement | null>(null);
const listRef = ref<HTMLElement | null>(null);
let previousFocus: HTMLElement | null = null;

const currentRoute = computed(() => String(store.route || '/'));

const availableShortcuts = computed<CommandShortcut[]>(() => {
  const list: CommandShortcut[] = [
    {
      id: 'consumer-home',
      label: '首页 · 校园市集',
      path: '/',
      icon: 'home',
      group: '校园商城',
      keywords: 'home mall index 首页 商城 商品 搜索 sy sc',
    },
    {
      id: 'consumer-ai',
      label: 'AI 智能导购',
      path: '/ai',
      icon: 'sparkles',
      group: '校园商城',
      keywords: 'ai guide chat assistant 智能导购 问答 推荐 dg zn',
    },
    {
      id: 'consumer-cart',
      label: '购物车',
      path: '/cart',
      icon: 'cart',
      group: '校园商城',
      keywords: 'cart bag checkout 购物车 结算 下单 gwc',
    },
    {
      id: 'consumer-orders',
      label: '我的订单',
      path: '/orders',
      icon: 'order',
      group: '校园商城',
      keywords: 'orders pickup refund 我的订单 自提码 进度 wddd dd',
    },
    {
      id: 'consumer-account',
      label: '个人中心',
      path: '/account',
      icon: 'user',
      group: '校园商城',
      keywords: 'account profile favorites 个人中心 我的 收藏 足迹 grzx wd',
    },
  ];

  const isLogged = preview || Boolean(store.user);
  if (isLogged) {
    list.push(
      {
        id: 'consumer-apply',
        label: '商户入驻申请',
        path: '/apply',
        icon: 'store',
        group: '校园商城',
        keywords: 'apply merchant admission 商户入驻 开店 申请 shrz',
      },
      {
        id: 'consumer-invitations',
        label: '成员邀请函',
        path: '/invitations',
        icon: 'users',
        group: '校园商城',
        keywords: 'invitations team 成员邀请 店员邀请 cyyq',
      },
    );
  }

  const ws = (store.workspace || null) as WorkspaceState | null;
  const activeMid =
    String(store.merchantId || '') ||
    ws?.merchants?.[0]?.merchantId ||
    (preview ? 'preview-m1' : '');
  const merchantPerms = activeMid ? ws?.merchantPermissions?.[activeMid] || [] : [];
  const hasMerchantContext = preview || (Boolean(store.user) && Boolean(ws) && Boolean(activeMid));

  if (hasMerchantContext) {
    const permMap = merchantPermissions as Record<string, string>;
    const navRows = merchantNav as Array<[string, string, string]>;
    for (const [icon, label, path] of navRows) {
      const requiredPerm = permMap[path];
      if (preview || (requiredPerm && merchantPerms.includes(requiredPerm))) {
        list.push({
          id: 'merchant-' + path.replace(/\W+/g, '-'),
          label,
          path,
          icon,
          group: '商家工作台',
          keywords: MERCHANT_KEYWORDS[path] || `${label} ${path}`,
        });
      }
    }

    const currentUserId = (store.user as { userId?: string } | null)?.userId || '';
    const isMerchantOwner =
      preview ||
      Boolean(
        ws?.memberships?.some(
          (m) =>
            m.merchantId === activeMid &&
            m.role === 'OWNER' &&
            m.status === 'ACTIVE' &&
            (!m.userId || !currentUserId || m.userId === currentUserId),
        ),
      );
    const canSeeOverview = preview || merchantPerms.includes('order.read');
    const canSeeInsights = preview || isMerchantOwner || merchantPerms.includes('dashboard.read');

    if (canSeeOverview && canSeeInsights) {
      list.push({
        id: 'merchant-insights',
        label: '经营诊断与补货预警',
        path: '/merchant?tab=insights',
        icon: 'trendingUp',
        group: '商家工作台',
        keywords: 'insights restock health 经营诊断 补货预警 库存健康 jyzd bhyj',
      });
    }
  }

  if (preview || (Boolean(store.user) && Boolean(ws?.platformAdmin))) {
    const adminRows = adminNav as Array<[string, string, string]>;
    for (const [icon, label, path] of adminRows) {
      list.push({
        id: 'admin-' + path.replace(/\W+/g, '-'),
        label: path === '/admin/knowledge' ? '平台知识库' : label,
        path,
        icon,
        group: '平台治理',
        keywords: ADMIN_KEYWORDS[path] || `${label} ${path}`,
      });
    }
  }

  return list;
});

function scoreShortcut(item: CommandShortcut, rawTerm: string): number {
  const term = rawTerm.trim().toLowerCase();
  if (!term) return 1;

  const label = item.label.toLowerCase();
  const path = item.path.toLowerCase();
  const group = item.group.toLowerCase();
  const haystack = `${label} ${path} ${group} ${item.keywords.toLowerCase()}`;

  if (label === term || path === term) return 120;
  if (label.startsWith(term)) return 100;
  if (label.includes(term)) return 85;
  if (path.includes(term)) return 75;
  if (haystack.includes(term)) return 60;

  // 子序列模糊匹配（如输入 "spgl"、"ddhx" 或跨字简称）
  let cursor = 0;
  let streak = 0;
  let score = 0;
  for (let i = 0; i < haystack.length && cursor < term.length; i += 1) {
    if (haystack[i] === term[cursor]) {
      cursor += 1;
      streak += 1;
      score += 4 + streak * 2;
    } else {
      streak = 0;
    }
  }
  return cursor === term.length ? score : 0;
}

const filteredItems = computed<CommandShortcut[]>(() => {
  const term = queryText.value.trim();
  if (!term) return availableShortcuts.value;
  return availableShortcuts.value
    .map((item) => ({ item, score: scoreShortcut(item, term) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.item);
});

const activeItem = computed<CommandShortcut | null>(
  () => filteredItems.value[activeIndex.value] ?? null,
);

function restorePreviousFocus(): void {
  const target = previousFocus;
  previousFocus = null;
  if (target && typeof target.focus === 'function' && target.isConnected) {
    target.focus();
  }
}

function openPalette(): void {
  if (open.value) return;
  const existingDialog = document.querySelector('[role="dialog"]');
  if (existingDialog) return;
  previousFocus = (document.activeElement as HTMLElement | null) || null;
  queryText.value = '';
  activeIndex.value = 0;
  open.value = true;
  void nextTick(() => {
    inputRef.value?.focus();
  });
}

function closePalette(restoreFocus = true): void {
  if (!open.value) return;
  open.value = false;
  queryText.value = '';
  if (restoreFocus) {
    void nextTick(() => {
      restorePreviousFocus();
    });
  } else {
    previousFocus = null;
  }
}

function selectItem(item: CommandShortcut): void {
  closePalette(false);
  go(item.path);
}

function scrollActiveIntoView(): void {
  void nextTick(() => {
    const container = listRef.value;
    if (!container) return;
    const activeEl = container.querySelector('.quick-cmd-item.is-active') as HTMLElement | null;
    activeEl?.scrollIntoView({ block: 'nearest' });
  });
}

function trapTabFocus(event: KeyboardEvent): void {
  const root = dialogRef.value;
  if (!root) return;
  const focusables = Array.from(
    root.querySelectorAll<HTMLElement>('input,button,[tabindex="0"]'),
  ).filter((el) => !el.hasAttribute('disabled') && el.getClientRects().length > 0);
  if (!focusables.length) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (event.shiftKey && (document.activeElement === first || document.activeElement === root)) {
    event.preventDefault();
    last.focus();
  } else if (
    !event.shiftKey &&
    (document.activeElement === last || document.activeElement === root)
  ) {
    event.preventDefault();
    first.focus();
  }
}

function onDialogKeyDown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    closePalette(true);
    return;
  }
  if (event.key === 'Tab') {
    trapTabFocus(event);
    return;
  }
  const count = filteredItems.value.length;
  if (!count) return;
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    activeIndex.value = (activeIndex.value + 1) % count;
    scrollActiveIntoView();
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    activeIndex.value = (activeIndex.value - 1 + count) % count;
    scrollActiveIntoView();
  } else if (
    event.key === 'Enter' &&
    !event.isComposing &&
    (event.target === inputRef.value || event.target === dialogRef.value)
  ) {
    const chosen = filteredItems.value[activeIndex.value];
    if (chosen) {
      event.preventDefault();
      selectItem(chosen);
    }
  }
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('[contenteditable="true"],[contenteditable=""]'));
}

function onWindowKeyDown(event: KeyboardEvent): void {
  if (event.isComposing) return;
  // 严格仅响应 Ctrl+K / Meta+K，且在用户输入控件内不劫持快捷键
  const isModK =
    (event.ctrlKey || event.metaKey) &&
    !event.altKey &&
    !event.shiftKey &&
    event.key.toLowerCase() === 'k';
  if (!isModK) return;
  if (!open.value && isEditableTarget(event.target)) return;
  event.preventDefault();
  if (open.value) {
    closePalette(true);
  } else {
    openPalette();
  }
}

watch(queryText, () => {
  activeIndex.value = 0;
});

watch([() => store.route, () => store.identityVersion], () => {
  if (open.value) {
    closePalette(false);
  }
});

onMounted(() => {
  window.addEventListener('keydown', onWindowKeyDown);
});

onUnmounted(() => {
  window.removeEventListener('keydown', onWindowKeyDown);
});
</script>

<template>
  <div v-if="open" class="ui-overlay quick-cmd-overlay" @mousedown.self="closePalette(true)">
    <div
      ref="dialogRef"
      class="quick-cmd-dialog"
      role="dialog"
      aria-modal="true"
      aria-label="快捷导航命令面板"
      tabindex="-1"
      @keydown="onDialogKeyDown"
    >
      <div class="quick-cmd-head">
        <span class="quick-cmd-search-icon" aria-hidden="true">
          <Icon name="search" :size="17" />
        </span>
        <input
          ref="inputRef"
          v-model="queryText"
          type="text"
          class="quick-cmd-input"
          role="combobox"
          aria-expanded="true"
          aria-controls="quick-cmd-listbox"
          :aria-activedescendant="activeItem ? 'quick-cmd-opt-' + activeItem.id : undefined"
          aria-label="搜索快捷跳转页面"
          placeholder="搜索页面名称、路径或拼音首字母…"
          autocomplete="off"
          maxlength="80"
        />
        <button
          type="button"
          class="quick-cmd-esc-btn"
          aria-label="关闭快捷导航面板"
          @click="closePalette(true)"
        >
          ESC
        </button>
      </div>

      <ul
        id="quick-cmd-listbox"
        ref="listRef"
        class="quick-cmd-list"
        role="listbox"
        aria-label="可跳转页面"
      >
        <li
          v-for="(item, idx) in filteredItems"
          :id="'quick-cmd-opt-' + item.id"
          :key="item.id"
          role="option"
          :aria-selected="idx === activeIndex"
          class="quick-cmd-row"
        >
          <button
            type="button"
            class="quick-cmd-item"
            :class="{
              'is-active': idx === activeIndex,
              'is-current': currentRoute === item.path,
            }"
            @mouseenter="activeIndex = idx"
            @click="selectItem(item)"
          >
            <span class="quick-cmd-item-icon" aria-hidden="true">
              <Icon :name="item.icon" :size="16" />
            </span>
            <span class="quick-cmd-item-main">
              <strong>{{ item.label }}</strong>
              <small class="quick-cmd-path">{{ item.path }}</small>
            </span>
            <span class="quick-cmd-item-meta">
              <span class="quick-cmd-group-pill">{{ item.group }}</span>
              <span v-if="currentRoute === item.path" class="quick-cmd-current-tag">当前</span>
            </span>
          </button>
        </li>
        <li v-if="!filteredItems.length" class="quick-cmd-empty" role="status">
          未找到与「{{ queryText }}」匹配的已授权页面
        </li>
      </ul>

      <div class="quick-cmd-foot" aria-hidden="true">
        <span><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
        <span><kbd>Enter</kbd> 跳转</span>
        <span><kbd>Esc</kbd> 关闭</span>
      </div>
    </div>
  </div>
</template>
