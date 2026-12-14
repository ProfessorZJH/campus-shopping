<script lang="ts">
export interface PickupBagItem {
  merchantId: string;
  merchantName?: string;
  skuId: string;
  productId?: string;
  categoryCode?: string;
  title: string;
  specKey?: string;
  imageUrl?: string;
  priceCent: number;
  quantity: number;
  available: number;
  sellable: boolean;
}

export interface PickupBagStoreGroup {
  merchantId: string;
  merchantName: string;
  items: PickupBagItem[];
  totalQty: number;
  totalCent: number;
  hasInvalid: boolean;
}

export function groupPickupBagByStore(items: PickupBagItem[]): PickupBagStoreGroup[] {
  const map = new Map<string, PickupBagStoreGroup>();
  for (const raw of Array.isArray(items) ? items : []) {
    if (!raw?.skuId) continue;
    const mid = String(raw.merchantId || 'default');
    let group = map.get(mid);
    if (!group) {
      group = {
        merchantId: mid,
        merchantName: String(raw.merchantName || '校内门店'),
        items: [],
        totalQty: 0,
        totalCent: 0,
        hasInvalid: false,
      };
      map.set(mid, group);
    }
    const qty = Math.max(0, Math.trunc(Number(raw.quantity) || 0));
    const price = Math.max(0, Math.trunc(Number(raw.priceCent) || 0));
    const avail = Math.max(0, Math.trunc(Number(raw.available) || 0));
    group.items.push(raw);
    group.totalQty += qty;
    group.totalCent += price * qty;
    if (!raw.sellable || avail < qty) {
      group.hasInvalid = true;
    }
  }
  return [...map.values()];
}

export function resolveActiveBagStoreId(
  groups: PickupBagStoreGroup[],
  preferredMerchantId?: string,
  selectedMerchantId?: string,
): string {
  if (!groups.length) return '';
  if (selectedMerchantId && groups.some((g) => g.merchantId === selectedMerchantId)) {
    return selectedMerchantId;
  }
  if (preferredMerchantId && groups.some((g) => g.merchantId === preferredMerchantId)) {
    return preferredMerchantId;
  }
  return groups[0].merchantId;
}

export function buildBagQtyBySkuMap(items: PickupBagItem[]): Record<string, number> {
  const map: Record<string, number> = {};
  for (const item of Array.isArray(items) ? items : []) {
    if (!item?.skuId) continue;
    const qty = Math.max(0, Math.trunc(Number(item.quantity) || 0));
    if (qty > 0) map[item.skuId] = (map[item.skuId] || 0) + qty;
  }
  return map;
}
</script>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import ProductImage from './ProductImage.vue';
import { api } from '../services/api.js';
import { pathId } from '../services/page-utils.js';
import { requestScope } from '../services/request-scope.js';
import { DEMO_CART } from '../services/pages-demo.js';
import { go, money, notify, store } from '../services/store.js';
import { countGuestBagQty, readGuestBag, setGuestBagItemQuantity } from '../services/guest-bag';
import { AUTH_PROMPTS, openAuthModal } from '../services/auth-prompt';

const props = withDefaults(
  defineProps<{
    variant?: 'floating' | 'docked';
    activeMerchantId?: string;
    activeStoreName?: string;
    activeStoreLocation?: string;
    refreshKey?: number;
    preview?: boolean;
  }>(),
  {
    variant: 'floating',
    activeMerchantId: '',
    activeStoreName: '',
    activeStoreLocation: '',
    refreshKey: 0,
    preview: false,
  },
);

function openOrdersProtected() {
  if (props.preview || store.user) {
    go('/orders');
    return;
  }
  openAuthModal({
    reason: AUTH_PROMPTS.navOrders,
    onSuccess: () => {
      go('/orders');
    },
  });
}

const emit = defineEmits<{
  'open-login': [];
  'bag-change': [qtyBySku: Record<string, number>];
}>();

const scope = requestScope();
const items = ref<PickupBagItem[]>([]);
const selectedStoreId = ref('');
const loading = ref(false);
const mutatingSku = ref('');
const error = ref('');
const drawerOpen = ref(false);
const dockWrap = ref<HTMLElement | null>(null);

const isGuestBag = computed(() => !props.preview && !store.user);
const groups = computed(() => groupPickupBagByStore(items.value));

const activeGroup = computed(() => {
  const targetId = resolveActiveBagStoreId(
    groups.value,
    props.activeMerchantId,
    selectedStoreId.value,
  );
  return groups.value.find((g) => g.merchantId === targetId) || null;
});

const totalBagQty = computed(() =>
  items.value.reduce((sum, item) => sum + Math.max(0, Number(item.quantity || 0)), 0),
);

const totalBagCent = computed(() =>
  items.value.reduce(
    (sum, item) =>
      sum + Math.max(0, Number(item.priceCent || 0)) * Math.max(0, Number(item.quantity || 0)),
    0,
  ),
);

const displayStoreTitle = computed(() => {
  if (activeGroup.value) return activeGroup.value.merchantName;
  if (props.activeStoreName) return props.activeStoreName;
  return '全校合作自提门店';
});

const displayStoreLocation = computed(() => {
  const mid = activeGroup.value?.merchantId || props.activeMerchantId;
  if (mid) {
    const found = store.merchants.find((m: { merchantId?: string }) => m.merchantId === mid) as
      { location?: string; storeName?: string } | undefined;
    if (found?.location) return found.location;
    if (found?.storeName) return found.storeName;
  }
  return props.activeStoreLocation || '下单支付后凭 6 位取件码到店核销';
});

function emitBagMap(list: PickupBagItem[]) {
  emit('bag-change', buildBagQtyBySkuMap(list));
}

async function loadBag() {
  const req = scope.begin();
  error.value = '';
  if (props.preview) {
    items.value = DEMO_CART.map((item: PickupBagItem) => ({ ...item }));
    loading.value = false;
    emitBagMap(items.value);
    return;
  }
  if (!store.user) {
    const localItems = readGuestBag();
    items.value = localItems;
    store.cartCount = countGuestBagQty(localItems);
    loading.value = false;
    emitBagMap(localItems);
    return;
  }
  loading.value = true;
  try {
    const res = (await api('/cart', { signal: req.signal })) as PickupBagItem[] | null;
    if (!req.current()) return;
    items.value = Array.isArray(res) ? res : [];
    store.cartCount = items.value.reduce((sum, i) => sum + Math.max(0, Number(i.quantity || 0)), 0);
    emitBagMap(items.value);
  } catch (err: unknown) {
    if (!req.current()) return;
    const e = err as { status?: number; message?: string };
    if (e?.status === 401) {
      const localItems = readGuestBag();
      items.value = localItems;
      emitBagMap(localItems);
    } else {
      error.value = e?.message || '购物袋刷新失败';
    }
  } finally {
    if (req.current()) loading.value = false;
  }
}

async function stepQty(item: PickupBagItem, delta: number) {
  if (props.preview || mutatingSku.value || loading.value) return;
  const nextQty = Number(item.quantity || 0) + delta;
  if (delta > 0 && (!item.sellable || nextQty > Number(item.available || 0))) {
    notify('已达当前可售库存上限');
    return;
  }
  if (!store.user) {
    const updated = setGuestBagItemQuantity(item.skuId, nextQty);
    items.value = updated;
    store.cartCount = countGuestBagQty(updated);
    emitBagMap(updated);
    return;
  }
  const current = scope.capture();
  mutatingSku.value = item.skuId;
  try {
    if (nextQty > 0) {
      await api('/cart', {
        method: 'PUT',
        body: { skuId: item.skuId, quantity: nextQty },
      });
    } else {
      await api('/cart/' + pathId(item.skuId), { method: 'DELETE' });
    }
    if (!current()) return;
    await loadBag();
  } catch (err: unknown) {
    const e = err as { message?: string };
    if (current()) notify(e?.message || '更新数量失败');
  } finally {
    if (current()) mutatingSku.value = '';
  }
}

function proceedToCart() {
  drawerOpen.value = false;
  if (isGuestBag.value) {
    emit('open-login');
    return;
  }
  go('/cart');
}

function scrollTopPage() {
  if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
}

function toggleDrawer() {
  drawerOpen.value = !drawerOpen.value;
}

function onDocClick(event: MouseEvent) {
  if (!drawerOpen.value) return;
  if (dockWrap.value && !dockWrap.value.contains(event.target as Node)) {
    drawerOpen.value = false;
  }
}

function onDocKey(event: KeyboardEvent) {
  if (drawerOpen.value && event.key === 'Escape') {
    drawerOpen.value = false;
  }
}

onMounted(() => {
  loadBag();
  if (typeof document !== 'undefined') {
    document.addEventListener('click', onDocClick);
    document.addEventListener('keydown', onDocKey);
  }
});

onUnmounted(() => {
  if (typeof document !== 'undefined') {
    document.removeEventListener('click', onDocClick);
    document.removeEventListener('keydown', onDocKey);
  }
});

watch(
  [
    () => store.identityVersion,
    () => (store.user as { userId?: string } | null)?.userId || '',
    () => props.refreshKey,
  ],
  () => {
    loadBag();
  },
);
</script>

<template>
  <div
    ref="dockWrap"
    :class="
      props.variant === 'docked'
        ? 'pickup-bag-docked-wrap'
        : ['pickup-bag-dock', { 'is-open': drawerOpen }]
    "
  >
    <aside
      v-if="props.variant === 'docked' || drawerOpen"
      class="pickup-bag-panel"
      :class="props.variant === 'docked' ? 'pickup-bag-docked' : 'pickup-bag-drawer'"
      :role="props.variant === 'docked' ? 'region' : 'dialog'"
      aria-label="校园购物车详情"
    >
      <div class="pickup-bag-head">
        <div class="pickup-bag-title">
          <Icon name="cart" :size="17" class="pickup-bag-icon" />
          <strong>{{ props.variant === 'docked' ? '自提购物车' : '购物车' }}</strong>
          <span class="pickup-bag-count">({{ totalBagQty }}件)</span>
        </div>
        <div class="pickup-bag-head-actions">
          <button v-if="!isGuestBag" type="button" class="pickup-bag-link" @click="proceedToCart">
            去结算页 <Icon name="chevronRight" :size="12" />
          </button>
          <button
            v-if="props.variant !== 'docked'"
            type="button"
            class="pickup-bag-close"
            aria-label="收起购物车"
            @click="drawerOpen = false"
          >
            <Icon name="x" :size="15" />
          </button>
        </div>
      </div>

      <div class="pickup-bag-store-box">
        <div class="pickup-bag-store-line">
          <Icon name="pin" :size="13" />
          <strong>{{ displayStoreTitle }}</strong>
        </div>
        <small>{{ displayStoreLocation }}</small>
      </div>

      <div
        v-if="groups.length > 1"
        class="pickup-bag-store-tabs"
        role="tablist"
        aria-label="按门店查看购物袋"
      >
        <button
          v-for="g in groups"
          :key="g.merchantId"
          type="button"
          role="tab"
          :aria-selected="activeGroup?.merchantId === g.merchantId"
          class="pickup-bag-store-pill"
          :class="{ active: activeGroup?.merchantId === g.merchantId }"
          @click="selectedStoreId = g.merchantId"
        >
          <span>{{ g.merchantName }}</span>
          <em>{{ g.totalQty }}</em>
        </button>
      </div>

      <div v-if="loading && !items.length" class="pickup-bag-empty">
        <p>正在同步实时购物车…</p>
      </div>

      <div v-else-if="error" class="pickup-bag-empty">
        <p>{{ error }}</p>
        <button type="button" class="outline-button small" @click="loadBag">重试</button>
      </div>

      <div v-else-if="!activeGroup || !activeGroup.items.length" class="pickup-bag-empty">
        <Icon name="cart" :size="26" class="pickup-bag-empty-icon" />
        <p>购物车还是空的，点商品卡片「+」即可直接加入</p>
        <button
          v-if="isGuestBag"
          type="button"
          class="pickup-bag-login-btn"
          @click="
            drawerOpen = false;
            emit('open-login');
          "
        >
          登录同步历史购物车
        </button>
      </div>

      <template v-else>
        <div v-if="isGuestBag" class="pickup-bag-guest-banner">
          本地暂存中 · 登录结算时自动同步并实时复验价格与库存
        </div>
        <div class="pickup-bag-items">
          <div
            v-for="item in activeGroup.items"
            :key="item.skuId"
            class="pickup-bag-line"
            :class="{
              'is-invalid': !item.sellable || Number(item.available) < Number(item.quantity),
            }"
          >
            <div class="pickup-bag-thumb">
              <ProductImage
                :src="item.imageUrl"
                :alt="item.title"
                :title="item.title"
                :category-code="item.categoryCode || ''"
                :editorial="props.variant === 'docked'"
              />
            </div>
            <div class="pickup-bag-copy">
              <strong>{{ item.title }}</strong>
              <small>{{ item.specKey || '标准装' }}</small>
              <span
                v-if="!item.sellable || Number(item.available) < Number(item.quantity)"
                class="pickup-bag-warn"
              >
                {{ !item.sellable ? '已失效/下架' : '库存仅剩 ' + item.available + ' 件' }}
              </span>
              <div class="pickup-bag-price-row">
                <b class="pickup-bag-price">{{ money(item.priceCent) }}</b>
                <div class="pickup-bag-stepper">
                  <button
                    type="button"
                    :aria-label="'减少 ' + item.title"
                    :disabled="preview || mutatingSku === item.skuId"
                    @click="stepQty(item, -1)"
                  >
                    −
                  </button>
                  <span>{{ item.quantity }}</span>
                  <button
                    type="button"
                    :aria-label="'增加 ' + item.title"
                    :disabled="
                      preview ||
                      mutatingSku === item.skuId ||
                      !item.sellable ||
                      Number(item.quantity) >= Number(item.available)
                    "
                    @click="stepQty(item, 1)"
                  >
                    +
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div class="pickup-bag-summary">
          <div class="pickup-bag-row">
            <span>门店商品小计</span>
            <span>¥{{ (activeGroup.totalCent / 100).toFixed(2) }}</span>
          </div>
          <div class="pickup-bag-row">
            <span>校内自提服务费</span>
            <span class="pickup-bag-free">免服务费</span>
          </div>
          <div class="pickup-bag-total">
            <span>合计</span>
            <b>¥{{ (activeGroup.totalCent / 100).toFixed(2) }}</b>
          </div>
          <button
            type="button"
            class="pickup-bag-cta"
            :disabled="preview || activeGroup.hasInvalid"
            @click="proceedToCart"
          >
            {{
              activeGroup.hasInvalid
                ? '请先调整缺货商品'
                : isGuestBag
                  ? '登录并同步结算 ¥' + (activeGroup.totalCent / 100).toFixed(2)
                  : '去自提结算 ¥' + (activeGroup.totalCent / 100).toFixed(2)
            }}
          </button>
          <p class="pickup-bag-footnote">
            {{
              isGuestBag
                ? '登录后自动合并到账户购物车，并由服务端复验最新库存与价格'
                : groups.length > 1
                  ? '已按门店拆单结算，支付后凭自提码到店核销'
                  : '提交订单时将由服务端实时复核价格与库存'
            }}
          </p>
        </div>
      </template>
    </aside>

    <!-- 桌面端：淘宝 2025 最右侧极细悬浮竖条（绝不遮挡 5 列商品流） -->
    <div v-if="props.variant !== 'docked'" class="tb25-edge-rail" aria-label="右侧快捷工具条">
      <button type="button" class="tb25-edge-btn" @click="go('/ai')">
        <Icon name="sparkles" :size="18" />
        <span>AI导购</span>
      </button>
      <button
        type="button"
        class="tb25-edge-btn is-cart"
        :class="{ active: drawerOpen }"
        :aria-expanded="drawerOpen"
        aria-label="查看自提袋"
        @click="toggleDrawer"
      >
        <span class="tb25-edge-icon-wrap">
          <Icon name="cart" :size="18" />
          <em v-if="totalBagQty > 0" class="tb25-edge-badge">{{ totalBagQty }}</em>
        </span>
        <span>自提袋</span>
      </button>
      <button type="button" class="tb25-edge-btn" @click="openOrdersProtected">
        <Icon name="order" :size="18" />
        <span>订单</span>
      </button>
      <button type="button" class="tb25-edge-btn" @click="scrollTopPage">
        <Icon name="chevronUp" :size="18" />
        <span>顶部</span>
      </button>
    </div>

    <!-- 移动端：底部轻悬浮胶囊 -->
    <button
      v-if="props.variant !== 'docked'"
      type="button"
      class="pickup-bag-capsule is-mobile-only"
      :class="{ 'has-items': totalBagQty > 0 }"
      :aria-expanded="drawerOpen"
      aria-label="展开移动端自提袋"
      @click="toggleDrawer"
    >
      <span class="pickup-bag-capsule-icon">
        <Icon name="cart" :size="18" />
        <em v-if="totalBagQty > 0" class="pickup-bag-capsule-badge">{{ totalBagQty }}</em>
      </span>
      <span class="pickup-bag-capsule-meta">
        <strong v-if="totalBagQty > 0">¥{{ (totalBagCent / 100).toFixed(2) }}</strong>
        <strong v-else>购物车</strong>
        <small>{{
          totalBagQty > 0 ? (isGuestBag ? '本地暂存 · 去结算' : '免自提费 · 展开') : '点 + 极速加购'
        }}</small>
      </span>
      <Icon
        :name="drawerOpen ? 'chevronDown' : 'chevronUp'"
        :size="14"
        class="pickup-bag-capsule-arrow"
      />
    </button>
  </div>
</template>
