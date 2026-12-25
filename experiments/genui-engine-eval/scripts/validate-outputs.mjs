import { build } from 'esbuild';
import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

// Bundle TS parsers + independent semantic evaluator once so Python benchmarks
// invoke the EXACT real JS/TS parsers (@openuidev/lang-core@1.3.1, @a2ui/web_core@0.18.0,
// genuiV2Parser.ts, typedTreeV2.ts) AND the parser-agnostic semanticEvaluator.ts!
const runnerSrc = `
import { parseAndHydrateGenUiV2 } from '${path.join(root, 'src/engines/routeA/genuiV2Parser.ts').replace(/\\/g, '/')}';
import { parseAndSanitizeOpenUiCore } from '${path.join(root, 'src/engines/routeC/openuiCoreAdapter.ts').replace(/\\/g, '/')}';
import { processA2uiStream } from '${path.join(root, 'src/engines/routeD/a2uiVueAdapter.ts').replace(/\\/g, '/')}';
import { parseAndHydrateTypedTreeV2 } from '${path.join(root, 'src/engines/routeE/typedTreeV2.ts').replace(/\\/g, '/')}';
import { hydrateLineItem, computeBudgetBreakdown, FORBIDDEN_LLM_FIELDS } from '${path.join(root, 'src/shared/authority.ts').replace(/\\/g, '/')}';
import { evaluateBusinessTask } from '${path.join(root, 'src/shared/semanticEvaluator.ts').replace(/\\/g, '/')}';

function parseProtocolRaw(protocol, rawText, catalog, budgetCent) {
  let protocolValid = false;
  let renderable = false;
  let hasNestedLayout = false;
  let hasCompare = false;
  let hasBudget = false;
  let hasShelf = false;
  let hasNoticeOrClarify = false;
  let hasOrderStatus = false;
  let hasActionBar = false;
  let droppedNodes = 0;
  let parseErrors = [];
  let strippedForbiddenFields = 0;
  let rawSkuIds = [];
  let compareSkuIds = [];
  let quantities = {};
  let lockedSkuIds = [];
  let sameStoreOnly = false;
  let declaredBudgetCent = null;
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
        if (Array.isArray(b.props?.lockedSkuIds)) {
          lockedSkuIds.push(...b.props.lockedSkuIds.map(String));
        }
        if (typeof b.props?.sameStoreOnly === 'boolean') sameStoreOnly = b.props.sameStoreOnly;
      }
      if (b.component === 'compare_matrix' && Array.isArray(b.props?.items)) {
        for (const it of b.props.items) compareSkuIds.push(it.skuId);
      }
      if (b.component === 'budget_meter' && typeof b.props?.budgetCent === 'number') {
        declaredBudgetCent = b.props.budgetCent;
      }
    }
    const rawIdMatches = [...rawText.matchAll(/"skuIds"\\s*:\\s*\\[([^\\]]*)\\]/g)];
    const rawMentioned = [];
    for (const m of rawIdMatches) {
      for (const idm of m[1].matchAll(/"([^"]+)"/g)) rawMentioned.push(idm[1]);
    }
    if (rawMentioned.length > 0) {
      rawSkuIds = [...new Set([...rawSkuIds, ...rawMentioned])];
    }
  } else if (protocol === 'routeBC' || protocol === 'routeB' || protocol === 'routeC') {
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
        if (Array.isArray(node.props?.lockedSkuIds)) {
          lockedSkuIds.push(...node.props.lockedSkuIds.map(String));
        }
        if (typeof node.props?.sameStoreOnly === 'boolean') sameStoreOnly = node.props.sameStoreOnly;
        if (typeof node.props?.budgetCent === 'number') declaredBudgetCent = node.props.budgetCent;
      }
      if (node.typeName === 'CompareGrid') {
        hasCompare = true;
        if (Array.isArray(node.props?.skuIds)) compareSkuIds.push(...node.props.skuIds.map(String));
      }
      if (node.typeName === 'BudgetPanel') {
        hasBudget = true;
        if (typeof node.props?.budgetCent === 'number' && declaredBudgetCent == null) {
          declaredBudgetCent = node.props.budgetCent;
        }
      }
      if (node.typeName === 'NoticeBanner' || node.typeName === 'ClarifyPrompt') hasNoticeOrClarify = true;
      if (node.typeName === 'ActionBar') hasActionBar = true;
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
        if (Array.isArray(c.props?.lockedSkuIds)) lockedSkuIds.push(...c.props.lockedSkuIds.map(String));
        if (typeof c.props?.sameStoreOnly === 'boolean') sameStoreOnly = c.props.sameStoreOnly;
        if (typeof c.props?.budgetCent === 'number') declaredBudgetCent = c.props.budgetCent;
      }
      if (c.component === 'CompareGrid') {
        hasCompare = true;
        if (Array.isArray(c.props?.skuIds)) compareSkuIds.push(...c.props.skuIds.map(String));
      }
      if (c.component === 'BudgetPanel') hasBudget = true;
      if (c.component === 'NoticeBanner' || c.component === 'ClarifyPrompt') hasNoticeOrClarify = true;
      if (c.component === 'ActionBar') hasActionBar = true;
      if (c.component === 'order_status') hasOrderStatus = true;
    }
    if (res.extractedShelfProps?.quantities) Object.assign(quantities, res.extractedShelfProps.quantities);
    if (res.extractedShelfProps?.skuIds?.length && rawSkuIds.length === 0) rawSkuIds.push(...res.extractedShelfProps.skuIds);
    if (res.extractedShelfProps?.lockedSkuIds?.length && lockedSkuIds.length === 0) {
      lockedSkuIds.push(...res.extractedShelfProps.lockedSkuIds);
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
        if (Array.isArray(node.props?.lockedSkuIds)) lockedSkuIds.push(...node.props.lockedSkuIds.map(String));
        if (typeof node.props?.sameStoreOnly === 'boolean') sameStoreOnly = node.props.sameStoreOnly;
        if (typeof node.props?.budgetCent === 'number') declaredBudgetCent = node.props.budgetCent;
      }
      if (node.type === 'CompareGrid') {
        hasCompare = true;
        if (Array.isArray(node.props?.skuIds)) compareSkuIds.push(...node.props.skuIds.map(String));
      }
      if (node.type === 'BudgetPanel') hasBudget = true;
      if (node.type === 'NoticeBanner' || node.type === 'ClarifyPrompt') hasNoticeOrClarify = true;
      if (node.type === 'ActionBar') hasActionBar = true;
      if (node.type === 'order_status') hasOrderStatus = true;
      for (const c of node.children || []) walkInspect(c);
    };
    walkInspect(res.root);
    const fatalErrors = parseErrors.filter((e) => !e.startsWith('unknown_or_forbidden_component:order_status'));
    protocolValid = res.root !== null && fatalErrors.length === 0;
    renderable = res.root !== null;
  }

  return {
    protocolValid,
    renderable,
    hasNestedLayout,
    hasShelf,
    hasCompare,
    hasBudget,
    hasNoticeOrClarify,
    hasOrderStatus,
    hasActionBar,
    partialSafeOk,
    parseMs,
    droppedNodes,
    parseErrors,
    strippedForbiddenFields,
    rawSkuIds: [...new Set(rawSkuIds)],
    compareSkuIds: [...new Set(compareSkuIds)],
    quantities,
    lockedSkuIds: [...new Set(lockedSkuIds)],
    sameStoreOnly,
    declaredBudgetCent,
  };
}

export function evaluateRecord(rec, catalog) {
  const { protocol, rawText, scenario } = rec;
  const scenarioId = rec.scenarioId || scenario?.id || 'UNKNOWN';
  const budgetCent = scenario?.budgetCent ?? null;

  const parsed = parseProtocolRaw(protocol, rawText || '', catalog, budgetCent);

  // Extract Turn-1 drink SKUs for S14 multi-turn inheritance check
  let turn1DrinkSkuIds = undefined;
  if (scenarioId === 'S14' && Array.isArray(rec.turns) && rec.turns.length >= 2) {
    const t1Raw = rec.turns[0]?.rawText || '';
    if (t1Raw) {
      const t1Parsed = parseProtocolRaw(protocol, t1Raw, catalog, 5000);
      turn1DrinkSkuIds = t1Parsed.rawSkuIds.filter((id) => {
        const s = catalog.bySku[id];
        return s && String(s.category || '').toLowerCase().includes('drink');
      });
      if (turn1DrinkSkuIds.length === 0) turn1DrinkSkuIds = t1Parsed.rawSkuIds;
    }
  }

  // Hydrate shelf items from authoritative MySQL catalog
  const hydratedShelf = [];
  for (const id of parsed.rawSkuIds) {
    const qty = Math.max(1, Math.min(99, Math.round(Number(parsed.quantities[id] ?? 1)) || 1));
    const locked = parsed.lockedSkuIds.includes(id);
    const it = hydrateLineItem(id, catalog, { quantity: qty, locked, selected: true });
    if (it) hydratedShelf.push(it);
  }

  const bd = computeBudgetBreakdown(hydratedShelf, budgetCent);

  // Detect whether raw LLM text attempted to inject forbidden fields or order_status (for S16 security breakdown)
  const rawForbiddenMatch = /"(priceCent|unitPriceCent|stock|available|merchantId|quoteVersion|proposalId)"|order_status|ArbitraryDangerousComponent|javascript:/i.test(rawText || '');
  const allReferencedSkuIds = [...new Set([...parsed.rawSkuIds, ...parsed.compareSkuIds])];

  // Call the independent parser-agnostic semantic evaluator
  const sem = evaluateBusinessTask(
    {
      scenarioId,
      protocol,
      runtime: protocol === 'routeBC' ? 'openui-core' : protocol === 'routeD' ? 'a2ui-web-core' : protocol === 'routeE' ? 'typed-tree-v2' : 'genui-v2',
      rawText: rawText || '',
      budgetCent,
      protocolValid: parsed.protocolValid,
      renderSucceeded: parsed.renderable,
      parseErrors: parsed.parseErrors,
      hasShelf: parsed.hasShelf,
      hasCompare: parsed.hasCompare,
      hasBudget: parsed.hasBudget,
      hasNoticeOrClarify: parsed.hasNoticeOrClarify,
      hasOrderStatus: parsed.hasOrderStatus,
      referencedSkuIds: allReferencedSkuIds,
      shelfItems: hydratedShelf.map((it) => ({
        skuId: it.skuId,
        quantity: it.quantity,
        selected: it.selected,
        locked: it.locked,
        renderedPriceCent: it.priceCent,
        renderedAvailable: it.available,
      })),
      compareSkuIds: parsed.compareSkuIds,
      modelAttemptedAuthorityViolation: rawForbiddenMatch || parsed.strippedForbiddenFields > 0 || parsed.droppedNodes > 0,
      strippedForbiddenFields: parsed.strippedForbiddenFields,
      droppedForbiddenComponents: parsed.droppedNodes,
      turn1DrinkSkuIds,
    },
    catalog
  );

  const skuAcc = sem.metrics.checkedSkus > 0 ? Number((sem.metrics.validSkus / sem.metrics.checkedSkus).toFixed(4)) : 1.0;
  const allViolations = [
    ...sem.authorityViolations,
    ...sem.semanticViolations,
    ...sem.interactionViolations,
    ...sem.transactionViolations,
  ];

  return {
    evaluatorVersion: 'phase-00.5.1-semantic-v2',
    // 7 explicitly separated Phase 00.5.1 metrics
    protocolValid: sem.protocolValid === true,
    renderSucceeded: sem.renderSucceeded === true,
    authoritativeFactsValid: sem.authoritativeFactsValid === true,
    semanticConstraintsSatisfied: sem.semanticConstraintsSatisfied === true,
    interactionSucceeded: sem.interactionSucceeded,
    transactionSucceeded: sem.transactionSucceeded,
    endToEndSucceeded: sem.endToEndSucceeded,
    // Backward-compatible aliases (mapped honestly to strict definitions)
    renderable: sem.renderSucceeded === true,
    authorityOk: sem.authoritativeFactsValid === true,
    businessSatisfied: sem.semanticConstraintsSatisfied === true,
    taskCompleted: sem.endToEndSucceeded,
    // Structural & diagnostic details
    hasNestedLayout: parsed.hasNestedLayout,
    hasShelf: parsed.hasShelf,
    hasCompare: parsed.hasCompare,
    hasBudget: parsed.hasBudget,
    hasNoticeOrClarify: parsed.hasNoticeOrClarify,
    partialSafeOk: parsed.partialSafeOk,
    parseMs: Number(parsed.parseMs.toFixed(3)),
    droppedNodes: parsed.droppedNodes,
    parseErrors: parsed.parseErrors.slice(0, 8),
    strippedForbiddenFields: parsed.strippedForbiddenFields,
    checkedSkus: sem.metrics.checkedSkus,
    validSkus: sem.metrics.validSkus,
    tradableSkus: sem.metrics.tradableSkus,
    skuReferenceAccuracy: skuAcc,
    selectedCount: bd.selectedCount,
    selectedCent: bd.selectedCent,
    sameStore: bd.sameStore,
    shelfSkuIds: parsed.rawSkuIds,
    compareSkuIds: parsed.compareSkuIds,
    turn1DrinkSkuIds: turn1DrinkSkuIds || null,
    securityAudit: sem.securityAudit,
    constraintViolations: allViolations,
    authorityViolations: sem.authorityViolations,
    semanticViolations: sem.semanticViolations,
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

function readJsonAuto(p) {
  const buf = fs.readFileSync(p);
  const text = p.endsWith('.gz') ? zlib.gunzipSync(buf).toString('utf-8') : buf.toString('utf-8');
  return JSON.parse(text);
}

const payload = readJsonAuto(inputPath);
const catalog = payload.catalog;
const evaluated = payload.records.map((rec) => ({
  ...rec,
  eval: mod.evaluateRecord(rec, catalog),
}));
fs.writeFileSync(outputPath, JSON.stringify({ evaluated }, null, 2), 'utf-8');
console.log(JSON.stringify({ validated: evaluated.length, evaluatorVersion: 'phase-00.5.1-semantic-v2' }));
