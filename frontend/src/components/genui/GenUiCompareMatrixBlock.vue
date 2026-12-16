<script lang="ts">
import {
  CANONICAL_COMPARE_ATTRIBUTE_KEYS,
  DIMENSION_ALIAS_TO_CANONICAL_KEY,
  formatAttributeValueForCompare,
} from '../../services/product-attributes';

export interface CompareDimensionRow {
  key: string;
  label: string;
  kind: 'price' | 'spec' | 'stock' | 'store' | 'reason' | 'custom';
}

export function resolveCompareDimensionValue(
  item: any,
  dimKey: string,
  dimLabel: string,
  dimensionValues?: Record<string, Record<string, unknown>> | null,
): string {
  const canonicalKey =
    DIMENSION_ALIAS_TO_CANONICAL_KEY[String(dimKey || '').trim()] ||
    DIMENSION_ALIAS_TO_CANONICAL_KEY[String(dimLabel || '').trim()] ||
    DIMENSION_ALIAS_TO_CANONICAL_KEY[
      String(dimKey || '')
        .trim()
        .toLowerCase()
    ] ||
    DIMENSION_ALIAS_TO_CANONICAL_KEY[
      String(dimLabel || '')
        .trim()
        .toLowerCase()
    ] ||
    '';

  const fromMap =
    dimensionValues && typeof dimensionValues === 'object'
      ? (dimensionValues[dimKey]?.[item?.skuId] ??
        dimensionValues[dimLabel]?.[item?.skuId] ??
        (canonicalKey ? dimensionValues[canonicalKey]?.[item?.skuId] : undefined))
      : undefined;
  const direct =
    fromMap ??
    item?.dimensions?.[dimKey] ??
    item?.dimensions?.[dimLabel] ??
    item?.attributes?.[dimKey] ??
    item?.attributes?.[dimLabel] ??
    (canonicalKey ? item?.attributes?.[canonicalKey] : undefined) ??
    (canonicalKey ? item?.specAttributes?.[canonicalKey] : undefined) ??
    item?.specs?.[dimKey] ??
    item?.specs?.[dimLabel] ??
    (canonicalKey ? item?.specs?.[canonicalKey] : undefined) ??
    item?.[dimKey];
  if (direct === null || direct === undefined || String(direct).trim() === '') return '—';
  const formatted = formatAttributeValueForCompare(canonicalKey || dimKey || dimLabel, direct);
  return formatted || String(direct).trim();
}

function classifyCompareDimension(
  rawDim: any,
  idx: number,
  items: any[] = [],
  dimensionValues?: Record<string, Record<string, unknown>> | null,
): CompareDimensionRow | null {
  const rawLabel =
    typeof rawDim === 'string'
      ? rawDim.trim()
      : String(rawDim?.label || rawDim?.name || rawDim?.key || '').trim();
  const rawKey =
    typeof rawDim === 'string'
      ? rawLabel
      : String(rawDim?.key || rawDim?.label || `dim-${idx}`).trim();
  if (!rawLabel) return null;
  const lower = rawLabel.toLowerCase();
  if (/单价|价格|price|售价/.test(lower)) {
    return { key: `price-${idx}`, label: rawLabel, kind: 'price' };
  }
  if (/容量|净含量/.test(lower)) {
    const hasAttrMeasure = items.some(
      (item) => resolveCompareDimensionValue(item, rawKey, rawLabel, dimensionValues) !== '—',
    );
    if (hasAttrMeasure) {
      return {
        key: DIMENSION_ALIAS_TO_CANONICAL_KEY[rawLabel] || rawKey,
        label: rawLabel,
        kind: 'custom',
      };
    }
    return { key: `spec-${idx}`, label: rawLabel, kind: 'spec' };
  }
  if (/规格|spec/.test(lower)) {
    return { key: `spec-${idx}`, label: rawLabel, kind: 'spec' };
  }
  if (/库存|余量|现货|stock|available/.test(lower)) {
    return { key: `stock-${idx}`, label: rawLabel, kind: 'stock' };
  }
  if (/门店|自提|店铺|store|merchant/.test(lower)) {
    return { key: `store-${idx}`, label: rawLabel, kind: 'store' };
  }
  if (/亮点|理由|适配|特点|卖点|reason/.test(lower)) {
    return { key: `reason-${idx}`, label: rawLabel, kind: 'reason' };
  }
  return { key: rawKey, label: rawLabel, kind: 'custom' };
}

export function buildCompareDimensionRows(
  items: any[],
  rawDims?: unknown,
  dimensionValues?: Record<string, Record<string, unknown>> | null,
): CompareDimensionRow[] {
  const list = Array.isArray(items) ? items : [];
  const hasAnyReason = list.some((i) => Boolean(String(i?.reason || '').trim()));
  const coreLabels: Record<'price' | 'spec' | 'stock' | 'store', string> = {
    price: '单价',
    spec: '规格',
    stock: '实时库存',
    store: '自提门店',
  };
  const seenCoreKinds = new Set<string>();
  const extraRows: CompareDimensionRow[] = [];
  const seenCustomLabels = new Set<string>();
  let reasonRow: CompareDimensionRow | null = null;

  if (Array.isArray(rawDims) && rawDims.length > 0) {
    for (let idx = 0; idx < rawDims.length; idx += 1) {
      const row = classifyCompareDimension(rawDims[idx], idx, list, dimensionValues);
      if (!row) continue;
      if (
        row.kind === 'price' ||
        row.kind === 'spec' ||
        row.kind === 'stock' ||
        row.kind === 'store'
      ) {
        if (!seenCoreKinds.has(row.kind)) {
          seenCoreKinds.add(row.kind);
          coreLabels[row.kind] = row.label;
        }
        continue;
      }
      if (row.kind === 'reason') {
        if (!reasonRow) reasonRow = row;
        continue;
      }
      const normLabel = row.label.toLowerCase();
      if (seenCustomLabels.has(normLabel)) continue;
      const allHaveValue =
        list.length > 0 &&
        list.every(
          (item) => resolveCompareDimensionValue(item, row.key, row.label, dimensionValues) !== '—',
        );
      if (!allHaveValue) continue;
      seenCustomLabels.add(normLabel);
      extraRows.push(row);
    }
  } else if (list.length > 0) {
    for (const attr of CANONICAL_COMPARE_ATTRIBUTE_KEYS) {
      const anyHasValue = list.some(
        (item) => resolveCompareDimensionValue(item, attr.key, attr.label, dimensionValues) !== '—',
      );
      if (!anyHasValue) continue;
      extraRows.push({ key: attr.key, label: attr.label, kind: 'custom' });
    }
  }

  const coreRows: CompareDimensionRow[] = [
    { key: 'price', label: coreLabels.price, kind: 'price' },
    { key: 'spec', label: coreLabels.spec, kind: 'spec' },
    { key: 'stock', label: coreLabels.stock, kind: 'stock' },
    { key: 'store', label: coreLabels.store, kind: 'store' },
  ];
  const usedLabels = new Set(coreRows.map((r) => r.label.toLowerCase()));
  const result: CompareDimensionRow[] = [...coreRows];
  for (const row of extraRows) {
    const norm = row.label.toLowerCase();
    if (usedLabels.has(norm)) continue;
    usedLabels.add(norm);
    result.push(row);
  }
  if (reasonRow && !usedLabels.has(reasonRow.label.toLowerCase())) {
    result.push(reasonRow);
  } else if (hasAnyReason && !usedLabels.has('适配亮点')) {
    result.push({ key: 'reason', label: '适配亮点', kind: 'reason' });
  }
  return result;
}
</script>

<script setup lang="ts">
import { computed, ref } from 'vue';
import {
  extractProposalBlockItemMetaBySku,
  filterCompareRowsDiffOnly,
  mergeProposalItemsMeta,
  type CompareRowWithDiff,
} from '../../services/guide-helpers';
import { shopName } from '../../services/store.js';
import type { GenUiBlock } from './types';

const props = withDefaults(
  defineProps<{
    block: GenUiBlock;
    thinking?: boolean;
    activeOwner?: boolean;
    selectedIds?: string[];
    proposalStatus?: string;
    preview?: boolean;
    isMobile?: boolean;
  }>(),
  {
    thinking: false,
    activeOwner: false,
    selectedIds: () => [],
    proposalStatus: 'PENDING',
    preview: false,
    isMobile: false,
  },
);

defineEmits<{
  toggle: [skuId: string];
  detail: [item: any];
  'swap-item': [item: any];
  'open-canvas': [tab: 'proposal' | 'compare' | 'bag'];
}>();

const blockProps = computed(() => props.block.props || {});
const blockMetaBySku = computed(() => extractProposalBlockItemMetaBySku([props.block]));
const items = computed(() => {
  const list = blockProps.value.items;
  const filtered = Array.isArray(list) ? list.filter((i) => i && typeof i === 'object') : [];
  return mergeProposalItemsMeta(filtered, blockMetaBySku.value);
});

const winnerSkuId = computed(() => String(blockProps.value.winnerSkuId || ''));
const lowestPriceSkuId = computed(() => String(blockProps.value.lowestPriceSkuId || ''));
const highestStockSkuId = computed(() => String(blockProps.value.highestStockSkuId || ''));

const canToggleSelection = computed(
  () =>
    Boolean(props.activeOwner) &&
    !props.thinking &&
    (Boolean(props.preview) || props.proposalStatus === 'PENDING'),
);

function isSelected(skuId: string): boolean {
  return props.selectedIds.includes(skuId);
}

function money(cent?: number | null): string {
  const n = Number(cent || 0);
  return Number.isFinite(n) ? `¥${(n / 100).toFixed(2)}` : '¥0.00';
}

function storeLabel(item: any): string {
  return item.merchantName || (item.merchantId ? shopName(item.merchantId) : '校内自提点');
}

function stockLabel(item: any): string {
  if (item.stockText && String(item.stockText).trim()) return String(item.stockText).trim();
  if (typeof item.available === 'number' && Number.isFinite(item.available)) {
    if (item.available <= 0) return '暂时缺货';
    if (item.available <= 9) return `仅剩 ${item.available} 件`;
    return `现货 ${item.available} 件`;
  }
  return '现货可售';
}

function customDimensionValue(item: any, dimKey: string, dimLabel: string): string {
  return resolveCompareDimensionValue(item, dimKey, dimLabel, blockProps.value.dimensionValues);
}

const diffOnly = ref(false);

const dimensionRows = computed<CompareDimensionRow[]>(() =>
  buildCompareDimensionRows(
    items.value,
    blockProps.value.dimensions,
    blockProps.value.dimensionValues,
  ),
);

function rowCellText(row: CompareDimensionRow, item: any): string {
  if (row.kind === 'price') return money(item.priceCent);
  if (row.kind === 'spec') return item.specKey || '标准规格';
  if (row.kind === 'stock') return stockLabel(item);
  if (row.kind === 'store') return storeLabel(item);
  if (row.kind === 'reason') return item.reason || '库存与预算已核验';
  return customDimensionValue(item, row.key, row.label);
}

const visibleDimensionRows = computed<CompareRowWithDiff<CompareDimensionRow>[]>(() => {
  const skuIds = items.value.map((i) => String(i.skuId || '')).filter(Boolean);
  const rowsWithValues = dimensionRows.value.map((row) => {
    const valuesBySku: Record<string, string> = {};
    for (const item of items.value) {
      if (!item?.skuId) continue;
      valuesBySku[String(item.skuId)] = rowCellText(row, item);
    }
    return { ...row, valuesBySku };
  });
  return filterCompareRowsDiffOnly(rowsWithValues, skuIds, { diffOnly: diffOnly.value });
});
</script>

<template>
  <section v-if="items.length >= 2" class="genui-compare-card" aria-label="校内现货横向对比矩阵">
    <header class="genui-widget-head">
      <div class="genui-widget-title">
        <span class="genui-widget-badge is-live">参数对比</span>
        <strong>{{ blockProps.title || '校内现货横向对比' }}</strong>
      </div>
      <div class="genui-compare-head-right">
        <span class="genui-compare-count">{{ items.length }} 款实时复验</span>
        <button
          type="button"
          class="genui-diff-toggle"
          :class="{ 'is-active': diffOnly }"
          :aria-pressed="diffOnly"
          @click="diffOnly = !diffOnly"
        >
          <span>仅看差异项</span>
        </button>
        <button
          type="button"
          class="genui-canvas-expand-btn"
          @click="$emit('open-canvas', 'compare')"
        >
          {{ isMobile ? '在面板展开对比 ↗' : '在右侧画布展开 ↗' }}
        </button>
      </div>
    </header>

    <div class="genui-compare-scroll-hint" aria-hidden="true">左右滑动对比完整参数 →</div>
    <div class="genui-compare-scroll">
      <table class="genui-compare-table" :style="{ '--col-count': items.length }">
        <thead>
          <tr>
            <th scope="col">对比项</th>
            <th
              v-for="item in items"
              :key="item.skuId"
              scope="col"
              :class="{
                'is-selected-col': canToggleSelection && isSelected(item.skuId),
                'is-winner-col': item.skuId === winnerSkuId,
              }"
            >
              <div class="genui-compare-col-head">
                <button
                  type="button"
                  class="genui-compare-title-btn"
                  @click="$emit('detail', item)"
                >
                  {{ item.title }}
                </button>
                <div class="genui-compare-badges">
                  <span v-if="item.skuId === winnerSkuId" class="genui-tag is-winner">
                    <Icon name="crown" :size="11" />综合优选
                  </span>
                  <span v-else-if="item.badge" class="genui-tag is-tradeoff">
                    {{ item.badge }}
                  </span>
                  <span v-if="item.skuId === lowestPriceSkuId" class="genui-tag is-best">
                    最低价
                  </span>
                  <span v-if="item.skuId === highestStockSkuId" class="genui-tag is-stock">
                    现货足
                  </span>
                  <button
                    v-if="canToggleSelection"
                    type="button"
                    class="genui-header-select-pill"
                    :class="{ 'is-selected': isSelected(item.skuId) }"
                    :aria-pressed="isSelected(item.skuId)"
                    @click="$emit('toggle', item.skuId)"
                  >
                    {{ isSelected(item.skuId) ? '✓ 已选' : '选这款' }}
                  </button>
                </div>
              </div>
            </th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="row in visibleDimensionRows"
            :key="row.key"
            :class="{ 'is-diff-row': diffOnly && row.hasDiff }"
          >
            <th scope="row">{{ row.label }}</th>
            <template v-if="row.kind === 'price'">
              <td
                v-for="item in items"
                :key="item.skuId"
                class="is-price"
                :class="{ 'is-selected-col': canToggleSelection && isSelected(item.skuId) }"
              >
                {{ money(item.priceCent) }}
              </td>
            </template>
            <template v-else-if="row.kind === 'spec'">
              <td
                v-for="item in items"
                :key="item.skuId"
                :class="{ 'is-selected-col': canToggleSelection && isSelected(item.skuId) }"
              >
                {{ item.specKey || '标准规格' }}
              </td>
            </template>
            <template v-else-if="row.kind === 'stock'">
              <td
                v-for="item in items"
                :key="item.skuId"
                :class="{ 'is-selected-col': canToggleSelection && isSelected(item.skuId) }"
              >
                <span class="genui-stock-pill">{{ stockLabel(item) }}</span>
              </td>
            </template>
            <template v-else-if="row.kind === 'store'">
              <td
                v-for="item in items"
                :key="item.skuId"
                :class="{ 'is-selected-col': canToggleSelection && isSelected(item.skuId) }"
              >
                {{ storeLabel(item) }}
              </td>
            </template>
            <template v-else-if="row.kind === 'reason'">
              <td
                v-for="item in items"
                :key="item.skuId"
                class="is-reason"
                :class="{ 'is-selected-col': canToggleSelection && isSelected(item.skuId) }"
              >
                {{ item.reason || '库存与预算已核验' }}
              </td>
            </template>
            <template v-else>
              <td
                v-for="item in items"
                :key="item.skuId"
                :class="{ 'is-selected-col': canToggleSelection && isSelected(item.skuId) }"
              >
                {{ customDimensionValue(item, row.key, row.label) }}
              </td>
            </template>
          </tr>
          <tr>
            <th scope="row">快捷操作</th>
            <td
              v-for="item in items"
              :key="item.skuId"
              :class="{ 'is-selected-col': canToggleSelection && isSelected(item.skuId) }"
            >
              <div class="genui-compare-actions">
                <button
                  v-if="canToggleSelection"
                  type="button"
                  class="genui-mini-btn"
                  :class="isSelected(item.skuId) ? 'is-selected' : 'is-select'"
                  :aria-pressed="isSelected(item.skuId)"
                  @click="$emit('toggle', item.skuId)"
                >
                  {{ isSelected(item.skuId) ? '已选中' : '选中此款' }}
                </button>
                <button type="button" class="genui-mini-btn" @click="$emit('detail', item)">
                  详情
                </button>
                <button
                  type="button"
                  class="genui-mini-btn is-ghost"
                  :disabled="thinking"
                  @click="$emit('swap-item', item)"
                >
                  换一款
                </button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>
