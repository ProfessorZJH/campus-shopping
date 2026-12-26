<script setup lang="ts">
import { computed } from 'vue';

interface ColumnDef {
  key?: string;
  label: string;
  align?: 'left' | 'right' | 'center';
}

const props = defineProps<{
  id?: string;
  title?: string;
  columns?: Array<string | ColumnDef>;
  rows?: Array<Array<string | number | boolean> | Record<string, unknown>>;
}>();

function isNumericCell(val: unknown): boolean {
  if (typeof val === 'number') return true;
  if (typeof val !== 'string') return false;
  return /^[+-]?[¥$€]?\s?\d[\d,.]*\s?%?(?:元|天|月|年|小时|分钟|次|轮|人|\/100ml|\/100g)?$/.test(
    val.trim(),
  );
}

function parsePriceNumber(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) return val;
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (!trimmed || trimmed === '—' || trimmed === '-') return null;
  const match = trimmed.match(/¥\s*(\d+(?:\.\d+)?)|^(\d+(?:\.\d+)?)\s*(?:元|\/)/);
  if (!match) return null;
  const num = Number(match[1] ?? match[2]);
  return Number.isFinite(num) && num > 0 ? num : null;
}

const rawCols = computed(() => {
  if (!Array.isArray(props.columns)) return [];
  return props.columns.map((c, idx) => {
    if (typeof c === 'string') return { key: c, label: c, explicitAlign: '' };
    return {
      key: c.key || c.label || String(idx),
      label: c.label || c.key || String(idx),
      explicitAlign: c.align || '',
    };
  });
});

function extractRawCell(row: unknown, col: { key: string; label: string }, idx: number): unknown {
  if (Array.isArray(row)) return row[idx];
  if (row && typeof row === 'object') {
    const rec = row as Record<string, unknown>;
    return rec[col.key] ?? rec[col.label];
  }
  return undefined;
}

function isBlankPlaceholder(val: unknown): boolean {
  if (val === null || val === undefined) return true;
  const s = String(val).trim();
  return !s || s === '—' || s === '-' || s === '--' || s === 'N/A' || s === 'null';
}

const cleanRows = computed(() => {
  if (!Array.isArray(props.rows)) return [];
  const firstCol = rawCols.value[0];
  if (!firstCol) return props.rows;
  return props.rows.filter((r) => !isBlankPlaceholder(extractRawCell(r, firstCol, 0)));
});

/** 计算每一列的统一对齐方式及价格列极值（用于自动标记“最低”与相对比例视觉条）。 */
const normCols = computed<
  Array<{
    key: string;
    label: string;
    align: string;
    isPriceCol: boolean;
    minPrice: number | null;
    maxPrice: number | null;
  }>
>(() => {
  const rowList = cleanRows.value;
  return rawCols.value.map((col, idx) => {
    let nonEmpty = 0;
    let numCount = 0;
    const priceNums: number[] = [];
    const labelLooksPrice = /(?:单价|价格|折合|花费|总价|人均|小计)/.test(col.label);
    for (const r of rowList) {
      const val = extractRawCell(r, col, idx);
      if (val === null || val === undefined || String(val).trim() === '') continue;
      nonEmpty++;
      if (isNumericCell(val)) numCount++;
      if (labelLooksPrice) {
        const pn = parsePriceNumber(val);
        if (pn !== null) priceNums.push(pn);
      }
    }
    const align = col.explicitAlign
      ? col.explicitAlign
      : idx === 0 || rowList.length === 0
        ? 'left'
        : nonEmpty > 0 && numCount * 2 >= nonEmpty
          ? 'right'
          : 'left';
    const isPriceCol = labelLooksPrice && priceNums.length >= 2;
    const minPrice = isPriceCol ? Math.min(...priceNums) : null;
    const maxPrice = isPriceCol ? Math.max(...priceNums) : null;
    return { key: col.key, label: col.label, align, isPriceCol, minPrice, maxPrice };
  });
});

function cellToneClass(text: string): string {
  const t = text.trim();
  if (/^(?:待执行|未开始|待开始|未完成)$/.test(t)) return 'is-muted-cell';
  if (/^(?:进行中|专注中|休息中|执行中)$/.test(t)) return 'is-active-cell';
  if (/^(?:已完成|已达标|通过)$/.test(t)) return 'is-done-cell';
  return '';
}

function resolveSemanticPillClass(text: string): string {
  const t = text.trim();
  if (/^(?:无糖|0糖|零糖|0卡|不辣|无辣|现货充足)$/.test(t)) return 'iui-tbl-pill is-emerald';
  if (/^(?:低糖|少糖|无咖啡因|低咖啡因|清爽)$/.test(t)) return 'iui-tbl-pill is-sky';
  if (/^(?:高咖啡因|中咖啡因|微辣|偏甜|中糖)$/.test(t)) return 'iui-tbl-pill is-amber';
  if (/^(?:已售罄|缺货|库存紧张|超预算)$/.test(t)) return 'iui-tbl-pill is-rose';
  return '';
}

function quantizeBarBucket(val: number, maxVal: number): string {
  if (maxVal <= 0) return '';
  const ratio = Math.max(0.1, Math.min(1, val / maxVal));
  const bucket = Math.max(10, Math.min(100, Math.round(ratio * 10) * 10));
  return `iui-tbl-bar--${bucket}`;
}

const normRows = computed<
  Array<
    Array<{
      text: string;
      align: string;
      toneClass: string;
      pillClass: string;
      isBestPrice: boolean;
      barClass: string;
    }>
  >
>(() => {
  return cleanRows.value.map((r) =>
    normCols.value.map((col, idx) => {
      const raw = extractRawCell(r, col, idx);
      const text = raw === null || raw === undefined ? '—' : String(raw);
      let isBestPrice = false;
      let barClass = '';
      if (
        col.isPriceCol &&
        col.minPrice !== null &&
        col.maxPrice !== null &&
        col.maxPrice > col.minPrice
      ) {
        const pn = parsePriceNumber(raw);
        if (pn !== null) {
          isBestPrice = Math.abs(pn - col.minPrice) < 1e-6;
          barClass = quantizeBarBucket(pn, col.maxPrice);
        }
      }
      return {
        text,
        align: col.align,
        toneClass: cellToneClass(text),
        pillClass: idx > 0 ? resolveSemanticPillClass(text) : '',
        isBestPrice,
        barClass,
      };
    }),
  );
});
</script>

<template>
  <section class="iui-table-card" :data-iui-id="id" data-iui-component="Table">
    <header v-if="title" class="iui-table-head">
      <h4 class="iui-chart-title">{{ title }}</h4>
      <span class="iui-barchart__count">{{ normRows.length }} 项</span>
    </header>
    <div class="iui-table-scroll">
      <table class="iui-table">
        <thead v-if="normCols.length > 0">
          <tr>
            <th
              v-for="(col, ci) in normCols"
              :key="`${col.key}-${ci}`"
              :class="{
                'is-align-right': col.align === 'right',
                'is-align-center': col.align === 'center',
              }"
            >
              {{ col.label }}
            </th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(row, ri) in normRows" :key="ri">
            <td
              v-for="(cell, ci) in row"
              :key="ci"
              :class="[
                {
                  'is-num': cell.align === 'right',
                  'is-align-right': cell.align === 'right',
                  'is-align-center': cell.align === 'center',
                  'is-best-cell': cell.isBestPrice,
                },
                cell.toneClass,
              ]"
            >
              <span v-if="cell.pillClass" :class="cell.pillClass">{{ cell.text }}</span>
              <span v-else class="iui-tbl-val-wrap">
                <span v-if="cell.isBestPrice" class="iui-tbl-best-tag">最低</span>
                <span>{{ cell.text }}</span>
              </span>
              <span v-if="cell.barClass" class="iui-tbl-bar-track" aria-hidden="true">
                <span
                  class="iui-tbl-bar-fill"
                  :class="[cell.barClass, { 'is-best': cell.isBestPrice }]"
                />
              </span>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>
