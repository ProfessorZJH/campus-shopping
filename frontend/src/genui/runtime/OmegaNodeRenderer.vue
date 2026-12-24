<script setup lang="ts">
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onErrorCaptured,
  onMounted,
  ref,
  watch,
} from 'vue';
import GenUiClarifyBlock from '../../components/genui/GenUiClarifyBlock.vue';
import GenUiCitationBlock from '../../components/genui/GenUiCitationBlock.vue';
import type { OmegaSafeNode } from '../protocol/openuiParser';
import type { OmegaMessageStore } from '../store/omegaMessageStore';
import OmegaProductCard from '../components/OmegaProductCard.vue';
import OmegaBudgetPanel from '../components/OmegaBudgetPanel.vue';
import OmegaCompareGrid from '../components/OmegaCompareGrid.vue';
import OmegaActionBar from '../components/OmegaActionBar.vue';
import { splitPriceParts } from '../components/omegaUiHelpers';

defineOptions({ name: 'OmegaNodeRenderer' });

const props = withDefaults(
  defineProps<{
    node: OmegaSafeNode;
    store: OmegaMessageStore;
    confirming?: boolean;
    activeOwner?: boolean;
    disabled?: boolean;
  }>(),
  {
    confirming: false,
    activeOwner: true,
    disabled: false,
  },
);

/** 单节点局部异常隔离：任意子节点渲染异常仅在本节点局部降级，绝不摧毁整条导购回复。 */
const isolatedError = ref(false);
onErrorCaptured(() => {
  isolatedError.value = true;
  return false;
});

const activeTabIdx = computed(() => props.store.state.value.activeTabByNodeId[props.node.id] ?? 0);

// Tabs 磁吸滑动白色底片动画（仅对 Tabs 节点激活）
const tabBarRef = ref<HTMLElement | null>(null);
const tabBtnRefs = ref<HTMLElement[]>([]);
const pillLeft = ref(0);
const pillWidth = ref(0);
const pillReady = ref(false);
let tabResizeObserver: ResizeObserver | null = null;

function setTabBtnRef(el: any, idx: number) {
  if (el instanceof HTMLElement) {
    tabBtnRefs.value[idx] = el;
  }
}

function measureTabIndicator() {
  if (props.node.type !== 'Tabs') return;
  const btn = tabBtnRefs.value[activeTabIdx.value];
  if (!btn) {
    pillReady.value = false;
    return;
  }
  pillLeft.value = btn.offsetLeft;
  pillWidth.value = btn.offsetWidth;
  pillReady.value = pillWidth.value > 0;
}

watch(
  [activeTabIdx, () => props.node.tabs?.length],
  async () => {
    if (props.node.type !== 'Tabs') return;
    await nextTick();
    measureTabIndicator();
  },
  { flush: 'post' },
);

onMounted(() => {
  if (props.node.type === 'Tabs') {
    nextTick(() => {
      measureTabIndicator();
      if (typeof ResizeObserver !== 'undefined' && tabBarRef.value) {
        tabResizeObserver = new ResizeObserver(() => measureTabIndicator());
        tabResizeObserver.observe(tabBarRef.value);
      }
    });
  }
});

onBeforeUnmount(() => {
  tabResizeObserver?.disconnect();
  tabResizeObserver = null;
});

const resolvedCitations = computed(() => {
  if (props.node.type !== 'Citation') return [];
  const byDoc = props.store.state.value.authority.citationsByDocId;
  const ids: string[] = Array.isArray(props.node.props.documentIds)
    ? props.node.props.documentIds
    : [];
  const matched = ids.map((id) => byDoc[id]).filter(Boolean);
  return matched.length > 0 ? matched : Object.values(byDoc);
});

const clarifyBlock = computed(() => ({
  id: props.node.id,
  kind: 'ui' as const,
  component: 'clarify_selector',
  status: 'hydrated',
  props: {
    title: props.node.props.title || '补充你的偏好',
    groups: props.node.props.groups || [],
  },
}));

const citationBlock = computed(() => ({
  id: props.node.id,
  kind: 'ui' as const,
  component: 'citation_cards',
  status: 'hydrated',
  props: {
    title: props.node.props.title || '规则与服务依据',
    citations: resolvedCitations.value,
  },
}));

const progressRatio = computed(() => {
  const max = Number(props.node.props.max) || 0;
  const val = Number(props.node.props.value) || 0;
  if (max <= 0) return props.store.breakdown.value.budgetRatio;
  return Math.max(0, Math.min(100, Math.round((val * 100) / max)));
});

const bd = computed(() => props.store.breakdown.value);
const sel = computed(() => props.store.selection.value);

const summaryPrice = computed(() => splitPriceParts(sel.value.selectedCent));

const resolvedMetric = computed(() => {
  if (props.node.type !== 'Metric') return null;
  return props.store.resolveTrustedMetric({
    label: props.node.props.label || '',
    value: props.node.props.value,
    hint: props.node.props.hint,
    binding: props.node.props.binding,
    skuId: props.node.props.skuId,
    headcount: props.node.props.headcount,
  });
});

const resolvedMetricParts = computed(() => {
  const m = resolvedMetric.value;
  if (!m) return null;
  const match = /^(-?)¥(\d[\d,]*)\.(\d{2})(.*)$/.exec(m.value.trim());
  if (!match) return null;
  return { sign: match[1], intPart: match[2], decPart: match[3], suffix: match[4] || '' };
});

const verifiedConstraints = computed(() => {
  if (props.node.type !== 'ConstraintSummary' || !Array.isArray(props.node.props.constraints)) {
    return [];
  }
  return props.node.props.constraints.map((c: any) => props.store.verifyConstraint(c));
});

const toggleChecked = computed(() =>
  props.node.props.setting === 'diffOnly'
    ? props.store.state.value.diffOnly
    : props.store.state.value.sameStoreOnly,
);

function formatYuan(cent: number): string {
  return splitPriceParts(cent).formatted;
}
</script>

<template>
  <div v-if="isolatedError" class="omega-node-fallback" role="note">
    部分推荐模块暂不可用，其余内容可正常浏览。
  </div>

  <!-- A. 基础布局组件 -->
  <div
    v-else-if="node.type === 'Stack'"
    class="omega-stack"
    :class="`gap-${node.props.gap || 'md'}`"
    data-omega-type="Stack"
  >
    <OmegaNodeRenderer
      v-for="child in node.children"
      :key="child.id"
      :node="child"
      :store="store"
      :confirming="confirming"
      :active-owner="activeOwner"
      :disabled="disabled"
    />
  </div>

  <div
    v-else-if="node.type === 'Grid'"
    class="omega-grid"
    :class="`cols-${Math.max(1, Math.min(3, Number(node.props.columns) || 2))}`"
    data-omega-type="Grid"
  >
    <OmegaNodeRenderer
      v-for="child in node.children"
      :key="child.id"
      :node="child"
      :store="store"
      :confirming="confirming"
      :active-owner="activeOwner"
      :disabled="disabled"
    />
  </div>

  <section
    v-else-if="node.type === 'Section'"
    class="omega-section omega-reveal"
    data-omega-type="Section"
  >
    <header v-if="node.props.title || node.props.subtitle" class="omega-section-head">
      <h3 v-if="node.props.title" class="omega-section-title">{{ node.props.title }}</h3>
      <p v-if="node.props.subtitle" class="omega-section-sub">{{ node.props.subtitle }}</p>
    </header>
    <div class="omega-section-body">
      <OmegaNodeRenderer
        v-for="child in node.children"
        :key="child.id"
        :node="child"
        :store="store"
        :confirming="confirming"
        :active-owner="activeOwner"
        :disabled="disabled"
      />
    </div>
  </section>

  <!-- 开放式分组（彻底去除套娃边框，仅标题 + 微计数 + 呼吸留白） -->
  <div v-else-if="node.type === 'Group'" class="omega-group omega-reveal" data-omega-type="Group">
    <div v-if="node.props.title || node.props.description" class="omega-group-head">
      <strong v-if="node.props.title" class="omega-group-title">{{ node.props.title }}</strong>
      <span v-if="node.children?.length" class="omega-group-count">
        {{ node.children.length }} 项
      </span>
      <span v-if="node.props.description" class="omega-group-desc">{{
        node.props.description
      }}</span>
    </div>
    <div class="omega-group-body">
      <OmegaNodeRenderer
        v-for="child in node.children"
        :key="child.id"
        :node="child"
        :store="store"
        :confirming="confirming"
        :active-owner="activeOwner"
        :disabled="disabled"
      />
    </div>
  </div>

  <section
    v-else-if="node.type === 'Tabs' && node.tabs && node.tabs.length > 0"
    class="omega-tabs omega-reveal"
    data-omega-type="Tabs"
  >
    <div ref="tabBarRef" class="omega-tab-bar" role="tablist">
      <span
        v-if="pillReady"
        class="omega-tab-indicator"
        :style="{ transform: `translateX(${pillLeft}px)`, width: `${pillWidth}px` }"
        aria-hidden="true"
      ></span>
      <button
        v-for="(tab, idx) in node.tabs"
        :key="`${node.id}-tab-${idx}`"
        :ref="(el) => setTabBtnRef(el, idx)"
        type="button"
        role="tab"
        class="omega-tab-btn"
        :class="{ 'is-active': activeTabIdx === idx, 'is-no-indicator': !pillReady }"
        :aria-selected="activeTabIdx === idx"
        @click="store.setActiveTab(node.id, idx)"
      >
        {{ tab.label }}
      </button>
    </div>
    <div
      v-if="node.tabs[activeTabIdx]?.content"
      :key="`${node.id}-panel-${activeTabIdx}`"
      class="omega-tab-panel"
      role="tabpanel"
    >
      <OmegaNodeRenderer
        :node="node.tabs[activeTabIdx].content!"
        :store="store"
        :confirming="confirming"
        :active-owner="activeOwner"
        :disabled="disabled"
      />
    </div>
  </section>

  <div v-else-if="node.type === 'Divider'" class="omega-divider" role="separator">
    <span v-if="node.props.label">{{ node.props.label }}</span>
  </div>

  <!-- B. 信息表达组件 -->
  <component
    :is="`h${node.props.level || 3}`"
    v-else-if="node.type === 'Heading' && node.props.text"
    class="omega-heading omega-reveal"
  >
    {{ node.props.text }}
  </component>

  <p
    v-else-if="node.type === 'Text' && node.props.content"
    class="omega-text omega-reveal"
    :class="`tone-${node.props.tone || 'default'}`"
  >
    {{ node.props.content }}
  </p>

  <span
    v-else-if="node.type === 'Badge' && node.props.label"
    class="omega-badge"
    :class="`tone-${node.props.tone || 'neutral'}`"
  >
    {{ node.props.label }}
  </span>

  <div
    v-else-if="node.type === 'Notice'"
    class="omega-notice omega-reveal"
    :class="`tone-${node.props.tone || 'info'}`"
    role="status"
    data-omega-type="Notice"
  >
    <span class="omega-notice-icon" aria-hidden="true">
      <svg
        v-if="node.props.tone === 'warning' || node.props.tone === 'error'"
        class="omega-ico-sm"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.9"
        stroke-linecap="round"
        stroke-linejoin="round"
      >
        <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
        <path d="M12 9v4" />
        <path d="M12 17h.01" />
      </svg>
      <svg
        v-else-if="node.props.tone === 'success'"
        class="omega-ico-sm"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
      >
        <path d="M20 6 9 17l-5-5" />
      </svg>
      <svg
        v-else
        class="omega-ico-sm"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.9"
        stroke-linecap="round"
        stroke-linejoin="round"
      >
        <circle cx="12" cy="12" r="9" />
        <path d="M12 16v-4" />
        <path d="M12 8h.01" />
      </svg>
    </span>
    <div class="omega-notice-body">
      <strong v-if="node.props.title">{{ node.props.title }}</strong>
      <p v-if="node.props.detail">{{ node.props.detail }}</p>
    </div>
  </div>

  <div
    v-else-if="node.type === 'Metric' && resolvedMetric"
    class="omega-metric omega-reveal"
    :class="{ 'is-verified': resolvedMetric.verified, 'is-advisory': !resolvedMetric.verified }"
    :data-metric-binding="resolvedMetric.binding || 'advisory'"
    :data-metric-verified="String(resolvedMetric.verified)"
    data-omega-type="Metric"
  >
    <div class="omega-metric-top">
      <span class="omega-metric-dot" aria-hidden="true"></span>
      <span class="omega-metric-label">{{ resolvedMetric.label }}</span>
    </div>
    <strong v-if="resolvedMetricParts" class="omega-metric-value omega-price-rich" style="font-size: 22px">
      <span v-if="resolvedMetricParts.sign">{{ resolvedMetricParts.sign }}</span>
      <span class="omega-yen">¥</span>
      <span class="omega-price-int">{{ resolvedMetricParts.intPart }}</span>
      <span class="omega-price-dec">.{{ resolvedMetricParts.decPart }}</span>
      <span v-if="resolvedMetricParts.suffix" class="omega-metric-suffix">{{ resolvedMetricParts.suffix }}</span>
    </strong>
    <strong v-else class="omega-metric-value">{{ resolvedMetric.value }}</strong>
    <span v-if="resolvedMetric.hint" class="omega-metric-hint">{{ resolvedMetric.hint }}</span>
  </div>

  <div v-else-if="node.type === 'Progress'" class="omega-progress-widget omega-reveal">
    <div class="omega-progress-head">
      <span>{{ node.props.label }}</span>
      <span v-if="node.props.hint">{{ node.props.hint }}</span>
    </div>
    <div class="omega-progress-track">
      <div class="omega-progress-fill" :style="{ width: `${progressRatio}%` }"></div>
    </div>
  </div>

  <GenUiCitationBlock
    v-else-if="node.type === 'Citation' && resolvedCitations.length > 0"
    :block="citationBlock"
    @inspect-cite="
      (id: string, lbl: string) => store.dispatchAction('inspect_cite', { citeId: id, label: lbl })
    "
  />

  <!-- C. 校园购物业务组件 -->
  <OmegaProductCard
    v-else-if="node.type === 'ProductCard' && node.props.slotId"
    class="omega-reveal"
    :slot-id="node.props.slotId"
    :store="store"
    :show-actions="node.props.showActions !== false"
    :disabled="disabled"
  />

  <section
    v-else-if="
      node.type === 'ProductShelf' &&
      Array.isArray(node.props.slotIds) &&
      node.props.slotIds.length > 0
    "
    class="omega-shelf omega-reveal"
    data-omega-type="ProductShelf"
  >
    <header v-if="node.props.title" class="omega-shelf-head">
      <h4>{{ node.props.title }}</h4>
      <span class="omega-group-count">{{ node.props.slotIds.length }} 款</span>
    </header>
    <div
      class="omega-shelf-list"
      :class="[
        node.props.layout === 'list' ? 'is-list' : 'is-grid',
        { 'is-single': node.props.slotIds.length === 1 },
      ]"
    >
      <OmegaProductCard
        v-for="sid in node.props.slotIds"
        :key="sid"
        :slot-id="sid"
        :store="store"
        :compact="node.props.layout === 'list'"
        :disabled="disabled"
      />
    </div>
  </section>

  <section
    v-else-if="
      node.type === 'ProductGroup' &&
      Array.isArray(node.props.slotIds) &&
      node.props.slotIds.length > 0
    "
    class="omega-product-group omega-reveal"
    data-omega-type="ProductGroup"
  >
    <header class="omega-group-head">
      <strong class="omega-group-title">{{ node.props.title }}</strong>
      <span class="omega-group-count">{{ node.props.slotIds.length }} 款</span>
      <span v-if="node.props.subtitle" class="omega-group-desc">{{ node.props.subtitle }}</span>
    </header>
    <div class="omega-shelf-list is-grid" :class="{ 'is-single': node.props.slotIds.length === 1 }">
      <OmegaProductCard
        v-for="sid in node.props.slotIds"
        :key="sid"
        :slot-id="sid"
        :store="store"
        :disabled="disabled"
      />
    </div>
  </section>

  <OmegaCompareGrid
    v-else-if="node.type === 'CompareGrid'"
    class="omega-reveal"
    :title="node.props.title"
    :sku-ids="node.props.skuIds || []"
    :dimensions="node.props.dimensions"
    :winner-sku-id="node.props.winnerSkuId"
    :diff-only-default="Boolean(node.props.diffOnlyDefault)"
    :store="store"
  />

  <OmegaBudgetPanel
    v-else-if="node.type === 'BudgetPanel'"
    class="omega-reveal"
    :title="node.props.title"
    :allow-adjust="node.props.allowAdjust !== false"
    :store="store"
  />

  <section
    v-else-if="node.type === 'ConstraintSummary' && verifiedConstraints.length"
    class="omega-constraints omega-reveal"
    data-omega-type="ConstraintSummary"
  >
    <span v-if="node.props.title" class="omega-constraints-title">{{ node.props.title }}</span>
    <div class="omega-constraints-chips">
      <span
        v-for="(c, ci) in verifiedConstraints"
        :key="`${c.label}-${ci}`"
        class="omega-constraint-pill"
        :class="{
          'is-unmet': c.status === 'verified_unmet',
          'is-advisory': c.status === 'advisory',
          'is-verified': c.status === 'verified_met',
        }"
        :data-constraint-status="c.status"
      >
        <svg
          v-if="c.status === 'verified_met'"
          class="omega-ico-sm"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2.2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M20 6 9 17l-5-5" />
        </svg>
        <svg
          v-else-if="c.status === 'verified_unmet'"
          class="omega-ico-sm"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M12 9v4" />
          <path d="M12 17h.01" />
          <circle cx="12" cy="12" r="9" />
        </svg>
        <span>{{ c.label }}：{{ c.value }}</span>
      </span>
    </div>
  </section>

  <GenUiClarifyBlock
    v-else-if="node.type === 'ClarifySelector' && node.props.groups?.length"
    :block="clarifyBlock"
    :disabled="disabled"
    @prompt="(q: string) => store.dispatchAction('ask_followup', { prompt: q })"
  />

  <section v-else-if="node.type === 'ProposalSummary'" class="omega-proposal-summary omega-reveal">
    <div class="omega-summary-row">
      <strong>{{ node.props.title || '当前方案汇总' }}</strong>
      <strong class="omega-price-rich is-compact" :class="{ 'is-over': bd.overBudget }">
        <span class="omega-yen">¥</span>
        <span class="omega-price-int">{{ summaryPrice.intPart }}</span>
        <span class="omega-price-dec">.{{ summaryPrice.decPart }}</span>
      </strong>
    </div>
    <p class="omega-summary-meta">
      已选 {{ sel.selectedProductCount }} 款共 {{ sel.selectedUnits }} 件 ·
      {{ bd.sameStore ? '同一门店自提' : `跨 ${bd.merchantCount} 家门店（需分店自提）` }}
      <template v-if="bd.headcount && bd.perPersonCent !== null">
        · {{ bd.headcount }} 人均摊约 {{ formatYuan(bd.perPersonCent) }}/人
      </template>
      <template v-if="bd.budgetCent !== null">
        ·
        {{
          bd.overBudget
            ? `超出 ${formatYuan(Math.abs(bd.remainingCent || 0))}`
            : `预算内剩余 ${formatYuan(bd.remainingCent || 0)}`
        }}
      </template>
    </p>
    <p v-if="node.props.note" class="omega-summary-note">{{ node.props.note }}</p>
  </section>

  <OmegaActionBar
    v-else-if="node.type === 'ActionBar'"
    class="omega-reveal"
    :confirm-label="node.props.confirmLabel"
    :show-same-store-toggle="Boolean(node.props.showSameStoreToggle)"
    :followups="node.props.followups || []"
    :store="store"
    :confirming="confirming"
    :active-owner="activeOwner"
  />

  <!-- D. 独立交互控件 -->
  <div
    v-else-if="node.type === 'ChoiceGroup' && node.props.options?.length"
    class="omega-choice-group omega-reveal"
    data-omega-type="ChoiceGroup"
  >
    <span class="omega-choice-label">{{ node.props.label }}</span>
    <div class="omega-followup-list">
      <button
        v-for="(opt, oi) in node.props.options"
        :key="`${opt.label}-${oi}`"
        type="button"
        class="omega-followup-chip"
        :disabled="disabled"
        @click="store.dispatchAction('ask_followup', { prompt: opt.prompt || opt.label })"
      >
        {{ opt.label }}
      </button>
    </div>
  </div>

  <label
    v-else-if="node.type === 'Toggle'"
    class="omega-switch omega-standalone-toggle omega-reveal"
    :class="{ 'is-on': toggleChecked }"
  >
    <input
      type="checkbox"
      class="omega-native-input"
      :checked="toggleChecked"
      @change="store.dispatchAction('toggle_setting', { setting: node.props.setting })"
    />
    <span class="omega-switch-track" aria-hidden="true">
      <span class="omega-switch-thumb"></span>
    </span>
    <span class="omega-switch-label">{{
      node.props.label || (node.props.setting === 'diffOnly' ? '仅看差异项' : '优先同店自提')
    }}</span>
  </label>
</template>
