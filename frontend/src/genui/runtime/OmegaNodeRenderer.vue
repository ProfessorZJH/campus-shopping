<script setup lang="ts">
import { computed, onErrorCaptured, ref } from 'vue';
import GenUiClarifyBlock from '../../components/genui/GenUiClarifyBlock.vue';
import GenUiCitationBlock from '../../components/genui/GenUiCitationBlock.vue';
import type { OmegaSafeNode } from '../protocol/openuiParser';
import type { OmegaMessageStore } from '../store/omegaMessageStore';
import OmegaProductCard from '../components/OmegaProductCard.vue';
import OmegaBudgetPanel from '../components/OmegaBudgetPanel.vue';
import OmegaCompareGrid from '../components/OmegaCompareGrid.vue';
import OmegaActionBar from '../components/OmegaActionBar.vue';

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

function formatYuan(cent: number): string {
  return `¥${(cent / 100).toFixed(2)}`;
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

  <section v-else-if="node.type === 'Section'" class="omega-section" data-omega-type="Section">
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

  <div v-else-if="node.type === 'Group'" class="omega-group" data-omega-type="Group">
    <div v-if="node.props.title || node.props.description" class="omega-group-head">
      <strong v-if="node.props.title" class="omega-group-title">{{ node.props.title }}</strong>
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
    class="omega-tabs"
    data-omega-type="Tabs"
  >
    <div class="omega-tab-bar" role="tablist">
      <button
        v-for="(tab, idx) in node.tabs"
        :key="`${node.id}-tab-${idx}`"
        type="button"
        role="tab"
        class="omega-tab-btn"
        :class="{ 'is-active': activeTabIdx === idx }"
        :aria-selected="activeTabIdx === idx"
        @click="store.setActiveTab(node.id, idx)"
      >
        {{ tab.label }}
      </button>
    </div>
    <div v-if="node.tabs[activeTabIdx]?.content" class="omega-tab-panel" role="tabpanel">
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
    class="omega-heading"
  >
    {{ node.props.text }}
  </component>

  <p
    v-else-if="node.type === 'Text' && node.props.content"
    class="omega-text"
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
    class="omega-notice"
    :class="`tone-${node.props.tone || 'info'}`"
    role="status"
    data-omega-type="Notice"
  >
    <strong v-if="node.props.title">{{ node.props.title }}</strong>
    <p v-if="node.props.detail">{{ node.props.detail }}</p>
  </div>

  <div v-else-if="node.type === 'Metric'" class="omega-metric" data-omega-type="Metric">
    <span class="omega-metric-label">{{ node.props.label }}</span>
    <strong class="omega-metric-value">{{ node.props.value }}</strong>
    <span v-if="node.props.hint" class="omega-metric-hint">{{ node.props.hint }}</span>
  </div>

  <div v-else-if="node.type === 'Progress'" class="omega-progress-widget">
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
    class="omega-shelf"
    data-omega-type="ProductShelf"
  >
    <header v-if="node.props.title" class="omega-shelf-head">
      <h4>{{ node.props.title }}</h4>
    </header>
    <div class="omega-shelf-list" :class="node.props.layout === 'list' ? 'is-list' : 'is-grid'">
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
    class="omega-product-group"
    data-omega-type="ProductGroup"
  >
    <header class="omega-group-head">
      <strong>{{ node.props.title }}</strong>
      <span v-if="node.props.subtitle" class="omega-group-desc">{{ node.props.subtitle }}</span>
    </header>
    <div class="omega-shelf-list is-grid">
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
    :title="node.props.title"
    :sku-ids="node.props.skuIds || []"
    :dimensions="node.props.dimensions"
    :winner-sku-id="node.props.winnerSkuId"
    :diff-only-default="Boolean(node.props.diffOnlyDefault)"
    :store="store"
  />

  <OmegaBudgetPanel
    v-else-if="node.type === 'BudgetPanel'"
    :title="node.props.title"
    :allow-adjust="node.props.allowAdjust !== false"
    :store="store"
  />

  <section
    v-else-if="node.type === 'ConstraintSummary' && node.props.constraints?.length"
    class="omega-constraints"
    data-omega-type="ConstraintSummary"
  >
    <span v-if="node.props.title" class="omega-constraints-title">{{ node.props.title }}</span>
    <div class="omega-constraints-chips">
      <span
        v-for="(c, ci) in node.props.constraints"
        :key="`${c.label}-${ci}`"
        class="omega-constraint-pill"
        :class="{ 'is-unmet': c.met === false }"
      >
        {{ c.label }}：{{ c.value }}
      </span>
    </div>
  </section>

  <GenUiClarifyBlock
    v-else-if="node.type === 'ClarifySelector' && node.props.groups?.length"
    :block="clarifyBlock"
    :disabled="disabled"
    @prompt="(q: string) => store.dispatchAction('ask_followup', { prompt: q })"
  />

  <section v-else-if="node.type === 'ProposalSummary'" class="omega-proposal-summary">
    <div class="omega-summary-row">
      <strong>{{ node.props.title || '当前方案汇总' }}</strong>
      <span class="omega-summary-total">{{ formatYuan(bd.selectedCent) }}</span>
    </div>
    <p class="omega-summary-meta">
      已选 {{ bd.selectedSlotCount }} 款共 {{ bd.selectedUnits }} 件 ·
      {{ bd.sameStore ? '同一门店自提' : `跨 ${bd.merchantCount} 家门店` }}
      <template v-if="bd.budgetCent !== null">
        ·
        {{
          bd.overBudget
            ? `超出 ¥${(Math.abs(bd.remainingCent || 0) / 100).toFixed(2)}`
            : `预算内剩余 ¥${((bd.remainingCent || 0) / 100).toFixed(2)}`
        }}
      </template>
    </p>
    <p v-if="node.props.note" class="omega-summary-note">{{ node.props.note }}</p>
  </section>

  <OmegaActionBar
    v-else-if="node.type === 'ActionBar'"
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
    class="omega-choice-group"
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

  <label v-else-if="node.type === 'Toggle'" class="omega-inline-toggle omega-standalone-toggle">
    <input
      type="checkbox"
      :checked="
        node.props.setting === 'diffOnly'
          ? store.state.value.diffOnly
          : store.state.value.sameStoreOnly
      "
      @change="store.dispatchAction('toggle_setting', { setting: node.props.setting })"
    />
    <span>{{
      node.props.label || (node.props.setting === 'diffOnly' ? '仅看差异项' : '优先同店自提')
    }}</span>
  </label>
</template>
