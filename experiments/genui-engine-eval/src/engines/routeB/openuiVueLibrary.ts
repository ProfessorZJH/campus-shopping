import { defineComponent as vueDefineComponent, h, inject, watch, type InjectionKey } from 'vue';
import { z } from 'zod';
import { createLibrary, defineComponent, RenderNode } from '@openuidev/vue-lang';
import GenUiClarifyBlock from '@campus/components/genui/GenUiClarifyBlock.vue';
import GenUiMarkdownBlock from '@campus/components/genui/GenUiMarkdownBlock.vue';
import CommerceActionBar from '../../components/CommerceActionBar.vue';
import CommerceBudgetPanel from '../../components/CommerceBudgetPanel.vue';
import CommerceCompareGrid from '../../components/CommerceCompareGrid.vue';
import CommerceProductShelf from '../../components/CommerceProductShelf.vue';
import { sanitizeDisplayText, stripUntrustedFields } from '../../shared/authority';
import type { ScopedMessageStore } from '../../shared/messageStore';
import {
  ActionBarSchema,
  BudgetPanelSchema,
  ClarifyPromptSchema,
  CompareGridSchema,
  MarkdownNoteSchema,
  NoticeBannerSchema,
  ProductShelfSchema,
} from '../../shared/schemas';

export const OPENUI_STORE_KEY: InjectionKey<ScopedMessageStore> = Symbol('openui-eval-store');

const LayoutStackComp = defineComponent({
  name: 'LayoutStack',
  description: 'Vertical container stacking nested child components.',
  props: z.object({
    children: z.array(z.any()),
    gap: z.enum(['sm', 'md', 'lg']).optional(),
  }),
  component: vueDefineComponent({
    name: 'OpenUiLayoutStack',
    props: { props: { type: Object, required: true } },
    setup(p) {
      return () =>
        h(
          'div',
          {
            class: ['eval-layout-stack', `gap-${p.props.gap || 'md'}`],
            'data-testid': 'layout-stack',
          },
          [h(RenderNode, { value: p.props.children })]
        );
    },
  }),
});

const LayoutGridComp = defineComponent({
  name: 'LayoutGrid',
  description: 'Multi-column responsive grid container for side-by-side nested components.',
  props: z.object({
    children: z.array(z.any()),
    columns: z.number().optional(),
  }),
  component: vueDefineComponent({
    name: 'OpenUiLayoutGrid',
    props: { props: { type: Object, required: true } },
    setup(p) {
      return () => {
        const cols = Math.max(1, Math.min(3, Number(p.props.columns) || 2));
        return h(
          'div',
          {
            class: ['eval-layout-grid', `cols-${cols}`],
            'data-testid': 'layout-grid',
          },
          [h(RenderNode, { value: p.props.children })]
        );
      };
    },
  }),
});

const SectionCardComp = defineComponent({
  name: 'SectionCard',
  description: 'Titled section container grouping nested components.',
  props: z.object({
    title: z.string(),
    subtitle: z.string().optional(),
    children: z.array(z.any()),
  }),
  component: vueDefineComponent({
    name: 'OpenUiSectionCard',
    props: { props: { type: Object, required: true } },
    setup(p) {
      return () =>
        h('section', { class: 'eval-section-card', 'data-testid': 'section-card' }, [
          h('header', { class: 'eval-section-head' }, [
            h('h3', sanitizeDisplayText(p.props.title, 60)),
            p.props.subtitle ? h('p', { class: 'eval-section-sub' }, sanitizeDisplayText(p.props.subtitle, 100)) : null,
          ]),
          h('div', { class: 'eval-section-body' }, [h(RenderNode, { value: p.props.children })]),
        ]);
    },
  }),
});

const MarkdownNoteComp = defineComponent({
  name: 'MarkdownNote',
  description: 'Safe AST-rendered markdown editorial summary (zero v-html).',
  props: MarkdownNoteSchema,
  component: vueDefineComponent({
    name: 'OpenUiMarkdownNote',
    props: { props: { type: Object, required: true } },
    setup(p) {
      return () => {
        const title = p.props.title ? `### ${sanitizeDisplayText(p.props.title, 60)}\n\n` : '';
        const body = sanitizeDisplayText(p.props.body, 800);
        return h(GenUiMarkdownBlock, {
          block: { id: 'openui-md', kind: 'markdown', text: `${title}${body}`, status: 'done' },
        });
      };
    },
  }),
});

const NoticeBannerComp = defineComponent({
  name: 'NoticeBanner',
  description: 'Alert banner for unsatisfiable constraints, out-of-stock, or price-change notices.',
  props: NoticeBannerSchema,
  component: vueDefineComponent({
    name: 'OpenUiNoticeBanner',
    props: { props: { type: Object, required: true } },
    setup(p) {
      return () =>
        h(
          'div',
          {
            class: ['eval-notice-banner', `tone-${p.props.tone || 'info'}`],
            'data-testid': 'notice-banner',
          },
          [
            h('strong', sanitizeDisplayText(p.props.title, 60)),
            h('p', sanitizeDisplayText(p.props.detail, 240)),
          ]
        );
    },
  }),
});

const BudgetPanelComp = defineComponent({
  name: 'BudgetPanel',
  description: 'Interactive zero-LLM budget slider and real-time budget meter.',
  props: BudgetPanelSchema,
  component: vueDefineComponent({
    name: 'OpenUiBudgetPanel',
    props: { props: { type: Object, required: true } },
    setup(p) {
      const store = inject(OPENUI_STORE_KEY)!;
      watch(
        () => Number(p.props.budgetCent || 0),
        (rawBudget) => {
          if (rawBudget > 0 && store.state.value.budgetCent === null) {
            store.dispatchAction('set_budget', { budgetCent: rawBudget });
          }
        },
        { immediate: true }
      );
      return () => {
        const safe = stripUntrustedFields(p.props);
        return h(CommerceBudgetPanel, {
          title: sanitizeDisplayText(safe.title || '预算实时核验', 48),
          allowSlider: safe.allowSlider !== false,
          store,
        });
      };
    },
  }),
});

const ProductShelfComp = defineComponent({
  name: 'ProductShelf',
  description: 'Authoritative SKU recommendation shelf with zero-LLM qty, lock, and local swap.',
  props: ProductShelfSchema,
  component: vueDefineComponent({
    name: 'OpenUiProductShelf',
    props: { props: { type: Object, required: true } },
    setup(p) {
      const store = inject(OPENUI_STORE_KEY)!;
      let lastSig = '';
      watch(
        () => [JSON.stringify(p.props.skuIds || []), JSON.stringify(p.props.quantities || {})] as const,
        () => {
          const safe = stripUntrustedFields(p.props, store.state.value.audit);
          const skuIds = Array.isArray(safe.skuIds) ? safe.skuIds.map(String) : [];
          const sig = `${skuIds.join(',')}|${JSON.stringify(safe.quantities || {})}`;
          if (skuIds.length > 0 && sig !== lastSig) {
            lastSig = sig;
            store.syncAuthoritativeItems(skuIds, {
              quantities: safe.quantities || {},
              reasons: safe.reasons || {},
              badges: safe.badges || {},
              lockedSkuIds: Array.isArray(safe.lockedSkuIds) ? safe.lockedSkuIds.map(String) : [],
              budgetCent: Number(p.props.budgetCent || 0) || null,
              sameStoreOnly: Boolean(safe.sameStoreOnly),
            });
          }
        },
        { immediate: true }
      );
      return () => {
        const safe = stripUntrustedFields(p.props);
        return h(CommerceProductShelf, {
          title: sanitizeDisplayText(safe.title || '权威推荐清单', 48),
          store,
        });
      };
    },
  }),
});

const CompareGridComp = defineComponent({
  name: 'CompareGrid',
  description: 'Dynamic 2-to-N SKU attribute comparison table reusing GenUiCompareMatrixBlock.',
  props: CompareGridSchema,
  component: vueDefineComponent({
    name: 'OpenUiCompareGrid',
    props: { props: { type: Object, required: true } },
    setup(p) {
      const store = inject(OPENUI_STORE_KEY)!;
      return () => {
        const safe = stripUntrustedFields(p.props, store.state.value.audit);
        return h(CommerceCompareGrid, {
          title: sanitizeDisplayText(safe.title || '商品属性动态对比', 48),
          skuIds: Array.isArray(safe.skuIds) ? safe.skuIds.map(String) : [],
          dimensions: Array.isArray(safe.dimensions) ? safe.dimensions.map(String) : undefined,
          winnerSkuId: safe.winnerSkuId ? String(safe.winnerSkuId) : undefined,
          store,
        });
      };
    },
  }),
});

const ClarifyPromptComp = defineComponent({
  name: 'ClarifyPrompt',
  description: 'Interactive preference clarification selector reusing GenUiClarifyBlock.',
  props: ClarifyPromptSchema,
  component: vueDefineComponent({
    name: 'OpenUiClarifyPrompt',
    props: { props: { type: Object, required: true } },
    setup(p) {
      const store = inject(OPENUI_STORE_KEY)!;
      return () => {
        const options = Array.isArray(p.props.options)
          ? p.props.options.map((o: any) => ({
              label: sanitizeDisplayText(o?.label || '', 32),
              prompt: sanitizeDisplayText(o?.prompt || o?.label || '', 80),
            }))
          : [];
        return h(GenUiClarifyBlock, {
          block: {
            id: 'openui-clarify',
            kind: 'ui',
            component: 'clarify_selector',
            status: 'hydrated',
            props: {
              title: sanitizeDisplayText(p.props.title || '请补充你的偏好', 48),
              groups: [{ label: '快捷偏好', options }],
            },
          },
          onPrompt: (q: string) => store.dispatchAction('ask_followup', { prompt: q }),
        });
      };
    },
  }),
});

const ActionBarComp = defineComponent({
  name: 'ActionBar',
  description: 'Whitelisted checkout confirmation and same-store filter action bar.',
  props: ActionBarSchema,
  component: vueDefineComponent({
    name: 'OpenUiActionBar',
    props: { props: { type: Object, required: true } },
    setup(p) {
      const store = inject(OPENUI_STORE_KEY)!;
      return () =>
        h(CommerceActionBar, {
          confirmLabel: sanitizeDisplayText(p.props.confirmLabel || '确认方案并加入购物车', 36),
          showSameStoreToggle: p.props.showSameStoreToggle !== false,
          followups: Array.isArray(p.props.followups)
            ? p.props.followups.map((q: any) => sanitizeDisplayText(q, 40))
            : [],
          store,
        });
    },
  }),
});

export const openUiVueShoppingLibrary = createLibrary({
  root: 'LayoutStack',
  components: [
    LayoutStackComp,
    LayoutGridComp,
    SectionCardComp,
    MarkdownNoteComp,
    NoticeBannerComp,
    BudgetPanelComp,
    ProductShelfComp,
    CompareGridComp,
    ClarifyPromptComp,
    ActionBarComp,
  ],
});
