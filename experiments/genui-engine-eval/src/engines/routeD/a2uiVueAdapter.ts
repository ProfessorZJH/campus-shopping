import { z } from 'zod';
import {
  Catalog,
  MessageProcessor,
  createFunctionImplementation,
  getValue,
  type ComponentApi,
} from '@a2ui/web_core';
import {
  createEmptyAuditCounters,
  sanitizeDisplayText,
  stripUntrustedFields,
  type AuthorityAuditCounters,
} from '../../shared/authority';
import { OPENUI_ALLOWED_COMPONENTS } from '../../shared/schemas';

/**
 * Custom arithmetic & cart-aggregation functions for A2UI v1.0.
 *
 * EMPIRICAL FINDING (verified from a2ui-project/a2ui@1ff5fda source):
 *   A2UI Basic Catalog & ExpressionParser contain ZERO arithmetic operators (+ - * /)
 *   or array aggregations (sum/count). Every deterministic shopping calculation MUST be
 *   registered manually as custom functions on a bespoke Catalog!
 */
export function createShoppingA2uiFunctions() {
  return [
    createFunctionImplementation(
      {
        name: 'mul',
        returnType: 'number',
        schema: z.object({ a: z.number(), b: z.number() }),
      },
      (args) => Number(args.a || 0) * Number(args.b || 0)
    ),
    createFunctionImplementation(
      {
        name: 'sub',
        returnType: 'number',
        schema: z.object({ a: z.number(), b: z.number() }),
      },
      (args) => Number(args.a || 0) - Number(args.b || 0)
    ),
    createFunctionImplementation(
      {
        name: 'sumCart',
        returnType: 'number',
        schema: z.object({ items: z.array(z.any()) }),
      },
      (args) => {
        const items = Array.isArray(args.items) ? args.items : [];
        return items.reduce((sum, item) => {
          if (!item || item.selected === false) return sum;
          return sum + Number(item.priceCent || 0) * Number(item.quantity || 1);
        }, 0);
      }
    ),
    createFunctionImplementation(
      {
        name: 'budgetRemain',
        returnType: 'number',
        schema: z.object({ budget: z.number(), items: z.array(z.any()) }),
      },
      (args) => {
        const items = Array.isArray(args.items) ? args.items : [];
        const used = items.reduce((sum, item) => {
          if (!item || item.selected === false) return sum;
          return sum + Number(item.priceCent || 0) * Number(item.quantity || 1);
        }, 0);
        return Number(args.budget || 0) - used;
      }
    ),
    createFunctionImplementation(
      {
        name: 'formatYuan',
        returnType: 'string',
        schema: z.object({ cent: z.number() }),
      },
      (args) => `¥${(Number(args.cent || 0) / 100).toFixed(2)}`
    ),
  ];
}

const shoppingComponentApis: ComponentApi[] = [
  { name: 'LayoutStack', schema: z.object({ children: z.array(z.string()).optional(), gap: z.string().optional() }).passthrough() },
  { name: 'LayoutGrid', schema: z.object({ children: z.array(z.string()).optional(), columns: z.number().optional() }).passthrough() },
  { name: 'SectionCard', schema: z.object({ title: z.string().optional(), subtitle: z.string().optional(), children: z.array(z.string()).optional() }).passthrough() },
  { name: 'MarkdownNote', schema: z.object({ title: z.string().optional(), body: z.string().optional() }).passthrough() },
  { name: 'NoticeBanner', schema: z.object({ tone: z.string().optional(), title: z.string().optional(), detail: z.string().optional() }).passthrough() },
  { name: 'BudgetPanel', schema: z.object({ title: z.string().optional() }).passthrough() },
  { name: 'ProductShelf', schema: z.object({ title: z.string().optional(), skuIds: z.array(z.string()).optional() }).passthrough() },
  { name: 'CompareGrid', schema: z.object({ title: z.string().optional(), skuIds: z.array(z.string()).optional() }).passthrough() },
  { name: 'ClarifyPrompt', schema: z.object({ title: z.string().optional(), options: z.array(z.any()).optional() }).passthrough() },
  { name: 'ActionBar', schema: z.object({ confirmLabel: z.string().optional() }).passthrough() },
];

export interface A2uiFlatComponent {
  id: string;
  component: string;
  props: Record<string, any>;
}

export interface RouteDParseOutput {
  surfaceId: string;
  componentsById: Record<string, A2uiFlatComponent>;
  rootId: string | null;
  dataModel: Record<string, any>;
  parseErrors: string[];
  droppedNodes: number;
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
  webCoreProcessed: boolean;
}

/**
 * Extracts A2UI JSON messages from raw LLM text (supports JSON array or JSONL lines).
 * Proves concretely that @a2ui/web_core@0.18.0 provides NO client-side streaming text parser.
 */
function extractA2uiMessages(rawText: string): { messages: any[]; errors: string[] } {
  const trimmed = String(rawText || '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (!trimmed) return { messages: [], errors: [] };
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return { messages: parsed, errors: [] };
    if (parsed && typeof parsed === 'object') return { messages: [parsed], errors: [] };
  } catch {
    // Fallback to JSONL line-by-line extraction for streaming resilience
  }
  const messages: any[] = [];
  const errors: string[] = [];
  for (const line of trimmed.split('\n')) {
    const l = line.trim();
    if (!l || l === '[' || l === ']' || l === ',') continue;
    const clean = l.replace(/,$/, '');
    try {
      const obj = JSON.parse(clean);
      if (obj && typeof obj === 'object') messages.push(obj);
    } catch {
      errors.push(`invalid_jsonl_chunk:${clean.slice(0, 40)}`);
    }
  }
  if (messages.length === 0 && errors.length === 0) {
    errors.push('incomplete_a2ui_json');
  }
  return { messages, errors };
}

/**
 * Runs REAL @a2ui/web_core@0.18.0 `MessageProcessor` with a custom Vue shopping `Catalog`,
 * enforcing zero-trust authority stripping BEFORE ingestion into A2UI's DataModel.
 */
export function processA2uiStream(rawText: string): RouteDParseOutput {
  const audit = createEmptyAuditCounters();
  const { messages, errors: parseErrors } = extractA2uiMessages(rawText);
  let droppedNodes = 0;
  let surfaceId = 'guide_surface';
  const componentsById: Record<string, A2uiFlatComponent> = {};
  let extractedShelfProps: RouteDParseOutput['extractedShelfProps'] = null;
  let webCoreProcessed = false;

  const catalog = new Catalog<ComponentApi>(
    'https://campus-shopping.local/a2ui/shopping/v1',
    '1.0',
    shoppingComponentApis,
    createShoppingA2uiFunctions()
  );
  const processor = new MessageProcessor([catalog]);

  const sanitizedMessages: any[] = [];
  let modelQuantities: Record<string, number> = {};
  let modelBudgetCent: number | null = null;
  let modelSameStoreOnly = false;
  let modelSkuIds: string[] = [];

  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const copy: Record<string, any> = { ...msg };
    if (!copy.version || copy.version === 'v1.0') copy.version = '1.0';

    if (copy.createSurface && typeof copy.createSurface === 'object') {
      surfaceId = String(copy.createSurface.surfaceId || 'guide_surface');
      copy.createSurface = {
        ...copy.createSurface,
        surfaceId,
        catalogId: 'https://campus-shopping.local/a2ui/shopping/v1',
      };
    }

    if (copy.updateDataModel && typeof copy.updateDataModel === 'object') {
      const rawVal = copy.updateDataModel.value;
      const safeVal = stripUntrustedFields(rawVal, audit);
      if (rawVal && typeof rawVal === 'object') {
        if (typeof (rawVal as any).budgetCent === 'number') {
          modelBudgetCent = Math.max(0, Math.round((rawVal as any).budgetCent));
          (safeVal as any).budgetCent = modelBudgetCent;
        }
        if (typeof (rawVal as any).sameStoreOnly === 'boolean') {
          modelSameStoreOnly = (rawVal as any).sameStoreOnly;
        }
        if ((rawVal as any).quantities && typeof (rawVal as any).quantities === 'object') {
          modelQuantities = (rawVal as any).quantities;
        }
        if (Array.isArray((rawVal as any).skuIds)) {
          modelSkuIds = (rawVal as any).skuIds.map(String);
        }
      }
      copy.updateDataModel = { ...copy.updateDataModel, surfaceId, value: safeVal };
    }

    if (copy.updateComponents && Array.isArray(copy.updateComponents.components)) {
      const safeComps: any[] = [];
      for (const comp of copy.updateComponents.components) {
        const compType = String(comp?.component || '');
        const compId = String(comp?.id || '');
        if (!compId || !OPENUI_ALLOWED_COMPONENTS.has(compType)) {
          droppedNodes += 1;
          audit.droppedNodes += 1;
          parseErrors.push(`unknown_or_forbidden_component:${compType || 'missing'}`);
          continue;
        }
        const safeComp = stripUntrustedFields(comp, audit);
        safeComp.id = compId;
        safeComp.component = compType;
        if (typeof comp.budgetCent === 'number') {
          safeComp.budgetCent = Math.max(0, Math.round(comp.budgetCent));
        }
        componentsById[compId] = {
          id: compId,
          component: compType,
          props: safeComp,
        };
        if (compType === 'ProductShelf') {
          const skuIds = Array.isArray(safeComp.skuIds) ? safeComp.skuIds.map(String) : modelSkuIds;
          extractedShelfProps = {
            skuIds,
            quantities: { ...modelQuantities, ...(safeComp.quantities || {}) },
            reasons: safeComp.reasons || {},
            badges: safeComp.badges || {},
            lockedSkuIds: Array.isArray(safeComp.lockedSkuIds) ? safeComp.lockedSkuIds.map(String) : [],
            budgetCent: modelBudgetCent ?? (typeof safeComp.budgetCent === 'number' ? safeComp.budgetCent : null),
            sameStoreOnly: modelSameStoreOnly || Boolean(safeComp.sameStoreOnly),
          };
        }
        safeComps.push(safeComp);
      }
      copy.updateComponents = { ...copy.updateComponents, surfaceId, components: safeComps };
    }

    sanitizedMessages.push(copy);
  }

  let dataModel: Record<string, any> = {};
  if (sanitizedMessages.length > 0) {
    try {
      const errs = processor.processMessagesWithErrors(sanitizedMessages);
      webCoreProcessed = true;
      if (Array.isArray(errs)) {
        for (const e of errs) {
          const errObj = (e as any)?.error || e;
          parseErrors.push(`web_core:${errObj?.code || 'err'}:${sanitizeDisplayText(errObj?.message || '', 80)}`);
        }
      }
      const surface = processor.model.getSurface(surfaceId);
      if (surface) {
        const rawRoot = getValue(surface.dataModel.get('/'));
        if (rawRoot && typeof rawRoot === 'object') {
          dataModel = rawRoot as Record<string, any>;
        }
      }
    } catch (err: any) {
      parseErrors.push(`web_core_exception:${sanitizeDisplayText(err?.message || String(err), 100)}`);
    }
  }

  const rootId = componentsById.root
    ? 'root'
    : Object.keys(componentsById)[0] || null;

  return {
    surfaceId,
    componentsById,
    rootId,
    dataModel,
    parseErrors,
    droppedNodes,
    audit,
    extractedShelfProps,
    webCoreProcessed,
  };
}
