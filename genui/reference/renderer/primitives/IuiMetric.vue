<script setup lang="ts">
import { computed } from 'vue';

const props = defineProps<{
  id?: string;
  label?: string;
  value?: string | number;
  hint?: string;
  delta?: string;
  trend?: string;
  tone?: string;
}>();

/** 自动解析货币排版：弱化符号 + 千分位大整数 + 缩小角标小数 */
const formattedMoney = computed(() => {
  if (props.value === undefined || props.value === null || props.value === '') return null;
  const raw = String(props.value).trim();
  const m = /^([+-]?)\s*([¥$€£])\s*([\d,]+)(?:\.(\d{1,2}))?(.*)$/.exec(raw);
  if (!m) return null;
  const intClean = m[3].replace(/,/g, '');
  if (!/^\d+$/.test(intClean)) return null;
  return {
    sign: m[1] || '',
    symbol: m[2],
    intPart: Number(intClean).toLocaleString('en-US'),
    decPart: m[4] ? m[4].padEnd(2, '0') : '',
    suffix: m[5] || '',
  };
});

/** 自动拆分「数字 + 单位」（如 "100 分钟"、"0 轮"、"0 / 4"）为：大粗数字 + 小常规浅灰单位（1:1 对齐 OpenAI 杂志排版） */
const formattedQtyUnit = computed(() => {
  if (formattedMoney.value) return null;
  if (props.value === undefined || props.value === null || props.value === '') return null;
  const raw = String(props.value).trim();
  const m = /^([+-]?\d[\d,.]*(?:\s*\/\s*\d[\d,.]*)?)\s*(分钟|小时|秒|轮|次|天|月|年|元|%|人|项|个|件|min|h|s|px|GB|MB)?$/i.exec(raw);
  if (!m) return null;
  const numPart = m[1].includes('/') ? m[1] : Number(m[1].replace(/,/g, '')).toLocaleString('en-US', { maximumFractionDigits: 2 });
  return { numPart, unit: m[2] || '' };
});

const isPlainText = computed(() => !formattedMoney.value && !formattedQtyUnit.value);
const plainFormatted = computed(() => {
  if (props.value === undefined || props.value === null || props.value === '') return '--';
  return String(props.value);
});
</script>

<template>
  <div
    class="iui-metric"
    :class="[trend ? `iui-metric--${trend}` : '', tone ? `iui-metric--tone-${tone}` : '']"
    :data-iui-id="id"
    data-iui-component="Metric"
  >
    <div class="iui-metric__label">{{ label ?? '' }}</div>
    <div v-if="formattedMoney" class="iui-metric__value iui-metric__money">
      <span v-if="formattedMoney.sign" class="iui-metric__sign">{{ formattedMoney.sign }}</span>
      <span class="iui-metric__sym">{{ formattedMoney.symbol }}</span>
      <span class="iui-metric__int">{{ formattedMoney.intPart }}</span>
      <span v-if="formattedMoney.decPart" class="iui-metric__dec">.{{ formattedMoney.decPart }}</span>
      <span v-if="formattedMoney.suffix" class="iui-metric__unit">{{ formattedMoney.suffix }}</span>
    </div>
    <div v-else-if="formattedQtyUnit" class="iui-metric__value iui-metric__money">
      <span>{{ formattedQtyUnit.numPart }}</span>
      <span v-if="formattedQtyUnit.unit" class="iui-metric__unit">{{ formattedQtyUnit.unit }}</span>
    </div>
    <div v-else class="iui-metric__value" :class="{ 'is-text-val': isPlainText }">{{ plainFormatted }}</div>
    <div v-if="delta || hint" class="iui-metric__meta">
      <span v-if="delta" class="iui-metric__delta">
        <svg
          v-if="trend === 'up' || trend === 'positive'"
          width="11"
          height="11"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2.4"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="m7 17 10-10" />
          <path d="M7 7h10v10" />
        </svg>
        <svg
          v-else-if="trend === 'down' || trend === 'negative'"
          width="11"
          height="11"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2.4"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="m7 7 10 10" />
          <path d="M17 7v10H7" />
        </svg>
        <span>{{ delta }}</span>
      </span>
      <span v-if="hint" class="iui-metric__hint">{{ hint }}</span>
    </div>
  </div>
</template>
