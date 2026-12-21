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
import { processA2uiStream, type A2uiFlatComponent } from './a2uiVueAdapter';

const props = defineProps<{
  rawResponse: string;
  streaming: boolean;
  store: ScopedMessageStore;
}>();

const parsed = computed(() => processA2uiStream(props.rawResponse));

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

const A2uiAdjacencyRenderer = defineComponent({
  name: 'RouteDA2uiAdjacencyRenderer',
  props: {
    rootId: { type: String, required: true },
    byId: { type: Object as PropType<Record<string, A2uiFlatComponent>>, required: true },
    store: { type: Object as PropType<ScopedMessageStore>, required: true },
  },
  setup(p) {
    const renderById = (id: string, visited: Set<string>, depth: number): VNode | null => {
      if (depth > 8 || visited.has(id)) return null;
      const node = p.byId[id];
      if (!node) return null;
      const nextVisited = new Set(visited);
      nextVisited.add(id);

      const childIds: string[] = Array.isArray(node.props.children)
        ? node.props.children.map(String)
        : node.props.child
          ? [String(node.props.child)]
          : [];
      const kids = () =>
        childIds.map((cid) => renderById(cid, nextVisited, depth + 1)).filter(Boolean) as VNode[];

      switch (node.component) {
        case 'LayoutStack':
          return h('div', { class: ['eval-layout-stack', `gap-${node.props.gap || 'md'}`], 'data-testid': 'layout-stack' }, kids());
        case 'LayoutGrid': {
          const cols = Math.max(1, Math.min(3, Number(node.props.columns) || 2));
          return h('div', { class: ['eval-layout-grid', `cols-${cols}`], 'data-testid': 'layout-grid' }, kids());
        }
        case 'SectionCard':
          return h('section', { class: 'eval-section-card', 'data-testid': 'section-card' }, [
            h('header', { class: 'eval-section-head' }, [
              h('h3', sanitizeDisplayText(node.props.title, 60)),
              node.props.subtitle ? h('p', { class: 'eval-section-sub' }, sanitizeDisplayText(node.props.subtitle, 100)) : null,
            ]),
            h('div', { class: 'eval-section-body' }, kids()),
          ]);
        case 'MarkdownNote': {
          const title = node.props.title ? `### ${sanitizeDisplayText(node.props.title, 60)}\n\n` : '';
          return h(GenUiMarkdownBlock, {
            block: { id: node.id, kind: 'markdown', text: `${title}${sanitizeDisplayText(node.props.body, 800)}`, status: 'done' },
          });
        }
        case 'NoticeBanner':
          return h('div', { class: ['eval-notice-banner', `tone-${node.props.tone || 'info'}`], 'data-testid': 'notice-banner' }, [
            h('strong', sanitizeDisplayText(node.props.title, 60)),
            h('p', sanitizeDisplayText(node.props.detail, 240)),
          ]);
        case 'BudgetPanel':
          return h(CommerceBudgetPanel, { title: node.props.title, allowSlider: true, store: p.store });
        case 'ProductShelf':
          return h(CommerceProductShelf, { title: node.props.title, store: p.store });
        case 'CompareGrid':
          return h(CommerceCompareGrid, {
            title: node.props.title,
            skuIds: Array.isArray(node.props.skuIds) ? node.props.skuIds.map(String) : [],
            dimensions: Array.isArray(node.props.dimensions) ? node.props.dimensions.map(String) : undefined,
            winnerSkuId: node.props.winnerSkuId ? String(node.props.winnerSkuId) : undefined,
            store: p.store,
          });
        case 'ClarifyPrompt': {
          const options = Array.isArray(node.props.options)
            ? node.props.options.map((o: any) => ({
                label: sanitizeDisplayText(o?.label || '', 32),
                prompt: sanitizeDisplayText(o?.prompt || o?.label || '', 80),
              }))
            : [];
          return h(GenUiClarifyBlock, {
            block: {
              id: node.id,
              kind: 'ui',
              component: 'clarify_selector',
              status: 'hydrated',
              props: { title: node.props.title || '请补充偏好', groups: [{ label: '快捷偏好', options }] },
            },
            onPrompt: (q: string) => p.store.dispatchAction('ask_followup', { prompt: q }),
          });
        }
        case 'ActionBar':
          return h(CommerceActionBar, {
            confirmLabel: node.props.confirmLabel,
            showSameStoreToggle: node.props.showSameStoreToggle !== false,
            followups: Array.isArray(node.props.followups) ? node.props.followups.map((q: any) => sanitizeDisplayText(q, 40)) : [],
            store: p.store,
          });
        default:
          return null;
      }
    };

    return () => renderById(p.rootId, new Set(), 0);
  },
});

defineExpose({
  getMetrics: () => ({
    route: 'D',
    componentCount: Object.keys(parsed.value.componentsById).length,
    droppedNodes: parsed.value.droppedNodes,
    parseErrors: parsed.value.parseErrors,
    webCoreProcessed: parsed.value.webCoreProcessed,
    audit: parsed.value.audit,
    nestedSupported: true,
  }),
});
</script>

<template>
  <section class="route-shell route-d" data-route="D" data-testid="route-d-root">
    <header class="route-banner">
      <span class="pill">Route D · @a2ui/web_core@0.18.0 + 自定义数学函数 & Vue 3 适配</span>
      <span class="meta">
        邻接节点: {{ Object.keys(parsed.componentsById).length }} · web_core 校验:
        {{ parsed.webCoreProcessed ? 'OK' : 'N/A' }} · 丢弃节点: {{ parsed.droppedNodes }}
      </span>
    </header>

    <A2uiAdjacencyRenderer
      v-if="parsed.rootId"
      :root-id="parsed.rootId"
      :by-id="parsed.componentsById"
      :store="store"
    />
    <div v-else-if="streaming" class="eval-skeleton" data-testid="route-d-skeleton">
      正在缓冲 A2UI JSON 消息（web_core 无客户端残缺流修复）...
    </div>
    <div v-else class="eval-notice-banner tone-warning" data-testid="route-d-fallback">
      <strong>A2UI 协议降级兜底</strong>
      <p>未收到完整合法 A2UI 消息（错误数：{{ parsed.parseErrors.length }}）。</p>
    </div>
  </section>
</template>
