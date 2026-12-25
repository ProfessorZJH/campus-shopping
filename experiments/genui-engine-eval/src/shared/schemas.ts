import { z } from 'zod';

/**
 * Shared Zod v4 Component Schemas for OpenUI (Routes B & C).
 *
 * ZERO-TRUST DESIGN:
 *   Schemas intentionally OMIT `priceCent`, `available`, `merchantId`, `quoteVersion`,
 *   and `orderStatus`. The LLM outputs ONLY SKU IDs (`skuIds`), layout structure,
 *   editorial reasons, quantities, and declarative state bindings. Real commerce facts
 *   are injected strictly from `AuthorityCatalog` (Java/MySQL).
 */

export const MarkdownNoteSchema = z.object({
  title: z.string().optional(),
  body: z.string(),
});

export const NoticeBannerSchema = z.object({
  tone: z.enum(['info', 'warning', 'error', 'success']).optional(),
  title: z.string(),
  detail: z.string(),
});

export const BudgetPanelSchema = z.object({
  title: z.string().optional(),
  budgetCent: z.number().optional(),
  skuIds: z.array(z.string()),
  allowSlider: z.boolean().optional(),
});

export const ProductShelfSchema = z.object({
  title: z.string().optional(),
  skuIds: z.array(z.string()),
  quantities: z.record(z.string(), z.number()).optional(),
  reasons: z.record(z.string(), z.string()).optional(),
  badges: z.record(z.string(), z.string()).optional(),
  lockedSkuIds: z.array(z.string()).optional(),
  sameStoreOnly: z.boolean().optional(),
  budgetCent: z.number().optional(),
});

export const CompareGridSchema = z.object({
  title: z.string().optional(),
  skuIds: z.array(z.string()),
  dimensions: z.array(z.string()).optional(),
  winnerSkuId: z.string().optional(),
  diffOnlyDefault: z.boolean().optional(),
});

export const ClarifyOptionSchema = z.object({
  label: z.string(),
  prompt: z.string(),
});

export const ClarifyPromptSchema = z.object({
  title: z.string(),
  options: z.array(ClarifyOptionSchema),
});

export const ActionBarSchema = z.object({
  confirmLabel: z.string().optional(),
  showSameStoreToggle: z.boolean().optional(),
  followups: z.array(z.string()).optional(),
});

export const OPENUI_ALLOWED_COMPONENTS = new Set([
  'LayoutStack',
  'LayoutGrid',
  'SectionCard',
  'MarkdownNote',
  'NoticeBanner',
  'BudgetPanel',
  'ProductShelf',
  'CompareGrid',
  'ClarifyPrompt',
  'ActionBar',
]);

/**
 * Compact OpenUI Lang system prompt for shopping guide (used identically for Route B & Route C).
 * Saved & measured explicitly so prompt token costs are 100% transparent across Routes A/B/C/D.
 */
export const OPENUI_SHOPPING_PROMPT_RULES = `
你是校园智能导购助手。请使用 OpenUI Lang 输出可交互购物界面，严格遵守以下规则：
1. 每行一条语句：identifier = ComponentName(arg1, arg2, ...)，位置参数严格按下方签名顺序，禁止命名参数、禁止 Markdown 代码块围栏外的多余解释。
2. 必须存在名为 root 的顶层语句（通常为 LayoutStack）。支持任意嵌套 LayoutStack / LayoutGrid / SectionCard。
3. 零信任权威规则：只允许输出候选列表中的真实 skuId，严禁编造价格、库存、门店或订单状态；系统会自动水合真实价格与库存。
4. 可用组件签名（严格位置参数）：
   - LayoutStack(children: array, gap?: "sm"|"md"|"lg")
   - LayoutGrid(children: array, columns?: number)
   - SectionCard(title: string, subtitle?: string, children: array)
   - MarkdownNote(title: string, body: string)
   - NoticeBanner(tone: "info"|"warning"|"error"|"success", title: string, detail: string)
   - BudgetPanel(title: string, budgetCent: number, skuIds: array, allowSlider: boolean)
   - ProductShelf(title: string, skuIds: array, quantities: object, reasons: object, badges: object, lockedSkuIds: array, sameStoreOnly: boolean, budgetCent: number)
   - CompareGrid(title: string, skuIds: array, dimensions: array, winnerSkuId: string, diffOnlyDefault: boolean)
   - ClarifyPrompt(title: string, options: array<{label, prompt}>)
   - ActionBar(confirmLabel: string, showSameStoreToggle: boolean, followups: array<string>)
5. 预算单位为分（例如 30元 = 3000，无预算传 0）。无可行方案时使用 NoticeBanner("warning", ...) + ClarifyPrompt(...)。
`.trim();

/**
 * Equivalent A2UI v1.0 system prompt for shopping guide (Route D).
 */
export const A2UI_SHOPPING_PROMPT_RULES = `
你是校园智能导购助手。请严格输出合法的 A2UI v1.0 JSON 消息数组（不要输出数组之外的文字），遵守以下规则：
1. 数组包含三条消息：createSurface（surfaceId="guide_surface"）、updateComponents（扁平邻接表，必须包含 id="root"）、updateDataModel（path="/"，写入 skuIds/quantities/budgetCent/sameStoreOnly）。
2. 所有组件 id 必须为 UAX #31 合法标识符（仅字母/数字/下划线，禁止连字符 "-"，不能以数字开头）。
3. 零信任权威规则：仅引用候选池中的真实 skuId，严禁虚构价格、库存、门店或订单状态。
4. 允许的组件类型（component 字段）：
   - LayoutStack: { id, component: "LayoutStack", children: string[], gap?: "sm"|"md"|"lg" }
   - LayoutGrid: { id, component: "LayoutGrid", children: string[], columns?: number }
   - SectionCard: { id, component: "SectionCard", title: string, subtitle?: string, children: string[] }
   - MarkdownNote: { id, component: "MarkdownNote", title?: string, body: string }
   - NoticeBanner: { id, component: "NoticeBanner", tone: "info"|"warning"|"error"|"success", title: string, detail: string }
   - BudgetPanel: { id, component: "BudgetPanel", title: string, budgetPath: {"@path": "/budgetCent"}, totalExpr: {"@call": "sumCart", "args": {"items": {"@path": "/items"}}}, remainExpr: {"@call": "budgetRemain", "args": {"budget": {"@path": "/budgetCent"}, "items": {"@path": "/items"}}} }
   - ProductShelf: { id, component: "ProductShelf", title: string, skuIds: string[], reasons?: object, badges?: object, lockedSkuIds?: string[] }
   - CompareGrid: { id, component: "CompareGrid", title: string, skuIds: string[], dimensions?: string[], winnerSkuId?: string }
   - ClarifyPrompt: { id, component: "ClarifyPrompt", title: string, options: [{label, prompt}] }
   - ActionBar: { id, component: "ActionBar", confirmLabel: string, showSameStoreToggle?: boolean, followups?: string[] }
5. 预算单位为分（30元 = 3000）。无可行方案时使用 NoticeBanner + ClarifyPrompt。
`.trim();

/**
 * Equivalent GenUI v2 prompt summary (Route A — mirrors ai-service/app/engine.py EXPLAIN_GENUI_SYSTEM).
 */
export const GENUI_V2_SHOPPING_PROMPT_RULES = `
你是校园智能导购助手。请使用 GenUI v2 块协议输出中文导购回复，严格遵守以下规则：
1. 可自由穿插简洁中文说明与行首独占 UI 块：:::ui[component]\\n{JSON}\\n:::
2. 允许的 5 个白名单组件：proposal_cards、compare_matrix、budget_meter、clarify_selector、citation_cards（禁止 order_status）。
3. 零信任权威规则：JSON 中只允许引用候选列表中的真实 skuId，严禁写入 priceCent、available、merchantId、quoteVersion、proposalId。
4. 块 JSON 规范：
   - proposal_cards: {"title":"...", "skuIds":["..."], "quantities":{"skuId":1}, "reasonBySku":{"skuId":"..."}, "badgeBySku":{"skuId":"..."}}
   - compare_matrix: {"title":"...", "skuIds":["..."], "dimensions":["单价","规格","门店"], "winnerSkuId":"..."}
   - budget_meter: {"title":"...", "budgetCent":3000, "skuIds":["..."]}
   - clarify_selector: {"title":"...", "groups":[{"label":"...", "options":[{"label":"...", "prompt":"..."}]}]}
5. 预算单位为分（30元 = 3000）。无可行方案时说明原因并输出 clarify_selector。
`.trim();
