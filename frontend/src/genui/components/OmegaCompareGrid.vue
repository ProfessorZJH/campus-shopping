<script setup lang="ts">
import { computed } from 'vue';
import type { OmegaAuthoritativeItem, OmegaMessageStore } from '../store/omegaMessageStore';

const props = withDefaults(
  defineProps<{
    title?: string;
    skuIds: string[];
    dimensions?: string[];
    winnerSkuId?: string;
    diffOnlyDefault?: boolean;
    store: OmegaMessageStore;
  }>(),
  {
    title: '商品对比',
    dimensions: () => ['单价', '规格', '门店', '库存'],
    winnerSkuId: '',
    diffOnlyDefault: false,
  },
);

const items = computed<OmegaAuthoritativeItem[]>(() => {
  const bySku = props.store.state.value.authority.itemsBySku;
  const resolved: OmegaAuthoritativeItem[] = [];
  for (const id of props.skuIds || []) {
    if (bySku[id]) resolved.push(bySku[id]);
  }
  return resolved;
});

const lowestPriceSkuId = computed(() => {
  if (items.value.length < 2) return '';
  return [...items.value].sort((a, b) => a.priceCent - b.priceCent)[0]?.skuId || '';
});

const diffOnly = computed(() => props.store.state.value.diffOnly || props.diffOnlyDefault);

interface CompareRow {
  label: string;
  values: string[];
  allSame: boolean;
}

const rows = computed<CompareRow[]>(() => {
  const list = items.value;
  if (list.length < 2) return [];
  const dims =
    props.dimensions && props.dimensions.length > 0
      ? props.dimensions
      : ['单价', '规格', '门店', '库存'];

  const built: CompareRow[] = dims.map((dim) => {
    const values = list.map((it) => {
      if (dim === '单价' || dim === '价格') return `¥${(it.priceCent / 100).toFixed(2)}`;
      if (dim === '规格') return it.specKey || '标准装';
      if (dim === '门店' || dim === '商家') return it.storeName;
      if (dim === '库存')
        return it.available >= 10
          ? '现货充足'
          : it.available > 0
            ? `仅剩 ${it.available} 件`
            : '缺货';
      if (dim === '品类') return it.categoryName || it.categoryCode || '校园优选';
      const attrVal = it.attributes?.[dim];
      return attrVal || '—';
    });
    const unique = new Set(values);
    return { label: dim, values, allSame: unique.size <= 1 };
  });

  if (diffOnly.value) {
    const filtered = built.filter((r) => !r.allSame);
    return filtered.length > 0 ? filtered : built;
  }
  return built;
});

function toggleDiffOnly() {
  props.store.dispatchAction('toggle_setting', { setting: 'diffOnly' });
}

function openDetail(item: OmegaAuthoritativeItem) {
  props.store.dispatchAction('open_detail', { skuId: item.skuId });
}
</script>

<template>
  <section v-if="items.length >= 2" class="omega-compare-section" aria-label="商品多维对比">
    <header class="omega-compare-head">
      <div class="omega-compare-title-row">
        <h4>{{ title }}</h4>
        <span class="omega-compare-count">{{ items.length }} 款对比</span>
      </div>
      <button
        type="button"
        class="omega-chip-action"
        :class="{ 'is-active': store.state.value.diffOnly }"
        @click="toggleDiffOnly"
      >
        {{ store.state.value.diffOnly ? '显示全部项' : '仅看差异' }}
      </button>
    </header>

    <div class="omega-compare-scroll">
      <table class="omega-compare-table">
        <thead>
          <tr>
            <th scope="col" class="omega-compare-dim-col">维度</th>
            <th v-for="it in items" :key="it.skuId" scope="col" class="omega-compare-item-col">
              <div class="omega-compare-col-head">
                <button type="button" class="omega-compare-name" @click="openDetail(it)">
                  {{ it.title }}
                </button>
                <span
                  v-if="winnerSkuId && it.skuId === winnerSkuId"
                  class="omega-mini-tag is-primary"
                >
                  综合优选
                </span>
                <span v-else-if="it.skuId === lowestPriceSkuId" class="omega-mini-tag is-success">
                  价格更低
                </span>
              </div>
            </th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in rows" :key="row.label">
            <th scope="row" class="omega-compare-dim">{{ row.label }}</th>
            <td
              v-for="(val, idx) in row.values"
              :key="`${row.label}-${idx}`"
              class="omega-compare-val"
            >
              {{ val }}
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>
