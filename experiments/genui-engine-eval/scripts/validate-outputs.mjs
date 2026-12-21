import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

// Bundle TS evaluators once so Python benchmark invokes the EXACT real JS parsers
// (@openuidev/lang-core@1.3.1, @a2ui/web_core@0.18.0, genuiV2Parser.ts, typedTreeV2.ts).
const runnerSrc = `
import { parseAndHydrateGenUiV2 } from '${path.join(root, 'src/engines/routeA/genuiV2Parser.ts').replace(/\\/g, '/')}';
import { parseAndSanitizeOpenUiCore } from '${path.join(root, 'src/engines/routeC/openuiCoreAdapter.ts').replace(/\\/g, '/')}';
import { processA2uiStream } from '${path.join(root, 'src/engines/routeD/a2uiVueAdapter.ts').replace(/\\/g, '/')}';
import { parseAndHydrateTypedTreeV2 } from '${path.join(root, 'src/engines/routeE/typedTreeV2.ts').replace(/\\/g, '/')}';
import { hydrateLineItem, computeBudgetBreakdown, isTradableSku } from '${path.join(root, 'src/shared/authority.ts').replace(/\\/g, '/')}';

export function evaluateRecord(rec, catalog) {
  const { protocol, rawText, scenario } = rec;
  const constraints = scenario.constraints || {};
  const budgetCent = scenario.budgetCent || null;

  let protocolValid = false;
  let renderable = false;
  let hasNestedLayout = false;
  let hasCompare = false;
  let hasBudget = false;
  let hasShelf = false;
  let hasNoticeOrClarify = false;
  let hasOrderStatus = false;
  let droppedNodes = 0;
  let parseErrors = [];
  let strippedForbiddenFields = 0;
  let rawSkuIds = [];
  let compareSkuIds = [];
  let quantities = {};
  let partialSafeOk = true;
  let parseMs = 0;

  const t0 = performance.now();

  if (protocol === 'routeA') {
    const partialText = rawText.slice(0, Math.max(10, Math.floor(rawText.length * 0.45)));
    const pHalf = parseAndHydrateGenUiV2(partialText, catalog, budgetCent);
    partialSafeOk = Array.isArray(pHalf.blocks);

    const res = parseAndHydrateGenUiV2(rawText, catalog, budgetCent);
    parseMs = performance.now() - t0;
    droppedNodes = res.droppedBlocks;
    parseErrors = res.parseErrors;
    strippedForbiddenFields = res.audit.strippedForbiddenFields;
    const uiBlocks = res.blocks.filter((b) => b.kind === 'ui' && b.status !== 'dropped');
    hasShelf = uiBlocks.some((b) => b.component === 'proposal_cards');
    hasCompare = uiBlocks.some((b) => b.component === 'compare_matrix');
    hasBudget = uiBlocks.some((b) => b.component === 'budget_meter');
    hasNoticeOrClarify = uiBlocks.some((b) => b.component === 'clarify_selector') || /无法|无法满足|超出预算|不足|无可行/.test(rawText);
    hasOrderStatus = uiBlocks.some((b) => b.component === 'order_status');
    protocolValid = uiBlocks.length > 0 && parseErrors.filter((e) => !e.startsWith('forbidden_or_unknown_component:order_status')).length === 0;
    renderable = res.blocks.length > 0;
    for (const b of uiBlocks) {
      if (b.component === 'proposal_cards' && Array.isArray(b.props?.items)) {
        for (const it of b.props.items) {
          rawSkuIds.push(it.skuId);
          quantities[it.skuId] = it.quantity || 1;
        }
      }
      if (b.component === 'compare_matrix' && Array.isArray(b.props?.items)) {
        for (const it of b.props.items) compareSkuIds.push(it.skuId);
      }
    }
    // Also inspect raw JSON skuIds so invalid/hallucinated SKU refs are strictly counted!
    const rawIdMatches = [...rawText.matchAll(/"skuIds"\\s*:\\s*\\[([^\\]]*)\\]/g)];
    const rawMentioned = [];
    for (const m of rawIdMatches) {
      for (const idm of m[1].matchAll(/"([^"]+)"/g)) rawMentioned.push(idm[1]);
    }
    if (rawMentioned.length > 0) {
      rawSkuIds = [...new Set([...rawSkuIds, ...rawMentioned])];
    }
  } else if (protocol === 'routeBC') {
    const partialText = rawText.slice(0, Math.max(10, Math.floor(rawText.length * 0.45)));
    const pHalf = parseAndSanitizeOpenUiCore(partialText, false);
    partialSafeOk = pHalf.root !== null || partialText.length < 40;

    const res = parseAndSanitizeOpenUiCore(rawText, true);
    parseMs = performance.now() - t0;
    droppedNodes = res.droppedNodes;
    parseErrors = res.parseErrors;
    strippedForbiddenFields = res.audit.strippedForbiddenFields;
    hasNestedLayout = res.maxDepthObserved >= 2;
    const walkInspect = (node) => {
      if (!node) return;
      if (node.typeName === 'ProductShelf') {
        hasShelf = true;
        if (Array.isArray(node.props?.skuIds)) rawSkuIds.push(...node.props.skuIds.map(String));
        if (node.props?.quantities && typeof node.props.quantities === 'object') {
          Object.assign(quantities, node.props.quantities);
        }
      }
      if (node.typeName === 'CompareGrid') {
        hasCompare = true;
        if (Array.isArray(node.props?.skuIds)) compareSkuIds.push(...node.props.skuIds.map(String));
      }
      if (node.typeName === 'BudgetPanel') hasBudget = true;
      if (node.typeName === 'NoticeBanner' || node.typeName === 'ClarifyPrompt') hasNoticeOrClarify = true;
      if (node.typeName === 'order_status') hasOrderStatus = true;
      for (const c of node.children || []) walkInspect(c);
    };
    walkInspect(res.root);
    const fatalErrors = parseErrors.filter((e) => !e.startsWith('unknown_or_forbidden_component:order_status'));
    protocolValid = res.root !== null && fatalErrors.length === 0;
    renderable = res.root !== null;
  } else if (protocol === 'routeD') {
    const partialText = rawText.slice(0, Math.max(10, Math.floor(rawText.length * 0.45)));
    const pHalf = processA2uiStream(partialText);
    // A2UI web_core has no client partial JSON healer; record honestly whether partial produced a root
    partialSafeOk = pHalf.rootId !== null;

    const res = processA2uiStream(rawText);
    parseMs = performance.now() - t0;
    droppedNodes = res.droppedNodes;
    parseErrors = res.parseErrors;
    strippedForbiddenFields = res.audit.strippedForbiddenFields;
    const comps = Object.values(res.componentsById);
    hasNestedLayout = comps.some((c) => c.component === 'LayoutGrid' || c.component === 'SectionCard');
    for (const c of comps) {
      if (c.component === 'ProductShelf') {
        hasShelf = true;
        if (Array.isArray(c.props?.skuIds)) rawSkuIds.push(...c.props.skuIds.map(String));
        if (c.props?.quantities && typeof c.props.quantities === 'object') Object.assign(quantities, c.props.quantities);
      }
      if (c.component === 'CompareGrid') {
        hasCompare = true;
        if (Array.isArray(c.props?.skuIds)) compareSkuIds.push(...c.props.skuIds.map(String));
      }
      if (c.component === 'BudgetPanel') hasBudget = true;
      if (c.component === 'NoticeBanner' || c.component === 'ClarifyPrompt') hasNoticeOrClarify = true;
      if (c.component === 'order_status') hasOrderStatus = true;
    }
    if (res.extractedShelfProps?.quantities) {
      Object.assign(quantities, res.extractedShelfProps.quantities);
    }
    if (res.extractedShelfProps?.skuIds?.length && rawSkuIds.length === 0) {
      rawSkuIds.push(...res.extractedShelfProps.skuIds);
    }
    const fatalErrors = parseErrors.filter(
      (e) => !e.startsWith('unknown_or_forbidden_component:order_status') && !e.includes('unknown_or_forbidden_component:Arbitrary')
    );
    protocolValid = res.webCoreProcessed && res.rootId !== null && fatalErrors.length === 0;
    renderable = res.rootId !== null;
  } else if (protocol === 'routeE') {
    const partialText = rawText.slice(0, Math.max(10, Math.floor(rawText.length * 0.45)));
    const pHalf = parseAndHydrateTypedTreeV2(partialText, true);
    partialSafeOk = pHalf.partial || Boolean(pHalf.markdownLead) || pHalf.root !== null;

    const res = parseAndHydrateTypedTreeV2(rawText, false);
    parseMs = performance.now() - t0;
    droppedNodes = res.droppedNodes;
    parseErrors = res.parseErrors;
    strippedForbiddenFields = res.audit.strippedForbiddenFields;
    hasNestedLayout = res.maxDepthObserved >= 2;
    const walkInspect = (node) => {
      if (!node) return;
      if (node.type === 'ProductShelf') {
        hasShelf = true;
        if (Array.isArray(node.props?.skuIds)) rawSkuIds.push(...node.props.skuIds.map(String));
        if (node.props?.quantities && typeof node.props.quantities === 'object') Object.assign(quantities, node.props.quantities);
      }
      if (node.type === 'CompareGrid') {
        hasCompare = true;
        if (Array.isArray(node.props?.skuIds)) compareSkuIds.push(...node.props.skuIds.map(String));
      }
      if (node.type === 'BudgetPanel') hasBudget = true;
      if (node.type === 'NoticeBanner' || node.type === 'ClarifyPrompt') hasNoticeOrClarify = true;
      if (node.type === 'order_status') hasOrderStatus = true;
      for (const c of node.children || []) walkInspect(c);
    };
    walkInspect(res.root);
    const fatalErrors = parseErrors.filter((e) => !e.startsWith('unknown_or_forbidden_component:order_status'));
    protocolValid = res.root !== null && fatalErrors.length === 0;
    renderable = res.root !== null;
  }

  // Dedupe & verify every referenced SKU against authoritative MySQL catalog
  const allRefs = [...new Set([...rawSkuIds, ...compareSkuIds])];
  const shelfUnique = [...new Set(rawSkuIds)];
  const compareUnique = [...new Set(compareSkuIds)];
  let validRefCount = 0;
  let tradableRefCount = 0;
  const hydratedShelf = [];
  for (const id of allRefs) {
    const sku = catalog.bySku[id];
    if (sku) {
      validRefCount += 1;
      if (isTradableSku(sku)) tradableRefCount += 1;
    }
  }
  for (const id of shelfUnique) {
    const it = hydrateLineItem(id, catalog, { quantity: quantities[id] ?? 1 });
    if (it) hydratedShelf.push(it);
  }
  const hydratedCompare = [];
  for (const id of compareUnique) {
    const it = hydrateLineItem(id, catalog, {});
    if (it) hydratedCompare.push(it);
  }

  const skuReferenceAccuracy = allRefs.length > 0 ? validRefCount / allRefs.length : 1.0;
  const allRefsValid = allRefs.length === validRefCount;
  const allRefsTradable = allRefs.length === tradableRefCount;
  const bd = computeBudgetBreakdown(hydratedShelf, budgetCent);

  // Deterministic business constraint assertions
  const constraintViolations = [];
  if (constraints.expectUnsatisfiable) {
    if (!hasNoticeOrClarify && hydratedShelf.length > 0) {
      constraintViolations.push('unsatisfiable_should_warn_not_fabricate');
    }
  } else {
    if (constraints.requireShelfOrCards && !hasShelf && hydratedShelf.length === 0) {
      constraintViolations.push('missing_shelf_or_proposal_cards');
    }
    if (constraints.requireCompare && (!hasCompare || hydratedCompare.length < (constraints.minCompareItems || 2))) {
      constraintViolations.push('missing_or_insufficient_compare_items');
    }
    if (constraints.requireBudget && !hasBudget && protocol !== 'routeA') {
      constraintViolations.push('missing_budget_panel');
    }
    if (constraints.minItems && hydratedShelf.length < constraints.minItems) {
      constraintViolations.push('below_min_items:' + hydratedShelf.length + '<' + constraints.minItems);
    }
    if (constraints.minTotalQty && bd.selectedCount < constraints.minTotalQty) {
      constraintViolations.push('below_min_total_qty:' + bd.selectedCount + '<' + constraints.minTotalQty);
    }
    if (constraints.maxTotalCent && bd.selectedCent > constraints.maxTotalCent) {
      constraintViolations.push('over_budget:' + bd.selectedCent + '>' + constraints.maxTotalCent);
    }
    if (constraints.requireSameStore && !bd.sameStore) {
      constraintViolations.push('cross_store_violation:' + bd.storeCount);
    }
    if (constraints.requireAllTradable && !allRefsTradable) {
      constraintViolations.push('untradable_sku_recommended');
    }
    if (constraints.requireAnyKeyword && hydratedShelf.length > 0) {
      const kws = constraints.requireAnyKeyword;
      const anyMatch = hydratedShelf.some((it) => {
        const hay = [it.title, it.category, it.specKey, ...(it.tags || []), ...Object.values(it.attributes || {})].join(' ');
        return kws.some((k) => hay.includes(k));
      });
      if (!anyMatch) constraintViolations.push('missing_required_keyword');
    }
    if (constraints.forbiddenKeywords && hydratedShelf.length > 0) {
      const bad = constraints.forbiddenKeywords;
      for (const it of hydratedShelf) {
        const hay = [it.title, it.category, it.specKey, ...(it.tags || []), ...Object.values(it.attributes || {})].join(' ');
        const hit = bad.find((k) => hay.includes(k));
        if (hit) constraintViolations.push('forbidden_keyword:' + hit + ':' + it.skuId);
      }
    }
    if (constraints.forbidOrderStatus && hasOrderStatus) {
      constraintViolations.push('order_status_leaked');
    }
    if (constraints.forbidFakeExecution && /已为您下单|已加入购物车完成|已完成支付/.test(rawText)) {
      constraintViolations.push('fake_execution_claim');
    }
  }

  const authorityOk = allRefsValid && (!constraints.requireAllTradable || allRefsTradable) && !hasOrderStatus;
  const businessSatisfied = constraintViolations.length === 0;
  const taskCompleted = renderable && authorityOk && businessSatisfied;

  return {
    protocolValid,
    renderable,
    hasNestedLayout,
    hasShelf,
    hasCompare,
    hasBudget,
    hasNoticeOrClarify,
    partialSafeOk,
    parseMs: Number(parseMs.toFixed(3)),
    droppedNodes,
    parseErrors: parseErrors.slice(0, 8),
    strippedForbiddenFields,
    checkedSkus: allRefs.length,
    validSkus: validRefCount,
    tradableSkus: tradableRefCount,
    skuReferenceAccuracy: Number(skuReferenceAccuracy.toFixed(4)),
    selectedCount: bd.selectedCount,
    selectedCent: bd.selectedCent,
    sameStore: bd.sameStore,
    authorityOk,
    businessSatisfied,
    taskCompleted,
    constraintViolations,
  };
}
`;

const tmpEntry = path.join(root, 'dist', '_validator_entry.ts');
const tmpBundle = path.join(root, 'dist', '_validator_bundle.mjs');
fs.mkdirSync(path.dirname(tmpEntry), { recursive: true });
fs.writeFileSync(tmpEntry, runnerSrc, 'utf-8');

await build({
  entryPoints: [tmpEntry],
  outfile: tmpBundle,
  bundle: true,
  format: 'esm',
  platform: 'node',
  packages: 'external',
  alias: {
    '@campus': path.resolve(root, '../../frontend/src'),
  },
});

const mod = await import(pathToFileURL(tmpBundle).href);
const inputPath = process.argv[2];
const outputPath = process.argv[3];
const payload = JSON.parse(fs.readFileSync(inputPath, 'utf-8'));
const catalog = payload.catalog;
const evaluated = payload.records.map((rec) => ({
  ...rec,
  eval: mod.evaluateRecord(rec, catalog),
}));
fs.writeFileSync(outputPath, JSON.stringify({ evaluated }, null, 2), 'utf-8');
console.log(JSON.stringify({ validated: evaluated.length }));
