import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import {
  normalizeMessageBlocks,
  stripLeakedGenUiDirectives,
} from '../src/services/guide-conversation.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(frontendRoot, '..');

// Bundle TS modules via Vite's esbuild inside node_modules/.cache so ESM resolution works and frontend/dist stays spotless
const cacheBase = path.join(frontendRoot, 'node_modules', '.cache');
fs.mkdirSync(cacheBase, { recursive: true });
const tmpDir = fs.mkdtempSync(path.join(cacheBase, 'genui-omega-unit-'));
const bundleOut = path.join(tmpDir, 'bundle.mjs');
const entryTmp = path.join(tmpDir, 'entry.ts');
fs.writeFileSync(
  entryTmp,
  `
export * from ${JSON.stringify(path.join(frontendRoot, 'src/genui/security/guardrails.ts'))};
export * from ${JSON.stringify(path.join(frontendRoot, 'src/genui/protocol/catalogSpec.ts'))};
export * from ${JSON.stringify(path.join(frontendRoot, 'src/genui/protocol/openuiParser.ts'))};
export * from ${JSON.stringify(path.join(frontendRoot, 'src/genui/store/omegaMessageStore.ts'))};
`,
  'utf-8',
);
await build({
  entryPoints: [entryTmp],
  outfile: bundleOut,
  bundle: true,
  format: 'esm',
  platform: 'node',
  packages: 'external',
});
const omega = await import(pathToFileURL(bundleOut).href);
process.on('exit', () => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // ignore cleanup errors on Windows file lock
  }
});

const AUTH_PAYLOAD = {
  itemsBySku: {
    'sku-oolong': {
      skuId: 'sku-oolong',
      productId: 'p-1',
      merchantId: 'm-1',
      merchantName: '学一食堂东侧店',
      storeName: '学一食堂东侧店',
      title: '无糖原叶乌龙茶',
      specKey: '500ml/瓶',
      categoryCode: 'drink',
      categoryName: '饮品',
      imageUrl: '',
      priceCent: 600,
      available: 20,
      quoteVersion: 3,
      tradable: true,
      attributes: { 糖度: '无糖' },
    },
    'sku-nuts': {
      skuId: 'sku-nuts',
      productId: 'p-2',
      merchantId: 'm-1',
      merchantName: '学一食堂东侧店',
      storeName: '学一食堂东侧店',
      title: '每日坚果分享包',
      specKey: '6袋/盒',
      categoryCode: 'food',
      categoryName: '零食',
      imageUrl: '',
      priceCent: 1480,
      available: 5,
      quoteVersion: 2,
      tradable: true,
      attributes: { 辣度: '不辣' },
    },
  },
  citationsByDocId: {
    'doc-pickup': {
      documentId: 'doc-pickup',
      title: '校内自提规则',
      snippet: '下单后凭取件码在营业时间内自提。',
    },
  },
  defaultSkuIds: ['sku-oolong', 'sku-nuts'],
  budgetMaxCent: 3000,
  proposalId: 'prop-omega-1',
  proposalStatus: 'PENDING',
  expiresAt: '2027-01-01T00:00:00Z',
  commitReady: true,
  verificationStage: 'COMMITTED',
  sameStoreUnavailable: false,
};

test('GenUI Omega parser builds nested composable layout (Tabs + ProductGroup + CompareGrid + BudgetPanel + Citation + ActionBar)', () => {
  const source = [
    'root = Stack([cons, tabs, cite, bar], "md")',
    'cons = ConstraintSummary("已应用筛选", [{"label":"预算","value":"30元以内","met":true}])',
    'tabs = Tabs([{"label":"同店组合","content":sec1},{"label":"对比详情","content":cmp}])',
    'sec1 = Section("同店搭配", "实时权威核价", [budget, grp])',
    'budget = BudgetPanel("预算进度", 3000, true)',
    'grp = ProductGroup("饮品与零食", "同店自提", ["sku-oolong", "sku-nuts"], {"sku-oolong": 2, "sku-nuts": 1}, {"sku-oolong": "无糖解渴"}, {"sku-oolong": "优选"}, ["sku-oolong"])',
    'cmp = CompareGrid("参数对比", ["sku-oolong", "sku-nuts"], ["单价","规格","门店"], "sku-oolong", false)',
    'cite = Citation("服务规则", ["doc-pickup"])',
    'bar = ActionBar("确认加入购物车", true, ["再便宜一点"])',
  ].join('\n');

  const res = omega.parseOpenUiOmega(source, true);
  assert.ok(res.root, 'Should produce a valid root node');
  assert.equal(res.root.type, 'Stack');
  assert.ok(res.maxDepth >= 3, `Expected nested depth >= 3, got ${res.maxDepth}`);
  assert.equal(res.droppedNodes, 0);
  assert.equal(res.slotSeeds.length, 2);
  assert.equal(res.slotSeeds[0].skuId, 'sku-oolong');
  assert.equal(res.slotSeeds[0].quantity, 2);
  assert.equal(res.slotSeeds[0].locked, true);
  assert.deepEqual(res.referencedDocIds, ['doc-pickup']);
});

test('GenUI Omega pre-parse security gate blocks diamond DAG bomb, cycles, UTF-8 byte overflow, and prototype pollution BEFORE lang-core runs', () => {
  // 1. Exponential diamond DAG bomb (2^14 = 16384 nodes if unguarded!)
  const lines = ['root = Stack([n0, n0], "md")'];
  for (let i = 0; i < 14; i += 1) {
    lines.push(`n${i} = Stack([n${i + 1}, n${i + 1}], "sm")`);
  }
  lines.push('n14 = Text("leaf", "default")');
  const t0 = performance.now();
  const dagRes = omega.parseOpenUiOmega(lines.join('\n'), true);
  const elapsed = performance.now() - t0;
  assert.equal(dagRes.root, null, 'Diamond DAG bomb MUST be blocked before lang-core expands it');
  assert.ok(
    dagRes.parseErrors.some((e) => e.includes('PREPARSE_DAG_AMPLIFICATION') || e.includes('PREPARSE_DEPTH_EXCEEDED')),
    `Expected pre-parse DAG error, got ${dagRes.parseErrors.join(',')}`,
  );
  assert.ok(elapsed < 50, `Pre-parse guard must exit fast (<50ms), took ${elapsed}ms`);

  // 2. Direct cycle detection
  const cycRes = omega.parseOpenUiOmega('root = Stack([a], "md")\na = Stack([root], "md")', true);
  assert.equal(cycRes.root, null);
  assert.ok(cycRes.parseErrors.some((e) => e.includes('PREPARSE_CYCLE_DETECTED')));

  // 3. UTF-8 byte limit vs char limit (Chinese chars are 3 bytes each: 9000 chars = 27000 bytes > 24576!)
  const chinese9k = '茶'.repeat(9000);
  const byteRes = omega.preValidateOpenUiSource(`root = Text("${chinese9k}", "default")`);
  assert.equal(byteRes.ok, false);
  assert.ok(byteRes.charLength < omega.OMEGA_LIMITS.MAX_INPUT_CHARS);
  assert.ok(byteRes.utf8ByteLength > omega.OMEGA_LIMITS.MAX_INPUT_BYTES);
  assert.ok(byteRes.errors.some((e) => e.startsWith('INPUT_BYTES_EXCEEDED')));

  // 4. Prototype pollution attempt & real HTML event handler blocked, while cons=/one= identifiers pass
  const protoRes = omega.preValidateOpenUiSource('root = Text("__proto__: polluted", "default")');
  assert.equal(protoRes.ok, false);
  assert.ok(protoRes.errors.includes('PROTO_POLLUTION_ATTEMPT'));
  const htmlEvRes = omega.preValidateOpenUiSource('root = Text("x onclick=\\"alert(1)\\"", "default")');
  assert.equal(htmlEvRes.ok, false);
  assert.ok(htmlEvRes.errors.includes('UNSAFE_HTML_OR_SCRIPT'));
  const consIdRes = omega.preValidateOpenUiSource('root = Stack([cons, one], "md")\ncons = Text("筛选", "default")\none = Text("主推", "default")');
  assert.equal(consIdRes.ok, true);

  // 5. Forbidden OrderStatus & unknown components isolated without crashing sibling nodes
  const mixSrc = [
    'root = Stack([good, bad1, bad2], "md")',
    'good = Text("有效提示", "default")',
    'bad1 = OrderStatus("fake")',
    'bad2 = UnknownWidget("xss")',
  ].join('\n');
  const mixRes = omega.parseOpenUiOmega(mixSrc, true);
  assert.ok(mixRes.root);
  assert.equal(mixRes.root.children.length, 1);
  assert.equal(mixRes.root.children[0].type, 'Text');
  assert.ok(mixRes.droppedNodes >= 2);
});

test('OmegaMessageStore isolates duplicate SKU slotIds, respects user edits over streaming defaults, enforces revision & streaming write lock', () => {
  const confirmedPayloads = [];
  const store = omega.createOmegaMessageStore('msg-1', AUTH_PAYLOAD, {
    onConfirmProposal: (p) => confirmedPayloads.push(p),
  });

  // Same SKU appears in TWO distinct slots (e.g., primary card + alternative group)
  const seeds = [
    { slotId: 'slot-0', skuId: 'sku-oolong', quantity: 1, locked: true, reason: '主推', badge: '主推', role: 'PRIMARY', declaredOrder: 0 },
    { slotId: 'slot-1', skuId: 'sku-oolong', quantity: 2, locked: false, reason: '加购备选', badge: '', role: 'BUNDLE_ITEM', declaredOrder: 1 },
    { slotId: 'slot-2', skuId: 'sku-hallucinated', quantity: 1, locked: false, reason: '伪造', badge: '', declaredOrder: 2 },
  ];

  // Streaming=true: hallucinated SKU dropped; duplicate SKU second slot NOT default-selected; confirm_proposal MUST be blocked!
  store.syncFromPayload({ authority: { ...AUTH_PAYLOAD, commitReady: false }, slotSeeds: seeds, streaming: true, revision: 2 });
  assert.equal(store.state.value.slotOrder.length, 2, 'Hallucinated SKU must be dropped');
  assert.equal(store.state.value.slots['slot-0'].selected, true, 'First legitimate slot defaults selected');
  assert.equal(store.state.value.slots['slot-1'].selected, false, 'Duplicate SKU second slot must NOT default-select');
  assert.equal(store.dispatchAction('confirm_proposal', {}), false, 'Must block confirm while streaming=true');
  assert.equal(confirmedPayloads.length, 0);

  // User explicitly edits slot-0 quantity to 3 and explicitly toggles slot-1 to true then false (independent slot state!)
  assert.equal(store.dispatchAction('set_qty', { slotId: 'slot-0', quantity: 3 }), true);
  assert.equal(store.dispatchAction('toggle_select', { slotId: 'slot-1', selected: true }), true);
  assert.equal(store.state.value.slots['slot-1'].selected, true);
  assert.equal(store.dispatchAction('toggle_select', { slotId: 'slot-1', selected: false }), true);
  assert.equal(store.state.value.slots['slot-0'].quantity, 3);
  assert.equal(store.state.value.slots['slot-0'].selected, true);
  assert.equal(store.state.value.slots['slot-1'].selected, false);

  // Stale SSE revision=1 MUST be ignored (never overwrite revision=2!)
  assert.equal(
    store.syncFromPayload({ authority: AUTH_PAYLOAD, slotSeeds: [], streaming: false, revision: 1 }),
    false,
  );
  assert.equal(store.state.value.slotOrder.length, 2);

  // Final revision=2 commitReady=true arrives: user's qty=3 and slot-1 unselected MUST survive!
  assert.equal(
    store.syncFromPayload({ authority: { ...AUTH_PAYLOAD, commitReady: true }, slotSeeds: seeds, streaming: false, revision: 2 }),
    true,
  );
  assert.equal(store.state.value.slots['slot-0'].quantity, 3, 'User edit must win over model default');
  assert.equal(store.state.value.slots['slot-1'].selected, false, 'User uncheck must survive re-sync');

  // Now commitReady=true & streaming=false -> confirm_proposal dispatches canonical Java proposal payload
  assert.equal(store.dispatchAction('confirm_proposal', {}), true);
  assert.equal(confirmedPayloads.length, 1);
  assert.deepEqual(confirmedPayloads[0].selectedSkuIds, ['sku-oolong']);
  assert.deepEqual(confirmedPayloads[0].itemQuantities, { 'sku-oolong': 3 });
  assert.equal(confirmedPayloads[0].totalCent, 1800);
});

test('Phase 01.1 P0 regression: reproduced A+B and B-only selection mismatch MUST block instead of silently dropping B or falling back to A', () => {
  const confirmedPayloads = [];
  const requotePayloads = [];
  const auth = {
    ...AUTH_PAYLOAD,
    itemsBySku: {
      'sku-A': { ...AUTH_PAYLOAD.itemsBySku['sku-oolong'], skuId: 'sku-A', title: '无糖乌龙茶', priceCent: 600, available: 10 },
      'sku-B': { ...AUTH_PAYLOAD.itemsBySku['sku-oolong'], skuId: 'sku-B', title: '茉莉绿茶', priceCent: 580, available: 10 },
    },
    defaultSkuIds: ['sku-A'], // Only A is in committed Java proposal
    budgetMaxCent: 1000,
  };
  const store = omega.createOmegaMessageStore('msg-repro', auth, {
    onConfirmProposal: (p) => confirmedPayloads.push(p),
    onRequoteSelection: (r) => requotePayloads.push(r),
  });

  // Model outputs A (primary) and B (alternative) in MULTIPLE mode
  store.syncFromPayload({
    authority: auth,
    slotSeeds: [
      { slotId: 'slot-A', skuId: 'sku-A', quantity: 1, locked: false, reason: '主推', badge: '主推', role: 'PRIMARY', selectionMode: 'MULTIPLE', declaredOrder: 0 },
      { slotId: 'slot-B', skuId: 'sku-B', quantity: 1, locked: false, reason: '备选', badge: '备选', role: 'ALTERNATIVE', selectionMode: 'MULTIPLE', declaredOrder: 1 },
    ],
    streaming: false,
    revision: 1,
  });

  // Default state: ONLY A is selected (600 cent <= 1000 cent budget), B is NOT selected!
  assert.equal(store.state.value.slots['slot-A'].selected, true);
  assert.equal(store.state.value.slots['slot-B'].selected, false);
  assert.equal(store.selection.value.selectedCent, 600);
  assert.equal(store.selection.value.canConfirm, true);

  // Scenario 1: User checks BOTH A and B -> UI shows 1180 cent, B is NOT in proposal -> MUST block direct confirm (NOT silently send only A!)
  store.dispatchAction('toggle_select', { slotId: 'slot-B', selected: true });
  assert.equal(store.selection.value.selectedCent, 1180);
  assert.equal(store.selection.value.requiresRequote, true);
  assert.equal(store.selection.value.canConfirm, false);
  assert.equal(store.dispatchAction('confirm_proposal', {}), false);
  assert.equal(confirmedPayloads.length, 0, 'Must NEVER silently ignore B and submit only A');

  // Scenario 2: User unchecks A, keeps ONLY B -> UI shows 580 cent -> MUST block direct confirm (NEVER silently fall back to A!)
  store.dispatchAction('toggle_select', { slotId: 'slot-A', selected: false });
  assert.deepEqual(store.selection.value.selectedSkuIds, ['sku-B']);
  assert.equal(store.selection.value.selectedCent, 580);
  assert.equal(store.selection.value.requiresRequote, true);
  assert.equal(store.selection.value.canConfirm, false);
  assert.equal(store.dispatchAction('confirm_proposal', {}), false);
  assert.equal(confirmedPayloads.length, 0, 'Must NEVER fall back to defaultSkuIds [sku-A] when user selected only B');

  // Controlled requote flow works cleanly for B
  assert.equal(store.dispatchAction('requote_selection', {}), true);
  assert.equal(requotePayloads.length, 1);
  assert.deepEqual(requotePayloads[0].selectedSkuIds, ['sku-B']);

  // Scenario 3: Uncheck all -> cannot confirm
  store.dispatchAction('toggle_select', { slotId: 'slot-B', selected: false });
  assert.equal(store.selection.value.selectedSkuIds.length, 0);
  assert.equal(store.selection.value.canConfirm, false);
  assert.equal(store.dispatchAction('confirm_proposal', {}), false);
});

test('Phase 01.1 P0 regression: SINGLE mutual-exclusion, COMPARE_ONLY exclusion, and multi-slot stock conflict blocking', () => {
  const confirmedPayloads = [];
  const auth = {
    ...AUTH_PAYLOAD,
    itemsBySku: {
      'sku-A': { ...AUTH_PAYLOAD.itemsBySku['sku-oolong'], skuId: 'sku-A', title: '乌龙茶', priceCent: 600, available: 4 },
      'sku-B': { ...AUTH_PAYLOAD.itemsBySku['sku-oolong'], skuId: 'sku-B', title: '茉莉茶', priceCent: 580, available: 10 },
      'sku-C': { ...AUTH_PAYLOAD.itemsBySku['sku-oolong'], skuId: 'sku-C', title: '仅对比牛奶', priceCent: 480, available: 10 },
    },
    defaultSkuIds: ['sku-A', 'sku-B'],
  };
  const store = omega.createOmegaMessageStore('msg-semantics', auth, {
    onConfirmProposal: (p) => confirmedPayloads.push(p),
  });

  // 1. SINGLE selection group: switching from A to B automatically unselects A; COMPARE_ONLY never enters total
  store.syncFromPayload({
    authority: auth,
    slotSeeds: [
      { slotId: 's-A', skuId: 'sku-A', quantity: 1, locked: false, reason: '主推', badge: '主推', role: 'PRIMARY', selectionMode: 'SINGLE', selectionGroup: 'drink', declaredOrder: 0 },
      { slotId: 's-B', skuId: 'sku-B', quantity: 1, locked: false, reason: '备选', badge: '备选', role: 'ALTERNATIVE', selectionMode: 'SINGLE', selectionGroup: 'drink', declaredOrder: 1 },
      { slotId: 's-C', skuId: 'sku-C', quantity: 1, locked: false, reason: '对比', badge: '', role: 'COMPARE_ONLY', selectionMode: 'DISPLAY_ONLY', declaredOrder: 2 },
    ],
    streaming: false,
    revision: 1,
  });
  assert.equal(store.state.value.slots['s-A'].selected, true);
  assert.equal(store.state.value.slots['s-B'].selected, false);
  assert.equal(store.state.value.slots['s-C'].selected, false);
  assert.equal(store.selection.value.selectedCent, 600);
  // Attempting to toggle COMPARE_ONLY must fail
  assert.equal(store.dispatchAction('toggle_select', { slotId: 's-C', selected: true }), false);

  // Switch SINGLE group to B -> A auto-unselected, total becomes 580
  assert.equal(store.dispatchAction('toggle_select', { slotId: 's-B', selected: true }), true);
  assert.equal(store.state.value.slots['s-A'].selected, false);
  assert.equal(store.state.value.slots['s-B'].selected, true);
  assert.equal(store.selection.value.selectedCent, 580);

  // 2. Multi-slot same SKU stock conflict: sku-A has stock=4; slot1=3 + slot2=2 = 5 > 4 -> MUST block, NOT silently truncate!
  const store2 = omega.createOmegaMessageStore('msg-conflict', auth, {
    onConfirmProposal: (p) => confirmedPayloads.push(p),
  });
  store2.syncFromPayload({
    authority: auth,
    slotSeeds: [
      { slotId: 'dup-1', skuId: 'sku-A', quantity: 3, locked: false, reason: '', badge: '', role: 'BUNDLE_ITEM', selectionMode: 'MULTIPLE', declaredOrder: 0 },
      { slotId: 'dup-2', skuId: 'sku-A', quantity: 2, locked: false, reason: '', badge: '', role: 'BUNDLE_ITEM', selectionMode: 'MULTIPLE', declaredOrder: 1 },
    ],
    streaming: false,
    revision: 1,
  });
  store2.dispatchAction('toggle_select', { slotId: 'dup-2', selected: true });
  assert.equal(store2.selection.value.itemQuantities['sku-A'], 5);
  assert.equal(store2.selection.value.hasStockConflict, true);
  assert.equal(store2.selection.value.canConfirm, false);
  assert.equal(store2.dispatchAction('confirm_proposal', {}), false);
  assert.equal(confirmedPayloads.length, 0);
});

test('Phase 01.1 P1 regression: trusted Metric bindings, untrusted metric rejection, ConstraintSummary verification, and unit price calculation', () => {
  const auth = {
    ...AUTH_PAYLOAD,
    itemsBySku: {
      'sku-water-pack': { ...AUTH_PAYLOAD.itemsBySku['sku-oolong'], skuId: 'sku-water-pack', title: '长白山矿泉水', specKey: '550ml×6', priceCent: 1000, available: 15 },
      'sku-oolong': { ...AUTH_PAYLOAD.itemsBySku['sku-oolong'], skuId: 'sku-oolong', title: '无糖乌龙茶', specKey: '500ml 单瓶', priceCent: 600, available: 20 },
    },
    defaultSkuIds: ['sku-water-pack', 'sku-oolong'],
    budgetMaxCent: 2000,
    headcount: 4,
  };
  const store = omega.createOmegaMessageStore('msg-metrics', auth);
  store.syncFromPayload({
    authority: auth,
    slotSeeds: [
      { slotId: 'm-1', skuId: 'sku-water-pack', quantity: 1, locked: false, reason: '', badge: '', role: 'BUNDLE_ITEM', declaredOrder: 0 },
      { slotId: 'm-2', skuId: 'sku-oolong', quantity: 1, locked: false, reason: '', badge: '', role: 'BUNDLE_ITEM', declaredOrder: 1 },
    ],
    streaming: false,
    revision: 1,
  });

  // Trusted bindings update dynamically with quantity & budget
  assert.equal(store.resolveTrustedMetric({ label: '合计', binding: 'proposal.totalCent' })?.value, '¥16.00');
  assert.equal(store.resolveTrustedMetric({ label: '人均', binding: 'proposal.perPersonCent' })?.value, '¥4.00/人');
  assert.equal(store.resolveTrustedMetric({ label: '预算状态', binding: 'proposal.withinBudget' })?.value, '预算内');
  assert.equal(store.resolveTrustedMetric({ label: '提装单价', binding: 'product.unitPriceCent', skuId: 'sku-water-pack' })?.value, '¥1.67/瓶');
  assert.equal(store.resolveTrustedMetric({ label: '乌龙茶单价', binding: 'product.unitPriceCent', skuId: 'sku-oolong' })?.value, '¥1.20/100ml');

  // Untrusted model string claiming fake monetary total MUST be rejected (returns null)
  assert.equal(store.resolveTrustedMetric({ label: '当前已选合计', value: '¥36.70' }), null);

  // Increase quantity so total=2200 > budget=2000 -> bound metrics & ConstraintSummary MUST flip to over-budget!
  store.dispatchAction('set_qty', { slotId: 'm-2', quantity: 2 });
  assert.equal(store.resolveTrustedMetric({ label: '合计', binding: 'proposal.totalCent' })?.value, '¥22.00');
  assert.equal(store.resolveTrustedMetric({ label: '预算状态', binding: 'proposal.withinBudget' })?.value, '超出预算');
  const budgetConstraint = store.verifyConstraint({ label: '总预算', value: '20元以内', kind: 'budget', modelClaimedMet: true });
  assert.equal(budgetConstraint.status, 'verified_unmet', 'Must NOT trust model met:true when real total exceeds budget');
});

test('Legacy genui-v2 compatibility and leaked :::ui[omega_ui] stripping work cleanly', () => {
  const legacyBlocks = normalizeMessageBlocks(
    [{ id: 'b1', kind: 'ui', component: 'proposal_cards', status: 'hydrated', props: { items: [{ skuId: 's1' }] } }],
    '',
  );
  assert.equal(legacyBlocks.length, 1);
  assert.equal(legacyBlocks[0].component, 'proposal_cards');

  const leaked = '为你挑好了：\n:::ui[omega_ui]\nroot = Stack([a], "md")\n:::\n欢迎查看';
  assert.equal(stripLeakedGenUiDirectives(leaked), '为你挑好了：\n\n欢迎查看');
});

test('Cross-layer consistency: Frontend catalogSpec.ts, Python OMEGA_COMPONENT_CATALOG, and EXPLAIN_GENUI_OMEGA_SYSTEM match 100%', () => {
  const pySrc = fs.readFileSync(path.join(repoRoot, 'ai-service', 'app', 'genui_omega.py'), 'utf-8');
  const tupleMatch = /OMEGA_COMPONENT_CATALOG:\s*tuple\[str,\s*\.\.\.\]\s*=\s*\(([\s\S]*?)\)/m.exec(pySrc);
  assert.ok(tupleMatch, 'Could not find OMEGA_COMPONENT_CATALOG in genui_omega.py');
  const pyNames = [...tupleMatch[1].matchAll(/'([A-Za-z][A-Za-z0-9_]*)'/g)].map((m) => m[1]).sort();
  const feNames = [...omega.OMEGA_ALL_COMPONENT_NAMES].sort();
  assert.deepEqual(pyNames, feNames, 'Python OMEGA_COMPONENT_CATALOG must exactly match Frontend OMEGA_ALL_COMPONENT_NAMES');

  // Every registered component must be documented in EXPLAIN_GENUI_OMEGA_SYSTEM prompt
  const promptMatch = /EXPLAIN_GENUI_OMEGA_SYSTEM\s*=\s*\(([\s\S]*?)\)\n\n/m.exec(pySrc);
  assert.ok(promptMatch, 'Could not find EXPLAIN_GENUI_OMEGA_SYSTEM in genui_omega.py');
  const promptBody = promptMatch[1];
  for (const comp of feNames) {
    assert.ok(promptBody.includes(`${comp}(`), `Component ${comp} missing from EXPLAIN_GENUI_OMEGA_SYSTEM prompt`);
  }
});
