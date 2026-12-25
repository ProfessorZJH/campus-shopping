<script setup lang="ts">
import { computed, defineComponent, h, watch, type PropType, type VNode } from 'vue';
import GenUiClarifyBlock from '@campus/components/genui/GenUiClarifyBlock.vue';
import GenUiMarkdownBlock from '@campus/components/genui/GenUiMarkdownBlock.vue';
import CommerceActionBar from '../../components/CommerceActionBar.vue';
import CommerceBudgetPanel from '../../components/CommerceBudgetPanel.vue';
import CommerceCompareGrid from '../../components/CommerceCompareGrid.vue';
import CommerceProductShelf from '../../components/CommerceProductShelf.vue';
import { sanitizeDisplayText } from '../../shared/authority';
import type { ScopedMessageStore } from '../../shared/messageStore';
import { parseAndSanitizeOpenUiCore, type SafeElementNode } from './openuiCoreAdapter';

const props = defineProps<{
  rawResponse: string;
  streaming: boolean;
  store: ScopedMessageStore;
}>();

const parsed = computed(() => parseAndSanitizeOpenUiCore(props.rawResponse, !props.streaming));

watch(
  () => parsed.value.extractedShelfProps,
  (shelf) => {
    if (shelf && shelf.skuIds.length > 0) {
      props.store.syncAuthoritativeItems(
        shelf.skuIds,
        {
          quantities: shelf.quantities,
          reasons: shelf.reasons,
          badges: shelf.badges,
          lockedSkuIds: shelf.lockedSkuIds,
          budgetCent: shelf.budgetCent,
          sameStoreOnly: shelf.sameStoreOnly,
        },
        parsed.value.audit
      );
    }
  },
  { immediate: true }
);

const SafeNodeTree = defineComponent({
  name: 'RouteCSafeNodeTree',
  props: {
    node: { type: Object as PropType<SafeElementNode>, required: true },
    store: { type: Object as PropType<ScopedMessageStore>, required: true },
  },
  setup(p) {
    const renderNode = (n: SafeElementNode): VNode | null => {
      const kids = () => n.children.map((c) => renderNode(c)).filter(Boolean) as VNode[];
      switch (n.typeName) {
        case 'LayoutStack':
          return h('div', { class: ['eval-layout-stack', `gap-${n.props.gap || 'md'}`], 'data-testid': 'layout-stack' }, kids());
        case 'LayoutGrid': {
          const cols = Math.max(1, Math.min(3, Number(n.props.columns) || 2));
          return h('div', { class: ['eval-layout-grid', `cols-${cols}`], 'data-testid': 'layout-grid' }, kids());
        }
        case 'SectionCard':
          return h('section', { class: 'eval-section-card', 'data-testid': 'section-card' }, [
            h('header', { class: 'eval-section-head' }, [
              h('h3', sanitizeDisplayText(n.props.title, 60)),
              n.props.subtitle ? h('p', { class: 'eval-section-sub' }, sanitizeDisplayText(n.props.subtitle, 100)) : null,
            ]),
            h('div', { class: 'eval-section-body' }, kids()),
          ]);
        case 'MarkdownNote': {
          const title = n.props.title ? `### ${sanitizeDisplayText(n.props.title, 60)}\n\n` : '';
          return h(GenUiMarkdownBlock, {
            block: { id: n.id, kind: 'markdown', text: `${title}${sanitizeDisplayText(n.props.body, 800)}`, status: 'done' },
          });
        }
        case 'NoticeBanner':
          return h('div', { class: ['eval-notice-banner', `tone-${n.props.tone || 'info'}`], 'data-testid': 'notice-banner' }, [
            h('strong', sanitizeDisplayText(n.props.title, 60)),
            h('p', sanitizeDisplayText(n.props.detail, 240)),
          ]);
        case 'BudgetPanel':
          return h(CommerceBudgetPanel, {
            title: n.props.title,
            allowSlider: n.props.allowSlider !== false,
            store: p.store,
          });
        case 'ProductShelf':
          return h(CommerceProductShelf, { title: n.props.title, store: p.store });
        case 'CompareGrid':
          return h(CommerceCompareGrid, {
            title: n.props.title,
            skuIds: Array.isArray(n.props.skuIds) ? n.props.skuIds.map(String) : [],
            dimensions: Array.isArray(n.props.dimensions) ? n.props.dimensions.map(String) : undefined,
            winnerSkuId: n.props.winnerSkuId ? String(n.props.winnerSkuId) : undefined,
            store: p.store,
          });
        case 'ClarifyPrompt': {
          const options = Array.isArray(n.props.options)
            ? n.props.options.map((o: any) => ({
                label: sanitizeDisplayText(o?.label || '', 32),
                prompt: sanitizeDisplayText(o?.prompt || o?.label || '', 80),
              }))
            : [];
          return h(GenUiClarifyBlock, {
            block: {
              id: n.id,
              kind: 'ui',
              component: 'clarify_selector',
              status: 'hydrated',
              props: { title: n.props.title || '请补充偏好', groups: [{ label: '快捷偏好', options }] },
            },
            onPrompt: (q: string) => p.store.dispatchAction('ask_followup', { prompt: q }),
          });
        }
        case 'ActionBar':
          return h(CommerceActionBar, {
            confirmLabel: n.props.confirmLabel,
            showSameStoreToggle: n.props.showSameStoreToggle !== false,
            followups: Array.isArray(n.props.followups) ? n.props.followups.map((q: any) => sanitizeDisplayText(q, 40)) : [],
            store: p.store,
          });
        default:
          return null;
      }
    };
    return () => renderNode(p.node);
  },
});

defineExpose({
  getMetrics: () => ({
    route: 'C',
    nodeCount: parsed.value.nodeCount,
    maxDepth: parsed.value.maxDepthObserved,
    droppedNodes: parsed.value.droppedNodes,
    parseErrors: parsed.value.parseErrors,
    audit: parsed.value.audit,
    nestedSupported: true,
  }),
});
</script>

<template>
  <section
    class="route-shell route-c"
    data-route="C"
    data-testid="route-c-root"
    :data-parse-error-count="parsed.parseErrors.length"
    :data-dropped-nodes="parsed.droppedNodes"
    :data-parse-errors="JSON.stringify(parsed.parseErrors.slice(0, 8))"
  >
    <header class="route-banner">
      <span class="pill">Route C · @openuidev/lang-core@1.3.1 + 中央权威水合薄适配层</span>
      <span class="meta">
        节点: {{ parsed.nodeCount }} · 深度: {{ parsed.maxDepthObserved }} · 剥离非法字段:
        {{ parsed.audit.strippedForbiddenFields }} · 丢弃节点: {{ parsed.droppedNodes }}
      </span>
    </header>

    <SafeNodeTree v-if="parsed.root" :node="parsed.root" :store="store" />
    <div v-else-if="streaming" class="eval-skeleton" data-testid="route-c-skeleton">
      正在流式解析并权威核价...
    </div>
    <div v-else class="eval-notice-banner tone-warning" data-testid="route-c-fallback">
      <strong>协议解析降级兜底</strong>
      <p>未解析出合法组件树，已安全隔离异常输出（错误数：{{ parsed.parseErrors.length }}）。</p>
    </div>
  </section>
</template>
