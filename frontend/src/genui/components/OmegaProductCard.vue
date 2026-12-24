<script setup lang="ts">
import { computed, inject } from 'vue';
import {
  computeAuthoritativeUnitPrice,
  type OmegaMessageStore,
} from '../store/omegaMessageStore';
import {
  OMEGA_HIGHLIGHT_KEY,
  resolvePlaceholderMeta,
  splitPriceParts,
  useSmoothNumber,
} from './omegaUiHelpers';

const props = withDefaults(
  defineProps<{
    slotId: string;
    store: OmegaMessageStore;
    compact?: boolean;
    showActions?: boolean;
    disabled?: boolean;
  }>(),
  {
    compact: false,
    showActions: true,
    disabled: false,
  },
);

const highlight = inject(OMEGA_HIGHLIGHT_KEY, null);

const slot = computed(() => props.store.state.value.slots[props.slotId] || null);
const item = computed(() => props.store.getItemForSlot(props.slotId));
const sel = computed(() => props.store.selection.value);

const priceParts = computed(() => splitPriceParts(item.value ? item.value.priceCent : 0));
const subtotalCent = computed(() =>
  item.value && slot.value ? item.value.priceCent * slot.value.quantity : 0,
);
const { display: smoothSubtotalCent, pulsing: subtotalPulsing } = useSmoothNumber(
  () => subtotalCent.value,
  240,
);
const subtotalText = computed(() => splitPriceParts(smoothSubtotalCent.value).formatted);
const unitPrice = computed(() => computeAuthoritativeUnitPrice(item.value));

const stockLabel = computed(() => {
  if (!item.value) return '';
  if (!item.value.tradable || item.value.available <= 0) return '暂时缺货';
  return item.value.available >= 10 ? '现货充足' : `仅剩 ${item.value.available} 件`;
});

const placeholderMeta = computed(() => resolvePlaceholderMeta(item.value));
const placeholderStyle = computed(() => ({
  '--ph-from': placeholderMeta.value.bgFrom,
  '--ph-to': placeholderMeta.value.bgTo,
  '--ph-fg': placeholderMeta.value.fg,
  '--ph-glow': placeholderMeta.value.glow,
}));

const isLocked = computed(() => Boolean(slot.value?.locked));
const isSelected = computed(() => Boolean(slot.value?.selected));
const isSelectable = computed(() => Boolean(slot.value?.selectable));
const isSingleChoice = computed(() => slot.value?.selectionMode === 'SINGLE');
const isHero = computed(() => slot.value?.role === 'PRIMARY' && !props.compact);
const isConfirmed = computed(
  () => props.store.state.value.authority.proposalStatus === 'CONFIRMED',
);
const controlsDisabled = computed(
  () => props.disabled || isConfirmed.value || !item.value?.tradable || !isSelectable.value,
);

const isBudgetHighlighted = computed(() => {
  if (!highlight) return false;
  return (
    highlight.hoveredSlotId.value === props.slotId ||
    highlight.pinnedSlotId.value === props.slotId
  );
});

const roleLabel = computed(() => {
  const role = slot.value?.role;
  if (role === 'PRIMARY') return '主推';
  if (role === 'ALTERNATIVE') return '备选';
  if (role === 'OPTIONAL_ADDON') return '加购';
  if (role === 'COMPARE_ONLY') return '对比';
  if (role === 'REFERENCE_ONLY') return '参考';
  return '';
});

const slotBlockedInfo = computed(() => {
  if (!slot.value) return null;
  return sel.value.blockedSlots.find((b) => b.slotId === slot.value?.slotId) || null;
});

function onToggleSelect() {
  if (controlsDisabled.value) return;
  props.store.dispatchAction('toggle_select', { slotId: props.slotId });
}

function onChangeQty(delta: number) {
  if (controlsDisabled.value || !slot.value) return;
  props.store.dispatchAction('set_qty', {
    slotId: props.slotId,
    quantity: slot.value.quantity + delta,
  });
}

function onToggleLock() {
  if (controlsDisabled.value) return;
  props.store.dispatchAction('toggle_lock', { slotId: props.slotId });
}

function onReplace() {
  if (controlsDisabled.value || isLocked.value) return;
  props.store.dispatchAction('replace_slot', { slotId: props.slotId });
}

function onOpenDetail() {
  if (!item.value) return;
  props.store.dispatchAction('open_detail', { skuId: item.value.skuId });
}

function onCardPointerEnter() {
  highlight?.setHovered(props.slotId);
}

function onCardPointerLeave() {
  if (highlight?.hoveredSlotId.value === props.slotId) {
    highlight.setHovered(null);
  }
}
</script>

<template>
  <article
    v-if="slot && item"
    class="omega-product-card"
    :class="{
      'is-compact': compact,
      'is-unchecked': !isSelected,
      'is-locked': isLocked,
      'is-oos': !item.tradable,
      'is-primary': slot.role === 'PRIMARY',
      'is-alternative': slot.role === 'ALTERNATIVE',
      'is-optional-addon': slot.role === 'OPTIONAL_ADDON',
      'is-display-only': !isSelectable,
      'is-needs-requote': slotBlockedInfo?.code === 'NOT_IN_PROPOSAL',
      'is-stock-conflict': slotBlockedInfo?.code === 'STOCK_CONFLICT',
      'is-budget-highlighted': isBudgetHighlighted,
    }"
    :data-slot-id="slot.slotId"
    :data-sku-id="item.skuId"
    :data-role="slot.role"
    :data-selection-mode="slot.selectionMode"
    :data-selected="String(isSelected)"
    :data-in-proposal="String(slot.inProposal)"
    :data-qty="slot.quantity"
    @pointerenter="onCardPointerEnter"
    @pointerleave="onCardPointerLeave"
  >
    <div class="omega-product-media" @click="onOpenDetail">
      <img
        v-if="item.imageUrl"
        :src="item.imageUrl"
        :alt="item.title"
        class="omega-product-img"
        loading="lazy"
      />
      <div
        v-else
        class="omega-product-placeholder"
        :style="placeholderStyle"
        aria-hidden="true"
      >
        <!-- 品类几何线性 SVG 占位，告别干瘪双字方块 -->
        <svg
          v-if="placeholderMeta.kind === 'drink'"
          class="omega-placeholder-svg"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.65"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M9 3h6" />
          <path d="M10 3v3l-2.2 3.2A2 2 0 0 0 7.4 10.4V19a2 2 0 0 0 2 2h5.2a2 2 0 0 0 2-2v-8.6a2 2 0 0 0-.4-1.2L14 6V3" />
          <path d="M7.5 13h9" opacity="0.55" />
        </svg>
        <svg
          v-else-if="placeholderMeta.kind === 'dairy'"
          class="omega-placeholder-svg"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.65"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M8 3h8l1 4v12a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2V7l1-4Z" />
          <path d="M7 7h10" />
          <path d="M12 11a3 3 0 0 0-3 3c0 1.66 1.34 3 3 3s3-1.34 3-3-1.34-3-3-3Z" opacity="0.6" />
        </svg>
        <svg
          v-else-if="placeholderMeta.kind === 'snack'"
          class="omega-placeholder-svg"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.65"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M12 3a9 9 0 1 0 9 9 4.5 4.5 0 0 1-4.5-4.5A4.5 4.5 0 0 1 12 3Z" />
          <circle cx="9.5" cy="11" r="0.8" fill="currentColor" />
          <circle cx="13.5" cy="15.5" r="0.8" fill="currentColor" />
          <circle cx="9.5" cy="16" r="0.7" fill="currentColor" />
        </svg>
        <svg
          v-else-if="placeholderMeta.kind === 'fresh'"
          class="omega-placeholder-svg"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.65"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M11 20A7 7 0 0 1 9.8 6.1C15.5 5 17 4.48 19 2c1 2 2 4.18 2 8 0 5.5-4.78 10-10 10Z" />
          <path d="M2 21c0-3 1.85-5.36 5.08-6C9.5 14.52 12 13 13 12" />
        </svg>
        <svg
          v-else-if="placeholderMeta.kind === 'stationery'"
          class="omega-placeholder-svg"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.65"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20" />
          <path d="M9 7h6" opacity="0.6" />
          <path d="M9 11h4" opacity="0.6" />
        </svg>
        <svg
          v-else-if="placeholderMeta.kind === 'digital'"
          class="omega-placeholder-svg"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.65"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M3 14h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a9 9 0 0 1 18 0v7a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3" />
        </svg>
        <svg
          v-else
          class="omega-placeholder-svg"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.65"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" />
          <path d="m3.3 7 8.7 5 8.7-5" />
          <path d="M12 22V12" />
        </svg>
      </div>
      <span
        v-if="slot.badge || roleLabel"
        class="omega-product-badge"
        :class="`role-${slot.role.toLowerCase()}`"
      >
        {{ slot.badge || roleLabel }}
      </span>
    </div>

    <div class="omega-product-body">
      <div class="omega-product-head">
        <label
          v-if="isSelectable"
          class="omega-select-wrap"
          :class="{ 'is-disabled': controlsDisabled }"
        >
          <input
            :type="isSingleChoice ? 'radio' : 'checkbox'"
            :name="
              isSingleChoice
                ? `omega-grp-${store.messageId}-${slot.selectionGroup || 'default'}`
                : undefined
            "
            class="omega-native-input"
            :checked="isSelected"
            :disabled="controlsDisabled"
            :aria-label="`选择 ${item.title}`"
            @change="onToggleSelect"
          />
          <span
            class="omega-choice-control"
            :class="[
              isSingleChoice ? 'is-radio' : 'is-checkbox',
              { 'is-checked': isSelected },
            ]"
            aria-hidden="true"
          >
            <span v-if="isSingleChoice && isSelected" class="omega-choice-dot"></span>
            <svg
              v-else-if="!isSingleChoice && isSelected"
              class="omega-choice-check"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              stroke-width="2.2"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path d="M3.5 8.4 6.5 11.4 12.5 4.8" />
            </svg>
          </span>
          <span class="omega-product-title" @click.prevent="onOpenDetail">{{ item.title }}</span>
        </label>
        <div v-else class="omega-select-wrap">
          <span class="omega-product-title" @click="onOpenDetail">{{ item.title }}</span>
        </div>

        <span
          v-if="!slot.inProposal && isSelectable"
          class="omega-proposal-tag is-requote"
          title="不在当前核价提案内，勾选后需重新核价"
        >
          <svg
            class="omega-ico-sm"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.85"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
            <path d="M12 9v4" />
            <path d="M12 17h.01" />
          </svg>
          需重新核价
        </span>
        <span v-else-if="!isSelectable" class="omega-proposal-tag is-readonly">
          {{ slot.role === 'COMPARE_ONLY' ? '仅对比展示' : '参考展示' }}
        </span>
      </div>

      <div class="omega-product-meta">
        <span v-if="item.specKey" class="omega-meta-chip">{{ item.specKey }}</span>
        <span v-if="unitPrice" class="omega-meta-unit">约 {{ unitPrice.formatted }}</span>
        <span class="omega-meta-store">{{ item.storeName }}</span>
        <span
          class="omega-meta-stock"
          :class="{ 'is-low': item.available > 0 && item.available < 10 }"
        >
          {{ stockLabel }}
        </span>
      </div>

      <p v-if="slot.reason" class="omega-product-reason">{{ slot.reason }}</p>

      <p
        v-if="slotBlockedInfo"
        class="omega-slot-alert"
        :class="{ 'is-requote': slotBlockedInfo.code === 'NOT_IN_PROPOSAL' }"
        role="status"
      >
        <svg
          class="omega-ico"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="9" />
          <path d="M12 8v4" />
          <path d="M12 16h.01" />
        </svg>
        <span>{{ slotBlockedInfo.message }}</span>
      </p>

      <div class="omega-product-footer">
        <div class="omega-price-block">
          <strong class="omega-price-rich" :class="isHero ? 'is-hero' : 'is-compact'">
            <span class="omega-yen">¥</span>
            <span class="omega-price-int">{{ priceParts.intPart }}</span>
            <span class="omega-price-dec">.{{ priceParts.decPart }}</span>
          </strong>
          <span
            v-if="slot.quantity > 1"
            class="omega-subtotal"
            :class="{ 'omega-is-pulsing': subtotalPulsing }"
          >
            小计 {{ subtotalText }}
          </span>
        </div>

        <div v-if="showActions && isSelectable" class="omega-card-controls">
          <div class="omega-qty-stepper" role="group" :aria-label="`${item.title} 数量调整`">
            <button
              type="button"
              class="omega-step-btn"
              aria-label="减少数量"
              :disabled="controlsDisabled || slot.quantity <= 1"
              @click="onChangeQty(-1)"
            >
              <svg
                class="omega-ico-sm"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                aria-hidden="true"
              >
                <path d="M5 12h14" />
              </svg>
            </button>
            <span class="omega-qty-num">{{ slot.quantity }}</span>
            <button
              type="button"
              class="omega-step-btn"
              aria-label="增加数量"
              :disabled="controlsDisabled || slot.quantity >= item.available"
              @click="onChangeQty(1)"
            >
              <svg
                class="omega-ico-sm"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                aria-hidden="true"
              >
                <path d="M12 5v14M5 12h14" />
              </svg>
            </button>
          </div>

          <button
            type="button"
            class="omega-chip-action is-ghost"
            :class="{ 'is-active': isLocked }"
            :disabled="controlsDisabled"
            :aria-pressed="isLocked"
            :title="isLocked ? '取消锁定' : '锁定当前商品'"
            @click="onToggleLock"
          >
            <svg
              class="omega-ico-sm"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.75"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <rect width="18" height="11" x="3" y="11" rx="2" ry="2" />
              <path v-if="isLocked" d="M7 11V7a5 5 0 0 1 10 0v4" />
              <path v-else d="M7 11V7a5 5 0 0 1 9.9-1" />
            </svg>
            <span>{{ isLocked ? '已锁定' : '锁定' }}</span>
          </button>

          <button
            type="button"
            class="omega-chip-action is-ghost"
            :disabled="controlsDisabled || isLocked"
            @click="onReplace"
          >
            <svg
              class="omega-ico-sm"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.75"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M3 12a9 9 0 0 1 15-6.7L21 8" />
              <path d="M21 3v5h-5" />
              <path d="M21 12a9 9 0 0 1-15 6.7L3 16" />
              <path d="M8 16H3v5" />
            </svg>
            <span>换一款</span>
          </button>
        </div>
      </div>
    </div>
  </article>
</template>
