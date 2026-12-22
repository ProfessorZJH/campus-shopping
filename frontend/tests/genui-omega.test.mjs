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
    { slotId: 'slot-0', skuId: 'sku-oolong', quantity: 1, locked: true, reason: '主推', badge: '主推' },
    { slotId: 'slot-1', skuId: 'sku-oolong', quantity: 2, locked: false, reason: '加购备选', badge: '' },
    { slotId: 'slot-2', skuId: 'sku-hallucinated', quantity: 1, locked: false, reason: '伪造', badge: '' },
  ];

  // Streaming=true: hallucinated SKU dropped; confirm_proposal MUST be blocked!
  store.syncFromPayload({ authority: { ...AUTH_PAYLOAD, commitReady: false }, slotSeeds: seeds, streaming: true, revision: 2 });
  assert.equal(store.state.value.slotOrder.length, 2, 'Hallucinated SKU must be dropped');
  assert.equal(store.dispatchAction('confirm_proposal', {}), false, 'Must block confirm while streaming=true');
  assert.equal(confirmedPayloads.length, 0);

  // User explicitly edits slot-0 quantity to 3 and unchecks slot-1 (same SKU, independent slot state!)
  assert.equal(store.dispatchAction('set_qty', { slotId: 'slot-0', quantity: 3 }), true);
  assert.equal(store.dispatchAction('toggle_select', { slotId: 'slot-1' }), true);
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
  assert.deepEqual(confirmedPayloads[0], {
    selectedSkuIds: ['sku-oolong'],
    itemQuantities: { 'sku-oolong': 3 },
  });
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
