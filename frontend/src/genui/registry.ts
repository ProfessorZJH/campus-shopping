import type { Component } from 'vue';
import GenUiL1Primitive from './components/GenUiL1Primitive.vue';
import GenUiL2Widget from './components/GenUiL2Widget.vue';
import GenUiL3Commerce from './components/GenUiL3Commerce.vue';
import type { GenUiComponentRegistry, GenUiComponentType } from './types';

const REGISTRY_ENTRIES: Record<GenUiComponentType, Component> = {
  // L1 Layout & Typography (12)
  Text: GenUiL1Primitive,
  Markdown: GenUiL1Primitive,
  Heading: GenUiL1Primitive,
  Row: GenUiL1Primitive,
  Column: GenUiL1Primitive,
  Stack: GenUiL1Primitive,
  Grid: GenUiL1Primitive,
  Card: GenUiL1Primitive,
  Divider: GenUiL1Primitive,
  Caption: GenUiL1Primitive,
  Spacer: GenUiL1Primitive,
  ResponsiveBox: GenUiL1Primitive,
  // L2 General Display, Charts & Forms (13)
  Image: GenUiL2Widget,
  MediaText: GenUiL2Widget,
  Carousel: GenUiL2Widget,
  DataTable: GenUiL2Widget,
  Chart: GenUiL2Widget,
  Metric: GenUiL2Widget,
  Timeline: GenUiL2Widget,
  Slider: GenUiL2Widget,
  RadioGroup: GenUiL2Widget,
  CheckboxGroup: GenUiL2Widget,
  DynamicForm: GenUiL2Widget,
  Calculator: GenUiL2Widget,
  EvidenceCitation: GenUiL2Widget,
  // L3 Campus Shopping Domain (10)
  ProductCard: GenUiL3Commerce,
  ProductList: GenUiL3Commerce,
  ProductComparison: GenUiL3Commerce,
  BudgetChart: GenUiL3Commerce,
  ShoppingPlan: GenUiL3Commerce,
  ShoppingChecklist: GenUiL3Commerce,
  ClarificationForm: GenUiL3Commerce,
  SceneAnalysis: GenUiL3Commerce,
  ProposalConfirmation: GenUiL3Commerce,
  ActionBar: GenUiL3Commerce,
};

export const GENUI_COMPONENT_REGISTRY: GenUiComponentRegistry = Object.freeze(REGISTRY_ENTRIES);
