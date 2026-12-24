import { defineAsyncComponent, type Component } from 'vue';
import GenUiBudgetMeterBlock from './GenUiBudgetMeterBlock.vue';
import GenUiCitationBlock from './GenUiCitationBlock.vue';
import GenUiClarifyBlock from './GenUiClarifyBlock.vue';
import GenUiCompareMatrixBlock from './GenUiCompareMatrixBlock.vue';
import GenUiMarkdownBlock from './GenUiMarkdownBlock.vue';
import GenUiOrderStatusBlock from './GenUiOrderStatusBlock.vue';
import GenUiProposalCardsBlock from './GenUiProposalCardsBlock.vue';
import GenUiSkeletonBlock from './GenUiSkeletonBlock.vue';
import type { GenUiBlock, GenUiComponentType } from './types';

/** 按需懒加载 GenUI Ω 运行时（@openuidev/lang-core@1.3.1），首页/购物车/商家后台零包体增加。 */
const GenUiOmegaBlock = defineAsyncComponent(
  () => import('../../genui/runtime/GenUiOmegaBlock.vue'),
);

/** 按需懒加载新一代 Intelligent UI 引擎（QuickJS-NG WASM Worker + 原子原语渲染器），首页/购物车/详情页零 WASM 包体增加。 */
const IntelligentUiBlock = defineAsyncComponent(
  () => import('../../genui/iui/IntelligentUiBlock.vue'),
);

/**
 * Vue 3 受控白名单 GenUI 组件注册表：
 * 严禁原始 HTML 注入、动态模板编译或内联脚本；仅允许注册表内的受控组件通过 <component :is> 动态渲染。
 */
export const GENUI_COMPONENT_REGISTRY: Readonly<Record<GenUiComponentType, Component>> =
  Object.freeze({
    proposal_cards: GenUiProposalCardsBlock,
    compare_matrix: GenUiCompareMatrixBlock,
    budget_meter: GenUiBudgetMeterBlock,
    clarify_selector: GenUiClarifyBlock,
    order_status: GenUiOrderStatusBlock,
    citation_cards: GenUiCitationBlock,
    omega_ui: GenUiOmegaBlock,
    intelligent_ui: IntelligentUiBlock,
  });

export function resolveGenUiComponent(block: GenUiBlock | null | undefined): Component | null {
  if (!block || block.status === 'dropped') return null;
  if (block.kind === 'markdown') {
    return GenUiMarkdownBlock;
  }
  if (block.kind === 'ui') {
    if (block.status === 'skeleton') {
      return GenUiSkeletonBlock;
    }
    const name = String(block.component || '') as GenUiComponentType;
    return Object.prototype.hasOwnProperty.call(GENUI_COMPONENT_REGISTRY, name)
      ? GENUI_COMPONENT_REGISTRY[name]
      : null;
  }
  return null;
}

export function blockComponentKey(block: GenUiBlock): string {
  if (block.kind === 'markdown') return `${block.id}:md`;
  // intelligent_ui 必须跨 streaming -> hydrated -> done 复用同一个组件实例与 QuickJS Isolate，绝不因状态切换卸载重置用户交互。
  if (block.component === 'intelligent_ui') return `${block.id}:intelligent_ui`;
  return `${block.id}:${block.component || 'ui'}:${block.status === 'skeleton' ? 'skeleton' : 'ready'}`;
}
