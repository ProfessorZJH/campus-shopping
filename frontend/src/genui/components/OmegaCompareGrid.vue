<script setup lang="ts">
import { computed } from 'vue';
import {
  computeAuthoritativeUnitPrice,
  type OmegaAuthoritativeItem,
  type OmegaMessageStore,
} from '../store/omegaMessageStore';
import { resolvePlaceholderMeta } from './omegaUiHelpers';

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
    dimensions: () => ['单价', '折合单价', '规格', '门店', '库存'],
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

/** 胜出列：显式 winnerSkuId 优先，否则高亮最低售价列。 */
const highlightedSkuId = computed(() => props.winnerSkuId || lowestPriceSkuId.value);

/** 检测对比商品是否属于不同品类或不同计量基准，以便明确提示比较维度。 */
const crossCategoryNotice = computed(() => {
  if (items.value.length < 2) return '';
  const cats = new Set(items.value.map((it) => it.categoryName || it.categoryCode).filter(Boolean));
  const bases = new Set(
    items.value.map((it) => computeAuthoritativeUnitPrice(it)?.basis).filter(Boolean),
  );
  if (cats.size > 1) {
    return `对比包含不同品类（${[...cats].join(' / ')}），请结合售价、规格与个人需求综合判断。`;
  }
  if (bases.size > 1) {
    return '各商品包装/计量规格不同，折合单价已分别按各自规格（元/件或元/100ml/g）标注。';
  }
  return '';
});

const diffOnly = computed(() => props.store.state.value.diffOnly || props.diffOnlyDefault);

interface CompareCell {
  text: string;
  skuId: string;
  barPct?: number;
  deltaText?: string;
  isBest?: boolean;
}

interface CompareRow {
  label: string;
  cells: CompareCell[];
  hasBar: boolean;
  allSame: boolean;
}

const rows = computed<CompareRow[]>(() => {
  const list = items.value;
  if (list.length < 2) return [];
  const rawDims =
    props.dimensions && props.dimensions.length > 0
      ? [...props.dimensions]
      : ['单价', '折合单价', '规格', '门店', '库存'];
  if (!rawDims.includes('折合单价') && !rawDims.includes('单位价格')) {
    const priceIdx = rawDims.findIndex((d) => d === '单价' || d === '价格');
    rawDims.splice(priceIdx >= 0 ? priceIdx + 1 : 0, 0, '折合单价');
  }

  const built: CompareRow[] = rawDims.map((dim) => {
    const isPriceRow = dim === '单价' || dim === '价格';
    const isUnitPriceRow = dim === '折合单价' || dim === '单位价格';

    const rawNums: (number | null)[] = list.map((it) => {
      if (isPriceRow) return it.priceCent;
      if (isUnitPriceRow) {
        const up = computeAuthoritativeUnitPrice(it);
        return up ? up.unitPriceCent : null;
      }
      return null;
    });

    // 仅当同一计量基准且至少 2 个有效数值时渲染相对比例条，防止跨基准误导
    const unitBases = isUnitPriceRow
      ? new Set(list.map((it) => computeAuthoritativeUnitPrice(it)?.basis).filter(Boolean))
      : new Set<string>();
    const validNums = rawNums.filter((n): n is number => n !== null && n > 0);
    const canRenderBar =
      (isPriceRow || (isUnitPriceRow && unitBases.size === 1)) && validNums.length >= 2;
    const minVal = canRenderBar ? Math.min(...validNums) : 0;
    const maxVal = canRenderBar ? Math.max(...validNums) : 0;
    const spread = maxVal > minVal;

    const cells: CompareCell[] = list.map((it, idx) => {
      let text = '—';
      if (isPriceRow) text = `¥${(it.priceCent / 100).toFixed(2)}`;
      else if (isUnitPriceRow) {
        const up = computeAuthoritativeUnitPrice(it);
        text = up ? up.formatted : '规格不可折算';
      } else if (dim === '规格') text = it.specKey || '标准装';
      else if (dim === '门店' || dim === '商家') text = it.storeName;
      else if (dim === '库存') {
        text =
          it.available >= 10
            ? '现货充足'
            : it.available > 0
              ? `仅剩 ${it.available} 件`
              : '缺货';
      } else if (dim === '品类') text = it.categoryName || it.categoryCode || '校园优选';
      else text = it.attributes?.[dim] || '—';

      const n = rawNums[idx];
      if (canRenderBar && n !== null && n > 0) {
        const barPct = Math.max(14, Math.round((n / maxVal) * 100));
        const isBest = n === minVal && spread;
        const deltaPct = minVal > 0 ? Math.round(((n - minVal) / minVal) * 100) : 0;
        return {
          text,
          skuId: it.skuId,
          barPct,
          isBest,
          deltaText: !spread ? '' : isBest ? '最低' : `+${deltaPct}%`,
        };
      }

      return { text, skuId: it.skuId };
    });

    const unique = new Set(cells.map((c) => c.text));
    return { label: dim, cells, hasBar: canRenderBar, allSame: unique.size <= 1 };
  });

  if (diffOnly.value) {
    const filtered = built.filter((r) => !r.allSame);
    return filtered.length > 0 ? filtered : built;
  }
  return built;
});

function thumbMeta(it: OmegaAuthoritativeItem) {
  return resolvePlaceholderMeta(it);
}

function thumbStyle(it: OmegaAuthoritativeItem) {
  const m = resolvePlaceholderMeta(it);
  return { '--ph-from': m.bgFrom, '--ph-to': m.bgTo, '--ph-fg': m.fg, '--ph-glow': m.glow };
}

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
        <span class="omega-compare-count">{{ items.length }} 款决策对比</span>
      </div>
      <label class="omega-switch" :class="{ 'is-on': store.state.value.diffOnly }">
        <input
          type="checkbox"
          class="omega-native-input"
          :checked="store.state.value.diffOnly"
          aria-label="仅看差异项"
          @change="toggleDiffOnly"
        />
        <span class="omega-switch-track" aria-hidden="true">
          <span class="omega-switch-thumb"></span>
        </span>
        <span class="omega-switch-label">仅看差异</span>
      </label>
    </header>

    <p v-if="crossCategoryNotice" class="omega-compare-basis-note" role="note">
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
        <circle cx="12" cy="12" r="9" />
        <path d="M12 16v-4" />
        <path d="M12 8h.01" />
      </svg>
      <span>{{ crossCategoryNotice }}</span>
    </p>

    <div class="omega-compare-scroll-wrap">
      <div class="omega-compare-scroll">
        <table class="omega-compare-table">
          <thead>
            <tr>
              <th scope="col" class="omega-compare-dim-col">维度</th>
              <th
                v-for="it in items"
                :key="it.skuId"
                scope="col"
                class="omega-compare-item-col"
                :class="{ 'is-winner-col': it.skuId === highlightedSkuId }"
              >
                <div class="omega-compare-col-head">
                  <div class="omega-compare-thumb" @click="openDetail(it)">
                    <img v-if="it.imageUrl" :src="it.imageUrl" :alt="it.title" loading="lazy" />
                    <div v-else class="omega-product-placeholder" :style="thumbStyle(it)" aria-hidden="true">
                      <svg
                        v-if="thumbMeta(it).kind === 'drink'"
                        class="omega-placeholder-svg"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.7"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                      >
                        <path d="M9 3h6" />
                        <path d="M10 3v3l-2.2 3.2A2 2 0 0 0 7.4 10.4V19a2 2 0 0 0 2 2h5.2a2 2 0 0 0 2-2v-8.6a2 2 0 0 0-.4-1.2L14 6V3" />
                      </svg>
                      <svg
                        v-else-if="thumbMeta(it).kind === 'dairy'"
                        class="omega-placeholder-svg"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.7"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                      >
                        <path d="M8 3h8l1 4v12a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2V7l1-4Z" />
                        <path d="M7 7h10" />
                      </svg>
                      <svg
                        v-else-if="thumbMeta(it).kind === 'snack'"
                        class="omega-placeholder-svg"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.7"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                      >
                        <path d="M12 3a9 9 0 1 0 9 9 4.5 4.5 0 0 1-4.5-4.5A4.5 4.5 0 0 1 12 3Z" />
                        <circle cx="9.5" cy="11" r="0.8" fill="currentColor" />
                        <circle cx="13.5" cy="15.5" r="0.8" fill="currentColor" />
                      </svg>
                      <svg
                        v-else
                        class="omega-placeholder-svg"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.7"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                      >
                        <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" />
                        <path d="m3.3 7 8.7 5 8.7-5" />
                        <path d="M12 22V12" />
                      </svg>
                    </div>
                  </div>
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
              <th scope="row" class="omega-compare-dim">
                <span class="omega-compare-dim-inner">
                  <span v-if="!row.allSame" class="omega-diff-dot" title="该维度存在差异"></span>
                  <span>{{ row.label }}</span>
                </span>
              </th>
              <td
                v-for="(cell, idx) in row.cells"
                :key="`${row.label}-${idx}`"
                class="omega-compare-val"
                :class="{
                  'is-winner-col': cell.skuId === highlightedSkuId,
                  'is-best': cell.isBest,
                }"
              >
                <div v-if="row.hasBar && cell.barPct !== undefined" class="omega-compare-bar-cell">
                  <div class="omega-compare-bar-top">
                    <span>{{ cell.text }}</span>
                    <span
                      v-if="cell.deltaText"
                      class="omega-compare-delta"
                      :class="{ 'is-best': cell.isBest }"
                    >
                      {{ cell.deltaText }}
                    </span>
                  </div>
                  <div class="omega-mini-bar-track" aria-hidden="true">
                    <div
                      class="omega-mini-bar-fill"
                      :class="{ 'is-best': cell.isBest }"
                      :style="{ width: `${cell.barPct}%` }"
                    ></div>
                  </div>
                </div>
                <template v-else>{{ cell.text }}</template>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="omega-compare-scroll-fade" aria-hidden="true"></div>
    </div>
  </section>
</template>
