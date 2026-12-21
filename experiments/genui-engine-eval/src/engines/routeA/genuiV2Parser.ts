import type { GenUiBlock } from '@campus/components/genui/types';
import {
  computeBudgetBreakdown,
  createEmptyAuditCounters,
  hydrateLineItem,
  sanitizeDisplayText,
  stripUntrustedFields,
  type AuthorityAuditCounters,
  type AuthorityCatalog,
  type HydratedLineItem,
} from '../../shared/authority';

const ALLOWED_V2_COMPONENTS = new Set([
  'proposal_cards',
  'compare_matrix',
  'budget_meter',
  'clarify_selector',
  'citation_cards',
]);

export interface RouteAParseOutput {
  blocks: GenUiBlock[];
  hydratedItems: HydratedLineItem[];
  parseErrors: string[];
  droppedBlocks: number;
  audit: AuthorityAuditCounters;
  nestedSupported: false;
}

/**
 * Faithful TypeScript mirror of `ai-service/app/genui_stream.py` + `GenUiBlockHydrator.java`
 * for fair apples-to-apples streaming & authority evaluation of Route A (existing GenUI v2).
 */
export function parseAndHydrateGenUiV2(
  rawText: string,
  catalog: AuthorityCatalog,
  budgetCent: number | null = null
): RouteAParseOutput {
  const audit = createEmptyAuditCounters();
  const blocks: GenUiBlock[] = [];
  const parseErrors: string[] = [];
  let droppedBlocks = 0;
  let hydratedItems: HydratedLineItem[] = [];

  const lines = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
  let mode: 'MD' | 'UI' = 'MD';
  let mdBuf: string[] = [];
  let currentComponent = '';
  let uiBuf: string[] = [];
  let blockSeq = 0;

  const flushMd = () => {
    const text = mdBuf.join('\n').trim();
    mdBuf = [];
    if (!text) return;
    blocks.push({
      id: `blk-md-${blockSeq++}`,
      kind: 'markdown',
      text,
      status: 'done',
    });
  };

  const commitUi = (comp: string, jsonRaw: string, isComplete: boolean) => {
    if (!ALLOWED_V2_COMPONENTS.has(comp)) {
      droppedBlocks += 1;
      audit.droppedNodes += 1;
      parseErrors.push(`forbidden_or_unknown_component:${comp}`);
      return;
    }
    if (!isComplete) {
      blocks.push({
        id: `blk-ui-${blockSeq++}`,
        kind: 'ui',
        component: comp,
        status: 'skeleton',
        props: {},
      });
      return;
    }
    const cleaned = jsonRaw
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .replace(/,\s*([}\]])/g, '$1')
      .trim();
    let parsed: Record<string, any>;
    try {
      parsed = JSON.parse(cleaned);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('non-object');
      }
    } catch {
      droppedBlocks += 1;
      audit.droppedNodes += 1;
      parseErrors.push(`invalid_json:${comp}`);
      return;
    }

    const safeProps = stripUntrustedFields(parsed, audit);
    const id = `blk-ui-${blockSeq++}`;

    if (comp === 'proposal_cards') {
      const skuIds: string[] = Array.isArray(safeProps.skuIds)
        ? safeProps.skuIds.map(String)
        : Array.isArray(safeProps.items)
          ? safeProps.items.map((x: any) => String(x?.skuId || '')).filter(Boolean)
          : [];
      const quantities = (safeProps.quantities || {}) as Record<string, number>;
      const reasonBySku = (safeProps.reasonBySku || {}) as Record<string, string>;
      const badgeBySku = (safeProps.badgeBySku || {}) as Record<string, string>;
      const items: HydratedLineItem[] = [];
      for (const skuId of skuIds) {
        const item = hydrateLineItem(
          skuId,
          catalog,
          {
            quantity: quantities[skuId] ?? 1,
            reason: reasonBySku[skuId] ?? '',
            badge: badgeBySku[skuId] ?? '',
          },
          audit
        );
        if (item) items.push(item);
      }
      if (items.length === 0) {
        droppedBlocks += 1;
        audit.droppedNodes += 1;
        parseErrors.push('empty_valid_skus:proposal_cards');
        return;
      }
      hydratedItems = items;
      const bd = computeBudgetBreakdown(items, budgetCent ?? (Number(safeProps.budgetCent) || null));
      blocks.push({
        id,
        kind: 'ui',
        component: 'proposal_cards',
        status: 'hydrated',
        commitReady: true,
        props: {
          title: sanitizeDisplayText(safeProps.title || '权威推荐方案', 48),
          view: safeProps.view === 'compare' ? 'compare' : 'cards',
          items,
          totalCent: bd.totalCent,
          selectedCent: bd.selectedCent,
          budgetMaxCent: bd.budgetCent,
        },
      });
      return;
    }

    if (comp === 'compare_matrix') {
      const skuIds: string[] = Array.isArray(safeProps.skuIds) ? safeProps.skuIds.map(String) : [];
      const items: HydratedLineItem[] = [];
      for (const skuId of skuIds) {
        const item = hydrateLineItem(skuId, catalog, {}, audit);
        if (item) items.push(item);
      }
      if (items.length < 2) {
        droppedBlocks += 1;
        audit.droppedNodes += 1;
        parseErrors.push('insufficient_compare_skus');
        return;
      }
      const dims = Array.isArray(safeProps.dimensions) && safeProps.dimensions.length > 0
        ? safeProps.dimensions.slice(0, 5).map((d: any) => sanitizeDisplayText(d, 20))
        : ['单价', '规格', '门店', '库存'];
      const validWinner = items.some((i) => i.skuId === safeProps.winnerSkuId)
        ? String(safeProps.winnerSkuId)
        : items[0].skuId;
      blocks.push({
        id,
        kind: 'ui',
        component: 'compare_matrix',
        status: 'hydrated',
        props: {
          title: sanitizeDisplayText(safeProps.title || '商品核心参数对比', 48),
          items,
          dimensions: dims,
          winnerSkuId: validWinner,
          lowestPriceSkuId: [...items].sort((a, b) => a.priceCent - b.priceCent)[0]?.skuId,
          highestStockSkuId: [...items].sort((a, b) => b.available - a.available)[0]?.skuId,
        },
      });
      return;
    }

    if (comp === 'budget_meter') {
      const skuIds: string[] = Array.isArray(safeProps.skuIds) ? safeProps.skuIds.map(String) : [];
      const items: HydratedLineItem[] = [];
      for (const skuId of skuIds) {
        const item = hydrateLineItem(skuId, catalog, {}, audit);
        if (item) items.push(item);
      }
      const effBudget = Number(safeProps.budgetCent || safeProps.budgetMaxCent || budgetCent || 0) || null;
      const bd = computeBudgetBreakdown(items.length > 0 ? items : hydratedItems, effBudget);
      blocks.push({
        id,
        kind: 'ui',
        component: 'budget_meter',
        status: 'hydrated',
        props: {
          title: sanitizeDisplayText(safeProps.title || '预算实时核验', 48),
          budgetMaxCent: bd.budgetCent,
          selectedCent: bd.selectedCent,
          items: items.length > 0 ? items : hydratedItems,
        },
      });
      return;
    }

    if (comp === 'clarify_selector') {
      blocks.push({
        id,
        kind: 'ui',
        component: 'clarify_selector',
        status: 'hydrated',
        props: {
          title: sanitizeDisplayText(safeProps.title || '请补充你的偏好', 48),
          groups: Array.isArray(safeProps.groups) ? safeProps.groups : [],
        },
      });
      return;
    }

    blocks.push({
      id,
      kind: 'ui',
      component: comp,
      status: 'hydrated',
      props: safeProps,
    });
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (mode === 'MD') {
      const single = /^:::ui\[([a-z0-9_]+)\]\s*(\{.*\})\s*:::$/i.exec(trimmed);
      if (single) {
        flushMd();
        commitUi(single[1], single[2], true);
        continue;
      }
      const open = /^:::ui\[([a-z0-9_]+)\]\s*$/i.exec(trimmed);
      if (open) {
        flushMd();
        mode = 'UI';
        currentComponent = open[1];
        uiBuf = [];
        continue;
      }
      mdBuf.push(line);
    } else {
      if (trimmed === ':::') {
        commitUi(currentComponent, uiBuf.join('\n'), true);
        mode = 'MD';
        currentComponent = '';
        uiBuf = [];
      } else {
        uiBuf.push(line);
      }
    }
  }

  if (mode === 'MD') {
    flushMd();
  } else if (currentComponent) {
    // Still streaming an unclosed UI block -> render safe skeleton
    commitUi(currentComponent, uiBuf.join('\n'), false);
  }

  return {
    blocks,
    hydratedItems,
    parseErrors,
    droppedBlocks,
    audit,
    nestedSupported: false,
  };
}
