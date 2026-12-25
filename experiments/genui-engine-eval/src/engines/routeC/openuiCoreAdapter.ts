import { z } from 'zod';
import {
  createLibrary,
  createStreamingParser,
  defineComponent,
  isElementNode,
  type ElementNode,
} from '@openuidev/lang-core';
import {
  createEmptyAuditCounters,
  sanitizeDisplayText,
  stripUntrustedFields,
  type AuthorityAuditCounters,
} from '../../shared/authority';
import {
  ActionBarSchema,
  BudgetPanelSchema,
  ClarifyPromptSchema,
  CompareGridSchema,
  MarkdownNoteSchema,
  NoticeBannerSchema,
  OPENUI_ALLOWED_COMPONENTS,
  ProductShelfSchema,
} from '../../shared/schemas';

/** Hard DoS & security caps missing from upstream @openuidev/lang-core@1.3.1 */
export const MAX_OPENUI_INPUT_CHARS = 32_768;
export const MAX_OPENUI_TREE_DEPTH = 8;
export const MAX_OPENUI_TREE_NODES = 64;

export interface SafeElementNode {
  id: string;
  typeName: string;
  props: Record<string, any>;
  children: SafeElementNode[];
  partial: boolean;
}

export interface RouteCParseOutput {
  root: SafeElementNode | null;
  parseErrors: string[];
  droppedNodes: number;
  nodeCount: number;
  maxDepthObserved: number;
  audit: AuthorityAuditCounters;
  extractedShelfProps: {
    skuIds: string[];
    quantities: Record<string, number>;
    reasons: Record<string, string>;
    badges: Record<string, string>;
    lockedSkuIds: string[];
    budgetCent: number | null;
    sameStoreOnly: boolean;
  } | null;
}

const coreLibrary = createLibrary({
  root: 'LayoutStack',
  components: [
    defineComponent({
      name: 'LayoutStack',
      description: 'Vertical stack container',
      component: null,
      props: z.object({ children: z.array(z.any()), gap: z.enum(['sm', 'md', 'lg']).optional() }),
    }),
    defineComponent({
      name: 'LayoutGrid',
      description: 'Multi-column grid container',
      component: null,
      props: z.object({ children: z.array(z.any()), columns: z.number().optional() }),
    }),
    defineComponent({
      name: 'SectionCard',
      description: 'Titled section container',
      component: null,
      props: z.object({ title: z.string(), subtitle: z.string().optional(), children: z.array(z.any()) }),
    }),
    defineComponent({ name: 'MarkdownNote', description: 'Safe markdown block', component: null, props: MarkdownNoteSchema }),
    defineComponent({ name: 'NoticeBanner', description: 'Notice banner', component: null, props: NoticeBannerSchema }),
    defineComponent({ name: 'BudgetPanel', description: 'Budget slider and meter', component: null, props: BudgetPanelSchema }),
    defineComponent({ name: 'ProductShelf', description: 'Authoritative product shelf', component: null, props: ProductShelfSchema }),
    defineComponent({ name: 'CompareGrid', description: 'Dynamic compare grid', component: null, props: CompareGridSchema }),
    defineComponent({ name: 'ClarifyPrompt', description: 'Preference selector', component: null, props: ClarifyPromptSchema }),
    defineComponent({ name: 'ActionBar', description: 'Whitelisted action bar', component: null, props: ActionBarSchema }),
  ],
});

/**
 * Centralized Zero-Trust Authority & Security Gate for Route C (@openuidev/lang-core only).
 *
 * Unlike Route B (which mounts @openuidev/vue-lang directly and forces every wrapper component
 * to guard itself), Route C intercepts the entire AST/ElementNode tree in ONE auditable gate:
 *   1. Enforces input length, max depth (<=8), and max node count (<=64) against DoS.
 *   2. Enforces strict component whitelist (`OPENUI_ALLOWED_COMPONENTS`).
 *   3. Recursively strips `__proto__`, `constructor`, `prototype`, and all forbidden commerce
 *      keys (`priceCent`, `available`, `stock`, `merchantId`, `quoteVersion`, `orders`, ...).
 *   4. Extracts SKU refs for centralized AuthorityCatalog hydration BEFORE Vue renders.
 */
export function parseAndSanitizeOpenUiCore(rawText: string, complete = true): RouteCParseOutput {
  const audit = createEmptyAuditCounters();
  const parseErrors: string[] = [];
  let droppedNodes = 0;
  let nodeCount = 0;
  let maxDepthObserved = 0;
  let extractedShelfProps: RouteCParseOutput['extractedShelfProps'] = null;
  let discoveredBudgetCent: number | null = null;

  let boundedInput = String(rawText || '');
  if (boundedInput.length > MAX_OPENUI_INPUT_CHARS) {
    parseErrors.push(`input_truncated:${boundedInput.length}>${MAX_OPENUI_INPUT_CHARS}`);
    boundedInput = boundedInput.slice(0, MAX_OPENUI_INPUT_CHARS);
  }

  const streamParser = createStreamingParser(coreLibrary.toJSONSchema(), 'LayoutStack');
  const result = streamParser.set(boundedInput, complete);

  if (Array.isArray(result.meta?.errors)) {
    for (const err of result.meta.errors) {
      parseErrors.push(`${err.code}:${err.message}`);
    }
  }

  const walk = (node: unknown, depth: number, pathKey: string): SafeElementNode | null => {
    if (!isElementNode(node)) return null;
    if (depth > MAX_OPENUI_TREE_DEPTH) {
      droppedNodes += 1;
      audit.droppedNodes += 1;
      parseErrors.push(`max_depth_exceeded:${node.typeName}`);
      return null;
    }
    if (nodeCount >= MAX_OPENUI_TREE_NODES) {
      droppedNodes += 1;
      audit.droppedNodes += 1;
      parseErrors.push(`max_nodes_exceeded:${node.typeName}`);
      return null;
    }
    if (!OPENUI_ALLOWED_COMPONENTS.has(node.typeName)) {
      droppedNodes += 1;
      audit.droppedNodes += 1;
      parseErrors.push(`unknown_or_forbidden_component:${node.typeName}`);
      return null;
    }

    nodeCount += 1;
    if (depth > maxDepthObserved) maxDepthObserved = depth;

    const rawProps = (node as ElementNode).props || {};
    const rawChildren = Array.isArray(rawProps.children) ? rawProps.children : [];
    const propsWithoutChildren: Record<string, any> = {};
    for (const [k, v] of Object.entries(rawProps)) {
      if (k !== 'children') propsWithoutChildren[k] = v;
    }
    const sanitizedProps = stripUntrustedFields(propsWithoutChildren, audit);

    // Keep budgetCent explicitly (user budget ceiling is a user constraint, not a price fact)
    if (typeof rawProps.budgetCent === 'number' && Number.isFinite(rawProps.budgetCent)) {
      sanitizedProps.budgetCent = Math.max(0, Math.round(rawProps.budgetCent));
    }

    if (node.typeName === 'ProductShelf' && Array.isArray(sanitizedProps.skuIds)) {
      extractedShelfProps = {
        skuIds: sanitizedProps.skuIds.map(String),
        quantities: sanitizedProps.quantities || {},
        reasons: sanitizedProps.reasons || {},
        badges: sanitizedProps.badges || {},
        lockedSkuIds: Array.isArray(sanitizedProps.lockedSkuIds)
          ? sanitizedProps.lockedSkuIds.map(String)
          : [],
        budgetCent: typeof sanitizedProps.budgetCent === 'number' && sanitizedProps.budgetCent > 0
          ? sanitizedProps.budgetCent
          : null,
        sameStoreOnly: Boolean(sanitizedProps.sameStoreOnly),
      };
    } else if (
      node.typeName === 'BudgetPanel' &&
      typeof sanitizedProps.budgetCent === 'number' &&
      sanitizedProps.budgetCent > 0
    ) {
      discoveredBudgetCent = sanitizedProps.budgetCent;
    }

    const safeChildren: SafeElementNode[] = [];
    for (let i = 0; i < rawChildren.length; i += 1) {
      const child = walk(rawChildren[i], depth + 1, `${pathKey}.${i}`);
      if (child) safeChildren.push(child);
    }

    return {
      id: (node as ElementNode).componentId || `${node.typeName}-${pathKey}`,
      typeName: node.typeName,
      props: {
        ...sanitizedProps,
        title: sanitizedProps.title ? sanitizeDisplayText(sanitizedProps.title, 60) : undefined,
      },
      children: safeChildren,
      partial: Boolean((node as ElementNode).partial),
    };
  };

  const root = result.root ? walk(result.root, 0, 'root') : null;
  if (extractedShelfProps && extractedShelfProps.budgetCent === null && discoveredBudgetCent !== null) {
    extractedShelfProps.budgetCent = discoveredBudgetCent;
  }

  return {
    root,
    parseErrors,
    droppedNodes,
    nodeCount,
    maxDepthObserved,
    audit,
    extractedShelfProps,
  };
}
