import {
  ALLOWED_TREE_COMPONENTS,
  createEmptyAuditCounters,
  sanitizeDisplayText,
  stripUntrustedFields,
  type AuthorityAuditCounters,
} from '../../shared/authority';

/**
 * Route E (Candidate 5th Route):
 *   Zero-Dependency Typed-Tree `blocks_json v:2` + Verified Candidate Pool + Plain-Map Local Runtime.
 *
 * Key architectural properties:
 *   - 0 new npm runtime dependencies (keeps frontend/package.json at Vue 3.5.45 ONLY).
 *   - Strict single-parent tree JSON (`children: [...]` inline — NO shared ref IDs -> structurally
 *     immune to diamond DAG VNode explosion!).
 *   - Named JSON fields (zero OpenUI positional column-shift risk, zero A2UI UAX #31 / 67KB schema bloat).
 *   - Hard caps: maxBytes=16384, maxDepth=8, maxNodes=64.
 *   - 100% compatible with existing Python `genui_stream.py`, Java `GenUiBlockHydrator.java`,
 *     SSE v2 `block_*`/`reset`, and MySQL `ai_message.blocks_json` (`"v":2` fallback `"v":1`).
 */

export const MAX_ROUTE_E_BYTES = 16_384;
export const MAX_ROUTE_E_DEPTH = 8;
export const MAX_ROUTE_E_NODES = 64;

export const ROUTE_E_SHOPPING_PROMPT_RULES = `
你是校园智能导购助手。请使用 GenUI Ω Typed-Tree v2 协议输出中文说明与行首独占 :::ui[tree] 块：
1. 正文简洁说明推荐理由，随后输出一个 :::ui[tree]\\n{JSON}\\n::: 块（严格单父树，禁止共享引用 ID）。
2. 零信任权威规则：仅允许输出候选池中的真实 skuId，严禁写入 priceCent、available、stock、merchantId、quoteVersion 或 orderStatus。
3. 节点结构：{"type": "<Component>", "props": {...}, "children": [...]}，最大深度<=8。
4. 白名单组件（具名字段）：
   - 容器：LayoutStack(gap), LayoutGrid(columns), SectionCard(title, subtitle)
   - 业务：MarkdownNote(title, body), NoticeBanner(tone, title, detail), BudgetPanel(title, budgetCent, skuIds, allowSlider), ProductShelf(title, skuIds, quantities, reasons, badges, lockedSkuIds, sameStoreOnly, budgetCent), CompareGrid(title, skuIds, dimensions, winnerSkuId), ClarifyPrompt(title, options:[{label,prompt}]), ActionBar(confirmLabel, showSameStoreToggle, followups)
5. 预算单位为分（30元 = 3000）。无可行方案时输出 NoticeBanner("warning") + ClarifyPrompt。
`.trim();

export interface TypedTreeNode {
  id: string;
  type: string;
  props: Record<string, any>;
  children: TypedTreeNode[];
}

export interface RouteEParseOutput {
  markdownLead: string;
  root: TypedTreeNode | null;
  parseErrors: string[];
  droppedNodes: number;
  nodeCount: number;
  maxDepthObserved: number;
  partial: boolean;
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

export function parseAndHydrateTypedTreeV2(rawText: string, streaming = false): RouteEParseOutput {
  const audit = createEmptyAuditCounters();
  const parseErrors: string[] = [];
  let droppedNodes = 0;
  let nodeCount = 0;
  let maxDepthObserved = 0;
  let extractedShelfProps: RouteEParseOutput['extractedShelfProps'] = null;
  let discoveredBudgetCent: number | null = null;

  const text = String(rawText || '').replace(/\r\n/g, '\n');
  const openMatch = /:::ui\[tree\]\s*\n?/i.exec(text);
  let markdownLead = '';
  let jsonBody = '';
  let partial = false;

  if (openMatch) {
    markdownLead = text.slice(0, openMatch.index).trim();
    const afterOpen = text.slice(openMatch.index + openMatch[0].length);
    const closeIdx = afterOpen.indexOf('\n:::');
    const inlineCloseIdx = closeIdx >= 0 ? closeIdx : afterOpen.lastIndexOf(':::');
    if (inlineCloseIdx >= 0) {
      jsonBody = afterOpen.slice(0, inlineCloseIdx).trim();
    } else {
      jsonBody = afterOpen.trim();
      partial = true;
    }
  } else {
    // Also accept raw JSON tree directly if model omitted :::ui[tree] fence
    const trimmed = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    if (trimmed.startsWith('{')) {
      jsonBody = trimmed;
    } else {
      markdownLead = text.trim();
    }
  }

  if (!jsonBody) {
    return {
      markdownLead,
      root: null,
      parseErrors,
      droppedNodes,
      nodeCount,
      maxDepthObserved,
      partial: streaming,
      audit,
      extractedShelfProps,
    };
  }

  if (jsonBody.length > MAX_ROUTE_E_BYTES) {
    parseErrors.push(`tree_exceeds_max_bytes:${jsonBody.length}`);
    return {
      markdownLead,
      root: null,
      parseErrors,
      droppedNodes: 1,
      nodeCount: 0,
      maxDepthObserved: 0,
      partial: false,
      audit: { ...audit, droppedNodes: 1 },
      extractedShelfProps,
    };
  }

  const cleanedJson = jsonBody
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .replace(/,\s*([}\]])/g, '$1')
    .trim();

  let rawTree: any = null;
  try {
    rawTree = JSON.parse(cleanedJson);
  } catch {
    if (streaming || partial) {
      return {
        markdownLead,
        root: null,
        parseErrors,
        droppedNodes,
        nodeCount,
        maxDepthObserved,
        partial: true,
        audit,
        extractedShelfProps,
      };
    }
    parseErrors.push('invalid_tree_json');
    return {
      markdownLead,
      root: null,
      parseErrors,
      droppedNodes: 1,
      nodeCount: 0,
      maxDepthObserved: 0,
      partial: false,
      audit: { ...audit, droppedNodes: 1 },
      extractedShelfProps,
    };
  }

  const walk = (raw: any, depth: number, pathKey: string): TypedTreeNode | null => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const typeName = String(raw.type || raw.component || '').trim();
    if (depth > MAX_ROUTE_E_DEPTH) {
      droppedNodes += 1;
      audit.droppedNodes += 1;
      parseErrors.push(`max_depth_exceeded:${typeName}`);
      return null;
    }
    if (nodeCount >= MAX_ROUTE_E_NODES) {
      droppedNodes += 1;
      audit.droppedNodes += 1;
      parseErrors.push(`max_nodes_exceeded:${typeName}`);
      return null;
    }
    if (!ALLOWED_TREE_COMPONENTS.has(typeName)) {
      droppedNodes += 1;
      audit.droppedNodes += 1;
      parseErrors.push(`unknown_or_forbidden_component:${typeName || 'missing'}`);
      return null;
    }

    nodeCount += 1;
    if (depth > maxDepthObserved) maxDepthObserved = depth;

    const rawProps = raw.props && typeof raw.props === 'object' ? raw.props : raw;
    const sanitizedProps = stripUntrustedFields(rawProps, audit);
    if (typeof rawProps.budgetCent === 'number' && Number.isFinite(rawProps.budgetCent)) {
      sanitizedProps.budgetCent = Math.max(0, Math.round(rawProps.budgetCent));
    }

    if (typeName === 'ProductShelf' && Array.isArray(sanitizedProps.skuIds)) {
      extractedShelfProps = {
        skuIds: sanitizedProps.skuIds.map(String),
        quantities: sanitizedProps.quantities || {},
        reasons: sanitizedProps.reasons || {},
        badges: sanitizedProps.badges || {},
        lockedSkuIds: Array.isArray(sanitizedProps.lockedSkuIds)
          ? sanitizedProps.lockedSkuIds.map(String)
          : [],
        budgetCent:
          typeof sanitizedProps.budgetCent === 'number' && sanitizedProps.budgetCent > 0
            ? sanitizedProps.budgetCent
            : null,
        sameStoreOnly: Boolean(sanitizedProps.sameStoreOnly),
      };
    } else if (
      typeName === 'BudgetPanel' &&
      typeof sanitizedProps.budgetCent === 'number' &&
      sanitizedProps.budgetCent > 0
    ) {
      discoveredBudgetCent = sanitizedProps.budgetCent;
    }

    const rawKids = Array.isArray(raw.children)
      ? raw.children
      : Array.isArray(rawProps.children)
        ? rawProps.children
        : [];
    const children: TypedTreeNode[] = [];
    for (let i = 0; i < rawKids.length; i += 1) {
      const child = walk(rawKids[i], depth + 1, `${pathKey}.${i}`);
      if (child) children.push(child);
    }

    return {
      id: `${typeName}-${pathKey}`,
      type: typeName,
      props: {
        ...sanitizedProps,
        title: sanitizedProps.title ? sanitizeDisplayText(sanitizedProps.title, 60) : undefined,
      },
      children,
    };
  };

  const root = walk(rawTree, 0, 'root');
  if (extractedShelfProps && extractedShelfProps.budgetCent === null && discoveredBudgetCent !== null) {
    extractedShelfProps.budgetCent = discoveredBudgetCent;
  }
  return {
    markdownLead,
    root,
    parseErrors,
    droppedNodes,
    nodeCount,
    maxDepthObserved,
    partial,
    audit,
    extractedShelfProps,
  };
}
