<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { isAllowedAction } from '../security';
import type { GenUiAction, GenUiActionType, GenUiSurfaceStore, UiNode } from '../types';
import {
  FALLBACK_IMAGE_URL,
  asArray,
  asBoolean,
  asNumber,
  asRecord,
  asString,
  buildActionPayload,
  formatCent,
  normalizeOptions,
  parseHydratedSku,
  resolveSafeImageUrl,
  resolveSkuKey,
  toneModifier,
  useDataMap,
  useDataRef,
} from './shared';

defineOptions({ name: 'GenUiL2Widget' });

const componentProps = defineProps<{
  node: UiNode;
  props: Record<string, unknown>;
  store: GenUiSurfaceStore;
}>();

const emit = defineEmits<{
  action: [payload: GenUiAction];
}>();

const nodeType = computed(() => componentProps.node.type);
const rawProps = computed(() => componentProps.props);

function emitSafe(type: unknown, extra?: Partial<Omit<GenUiAction, 'type' | 'nodeId'>>): void {
  const payload = buildActionPayload(type, componentProps.node.id, extra);
  if (payload) emit('action', payload);
}

function onImgFallback(event: Event): void {
  const img = event.target as HTMLImageElement | null;
  if (img && img.src !== FALLBACK_IMAGE_URL) {
    img.src = FALLBACK_IMAGE_URL;
  }
}

/* ---------- Image ---------- */
const imgBroken = ref(false);
const imgLoaded = ref(false);
const safeImageSrc = computed(() => {
  if (imgBroken.value) return FALLBACK_IMAGE_URL;
  return resolveSafeImageUrl(rawProps.value.src ?? rawProps.value.url ?? rawProps.value.image);
});
watch(
  () => rawProps.value.src ?? rawProps.value.url ?? rawProps.value.image,
  () => {
    imgBroken.value = false;
    imgLoaded.value = false;
  },
);
const imageFrameClasses = computed(() => {
  const aspect = asString(rawProps.value.aspect, 'auto');
  const rounded = asString(rawProps.value.rounded, 'md');
  return [
    'genui-image-frame',
    `is-aspect-${['square', 'wide', 'portrait', 'auto'].includes(aspect) ? aspect : 'auto'}`,
    `is-rounded-${['sm', 'md', 'lg'].includes(rounded) ? rounded : 'md'}`,
    imgLoaded.value ? 'is-loaded' : '',
  ].filter(Boolean);
});

/* ---------- MediaText ---------- */
const mediaTextReversed = computed(() => asString(rawProps.value.mediaPosition) === 'right');

/* ---------- Carousel ---------- */
const carouselTrackRef = ref<HTMLElement | null>(null);
const carouselItems = computed(() =>
  asArray(rawProps.value.items)
    .map((item) => {
      const rec = asRecord(item);
      if (!rec) return null;
      return {
        title: asString(rec.title),
        text: asString(rec.text ?? rec.description),
        badge: asString(rec.badge ?? rec.tag),
        src: resolveSafeImageUrl(rec.src ?? rec.imageUrl ?? rec.image),
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null),
);
function scrollCarousel(direction: -1 | 1): void {
  const el = carouselTrackRef.value;
  if (!el) return;
  const step = Math.max(200, Math.round(el.clientWidth * 0.8));
  el.scrollBy({ left: direction * step, behavior: 'smooth' });
}

/* ---------- DataTable ---------- */
interface TableCol {
  key: string;
  label: string;
  align: 'left' | 'center' | 'right';
}
const tableColumns = computed<TableCol[]>(() =>
  asArray(rawProps.value.columns).map((col, idx) => {
    if (typeof col === 'string') {
      return { key: String(idx), label: col, align: 'left' };
    }
    const rec = asRecord(col);
    const key = asString(rec?.key, String(idx));
    const label = asString(rec?.label ?? rec?.title, key);
    const alignRaw = asString(rec?.align, 'left');
    const align = alignRaw === 'right' || alignRaw === 'center' ? alignRaw : 'left';
    return { key, label, align };
  }),
);
const tableRows = computed<string[][]>(() =>
  asArray(rawProps.value.rows).map((row) => {
    if (Array.isArray(row)) {
      return tableColumns.value.map((_, cIdx) => asString(row[cIdx], '—'));
    }
    const rec = asRecord(row);
    if (!rec) return tableColumns.value.map(() => '—');
    return tableColumns.value.map((col) => asString(rec[col.key] ?? rec[col.label], '—'));
  }),
);

/* ---------- Chart (Pure SVG, zero inline style) ---------- */
interface ChartDatum {
  label: string;
  value: number;
  unit: string;
  colorIndex: number;
}
const chartKind = computed<'bar' | 'donut'>(() => {
  const k = asString(rawProps.value.kind, 'bar').toLowerCase();
  return k === 'donut' || k === 'pie' ? 'donut' : 'bar';
});
const chartSeries = computed<ChartDatum[]>(() => {
  const raw = asArray(rawProps.value.series ?? rawProps.value.data ?? rawProps.value.items);
  return raw
    .map((entry, idx): ChartDatum | null => {
      const rec = asRecord(entry);
      if (!rec) return null;
      const label = asString(rec.label ?? rec.name ?? rec.title, `项${idx + 1}`);
      const value = Math.max(0, asNumber(rec.value ?? rec.amount ?? rec.count) ?? 0);
      const unit = asString(rec.unit);
      return { label, value, unit, colorIndex: (idx % 6) + 1 };
    })
    .filter((entry): entry is ChartDatum => entry !== null);
});
const chartMax = computed(() => Math.max(1, ...chartSeries.value.map((d) => d.value)));
const chartBarSvgHeight = computed(() => Math.max(40, chartSeries.value.length * 30 + 8));
const chartBarViewBox = computed(() => `0 0 320 ${chartBarSvgHeight.value}`);
const chartTotal = computed(() => chartSeries.value.reduce((acc, item) => acc + item.value, 0));
const DONUT_RADIUS = 40;
const DONUT_CIRCUMFERENCE = 2 * Math.PI * DONUT_RADIUS;
const donutSegments = computed(() => {
  const total = chartTotal.value > 0 ? chartTotal.value : 1;
  let offset = 0;
  return chartSeries.value.map((item) => {
    const segLen = (item.value / total) * DONUT_CIRCUMFERENCE;
    const dashArray = `${segLen.toFixed(2)} ${Math.max(0, DONUT_CIRCUMFERENCE - segLen).toFixed(2)}`;
    const dashOffset = (-offset).toFixed(2);
    offset += segLen;
    return { ...item, dashArray, dashOffset };
  });
});

/* ---------- Timeline ---------- */
const timelineItems = computed(() =>
  asArray(rawProps.value.items)
    .map((item) => {
      if (typeof item === 'string') {
        return { title: item, time: '', description: '', status: 'pending' };
      }
      const rec = asRecord(item);
      if (!rec) return null;
      const statusRaw = asString(rec.status, 'pending').toLowerCase();
      const status = ['done', 'active', 'pending', 'warning', 'error'].includes(statusRaw)
        ? statusRaw
        : 'pending';
      return {
        title: asString(rec.title ?? rec.label, '步骤'),
        time: asString(rec.time ?? rec.date),
        description: asString(rec.description ?? rec.detail ?? rec.text),
        status,
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null),
);

/* ---------- Slider ---------- */
const sliderMin = computed(() => asNumber(rawProps.value.min) ?? 0);
const sliderMax = computed(() => {
  const m = asNumber(rawProps.value.max) ?? 100;
  return m > sliderMin.value ? m : sliderMin.value + 100;
});
const sliderStep = computed(() => Math.max(0.01, asNumber(rawProps.value.step) ?? 1));
const sliderValue = ref<number>(
  asNumber(rawProps.value.value ?? rawProps.value.defaultValue) ?? sliderMin.value,
);
watch(
  () => rawProps.value.value ?? rawProps.value.defaultValue,
  (next) => {
    const num = asNumber(next);
    if (num !== undefined) sliderValue.value = num;
  },
);
function onSliderCommit(): void {
  const actionType = isAllowedAction(rawProps.value.action)
    ? (rawProps.value.action as GenUiActionType)
    : 'refine_query';
  const name = asString(rawProps.value.name, 'value');
  emitSafe(actionType, {
    payload: {
      name,
      value: sliderValue.value,
      label: asString(rawProps.value.label),
      unit: asString(rawProps.value.unit),
    },
  });
}

/* ---------- RadioGroup & CheckboxGroup ---------- */
const selectOptions = computed(() => normalizeOptions(rawProps.value.options));
const radioValue = ref<string>(asString(rawProps.value.value ?? rawProps.value.defaultValue));
watch(
  () => rawProps.value.value,
  (next) => {
    if (typeof next === 'string') radioValue.value = next;
  },
);
function onRadioSelect(val: string): void {
  radioValue.value = val;
  const act = rawProps.value.action;
  if (isAllowedAction(act) || asBoolean(rawProps.value.autoSubmit, false)) {
    emitSafe(isAllowedAction(act) ? act : 'refine_query', {
      payload: { name: asString(rawProps.value.name, 'choice'), value: val },
    });
  }
}

const checkboxValues = ref<string[]>(
  asArray(rawProps.value.value ?? rawProps.value.defaultValue)
    .map((v) => asString(v))
    .filter(Boolean),
);
watch(
  () => rawProps.value.value,
  (next) => {
    if (Array.isArray(next)) {
      checkboxValues.value = next.map((v) => asString(v)).filter(Boolean);
    }
  },
);
function toggleCheckboxOption(val: string): void {
  const idx = checkboxValues.value.indexOf(val);
  if (idx >= 0) checkboxValues.value.splice(idx, 1);
  else checkboxValues.value.push(val);
  const act = rawProps.value.action;
  if (isAllowedAction(act) || asBoolean(rawProps.value.autoSubmit, false)) {
    emitSafe(isAllowedAction(act) ? act : 'refine_query', {
      payload: {
        name: asString(rawProps.value.name, 'choices'),
        values: [...checkboxValues.value],
      },
    });
  }
}

/* ---------- DynamicForm ---------- */
interface FormFieldDef {
  name: string;
  label: string;
  type: 'text' | 'number' | 'select' | 'radio' | 'checkbox' | 'slider';
  placeholder: string;
  options: ReturnType<typeof normalizeOptions>;
  min: number;
  max: number;
  step: number;
}
const formFields = computed<FormFieldDef[]>(() =>
  asArray(rawProps.value.fields)
    .map((f, idx): FormFieldDef | null => {
      const rec = asRecord(f);
      if (!rec) return null;
      const name = asString(rec.name, `field_${idx}`);
      const typeRaw = asString(rec.type, 'text').toLowerCase();
      const type = (
        ['text', 'number', 'select', 'radio', 'checkbox', 'slider'].includes(typeRaw)
          ? typeRaw
          : 'text'
      ) as FormFieldDef['type'];
      return {
        name,
        label: asString(rec.label, name),
        type,
        placeholder: asString(rec.placeholder, `请输入${asString(rec.label, name)}`),
        options: normalizeOptions(rec.options),
        min: asNumber(rec.min) ?? 0,
        max: asNumber(rec.max) ?? 100,
        step: asNumber(rec.step) ?? 1,
      };
    })
    .filter((entry): entry is FormFieldDef => entry !== null),
);
const formValues = reactive<Record<string, unknown>>({});
watch(
  () => rawProps.value.fields,
  (fieldsRaw) => {
    for (const f of asArray(fieldsRaw)) {
      const rec = asRecord(f);
      if (!rec) continue;
      const name = asString(rec.name);
      if (!name || name in formValues) continue;
      const initVal = rec.value ?? rec.defaultValue;
      if (initVal !== undefined) {
        formValues[name] = initVal;
      } else if (asString(rec.type) === 'checkbox') {
        formValues[name] = [];
      } else if (asString(rec.type) === 'slider') {
        formValues[name] = asNumber(rec.min) ?? 0;
      } else {
        formValues[name] = '';
      }
    }
  },
  { immediate: true },
);
function onFormToggleCheck(fieldName: string, optVal: string): void {
  const cur = Array.isArray(formValues[fieldName]) ? [...(formValues[fieldName] as string[])] : [];
  const pos = cur.indexOf(optVal);
  if (pos >= 0) cur.splice(pos, 1);
  else cur.push(optVal);
  formValues[fieldName] = cur;
}
function onDynamicFormSubmit(): void {
  const actionType = isAllowedAction(rawProps.value.action)
    ? (rawProps.value.action as GenUiActionType)
    : 'clarify_submit';
  const summaryParts = formFields.value
    .map((f) => {
      const v = formValues[f.name];
      if (Array.isArray(v)) return v.length ? `${f.label}:${v.join('、')}` : '';
      const str = asString(v).trim();
      return str ? `${f.label}:${str}` : '';
    })
    .filter(Boolean);
  emitSafe(actionType, {
    payload: {
      values: { ...formValues },
      summary: summaryParts.join('；'),
    },
  });
}

/* ---------- Calculator (Interactive budget / unit-price) ---------- */
interface CalcItemDef {
  key: string;
  label: string;
  skuKey: string;
  inlinePriceCent: number;
  initialQty: number;
  unitCount: number;
}
const calcRawItems = computed<CalcItemDef[]>(() =>
  asArray(rawProps.value.items)
    .map((entry, idx): CalcItemDef | null => {
      const rec = asRecord(entry);
      if (!rec) return null;
      const skuKey = resolveSkuKey(rec.skuRef, rec.skuId);
      const priceCent =
        asNumber(rec.priceCent ?? rec.unitPriceCent) ??
        (asNumber(rec.price) !== undefined ? Math.round((asNumber(rec.price) ?? 0) * 100) : 0);
      return {
        key: `${idx}_${skuKey || asString(rec.name ?? rec.label, 'item')}`,
        label: asString(rec.label ?? rec.title ?? rec.name, `项目 ${idx + 1}`),
        skuKey,
        inlinePriceCent: Math.max(0, Math.round(priceCent)),
        initialQty: Math.max(0, Math.round(asNumber(rec.quantity ?? rec.qty) ?? 1)),
        unitCount: Math.max(1, Math.round(asNumber(rec.unitCount ?? rec.units) ?? 1)),
      };
    })
    .filter((entry): entry is CalcItemDef => entry !== null),
);
const calcSkuKeys = computed(() => calcRawItems.value.map((i) => i.skuKey).filter(Boolean));
const calcSkuMap = useDataMap(componentProps.store, () => calcSkuKeys.value);
const calcQtyState = reactive<Record<string, number>>({});
const calcDivisor = ref<number>(
  Math.max(1, Math.round(asNumber(rawProps.value.peopleCount ?? rawProps.value.days) ?? 1)),
);
watch(
  calcRawItems,
  (items) => {
    for (const item of items) {
      if (!(item.key in calcQtyState)) calcQtyState[item.key] = item.initialQty;
    }
  },
  { immediate: true },
);
const calcRows = computed(() =>
  calcRawItems.value.map((item) => {
    const qty = calcQtyState[item.key] ?? item.initialQty;
    const sku = item.skuKey ? parseHydratedSku(calcSkuMap.value[item.skuKey]) : null;
    const unitCent = sku?.priceCent !== undefined ? sku.priceCent : item.inlinePriceCent;
    const label = sku?.hydrated && sku.title !== '核验中…' ? sku.title : item.label;
    const subtotalCent = unitCent * qty;
    const perUnitCent = Math.round(unitCent / item.unitCount);
    return { ...item, label, qty, unitCent, subtotalCent, perUnitCent };
  }),
);
const calcTotalCent = computed(() => calcRows.value.reduce((sum, r) => sum + r.subtotalCent, 0));
const calcBudgetCent = computed(() => asNumber(rawProps.value.budgetCent));
const calcRemainingCent = computed(() =>
  calcBudgetCent.value !== undefined ? calcBudgetCent.value - calcTotalCent.value : undefined,
);
const calcPerShareCent = computed(() =>
  Math.round(calcTotalCent.value / Math.max(1, calcDivisor.value)),
);
function stepCalcQty(key: string, delta: number, fallback: number): void {
  const next = Math.max(0, Math.min(99, (calcQtyState[key] ?? fallback) + delta));
  calcQtyState[key] = next;
}

/* ---------- EvidenceCitation (Zero <a> links, expandable <details>) ---------- */
interface CitationView {
  title: string;
  snippet: string;
  meta: string;
}
const citationRefKey = computed(() => {
  const direct = asString(rawProps.value.docRef ?? rawProps.value.citationRef).trim();
  if (direct) return direct;
  const docId = asString(rawProps.value.documentId).trim();
  return docId ? `citation:${docId}` : '';
});
const citationData = useDataRef(componentProps.store, () => citationRefKey.value);
const citationEntries = computed<CitationView[]>(() => {
  const raw = citationData.value;
  if (Array.isArray(raw)) {
    return raw
      .map((entry, idx): CitationView | null => {
        const rec = asRecord(entry);
        if (!rec) return null;
        return {
          title: asString(rec.title, `参考依据 ${idx + 1}`),
          snippet: asString(rec.snippet ?? rec.content, '已核验门店/平台公开说明'),
          meta: asString(rec.documentId),
        };
      })
      .filter((e): e is CitationView => e !== null);
  }
  const rec = asRecord(raw);
  const title = asString(rec?.title ?? rawProps.value.title, '门店知识依据');
  const snippet = asString(
    rec?.snippet ?? rawProps.value.snippet ?? rawProps.value.text,
    rec?.documentVersion
      ? `文档版本 v${asString(rec.documentVersion)} · 片段 ${asString(rec.chunkId ?? rawProps.value.chunkId, '-')}`
      : '已通过服务端知识库检索核验',
  );
  const metaParts = [
    asString(rec?.documentId ?? rawProps.value.documentId),
    rec?.score !== undefined ? `匹配度 ${Math.round(Number(rec.score) * 100)}%` : '',
  ].filter(Boolean);
  return [{ title, snippet, meta: metaParts.join(' · ') }];
});
</script>

<template>
  <figure v-if="nodeType === 'Image'" class="genui-image-wrap">
    <div :class="imageFrameClasses">
      <img
        :src="safeImageSrc"
        :alt="asString(rawProps.alt, '导购展示图')"
        loading="lazy"
        decoding="async"
        @load="imgLoaded = true"
        @error="imgBroken = true"
      />
    </div>
    <figcaption v-if="asString(rawProps.caption)" class="genui-image-caption">
      {{ asString(rawProps.caption) }}
    </figcaption>
  </figure>

  <article
    v-else-if="nodeType === 'MediaText'"
    :class="['genui-media-text', mediaTextReversed ? 'is-reversed' : '']"
  >
    <div v-if="rawProps.src || rawProps.imageUrl || rawProps.image" class="genui-media-thumb">
      <img
        :src="resolveSafeImageUrl(rawProps.src ?? rawProps.imageUrl ?? rawProps.image)"
        :alt="asString(rawProps.alt ?? rawProps.title, '图文配图')"
        loading="lazy"
        decoding="async"
        @error="onImgFallback"
      />
    </div>
    <div class="genui-media-copy">
      <span v-if="asString(rawProps.badge ?? rawProps.tag)" class="genui-badge">
        {{ asString(rawProps.badge ?? rawProps.tag) }}
      </span>
      <h4 v-if="asString(rawProps.title)" class="genui-media-title">
        {{ asString(rawProps.title) }}
      </h4>
      <p v-if="asString(rawProps.text ?? rawProps.description)" class="genui-media-desc">
        {{ asString(rawProps.text ?? rawProps.description) }}
      </p>
      <slot />
    </div>
  </article>

  <section v-else-if="nodeType === 'Carousel'" class="genui-carousel">
    <header v-if="asString(rawProps.title)" class="genui-carousel-head">
      <h4 class="genui-section-title">{{ asString(rawProps.title) }}</h4>
      <div class="genui-carousel-controls">
        <button
          type="button"
          class="genui-carousel-btn"
          aria-label="向左滑动"
          @click="scrollCarousel(-1)"
        >
          ‹
        </button>
        <button
          type="button"
          class="genui-carousel-btn"
          aria-label="向右滑动"
          @click="scrollCarousel(1)"
        >
          ›
        </button>
      </div>
    </header>
    <div ref="carouselTrackRef" class="genui-carousel-track" tabindex="0">
      <article v-for="(item, idx) in carouselItems" :key="idx" class="genui-carousel-slide">
        <img
          :src="item.src"
          :alt="item.title || '轮播商品图'"
          loading="lazy"
          decoding="async"
          class="genui-carousel-img"
          @error="onImgFallback"
        />
        <span v-if="item.badge" class="genui-badge">{{ item.badge }}</span>
        <strong v-if="item.title" class="genui-carousel-title">{{ item.title }}</strong>
        <p v-if="item.text" class="genui-carousel-desc">{{ item.text }}</p>
      </article>
      <slot />
    </div>
  </section>

  <section v-else-if="nodeType === 'DataTable'" class="genui-table-card">
    <h4 v-if="asString(rawProps.title)" class="genui-section-title">
      {{ asString(rawProps.title) }}
    </h4>
    <div class="genui-table-wrap">
      <table v-if="tableColumns.length > 0" class="genui-table">
        <thead>
          <tr>
            <th
              v-for="(col, cIdx) in tableColumns"
              :key="cIdx"
              :class="`is-align-${col.align}`"
              scope="col"
            >
              {{ col.label }}
            </th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="tableRows.length === 0">
            <td :colspan="tableColumns.length" class="genui-table-empty">
              {{ asString(rawProps.emptyText, '暂无数据') }}
            </td>
          </tr>
          <tr v-for="(row, rIdx) in tableRows" :key="rIdx">
            <td
              v-for="(cell, cIdx) in row"
              :key="cIdx"
              :class="`is-align-${tableColumns[cIdx]?.align ?? 'left'}`"
            >
              {{ cell }}
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>

  <section v-else-if="nodeType === 'Chart'" class="genui-chart-card">
    <h4 v-if="asString(rawProps.title)" class="genui-section-title">
      {{ asString(rawProps.title) }}
    </h4>
    <div v-if="chartSeries.length === 0" class="genui-empty-hint">暂无图表数据</div>
    <svg
      v-else-if="chartKind === 'bar'"
      class="genui-chart-svg"
      :viewBox="chartBarViewBox"
      role="img"
      :aria-label="asString(rawProps.title, '柱状图')"
    >
      <g v-for="(item, idx) in chartSeries" :key="idx">
        <text x="0" :y="idx * 30 + 18" class="genui-svg-label">
          {{ item.label.length > 7 ? `${item.label.slice(0, 7)}…` : item.label }}
        </text>
        <rect x="96" :y="idx * 30 + 6" width="156" height="16" rx="4" class="genui-svg-track" />
        <rect
          x="96"
          :y="idx * 30 + 6"
          :width="Math.max(4, Math.round((item.value / chartMax) * 156))"
          height="16"
          rx="4"
          :class="`genui-chart-fill-${item.colorIndex}`"
        />
        <text x="260" :y="idx * 30 + 18" class="genui-svg-value">
          {{ item.value }}{{ item.unit }}
        </text>
      </g>
    </svg>
    <div v-else class="genui-donut-layout">
      <svg
        class="genui-donut-svg"
        viewBox="0 0 120 120"
        role="img"
        :aria-label="asString(rawProps.title, '占比环形图')"
      >
        <circle
          cx="60"
          cy="60"
          r="40"
          fill="none"
          stroke-width="16"
          class="genui-svg-donut-track"
        />
        <circle
          v-for="(seg, idx) in donutSegments"
          :key="idx"
          cx="60"
          cy="60"
          r="40"
          fill="none"
          stroke-width="16"
          transform="rotate(-90 60 60)"
          :stroke-dasharray="seg.dashArray"
          :stroke-dashoffset="seg.dashOffset"
          :class="`genui-chart-stroke-${seg.colorIndex}`"
        />
        <text x="60" y="64" text-anchor="middle" class="genui-svg-donut-center">
          {{ chartTotal }}
        </text>
      </svg>
      <ul class="genui-chart-legend">
        <li v-for="(seg, idx) in donutSegments" :key="idx" class="genui-chart-legend-item">
          <span :class="['genui-chart-dot', `genui-chart-dot-${seg.colorIndex}`]" />
          <span class="genui-chart-legend-name">{{ seg.label }}</span>
          <strong class="genui-chart-legend-val">{{ seg.value }}{{ seg.unit }}</strong>
        </li>
      </ul>
    </div>
  </section>

  <div v-else-if="nodeType === 'Metric'" :class="['genui-metric', toneModifier(rawProps.tone)]">
    <span class="genui-metric-label">{{ asString(rawProps.label, '指标') }}</span>
    <div class="genui-metric-val-row">
      <strong class="genui-metric-val">{{ asString(rawProps.value, '—') }}</strong>
      <span v-if="asString(rawProps.unit)" class="genui-metric-unit">{{
        asString(rawProps.unit)
      }}</span>
    </div>
    <span
      v-if="asString(rawProps.delta ?? rawProps.trend ?? rawProps.caption)"
      class="genui-metric-sub"
    >
      {{ asString(rawProps.delta ?? rawProps.trend ?? rawProps.caption) }}
    </span>
  </div>

  <section v-else-if="nodeType === 'Timeline'" class="genui-timeline-card">
    <h4 v-if="asString(rawProps.title)" class="genui-section-title">
      {{ asString(rawProps.title) }}
    </h4>
    <ol class="genui-timeline">
      <li
        v-for="(item, idx) in timelineItems"
        :key="idx"
        :class="['genui-timeline-item', `is-status-${item.status}`]"
      >
        <span class="genui-timeline-dot" aria-hidden="true" />
        <div class="genui-timeline-body">
          <div class="genui-timeline-top">
            <strong class="genui-timeline-title">{{ item.title }}</strong>
            <span v-if="item.time" class="genui-timeline-time">{{ item.time }}</span>
          </div>
          <p v-if="item.description" class="genui-timeline-desc">{{ item.description }}</p>
        </div>
      </li>
    </ol>
  </section>

  <div v-else-if="nodeType === 'Slider'" class="genui-control-card">
    <div class="genui-control-head">
      <label class="genui-control-label" :for="`slider-${node.id}`">
        {{ asString(rawProps.label, '条件范围') }}
      </label>
      <strong class="genui-control-val"> {{ sliderValue }}{{ asString(rawProps.unit) }} </strong>
    </div>
    <input
      :id="`slider-${node.id}`"
      v-model.number="sliderValue"
      type="range"
      class="genui-range-input"
      :min="sliderMin"
      :max="sliderMax"
      :step="sliderStep"
      @change="onSliderCommit"
    />
    <div class="genui-range-bounds">
      <span>{{ sliderMin }}{{ asString(rawProps.unit) }}</span>
      <span>{{ sliderMax }}{{ asString(rawProps.unit) }}</span>
    </div>
  </div>

  <fieldset v-else-if="nodeType === 'RadioGroup'" class="genui-control-card genui-fieldset">
    <legend v-if="asString(rawProps.label)" class="genui-control-label">
      {{ asString(rawProps.label) }}
    </legend>
    <div class="genui-option-group">
      <label
        v-for="opt in selectOptions"
        :key="opt.value"
        :class="['genui-option-pill', radioValue === opt.value ? 'is-selected' : '']"
      >
        <input
          type="radio"
          class="sr-only"
          :name="`radio-${node.id}`"
          :value="opt.value"
          :checked="radioValue === opt.value"
          @change="onRadioSelect(opt.value)"
        />
        <span>{{ opt.label }}</span>
      </label>
    </div>
  </fieldset>

  <fieldset v-else-if="nodeType === 'CheckboxGroup'" class="genui-control-card genui-fieldset">
    <legend v-if="asString(rawProps.label)" class="genui-control-label">
      {{ asString(rawProps.label) }}
    </legend>
    <div class="genui-option-group">
      <label
        v-for="opt in selectOptions"
        :key="opt.value"
        :class="['genui-option-pill', checkboxValues.includes(opt.value) ? 'is-selected' : '']"
      >
        <input
          type="checkbox"
          class="sr-only"
          :value="opt.value"
          :checked="checkboxValues.includes(opt.value)"
          @change="toggleCheckboxOption(opt.value)"
        />
        <span>{{ opt.label }}</span>
      </label>
    </div>
  </fieldset>

  <form
    v-else-if="nodeType === 'DynamicForm'"
    class="genui-form-card"
    @submit.prevent="onDynamicFormSubmit"
  >
    <h4 v-if="asString(rawProps.title ?? rawProps.prompt)" class="genui-section-title">
      {{ asString(rawProps.title ?? rawProps.prompt) }}
    </h4>
    <div class="genui-form-fields">
      <div v-for="field in formFields" :key="field.name" class="genui-form-field">
        <label class="genui-control-label" :for="`df-${node.id}-${field.name}`">
          {{ field.label }}
        </label>
        <select
          v-if="field.type === 'select'"
          :id="`df-${node.id}-${field.name}`"
          v-model="formValues[field.name]"
          class="genui-input"
        >
          <option value="">请选择</option>
          <option v-for="opt in field.options" :key="opt.value" :value="opt.value">
            {{ opt.label }}
          </option>
        </select>
        <div v-else-if="field.type === 'radio'" class="genui-option-group">
          <label
            v-for="opt in field.options"
            :key="opt.value"
            :class="[
              'genui-option-pill',
              formValues[field.name] === opt.value ? 'is-selected' : '',
            ]"
          >
            <input
              type="radio"
              class="sr-only"
              :name="`df-${node.id}-${field.name}`"
              :value="opt.value"
              :checked="formValues[field.name] === opt.value"
              @change="formValues[field.name] = opt.value"
            />
            <span>{{ opt.label }}</span>
          </label>
        </div>
        <div v-else-if="field.type === 'checkbox'" class="genui-option-group">
          <label
            v-for="opt in field.options"
            :key="opt.value"
            :class="[
              'genui-option-pill',
              Array.isArray(formValues[field.name]) &&
              (formValues[field.name] as string[]).includes(opt.value)
                ? 'is-selected'
                : '',
            ]"
          >
            <input
              type="checkbox"
              class="sr-only"
              :checked="
                Array.isArray(formValues[field.name]) &&
                (formValues[field.name] as string[]).includes(opt.value)
              "
              @change="onFormToggleCheck(field.name, opt.value)"
            />
            <span>{{ opt.label }}</span>
          </label>
        </div>
        <div v-else-if="field.type === 'slider'" class="genui-slider-inline">
          <input
            :id="`df-${node.id}-${field.name}`"
            v-model.number="formValues[field.name]"
            type="range"
            class="genui-range-input"
            :min="field.min"
            :max="field.max"
            :step="field.step"
          />
          <strong class="genui-control-val">{{ formValues[field.name] }}</strong>
        </div>
        <input
          v-else
          :id="`df-${node.id}-${field.name}`"
          v-model="formValues[field.name]"
          :type="field.type === 'number' ? 'number' : 'text'"
          class="genui-input"
          :placeholder="field.placeholder"
        />
      </div>
    </div>
    <div class="genui-form-actions">
      <button type="submit" class="genui-btn genui-btn--primary">
        {{ asString(rawProps.submitLabel, '确认提交') }}
      </button>
    </div>
  </form>

  <section v-else-if="nodeType === 'Calculator'" class="genui-calc-card">
    <header class="genui-calc-head">
      <h4 class="genui-section-title">{{ asString(rawProps.title, '预算与单价测算') }}</h4>
      <div class="genui-calc-divisor">
        <span>分摊份数</span>
        <button
          type="button"
          class="genui-stepper-btn"
          aria-label="减少份数"
          @click="calcDivisor = Math.max(1, calcDivisor - 1)"
        >
          −
        </button>
        <strong class="genui-tabular">{{ calcDivisor }}</strong>
        <button
          type="button"
          class="genui-stepper-btn"
          aria-label="增加份数"
          @click="calcDivisor = Math.min(99, calcDivisor + 1)"
        >
          +
        </button>
      </div>
    </header>
    <ul class="genui-calc-list">
      <li v-for="row in calcRows" :key="row.key" class="genui-calc-row">
        <div class="genui-calc-copy">
          <strong class="genui-calc-name">{{ row.label }}</strong>
          <small class="genui-calc-unit">
            单价 {{ formatCent(row.unitCent) }}
            <template v-if="row.unitCount > 1">
              · 折合 {{ formatCent(row.perUnitCent) }}/份</template
            >
          </small>
        </div>
        <div class="genui-calc-stepper">
          <button
            type="button"
            class="genui-stepper-btn"
            :aria-label="`减少 ${row.label} 数量`"
            @click="stepCalcQty(row.key, -1, row.initialQty)"
          >
            −
          </button>
          <span class="genui-tabular">{{ row.qty }}</span>
          <button
            type="button"
            class="genui-stepper-btn"
            :aria-label="`增加 ${row.label} 数量`"
            @click="stepCalcQty(row.key, 1, row.initialQty)"
          >
            +
          </button>
        </div>
        <strong class="genui-calc-sub genui-tabular">{{ formatCent(row.subtotalCent) }}</strong>
      </li>
    </ul>
    <footer class="genui-calc-foot">
      <div class="genui-calc-metric">
        <span>预估合计</span>
        <strong class="genui-price-val genui-tabular">{{ formatCent(calcTotalCent) }}</strong>
      </div>
      <div v-if="calcDivisor > 1" class="genui-calc-metric">
        <span>每份均摊</span>
        <strong class="genui-tabular">{{ formatCent(calcPerShareCent) }}</strong>
      </div>
      <div v-if="calcRemainingCent !== undefined" class="genui-calc-metric">
        <span>{{ calcRemainingCent >= 0 ? '预算结余' : '超出预算' }}</span>
        <strong
          :class="['genui-tabular', calcRemainingCent >= 0 ? 'is-tone-success' : 'is-tone-danger']"
        >
          {{ formatCent(Math.abs(calcRemainingCent)) }}
        </strong>
      </div>
    </footer>
  </section>

  <div v-else class="genui-citation-group">
    <details v-for="(cit, idx) in citationEntries" :key="idx" class="citation-chip genui-citation">
      <summary>
        <span class="citation-book-badge" aria-hidden="true">源</span>
        <span class="citation-title-text">{{ cit.title }}</span>
        <span v-if="cit.meta" class="genui-citation-meta">{{ cit.meta }}</span>
        <span class="citation-chevron" aria-hidden="true">▾</span>
      </summary>
      <p>{{ cit.snippet }}</p>
    </details>
  </div>
</template>
