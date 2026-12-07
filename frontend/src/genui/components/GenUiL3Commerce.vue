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
  extractSkuIdFromRef,
  formatCent,
  normalizeOptions,
  parseHydratedSku,
  resolveSkuKey,
  useDataMap,
  useDataRef,
} from './shared';

defineOptions({ name: 'GenUiL3Commerce' });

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

/* ---------- ProductCard ---------- */
const cardSkuKey = computed(() => resolveSkuKey(rawProps.value.skuRef, rawProps.value.skuId));
const cardSkuRaw = useDataRef(componentProps.store, () =>
  nodeType.value === 'ProductCard' ? cardSkuKey.value : '',
);
const cardSku = computed(() =>
  parseHydratedSku(
    cardSkuRaw.value,
    extractSkuIdFromRef(rawProps.value.skuRef, rawProps.value.skuId),
  ),
);
const cardQuantity = computed(() =>
  Math.max(1, Math.round(asNumber(rawProps.value.quantity) ?? 1)),
);
const cardSelected = ref<boolean>(asBoolean(rawProps.value.selected, true));
watch(
  () => rawProps.value.selected,
  (next) => {
    if (typeof next === 'boolean') cardSelected.value = next;
  },
);
function onToggleCardSku(): void {
  cardSelected.value = !cardSelected.value;
  emitSafe('toggle_sku', {
    skuId: cardSku.value.skuId || undefined,
    productId: cardSku.value.productId || undefined,
    payload: {
      skuRef: cardSkuKey.value,
      selected: cardSelected.value,
      quantity: cardQuantity.value,
    },
  });
}
function onOpenCardProduct(): void {
  emitSafe('open_product', {
    skuId: cardSku.value.skuId || undefined,
    productId: cardSku.value.productId || undefined,
    payload: { skuRef: cardSkuKey.value },
  });
}

/* ---------- ProductComparison ---------- */
const comparisonSkuKeys = computed(() =>
  nodeType.value === 'ProductComparison'
    ? asArray(rawProps.value.skuRefs)
        .map((r) => resolveSkuKey(r))
        .filter(Boolean)
    : [],
);
const comparisonSkuMap = useDataMap(componentProps.store, () => comparisonSkuKeys.value);
const comparisonSkus = computed(() =>
  comparisonSkuKeys.value.map((key) => ({
    key,
    sku: parseHydratedSku(comparisonSkuMap.value[key], extractSkuIdFromRef(key)),
  })),
);
const comparisonAttributeKeys = computed(() => {
  const keys = new Set<string>();
  for (const entry of comparisonSkus.value) {
    for (const k of Object.keys(entry.sku.attributes)) keys.add(k);
  }
  return [...keys].slice(0, 6);
});

/* ---------- BudgetChart ---------- */
const budgetProposalKey = computed(() => {
  if (nodeType.value !== 'BudgetChart') return '';
  const refStr = asString(rawProps.value.proposalRef).trim();
  if (!refStr) return '';
  return refStr.startsWith('proposal:') ? refStr : `proposal:${refStr}`;
});
const budgetProposalRaw = useDataRef(componentProps.store, () => budgetProposalKey.value);
const budgetNumbers = computed(() => {
  const pRec = asRecord(budgetProposalRaw.value);
  const budgetCent = Math.max(0, asNumber(pRec?.budgetCent ?? rawProps.value.budgetCent) ?? 0);
  const explicitSpent = asNumber(
    pRec?.totalCent ?? pRec?.totalPriceCent ?? rawProps.value.spentCent ?? rawProps.value.usedCent,
  );
  let spentCent = Math.max(0, explicitSpent ?? 0);
  if (spentCent === 0) {
    const segments = asArray(rawProps.value.segments);
    let sum = 0;
    for (const seg of segments) {
      const rec = asRecord(seg);
      if (!rec) continue;
      const lbl = asString(rec.label).trim();
      if (lbl === '结余' || lbl === '剩余' || lbl === '剩余预算') continue;
      sum += Math.max(0, asNumber(rec.amountCent ?? rec.value) ?? 0);
    }
    if (sum > 0) spentCent = sum;
  }
  const diffCent = budgetCent - spentCent;
  const remainingCent =
    diffCent >= 0 ? Math.max(0, asNumber(rawProps.value.remainingCent) ?? diffCent) : 0;
  const overCent = diffCent < 0 ? Math.abs(diffCent) : 0;
  const ratio = budgetCent > 0 ? Math.min(1, spentCent / budgetCent) : spentCent > 0 ? 1 : 0;
  const spentWidth = Math.max(spentCent > 0 ? 8 : 0, Math.round(ratio * 320));
  const pct = budgetCent > 0 ? Math.round((spentCent / budgetCent) * 100) : 0;
  return { budgetCent, spentCent, remainingCent, overCent, spentWidth, pct };
});

/* ---------- ShoppingPlan ---------- */
const planSteps = computed(() =>
  asArray(rawProps.value.steps)
    .map((step, idx) => {
      if (typeof step === 'string') {
        return {
          title: step,
          detail: '',
          budgetCent: undefined as number | undefined,
          status: 'pending',
          index: idx + 1,
        };
      }
      const rec = asRecord(step);
      if (!rec) return null;
      const statusRaw = asString(rec.status, 'pending').toLowerCase();
      const status = ['done', 'active', 'pending'].includes(statusRaw) ? statusRaw : 'pending';
      return {
        title: asString(rec.title ?? rec.name, `步骤 ${idx + 1}`),
        detail: asString(rec.detail ?? rec.description ?? rec.text),
        budgetCent: asNumber(rec.budgetCent),
        status,
        index: idx + 1,
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null),
);

/* ---------- ShoppingChecklist ---------- */
interface ChecklistItemDef {
  id: string;
  skuKey: string;
  skuId: string;
  fallbackLabel: string;
  quantity: number;
  defaultChecked: boolean;
  note: string;
}
const checklistDefs = computed<ChecklistItemDef[]>(() =>
  nodeType.value === 'ShoppingChecklist'
    ? asArray(rawProps.value.items)
        .map((entry, idx): ChecklistItemDef | null => {
          const rec = asRecord(entry);
          if (!rec) return null;
          const skuKey = resolveSkuKey(rec.skuRef, rec.skuId);
          const skuId = extractSkuIdFromRef(rec.skuRef, rec.skuId);
          return {
            id: skuKey || `item_${idx}`,
            skuKey,
            skuId,
            fallbackLabel: asString(rec.label ?? rec.title, '核验中…'),
            quantity: Math.max(1, Math.round(asNumber(rec.quantity) ?? 1)),
            defaultChecked: asBoolean(rec.checked, true),
            note: asString(rec.note ?? rec.reason),
          };
        })
        .filter((e): e is ChecklistItemDef => e !== null)
    : [],
);
const checklistSkuMap = useDataMap(componentProps.store, () =>
  checklistDefs.value.map((i) => i.skuKey).filter(Boolean),
);
const checklistChecked = reactive<Record<string, boolean>>({});
watch(
  checklistDefs,
  (items) => {
    for (const item of items) {
      if (!(item.id in checklistChecked)) checklistChecked[item.id] = item.defaultChecked;
    }
  },
  { immediate: true },
);
const checklistRows = computed(() =>
  checklistDefs.value.map((item) => {
    const sku = item.skuKey
      ? parseHydratedSku(checklistSkuMap.value[item.skuKey], item.skuId)
      : null;
    const checked = checklistChecked[item.id] ?? item.defaultChecked;
    return {
      ...item,
      checked,
      title: sku ? sku.title : item.fallbackLabel,
      priceCent: sku?.priceCent,
      available: sku?.available,
      hydrated: sku ? sku.hydrated : false,
    };
  }),
);
const checklistSummary = computed(() => {
  const active = checklistRows.value.filter((r) => r.checked);
  const allHydrated = active.every((r) => r.priceCent !== undefined);
  const totalCent = active.reduce((sum, r) => sum + (r.priceCent ?? 0) * r.quantity, 0);
  return { count: active.length, allHydrated, totalCent };
});
function onToggleChecklistItem(item: (typeof checklistRows.value)[number]): void {
  const next = !item.checked;
  checklistChecked[item.id] = next;
  if (item.skuId || item.skuKey) {
    emitSafe('toggle_sku', {
      skuId: item.skuId || undefined,
      payload: { skuRef: item.skuKey, checked: next, quantity: item.quantity },
    });
  }
}

/* ---------- ClarificationForm ---------- */
const clarifyChips = computed(() =>
  asArray(rawProps.value.chips ?? rawProps.value.quickChips)
    .map((c) => asString(c).trim())
    .filter(Boolean),
);
const selectedClarifyChips = ref<string[]>([]);
const clarifyFields = computed(() =>
  asArray(rawProps.value.fields)
    .map((f, idx) => {
      const rec = asRecord(f);
      if (!rec) return null;
      const name = asString(rec.name, `q_${idx}`);
      if (!name || name === '__proto__' || name === 'constructor' || name === 'prototype')
        return null;
      const typeRaw = asString(rec.type, 'text').toLowerCase();
      const type = ['text', 'number', 'radio', 'checkbox', 'select'].includes(typeRaw)
        ? typeRaw
        : 'text';
      return {
        name,
        label: asString(rec.label, name),
        type,
        placeholder: asString(rec.placeholder, `填写${asString(rec.label, name)}`),
        options: normalizeOptions(rec.options),
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null),
);
const clarifyValues = reactive<Record<string, unknown>>({});
watch(
  () => rawProps.value.fields,
  (fieldsRaw) => {
    for (const f of asArray(fieldsRaw)) {
      const rec = asRecord(f);
      if (!rec) continue;
      const name = asString(rec.name);
      if (!name || name in clarifyValues) continue;
      clarifyValues[name] =
        rec.value !== undefined ? rec.value : asString(rec.type) === 'checkbox' ? [] : '';
    }
  },
  { immediate: true },
);
function toggleClarifyChip(chip: string): void {
  const idx = selectedClarifyChips.value.indexOf(chip);
  if (idx >= 0) selectedClarifyChips.value.splice(idx, 1);
  else selectedClarifyChips.value.push(chip);
}
function toggleClarifyCheck(fieldName: string, optVal: string): void {
  const arr = Array.isArray(clarifyValues[fieldName])
    ? [...(clarifyValues[fieldName] as string[])]
    : [];
  const idx = arr.indexOf(optVal);
  if (idx >= 0) arr.splice(idx, 1);
  else arr.push(optVal);
  clarifyValues[fieldName] = arr;
}
function submitClarifyForm(): void {
  const parts: string[] = [...selectedClarifyChips.value];
  for (const f of clarifyFields.value) {
    const val = clarifyValues[f.name];
    if (Array.isArray(val) && val.length) parts.push(`${f.label}: ${val.join('、')}`);
    else if (asString(val).trim()) parts.push(`${f.label}: ${asString(val).trim()}`);
  }
  const rawAct = asString(rawProps.value.action);
  const act: GenUiActionType =
    rawAct === 'refine_query' || rawAct === 'clarify_submit' ? rawAct : 'clarify_submit';
  emitSafe(act, {
    payload: {
      chips: [...selectedClarifyChips.value],
      values: { ...clarifyValues },
      query: parts.join('；'),
    },
  });
}

/* ---------- SceneAnalysis ---------- */
const INTENT_LABEL_MAP: Record<string, string> = {
  recommend: '智能选品',
  compare: '规格对比',
  comparison: '规格对比',
  budget_plan: '预算搭配',
  combo_plan: '预算搭配',
  clarify: '需求澄清',
  clarification: '需求澄清',
  knowledge: '规则答疑',
  order_inquiry: '订单指引',
  multi_turn_update: '方案微调',
};
const sceneIntentLabel = computed(() => {
  const raw = asString(rawProps.value.intent, 'recommend').toLowerCase();
  return INTENT_LABEL_MAP[raw] ?? '导购分析';
});

/* ---------- ProposalConfirmation ---------- */
const proposalDataKey = computed(() => {
  if (nodeType.value !== 'ProposalConfirmation') return '';
  const raw = asString(rawProps.value.proposalRef, 'proposal:active').trim();
  return raw.startsWith('proposal:') ? raw : `proposal:${raw}`;
});
const proposalDataRaw = useDataRef(componentProps.store, () => proposalDataKey.value);
const proposalSkuRefs = computed(() => {
  const pRec = asRecord(proposalDataRaw.value);
  if (!pRec) return [];
  const list = asArray(pRec.recommendations ?? pRec.items);
  return list
    .map((entry) => {
      const rec = asRecord(entry);
      return rec ? resolveSkuKey(rec.skuRef, rec.skuId) : '';
    })
    .filter(Boolean);
});
const proposalSkuMap = useDataMap(componentProps.store, () => proposalSkuRefs.value);
const proposalView = computed(() => {
  const pRec = asRecord(proposalDataRaw.value);
  const commitReady = pRec?.commitReady === true;
  const status = asString(
    pRec?.status ?? rawProps.value.status,
    commitReady ? 'PENDING' : 'PREVIEW',
  );
  const proposalId = asString(pRec?.proposalId);
  const rawItems = asArray(pRec?.recommendations ?? pRec?.items);
  const hydratedItems = rawItems.map((entry) => {
    const rec = asRecord(entry) ?? {};
    const skuKey = resolveSkuKey(rec.skuRef, rec.skuId);
    const skuId = extractSkuIdFromRef(rec.skuRef, rec.skuId);
    const sku = parseHydratedSku(proposalSkuMap.value[skuKey], skuId);
    const qty = Math.max(1, Math.round(asNumber(rec.quantity) ?? 1));
    return {
      skuKey,
      skuId: sku.skuId,
      title: sku.title,
      priceCent: sku.priceCent,
      available: sku.available,
      qty,
    };
  });
  const explicitTotal = asNumber(pRec?.totalPriceCent ?? pRec?.totalCent);
  const allSkusHydrated =
    hydratedItems.length > 0 && hydratedItems.every((it) => it.priceCent !== undefined);
  const computedTotal = allSkusHydrated
    ? hydratedItems.reduce((sum, it) => sum + (it.priceCent ?? 0) * it.qty, 0)
    : undefined;
  const totalCent = explicitTotal !== undefined ? explicitTotal : computedTotal;
  return {
    commitReady,
    status,
    proposalId,
    items: hydratedItems,
    totalCent,
  };
});

/* ---------- ActionBar ---------- */
const ACTION_DEFAULT_LABELS: Record<GenUiActionType, string> = {
  toggle_sku: '切换选中',
  confirm_proposal: '确认加入购物车',
  reject_proposal: '暂不需要',
  clarify_submit: '提交补充需求',
  refine_query: '调整筛选条件',
  open_product: '查看详情',
  open_cart: '查看购物车',
  open_orders: '我的订单',
  copy_text: '复制内容',
};
const actionBarItems = computed(() =>
  asArray(rawProps.value.actions)
    .map((entry) => {
      if (typeof entry === 'string') {
        if (!isAllowedAction(entry)) return null;
        return {
          type: entry as GenUiActionType,
          label: ACTION_DEFAULT_LABELS[entry as GenUiActionType],
          disabled: entry === 'confirm_proposal',
          tone: entry === 'confirm_proposal' ? 'primary' : 'secondary',
          skuId: undefined as string | undefined,
          productId: undefined as string | undefined,
          payload: undefined as Record<string, unknown> | undefined,
        };
      }
      const rec = asRecord(entry);
      if (!rec) return null;
      const actType = rec.type ?? rec.action;
      if (!isAllowedAction(actType)) return null;
      const typed = actType as GenUiActionType;
      return {
        type: typed,
        label: asString(rec.label, ACTION_DEFAULT_LABELS[typed]),
        disabled:
          typed === 'confirm_proposal'
            ? asBoolean(rec.disabled, true)
            : asBoolean(rec.disabled, false),
        tone: asString(rec.tone, typed === 'confirm_proposal' ? 'primary' : 'secondary'),
        skuId: asString(rec.skuId) || undefined,
        productId: asString(rec.productId) || undefined,
        payload: asRecord(rec.payload) ?? undefined,
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null),
);
</script>

<template>
  <article
    v-if="nodeType === 'ProductCard'"
    :class="['genui-product-card', cardSelected ? 'is-selected' : '']"
  >
    <button
      type="button"
      class="genui-product-thumb"
      :aria-label="`查看 ${cardSku.title} 详情`"
      @click="onOpenCardProduct"
    >
      <img
        :src="cardSku.imageUrl"
        :alt="cardSku.title"
        loading="lazy"
        decoding="async"
        @error="onImgFallback"
      />
    </button>
    <div class="genui-product-body">
      <div class="genui-product-meta">
        <span v-if="cardSku.merchantName" class="genui-product-merchant">{{
          cardSku.merchantName
        }}</span>
        <span v-if="cardSku.specKey" class="genui-product-spec">{{ cardSku.specKey }}</span>
      </div>
      <h4 class="genui-product-title">{{ cardSku.title }}</h4>
      <p v-if="asString(rawProps.reason)" class="genui-product-reason">
        {{ asString(rawProps.reason) }}
      </p>
      <div class="genui-product-foot">
        <div class="genui-product-price-wrap">
          <strong class="genui-price-val genui-tabular">
            {{ formatCent(cardSku.priceCent) }}
          </strong>
          <span class="genui-product-qty">×{{ cardQuantity }}</span>
          <span
            :class="[
              'genui-stock-pill',
              cardSku.available === undefined
                ? 'is-pending'
                : cardSku.available > 0
                  ? 'is-in-stock'
                  : 'is-out-stock',
            ]"
          >
            {{
              cardSku.available === undefined
                ? '核验中…'
                : cardSku.available > 0
                  ? `余 ${cardSku.available} 件`
                  : '暂缺'
            }}
          </span>
        </div>
        <div class="genui-product-actions">
          <button
            type="button"
            :class="[
              'genui-btn',
              'genui-btn--sm',
              cardSelected ? 'genui-btn--soft' : 'genui-btn--ghost',
            ]"
            :aria-pressed="cardSelected"
            @click="onToggleCardSku"
          >
            {{ cardSelected ? '已选' : '选择' }}
          </button>
          <button
            type="button"
            class="genui-btn genui-btn--sm genui-btn--outline"
            @click="onOpenCardProduct"
          >
            详情
          </button>
        </div>
      </div>
    </div>
  </article>

  <section v-else-if="nodeType === 'ProductList'" class="genui-product-list-wrap">
    <header v-if="asString(rawProps.title) || asString(rawProps.subtitle)" class="genui-list-head">
      <h4 v-if="asString(rawProps.title)" class="genui-section-title">
        {{ asString(rawProps.title) }}
      </h4>
      <p v-if="asString(rawProps.subtitle)" class="genui-section-sub">
        {{ asString(rawProps.subtitle) }}
      </p>
    </header>
    <div
      :class="[
        'genui-product-list',
        asString(rawProps.layout, 'grid') === 'list' ? 'is-list' : 'is-grid',
      ]"
    >
      <slot />
    </div>
  </section>

  <section v-else-if="nodeType === 'ProductComparison'" class="genui-table-card">
    <h4 class="genui-section-title">{{ asString(rawProps.title, '商品规格对比') }}</h4>
    <div class="genui-table-wrap">
      <table v-if="comparisonSkus.length > 0" class="genui-table genui-compare-table">
        <thead>
          <tr>
            <th scope="col">对比项</th>
            <th v-for="entry in comparisonSkus" :key="entry.key" scope="col">
              {{ entry.sku.title }}
            </th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <th scope="row">实时价格</th>
            <td
              v-for="entry in comparisonSkus"
              :key="entry.key"
              class="genui-price-val genui-tabular"
            >
              {{ formatCent(entry.sku.priceCent) }}
            </td>
          </tr>
          <tr>
            <th scope="row">可售库存</th>
            <td v-for="entry in comparisonSkus" :key="entry.key" class="genui-tabular">
              {{
                entry.sku.available === undefined
                  ? '核验中…'
                  : entry.sku.available > 0
                    ? `${entry.sku.available} 件`
                    : '暂缺'
              }}
            </td>
          </tr>
          <tr>
            <th scope="row">规格型号</th>
            <td v-for="entry in comparisonSkus" :key="entry.key">
              {{ entry.sku.hydrated ? entry.sku.specKey || '标准规格' : '核验中…' }}
            </td>
          </tr>
          <tr v-for="attrKey in comparisonAttributeKeys" :key="attrKey">
            <th scope="row">{{ attrKey }}</th>
            <td v-for="entry in comparisonSkus" :key="entry.key">
              {{ asString(entry.sku.attributes[attrKey], '—') }}
            </td>
          </tr>
          <tr>
            <th scope="row">操作</th>
            <td v-for="entry in comparisonSkus" :key="entry.key">
              <button
                type="button"
                class="genui-btn genui-btn--sm genui-btn--outline"
                @click="
                  emitSafe('open_product', {
                    skuId: entry.sku.skuId || undefined,
                    productId: entry.sku.productId || undefined,
                    payload: { skuRef: entry.key },
                  })
                "
              >
                查看详情
              </button>
            </td>
          </tr>
        </tbody>
      </table>
      <p v-else class="genui-empty-hint">暂无可对比商品</p>
    </div>
  </section>

  <section v-else-if="nodeType === 'BudgetChart'" class="genui-budget-card">
    <header class="genui-budget-head">
      <h4 class="genui-section-title">预算占用分布</h4>
      <span
        :class="['genui-badge', budgetNumbers.overCent > 0 ? 'is-tone-danger' : 'is-tone-brand']"
      >
        {{ budgetNumbers.overCent > 0 ? '超出预算' : `已用 ${budgetNumbers.pct}%` }}
      </span>
    </header>
    <svg
      class="genui-budget-svg"
      viewBox="0 0 320 20"
      role="img"
      :aria-label="`总预算 ${formatCent(budgetNumbers.budgetCent)}，已用 ${formatCent(budgetNumbers.spentCent)}`"
    >
      <rect x="0" y="4" width="320" height="12" rx="6" class="genui-svg-track" />
      <rect
        v-if="budgetNumbers.spentWidth > 0"
        x="0"
        y="4"
        :width="budgetNumbers.spentWidth"
        height="12"
        rx="6"
        :class="budgetNumbers.overCent > 0 ? 'genui-chart-fill-5' : 'genui-chart-fill-1'"
      />
    </svg>
    <div class="genui-budget-metrics">
      <div class="genui-budget-stat">
        <span>预算上限</span>
        <strong class="genui-tabular">{{ formatCent(budgetNumbers.budgetCent) }}</strong>
      </div>
      <div class="genui-budget-stat">
        <span>当前方案</span>
        <strong class="genui-price-val genui-tabular">{{
          formatCent(budgetNumbers.spentCent)
        }}</strong>
      </div>
      <div class="genui-budget-stat">
        <span>{{ budgetNumbers.overCent > 0 ? '超出金额' : '剩余预算' }}</span>
        <strong
          :class="[
            'genui-tabular',
            budgetNumbers.overCent > 0 ? 'is-tone-danger' : 'is-tone-success',
          ]"
        >
          {{
            formatCent(
              budgetNumbers.overCent > 0 ? budgetNumbers.overCent : budgetNumbers.remainingCent,
            )
          }}
        </strong>
      </div>
    </div>
  </section>

  <section v-else-if="nodeType === 'ShoppingPlan'" class="genui-plan-card">
    <header v-if="asString(rawProps.title) || asString(rawProps.subtitle)" class="genui-plan-head">
      <h4 v-if="asString(rawProps.title)" class="genui-section-title">
        {{ asString(rawProps.title) }}
      </h4>
      <p v-if="asString(rawProps.subtitle)" class="genui-section-sub">
        {{ asString(rawProps.subtitle) }}
      </p>
    </header>
    <ol class="genui-plan-steps">
      <li
        v-for="step in planSteps"
        :key="step.index"
        :class="['genui-plan-step', `is-status-${step.status}`]"
      >
        <span class="genui-plan-num">{{ step.index }}</span>
        <div class="genui-plan-copy">
          <div class="genui-plan-top">
            <strong>{{ step.title }}</strong>
            <span v-if="step.budgetCent !== undefined" class="genui-badge">
              预算 {{ formatCent(step.budgetCent) }}
            </span>
          </div>
          <p v-if="step.detail">{{ step.detail }}</p>
        </div>
      </li>
    </ol>
    <slot />
  </section>

  <section v-else-if="nodeType === 'ShoppingChecklist'" class="genui-checklist-card">
    <header class="genui-checklist-head">
      <h4 class="genui-section-title">{{ asString(rawProps.title, '采购核验清单') }}</h4>
      <span class="genui-badge">已选 {{ checklistSummary.count }}/{{ checklistRows.length }}</span>
    </header>
    <ul class="genui-checklist">
      <li
        v-for="item in checklistRows"
        :key="item.id"
        :class="['genui-checklist-item', item.checked ? 'is-checked' : '']"
      >
        <label class="genui-checklist-label">
          <input
            type="checkbox"
            class="genui-checkbox-input"
            :checked="item.checked"
            @change="onToggleChecklistItem(item)"
          />
          <span class="genui-checklist-copy">
            <strong>{{ item.title }}</strong>
            <small v-if="item.note">{{ item.note }}</small>
          </span>
          <span class="genui-checklist-price genui-tabular">
            {{ formatCent(item.priceCent) }} ×{{ item.quantity }}
          </span>
        </label>
      </li>
    </ul>
    <footer class="genui-checklist-foot">
      <span>勾选小计</span>
      <strong class="genui-price-val genui-tabular">
        {{ checklistSummary.allHydrated ? formatCent(checklistSummary.totalCent) : '核验中…' }}
      </strong>
    </footer>
  </section>

  <form
    v-else-if="nodeType === 'ClarificationForm'"
    class="genui-form-card"
    @submit.prevent="submitClarifyForm"
  >
    <div class="genui-clarify-head">
      <span class="genui-badge is-tone-brand">需求补充</span>
      <p class="genui-clarify-prompt">{{ asString(rawProps.prompt, '请补充偏好以便精准推荐') }}</p>
    </div>
    <div v-if="clarifyChips.length > 0" class="genui-option-group">
      <button
        v-for="chip in clarifyChips"
        :key="chip"
        type="button"
        :class="['genui-option-pill', selectedClarifyChips.includes(chip) ? 'is-selected' : '']"
        @click="toggleClarifyChip(chip)"
      >
        {{ chip }}
      </button>
    </div>
    <div v-if="clarifyFields.length > 0" class="genui-form-fields">
      <div v-for="field in clarifyFields" :key="field.name" class="genui-form-field">
        <label class="genui-control-label" :for="`cf-${node.id}-${field.name}`">
          {{ field.label }}
        </label>
        <div v-if="field.type === 'radio'" class="genui-option-group">
          <label
            v-for="opt in field.options"
            :key="opt.value"
            :class="[
              'genui-option-pill',
              clarifyValues[field.name] === opt.value ? 'is-selected' : '',
            ]"
          >
            <input
              type="radio"
              class="sr-only"
              :name="`cf-${node.id}-${field.name}`"
              :value="opt.value"
              :checked="clarifyValues[field.name] === opt.value"
              @change="clarifyValues[field.name] = opt.value"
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
              Array.isArray(clarifyValues[field.name]) &&
              (clarifyValues[field.name] as string[]).includes(opt.value)
                ? 'is-selected'
                : '',
            ]"
          >
            <input
              type="checkbox"
              class="sr-only"
              :checked="
                Array.isArray(clarifyValues[field.name]) &&
                (clarifyValues[field.name] as string[]).includes(opt.value)
              "
              @change="toggleClarifyCheck(field.name, opt.value)"
            />
            <span>{{ opt.label }}</span>
          </label>
        </div>
        <select
          v-else-if="field.type === 'select'"
          :id="`cf-${node.id}-${field.name}`"
          v-model="clarifyValues[field.name]"
          class="genui-input"
        >
          <option value="">请选择</option>
          <option v-for="opt in field.options" :key="opt.value" :value="opt.value">
            {{ opt.label }}
          </option>
        </select>
        <input
          v-else
          :id="`cf-${node.id}-${field.name}`"
          v-model="clarifyValues[field.name]"
          :type="field.type === 'number' ? 'number' : 'text'"
          class="genui-input"
          :placeholder="field.placeholder"
        />
      </div>
    </div>
    <div class="genui-form-actions">
      <button type="submit" class="genui-btn genui-btn--primary">
        {{ asString(rawProps.submitLabel, '更新导购方案') }}
      </button>
    </div>
  </form>

  <section v-else-if="nodeType === 'SceneAnalysis'" class="genui-scene-card">
    <div class="genui-scene-row">
      <span class="genui-badge is-tone-brand">{{ sceneIntentLabel }}</span>
      <strong v-if="asString(rawProps.query)" class="genui-scene-query">
        “{{ asString(rawProps.query) }}”
      </strong>
    </div>
    <div class="genui-scene-pills">
      <span v-if="asNumber(rawProps.budgetCent) !== undefined" class="genui-scene-pill">
        预算 {{ formatCent(rawProps.budgetCent) }}
      </span>
      <span v-if="asNumber(rawProps.matchedCount) !== undefined" class="genui-scene-pill">
        匹配 {{ asNumber(rawProps.matchedCount) }} 款在售商品
      </span>
      <span v-if="asNumber(rawProps.citationCount)" class="genui-scene-pill">
        参考 {{ asNumber(rawProps.citationCount) }} 条规则依据
      </span>
    </div>
  </section>

  <section v-else-if="nodeType === 'ProposalConfirmation'" class="genui-confirm-card">
    <header class="genui-confirm-head">
      <div>
        <h4 class="genui-section-title">{{ asString(rawProps.title, '导购加购提案') }}</h4>
        <p class="genui-confirm-notice">
          {{ asString(rawProps.notice, '确认后只加入购物车，不会自动下单或付款。') }}
        </p>
      </div>
      <span
        :class="['genui-badge', proposalView.commitReady ? 'is-tone-success' : 'is-tone-warning']"
      >
        {{ proposalView.commitReady ? '已核验可加购' : '实时核验中' }}
      </span>
    </header>
    <ul v-if="proposalView.items.length > 0" class="genui-confirm-items">
      <li
        v-for="item in proposalView.items"
        :key="item.skuKey || item.skuId"
        class="genui-confirm-item"
      >
        <span class="genui-confirm-item-title">{{ item.title }}</span>
        <span class="genui-tabular">{{ formatCent(item.priceCent) }} ×{{ item.qty }}</span>
      </li>
    </ul>
    <footer class="genui-confirm-foot">
      <div class="genui-confirm-total">
        <span>方案合计</span>
        <strong class="genui-price-val genui-tabular">
          {{ formatCent(proposalView.totalCent) }}
        </strong>
      </div>
      <div class="genui-confirm-actions">
        <button
          type="button"
          class="genui-btn genui-btn--ghost"
          @click="
            emitSafe('reject_proposal', {
              payload: { proposalRef: proposalDataKey, proposalId: proposalView.proposalId },
            })
          "
        >
          暂不需要
        </button>
        <button
          type="button"
          class="genui-btn genui-btn--outline"
          @click="emitSafe('open_cart', { payload: { proposalRef: proposalDataKey } })"
        >
          查看购物车
        </button>
        <button
          type="button"
          class="genui-btn genui-btn--primary"
          :disabled="!proposalView.commitReady"
          @click="
            emitSafe('confirm_proposal', {
              payload: { proposalRef: proposalDataKey, proposalId: proposalView.proposalId },
            })
          "
        >
          确认加入购物车
        </button>
      </div>
    </footer>
  </section>

  <div v-else class="genui-action-bar">
    <button
      v-for="(item, idx) in actionBarItems"
      :key="`${item.type}_${idx}`"
      type="button"
      :disabled="item.disabled"
      :class="['genui-btn', item.tone === 'primary' ? 'genui-btn--primary' : 'genui-btn--outline']"
      @click="
        emitSafe(item.type, {
          skuId: item.skuId,
          productId: item.productId,
          payload: item.payload,
        })
      "
    >
      {{ item.label }}
    </button>
  </div>
</template>
