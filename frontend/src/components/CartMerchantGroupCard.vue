<script lang="ts">
export interface CartLineItem {
  merchantId: string;
  merchantName?: string;
  skuId: string;
  title: string;
  specKey: string;
  imageUrl?: string;
  priceCent: number;
  quoteVersion?: number;
  quantity: number;
  available: number;
  sellable: boolean;
}

export interface CartMerchantGroup {
  id: string;
  rows: CartLineItem[];
  total: number;
}

export function calcCartLineSubtotalCent(
  item: Pick<CartLineItem, 'priceCent' | 'quantity'> | null | undefined,
): number {
  return Math.max(0, Number(item?.priceCent || 0) * Number(item?.quantity || 0));
}

export function buildCartMerchantGroups(
  items: CartLineItem[],
  activeMerchantId: string,
  checkedSkus: string[],
): CartMerchantGroup[] {
  const checkedSet = new Set(checkedSkus);
  const grouped = new Map<string, CartLineItem[]>();
  for (const item of items) {
    if (!item) continue;
    const list = grouped.get(item.merchantId);
    if (list) list.push(item);
    else grouped.set(item.merchantId, [item]);
  }
  return Array.from(grouped.entries()).map(([id, rows]) => ({
    id,
    rows,
    total: rows
      .filter((i) => id !== activeMerchantId || checkedSet.has(i.skuId))
      .reduce((sum, i) => sum + calcCartLineSubtotalCent(i), 0),
  }));
}

export function reconcileCartSelection(
  items: CartLineItem[],
  prevMerchantId: string,
  prevCheckedSkus: string[],
  knownSkuIds?: readonly string[],
): { merchantId: string; checkedSkus: string[] } {
  const merchantId = items.some((i) => i.merchantId === prevMerchantId)
    ? prevMerchantId
    : items[0]?.merchantId || '';
  if (!merchantId) {
    return { merchantId: '', checkedSkus: [] };
  }
  const validIds = new Set(items.map((i) => i.skuId));
  const kept = [...new Set(prevCheckedSkus.filter((id) => validIds.has(id)))];
  const activeStoreSkus = items.filter((i) => i.merchantId === merchantId).map((i) => i.skuId);
  const sameMerchant = Boolean(prevMerchantId && prevMerchantId === merchantId);
  const hasKnownHistory = Array.isArray(knownSkuIds) && knownSkuIds.length > 0;

  if (sameMerchant) {
    if (hasKnownHistory) {
      const knownSet = new Set(knownSkuIds);
      const newlyAddedActiveSkus = activeStoreSkus.filter((id) => !knownSet.has(id));
      return {
        merchantId,
        checkedSkus: [...new Set([...kept, ...newlyAddedActiveSkus])],
      };
    }
    if (kept.some((id) => activeStoreSkus.includes(id))) {
      return { merchantId, checkedSkus: kept };
    }
    if (prevCheckedSkus.length === 0) {
      return { merchantId, checkedSkus: [...activeStoreSkus] };
    }
    return { merchantId, checkedSkus: [...activeStoreSkus] };
  }

  const checkedSkus = kept.some((id) => activeStoreSkus.includes(id)) ? kept : [...activeStoreSkus];
  return { merchantId, checkedSkus };
}

export function selectStoreSkus(
  items: CartLineItem[],
  nextMerchantId: string,
  currentCheckedSkus: string[],
): { merchantId: string; checkedSkus: string[] } {
  const storeSkus = items.filter((i) => i.merchantId === nextMerchantId).map((i) => i.skuId);
  const checkedSkus = storeSkus.some((skuId) => currentCheckedSkus.includes(skuId))
    ? [...currentCheckedSkus]
    : [...new Set([...currentCheckedSkus, ...storeSkus])];
  return { merchantId: nextMerchantId, checkedSkus };
}

export function toggleCartSkuSelection(
  item: Pick<CartLineItem, 'merchantId' | 'skuId'>,
  currentMerchantId: string,
  currentCheckedSkus: string[],
): { merchantId: string; checkedSkus: string[] } {
  if (item.merchantId !== currentMerchantId) {
    return { merchantId: item.merchantId, checkedSkus: [item.skuId] };
  }
  const checkedSkus = currentCheckedSkus.includes(item.skuId)
    ? currentCheckedSkus.filter((id) => id !== item.skuId)
    : [...currentCheckedSkus, item.skuId];
  return { merchantId: currentMerchantId, checkedSkus };
}

export function canMutateCartQuantity(
  item: CartLineItem,
  delta: number,
  flags: { busy?: boolean; loading?: boolean; preview?: boolean } = {},
): { allowed: boolean; nextQuantity: number } {
  const nextQuantity = Number(item.quantity) + delta;
  if (flags.preview || flags.busy || flags.loading) {
    return { allowed: false, nextQuantity };
  }
  if (
    nextQuantity > 99 ||
    nextQuantity < 0 ||
    (delta > 0 && (!item.sellable || nextQuantity > Number(item.available)))
  ) {
    return { allowed: false, nextQuantity };
  }
  return { allowed: true, nextQuantity };
}

export function isCartCheckoutLocked(params: {
  preview?: boolean;
  busy?: boolean;
  loading?: boolean;
  selectedCount: number;
}): boolean {
  return Boolean(params.preview || params.busy || params.loading || params.selectedCount <= 0);
}

export function resolveOrderIdempotencyState(
  prevKey: string,
  prevFingerprint: string,
  payload: unknown,
  generateKey: () => string,
): { key: string; fingerprint: string } {
  const fingerprint = JSON.stringify(payload);
  if (prevKey && prevFingerprint === fingerprint) {
    return { key: prevKey, fingerprint: prevFingerprint };
  }
  return { key: generateKey(), fingerprint };
}
</script>

<script setup lang="ts">
import { computed } from 'vue';
import ProductImage from './ProductImage.vue';

function formatFixedMoney(cent: number): string {
  return '¥' + (Number(cent || 0) / 100).toFixed(2);
}

const props = withDefaults(
  defineProps<{
    group: CartMerchantGroup;
    merchantTitle: string;
    activeMerchantId: string;
    checkedSkus: string[];
    busy?: boolean;
    loading?: boolean;
    preview?: boolean;
  }>(),
  {
    busy: false,
    loading: false,
    preview: false,
  },
);

defineEmits<{
  'select-store': [merchantId: string];
  'toggle-sku': [item: CartLineItem];
  'change-quantity': [payload: { item: CartLineItem; delta: number }];
  'remove-item': [item: CartLineItem];
}>();

const isStoreSelected = computed(() => props.activeMerchantId === props.group.id);

function isItemChecked(skuId: string): boolean {
  return isStoreSelected.value && props.checkedSkus.includes(skuId);
}

function canIncrease(item: CartLineItem): boolean {
  return canMutateCartQuantity(item, 1, {
    busy: props.busy,
    loading: props.loading,
    preview: props.preview,
  }).allowed;
}
</script>

<template>
  <section class="cart-store" :class="{ selected: isStoreSelected }">
    <button
      type="button"
      class="cart-store-head"
      :disabled="busy || loading"
      :aria-pressed="isStoreSelected"
      @click="$emit('select-store', group.id)"
    >
      <span class="radio-circle" :class="{ active: isStoreSelected }">
        <Icon name="check" :size="12" />
      </span>
      <Icon name="store" :size="15" class="cart-store-icon" />
      <strong>{{ merchantTitle }}</strong>
      <span class="cart-store-tag">到店自提免运费</span>
      <span class="cart-store-total">{{ formatFixedMoney(group.total) }}</span>
    </button>

    <div v-for="i in group.rows" :key="i.skuId" class="cart-line">
      <div class="cart-col-goods">
        <button
          type="button"
          class="sku-check-btn"
          :class="{ checked: isItemChecked(i.skuId) }"
          :aria-label="'勾选' + i.title"
          :aria-pressed="isItemChecked(i.skuId)"
          :disabled="busy || loading"
          @click="$emit('toggle-sku', i)"
        >
          <Icon name="check" :size="12" />
        </button>
        <ProductImage :src="i.imageUrl" :alt="i.title" />
        <div class="cart-goods-copy">
          <strong>{{ i.title }}</strong>
          <span v-if="!i.sellable || i.available < i.quantity" class="red-text cart-stock-warn">
            库存不足或已下架
          </span>
        </div>
      </div>

      <div class="cart-col-spec">
        <span class="cart-spec-pill">{{ i.specKey }}</span>
      </div>

      <div class="cart-col-price">
        <b class="cart-unit-price">{{ formatFixedMoney(i.priceCent) }}</b>
      </div>

      <div class="cart-col-qty">
        <div class="mini-qty">
          <button
            type="button"
            :disabled="busy || loading || preview"
            :aria-label="'减少' + i.title"
            @click="$emit('change-quantity', { item: i, delta: -1 })"
          >
            <Icon name="minus" :size="14" />
          </button>
          <span>{{ i.quantity }}</span>
          <button
            type="button"
            :disabled="!canIncrease(i)"
            :aria-label="'增加' + i.title"
            @click="$emit('change-quantity', { item: i, delta: 1 })"
          >
            <Icon name="plus" :size="14" />
          </button>
        </div>
      </div>

      <div class="cart-col-sub">
        <b class="cart-line-subtotal">{{ formatFixedMoney(calcCartLineSubtotalCent(i)) }}</b>
      </div>

      <div class="cart-col-act">
        <button
          type="button"
          class="cart-remove"
          :disabled="busy || loading || preview"
          :aria-label="'移除' + i.title"
          @click="$emit('remove-item', i)"
        >
          删除
        </button>
      </div>
    </div>
  </section>
</template>
