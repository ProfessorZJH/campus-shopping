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
  return /^[+-]?[¥$€]?\s?\d[\d,.]*\s?%?(?:元|天|月|年|小时|分钟|次|轮|人)?$/.test(val.trim());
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

/** 计算每一列的统一对齐方式：若该列多数非空值均为数值，则表头 `<th>` 与单元格 `<td>` 同步右对齐。 */
const normCols = computed<Array<{ key: string; label: string; align: string }>>(() => {
  const rowList = Array.isArray(props.rows) ? props.rows : [];
  return rawCols.value.map((col, idx) => {
    if (col.explicitAlign) return { key: col.key, label: col.label, align: col.explicitAlign };
    if (idx === 0 || rowList.length === 0) return { key: col.key, label: col.label, align: 'left' };
    let nonEmpty = 0;
    let numCount = 0;
    for (const r of rowList) {
      const val = extractRawCell(r, col, idx);
      if (val === null || val === undefined || String(val).trim() === '') continue;
      nonEmpty++;
      if (isNumericCell(val)) numCount++;
    }
    const align = nonEmpty > 0 && numCount * 2 >= nonEmpty ? 'right' : 'left';
    return { key: col.key, label: col.label, align };
  });
});

function cellToneClass(text: string): string {
  const t = text.trim();
  if (/^(?:待执行|未开始|待开始|未完成)$/.test(t)) return 'is-muted-cell';
  if (/^(?:进行中|专注中|休息中|执行中)$/.test(t)) return 'is-active-cell';
  if (/^(?:已完成|已达标|通过)$/.test(t)) return 'is-done-cell';
  return '';
}

const normRows = computed<Array<Array<{ text: string; align: string; toneClass: string }>>>(() => {
  if (!Array.isArray(props.rows)) return [];
  return props.rows.map((r) =>
    normCols.value.map((col, idx) => {
      const raw = extractRawCell(r, col, idx);
      const text = raw === null || raw === undefined ? '—' : String(raw);
      return { text, align: col.align, toneClass: cellToneClass(text) };
    }),
  );
});
</script>

<template>
  <section class="iui-table-card" :data-iui-id="id" data-iui-component="Table">
    <header v-if="title" class="iui-table-head">
      <h4 class="iui-chart-title">{{ title }}</h4>
      <span class="iui-barchart__count">{{ normRows.length }} 行</span>
    </header>
    <div class="iui-table-scroll">
      <table class="iui-table">
        <thead v-if="normCols.length > 0">
          <tr>
            <th
              v-for="(col, ci) in normCols"
              :key="`${col.key}-${ci}`"
              :style="{ textAlign: col.align as any }"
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
              :style="{ textAlign: cell.align as any }"
              :class="[{ 'is-num': cell.align === 'right' }, cell.toneClass]"
            >
              {{ cell.text }}
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>
