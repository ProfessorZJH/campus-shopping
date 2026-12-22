<script setup lang="ts">
import { computed } from 'vue';
import type { ElementNode } from '@openuidev/lang-core';

const props = defineProps<{
  node: ElementNode;
  getBinding: (varName: string) => unknown;
}>();

const emit = defineEmits<{
  (e: 'set-binding', varName: string, value: unknown): void;
  (e: 'trigger-action', node: ElementNode): void;
}>();

const p = computed(() => (props.node.props ?? {}) as Record<string, unknown>);
const propId = computed(() => (typeof p.value.id === 'string' ? p.value.id : props.node.statementId ?? ''));

function extractBindingTarget(val: unknown): string | null {
  if (val && typeof val === 'object' && '__reactive' in val && 'target' in val) {
    return String((val as { target: unknown }).target);
  }
  return null;
}

function resolveValue(raw: unknown): unknown {
  const target = extractBindingTarget(raw);
  if (target) return props.getBinding(target);
  return raw;
}

const childElements = computed<ElementNode[]>(() => {
  const ch = p.value.children;
  if (!Array.isArray(ch)) return [];
  return ch.filter((c): c is ElementNode => Boolean(c && typeof c === 'object' && (c as ElementNode).type === 'element'));
});

function onSliderInput(ev: Event) {
  const target = extractBindingTarget(p.value.value);
  if (!target) return;
  const num = Number((ev.target as HTMLInputElement).value);
  if (Number.isFinite(num)) emit('set-binding', target, num);
}

function onTextInput(ev: Event) {
  const target = extractBindingTarget(p.value.value);
  if (!target) return;
  emit('set-binding', target, (ev.target as HTMLInputElement).value);
}

function onSelectChange(ev: Event) {
  const target = extractBindingTarget(p.value.value);
  if (!target) return;
  emit('set-binding', target, (ev.target as HTMLSelectElement).value);
}

function onCheckboxChange(ev: Event) {
  const target = extractBindingTarget(p.value.checked);
  if (!target) return;
  emit('set-binding', target, (ev.target as HTMLInputElement).checked);
}
</script>

<template>
  <div v-if="node.typeName === 'Stack'" class="iui-stack" style="gap: 10px" :data-rb-id="propId">
    <OpenUiRouteBNode
      v-for="(c, idx) in childElements"
      :key="(c.props?.id ? String(c.props.id) : c.statementId || '') + ':' + idx"
      :node="c"
      :get-binding="getBinding"
      @set-binding="(k, v) => emit('set-binding', k, v)"
      @trigger-action="(n) => emit('trigger-action', n)"
    />
  </div>

  <div v-else-if="node.typeName === 'Row'" class="iui-row" style="gap: 8px; align-items: center; flex-wrap: wrap" :data-rb-id="propId">
    <OpenUiRouteBNode
      v-for="(c, idx) in childElements"
      :key="(c.props?.id ? String(c.props.id) : c.statementId || '') + ':' + idx"
      :node="c"
      :get-binding="getBinding"
      @set-binding="(k, v) => emit('set-binding', k, v)"
      @trigger-action="(n) => emit('trigger-action', n)"
    />
  </div>

  <div
    v-else-if="node.typeName === 'Grid'"
    class="iui-grid"
    :style="{ gridTemplateColumns: `repeat(${Math.max(1, Number(p.columns ?? 2))}, minmax(0, 1fr))`, gap: '10px' }"
    :data-rb-id="propId"
  >
    <OpenUiRouteBNode
      v-for="(c, idx) in childElements"
      :key="(c.props?.id ? String(c.props.id) : c.statementId || '') + ':' + idx"
      :node="c"
      :get-binding="getBinding"
      @set-binding="(k, v) => emit('set-binding', k, v)"
      @trigger-action="(n) => emit('trigger-action', n)"
    />
  </div>

  <h2 v-else-if="node.typeName === 'Heading'" class="iui-heading iui-heading--h2" :data-rb-id="propId">{{ String(p.text ?? '') }}</h2>

  <p v-else-if="node.typeName === 'Text'" class="iui-text" :data-rb-id="propId">{{ String(p.text ?? '') }}</p>

  <div v-else-if="node.typeName === 'Metric'" class="iui-metric" :data-rb-id="propId">
    <div class="iui-metric__label">{{ String(p.label ?? '') }}</div>
    <div class="iui-metric__value">{{ String(p.value ?? '--') }}</div>
    <div v-if="p.hint" class="iui-metric__hint">{{ String(p.hint) }}</div>
  </div>

  <div v-else-if="node.typeName === 'Progress'" class="iui-progress" :data-rb-id="propId">
    <div class="iui-progress__head">
      <span class="iui-field-label">{{ String(p.label ?? '') }}</span>
      <span class="iui-progress__pct">{{ Math.min(100, Math.max(0, Math.round((Number(p.value ?? 0) / Math.max(1, Number(p.max ?? 100))) * 100))) }}%</span>
    </div>
    <div class="iui-progress__track">
      <div class="iui-progress__fill" :style="{ width: `${Math.min(100, Math.max(0, Math.round((Number(p.value ?? 0) / Math.max(1, Number(p.max ?? 100))) * 100)))}%` }" />
    </div>
  </div>

  <div v-else-if="node.typeName === 'Alert'" class="iui-alert" :class="`iui-alert--${String(p.tone ?? 'info')}`" :data-rb-id="propId">
    <div class="iui-alert__title">{{ String(p.title ?? '') }}</div>
    <div class="iui-alert__text">{{ String(p.text ?? '') }}</div>
  </div>

  <span v-else-if="node.typeName === 'Badge'" class="iui-badge" :data-rb-id="propId">{{ String(p.label ?? '') }}</span>

  <button
    v-else-if="node.typeName === 'Button'"
    type="button"
    class="iui-btn"
    :class="`iui-btn--${String(p.variant ?? 'secondary')}`"
    :disabled="Boolean(p.disabled)"
    :data-rb-id="propId"
    @click="emit('trigger-action', node)"
  >
    {{ String(p.label ?? 'Button') }}
  </button>

  <div v-else-if="node.typeName === 'Slider'" class="iui-slider" :data-rb-id="propId">
    <div class="iui-slider__header">
      <label class="iui-field-label">{{ String(p.label ?? '') }}</label>
      <span class="iui-slider__val">{{ String(resolveValue(p.value) ?? p.min ?? 0) }}</span>
    </div>
    <input
      type="range"
      class="iui-slider__input"
      :min="Number(p.min ?? 0)"
      :max="Number(p.max ?? 100)"
      :step="Number(p.step ?? 1)"
      :value="Number(resolveValue(p.value) ?? p.min ?? 0)"
      @input="onSliderInput"
    />
  </div>

  <div v-else-if="node.typeName === 'Input'" class="iui-input-wrap" :data-rb-id="propId">
    <label class="iui-field-label">{{ String(p.label ?? '') }}</label>
    <input
      class="iui-input"
      type="text"
      :value="String(resolveValue(p.value) ?? '')"
      :placeholder="String(p.placeholder ?? '')"
      @input="onTextInput"
    />
  </div>

  <div v-else-if="node.typeName === 'Select'" class="iui-select-wrap" :data-rb-id="propId">
    <label class="iui-field-label">{{ String(p.label ?? '') }}</label>
    <select class="iui-select" :value="String(resolveValue(p.value) ?? '')" @change="onSelectChange">
      <option
        v-for="opt in (Array.isArray(p.options) ? (p.options as Array<{label:string;value:string}>) : [])"
        :key="opt.value"
        :value="opt.value"
      >
        {{ opt.label }}
      </option>
    </select>
  </div>

  <label v-else-if="node.typeName === 'Checkbox'" class="iui-checkbox" :data-rb-id="propId">
    <input type="checkbox" :checked="Boolean(resolveValue(p.checked))" @change="onCheckboxChange" />
    <span>{{ String(p.label ?? '') }}</span>
  </label>
</template>
