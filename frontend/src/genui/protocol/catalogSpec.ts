import { z } from '../security/zodCspInit';

/**
 * GenUI Ω 受控组件目录唯一契约定义（Phase 01）：
 * - 覆盖四大职责层：基础布局（A）、信息表达（B）、校园购物业务（C）、交互控件（D）；
 * - 零信任契约：所有商品组件仅声明 `skuId` / `skuIds` 与文案原因，严禁声明价格、库存、商户或订单状态字段；
 * - 组件清单与 Python 提示词、Java 水合白名单保持单源一致（由自动化一致性单测守卫）。
 */

export const OMEGA_LAYOUT_COMPONENTS = [
  'Stack',
  'Grid',
  'Section',
  'Group',
  'Tabs',
  'Divider',
] as const;

export const OMEGA_INFO_COMPONENTS = [
  'Heading',
  'Text',
  'Badge',
  'Notice',
  'Metric',
  'Progress',
  'Citation',
] as const;

export const OMEGA_COMMERCE_COMPONENTS = [
  'ProductCard',
  'ProductShelf',
  'ProductGroup',
  'CompareGrid',
  'BudgetPanel',
  'ConstraintSummary',
  'ClarifySelector',
  'ProposalSummary',
  'ActionBar',
] as const;

export const OMEGA_CONTROL_COMPONENTS = ['ChoiceGroup', 'Toggle'] as const;

export const OMEGA_ALL_COMPONENT_NAMES = [
  ...OMEGA_LAYOUT_COMPONENTS,
  ...OMEGA_INFO_COMPONENTS,
  ...OMEGA_COMMERCE_COMPONENTS,
  ...OMEGA_CONTROL_COMPONENTS,
] as const;

export type OmegaComponentName = (typeof OMEGA_ALL_COMPONENT_NAMES)[number];

export const OMEGA_PRODUCT_ROLES = [
  'PRIMARY',
  'BUNDLE_ITEM',
  'ALTERNATIVE',
  'OPTIONAL_ADDON',
  'COMPARE_ONLY',
  'REFERENCE_ONLY',
] as const;

export type OmegaProductRole = (typeof OMEGA_PRODUCT_ROLES)[number];

export const OMEGA_SELECTION_MODES = ['SINGLE', 'MULTIPLE', 'ALL', 'DISPLAY_ONLY'] as const;

export type OmegaSelectionMode = (typeof OMEGA_SELECTION_MODES)[number];

export const OMEGA_TRUSTED_METRIC_BINDINGS = [
  'proposal.totalCent',
  'proposal.remainingCent',
  'proposal.selectedUnits',
  'proposal.selectedProductCount',
  'proposal.storeCount',
  'proposal.perPersonCent',
  'proposal.withinBudget',
  'product.priceCent',
  'product.available',
  'product.unitPriceCent',
] as const;

export type OmegaTrustedMetricBinding = (typeof OMEGA_TRUSTED_METRIC_BINDINGS)[number];

export const OMEGA_ALLOWED_COMPONENT_SET: ReadonlySet<string> = new Set(OMEGA_ALL_COMPONENT_NAMES);

const AnyChildSchema = z.any();
const ProductRoleSchema = z.enum(OMEGA_PRODUCT_ROLES);
const SelectionModeSchema = z.enum(OMEGA_SELECTION_MODES);
const TrustedMetricBindingSchema = z.enum(OMEGA_TRUSTED_METRIC_BINDINGS);

export const OMEGA_COMPONENT_SCHEMAS = {
  // A. 基础布局组件
  Stack: z.object({
    children: z.array(AnyChildSchema),
    gap: z.enum(['sm', 'md', 'lg']).optional(),
  }),
  Grid: z.object({
    children: z.array(AnyChildSchema),
    columns: z.number().int().min(1).max(3).optional(),
  }),
  Section: z.object({
    title: z.string(),
    subtitle: z.string().optional(),
    children: z.array(AnyChildSchema),
  }),
  Group: z.object({
    title: z.string(),
    description: z.string().optional(),
    children: z.array(AnyChildSchema),
  }),
  Tabs: z.object({
    tabs: z.array(
      z.object({
        label: z.string(),
        content: z.any(),
      }),
    ),
  }),
  Divider: z.object({
    label: z.string().optional(),
  }),

  // B. 信息表达组件
  Heading: z.object({
    text: z.string(),
    level: z.number().int().min(2).max(4).optional(),
  }),
  Text: z.object({
    content: z.string(),
    tone: z.enum(['default', 'muted', 'emphasis']).optional(),
  }),
  Badge: z.object({
    label: z.string(),
    tone: z.enum(['neutral', 'primary', 'success', 'warning', 'danger']).optional(),
  }),
  Notice: z.object({
    tone: z.enum(['info', 'warning', 'error', 'success']).optional(),
    title: z.string(),
    detail: z.string(),
  }),
  Metric: z.object({
    label: z.string(),
    value: z.string().optional(),
    hint: z.string().optional(),
    binding: TrustedMetricBindingSchema.optional(),
    skuId: z.string().optional(),
    headcount: z.number().int().min(1).max(99).optional(),
  }),
  Progress: z.object({
    label: z.string(),
    value: z.number().optional(),
    max: z.number().optional(),
    hint: z.string().optional(),
  }),
  Citation: z.object({
    title: z.string().optional(),
    documentIds: z.array(z.string()),
  }),

  // C. 校园购物业务组件（严禁含价格/库存/门店/订单字段，全部由 Java 权威数据绑定）
  ProductCard: z.object({
    skuId: z.string(),
    reason: z.string().optional(),
    badge: z.string().optional(),
    quantity: z.number().int().min(1).max(99).optional(),
    locked: z.boolean().optional(),
    showActions: z.boolean().optional(),
    role: ProductRoleSchema.optional(),
    selectionGroup: z.string().optional(),
    selectionMode: SelectionModeSchema.optional(),
  }),
  ProductShelf: z.object({
    title: z.string().optional(),
    skuIds: z.array(z.string()),
    quantities: z.record(z.string(), z.number()).optional(),
    reasons: z.record(z.string(), z.string()).optional(),
    badges: z.record(z.string(), z.string()).optional(),
    lockedSkuIds: z.array(z.string()).optional(),
    layout: z.enum(['grid', 'list']).optional(),
    role: ProductRoleSchema.optional(),
    roles: z.record(z.string(), ProductRoleSchema).optional(),
    selectionGroup: z.string().optional(),
    selectionMode: SelectionModeSchema.optional(),
  }),
  ProductGroup: z.object({
    title: z.string(),
    subtitle: z.string().optional(),
    skuIds: z.array(z.string()),
    quantities: z.record(z.string(), z.number()).optional(),
    reasons: z.record(z.string(), z.string()).optional(),
    badges: z.record(z.string(), z.string()).optional(),
    lockedSkuIds: z.array(z.string()).optional(),
    role: ProductRoleSchema.optional(),
    roles: z.record(z.string(), ProductRoleSchema).optional(),
    selectionGroup: z.string().optional(),
    selectionMode: SelectionModeSchema.optional(),
  }),
  CompareGrid: z.object({
    title: z.string().optional(),
    skuIds: z.array(z.string()),
    dimensions: z.array(z.string()).optional(),
    winnerSkuId: z.string().optional(),
    diffOnlyDefault: z.boolean().optional(),
  }),
  BudgetPanel: z.object({
    title: z.string().optional(),
    budgetCent: z.number().optional(),
    allowAdjust: z.boolean().optional(),
    headcount: z.number().int().min(1).max(99).optional(),
  }),
  ConstraintSummary: z.object({
    title: z.string().optional(),
    constraints: z.array(
      z.object({
        label: z.string(),
        value: z.string(),
        met: z.boolean().optional(),
        kind: z.enum(['budget', 'same_store', 'headcount', 'dietary', 'stock', 'other']).optional(),
      }),
    ),
  }),
  ClarifySelector: z.object({
    title: z.string().optional(),
    groups: z.array(
      z.object({
        key: z.string().optional(),
        label: z.string(),
        options: z.array(
          z.object({
            label: z.string(),
            value: z.string().optional(),
            prompt: z.string().optional(),
          }),
        ),
      }),
    ),
  }),
  ProposalSummary: z.object({
    title: z.string().optional(),
    note: z.string().optional(),
  }),
  ActionBar: z.object({
    confirmLabel: z.string().optional(),
    showSameStoreToggle: z.boolean().optional(),
    followups: z.array(z.string()).optional(),
  }),

  // D. 独立交互控件（QuantityStepper / LockAction / ReplaceAction / BudgetInput 内置于业务组件并共享同一 slotId 状态）
  ChoiceGroup: z.object({
    label: z.string(),
    options: z.array(
      z.object({
        label: z.string(),
        prompt: z.string().optional(),
      }),
    ),
  }),
  Toggle: z.object({
    label: z.string(),
    setting: z.enum(['sameStoreOnly', 'diffOnly']),
  }),
} as const;
