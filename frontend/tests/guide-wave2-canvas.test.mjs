import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { registerSfcTestHooks } from './sfc-loader.mjs';

registerSfcTestHooks();

const FRONTEND_SRC_ROOT = fileURLToPath(new URL('../src', import.meta.url));

const {
  buildClarifiedPrompt,
  buildFollowUpChips,
  buildSwapProposalPrompt,
  CANVAS_WIDTH_STORAGE_KEY,
  clampCanvasWidth,
  computeLiveBudgetBreakdown,
  DEFAULT_CANVAS_WIDTH_PX,
  filterCompareRowsDiffOnly,
  formatConversationMarkdownExport,
  formatDisplayCitationTitle,
  groupConversationsWithPrefs,
  isClarifyOptionSelected,
  MAX_CANVAS_WIDTH_PX,
  MIN_CANVAS_WIDTH_PX,
  persistCanvasWidth,
  readSidebarThreadPrefs,
  readStoredCanvasWidth,
  resolveConversationDisplayTitle,
  toggleClarifySelection,
  writeSidebarThreadPrefs,
} = await import('../src/services/guide-helpers.ts');
const { countSelectedClarifyOptions, normalizeClarifyGroups } =
  await import('../src/components/genui/GenUiClarifyBlock.vue');
const { clampCanvasWidth: paneClampWidth } = await import('../src/components/GuideCanvasPane.vue');
const { buildPaletteQueryQuickCommands } =
  await import('../src/components/GuideCommandPalette.vue');

function walkFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
}

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
  };
}

test('W2-3: filterCompareRowsDiffOnly hides identical rows, preserves 单价 when all equal, and marks hasDiff', () => {
  const skus = ['sku-a', 'sku-b', 'sku-c'];
  const rows = [
    {
      key: 'price',
      label: '单价',
      kind: 'price',
      valuesBySku: { 'sku-a': '¥5.50', 'sku-b': '¥6.80', 'sku-c': '¥5.50' },
    },
    {
      key: 'spec',
      label: '规格',
      kind: 'spec',
      valuesBySku: { 'sku-a': '500ml', 'sku-b': ' 500ml ', 'sku-c': '500ML' },
    },
    {
      key: 'store',
      label: '自提门店',
      kind: 'store',
      valuesBySku: { 'sku-a': '北苑便利站', 'sku-b': '北苑便利站', 'sku-c': '北苑便利站' },
    },
    {
      key: 'sugar',
      label: '含糖量',
      kind: 'custom',
      valuesBySku: { 'sku-a': '0糖', 'sku-b': '低糖', 'sku-c': '0糖' },
    },
  ];

  const diffOnlyRows = filterCompareRowsDiffOnly(rows, skus);
  assert.deepEqual(
    diffOnlyRows.map((r) => r.key),
    ['price', 'sugar'],
  );
  assert.equal(diffOnlyRows[0].hasDiff, true);
  assert.equal(diffOnlyRows[1].hasDiff, true);

  // diffOnly=false returns all rows annotated with accurate hasDiff boolean
  const allAnnotated = filterCompareRowsDiffOnly(rows, skus, { diffOnly: false });
  assert.deepEqual(
    allAnnotated.map((r) => [r.key, r.hasDiff]),
    [
      ['price', true],
      ['spec', false],
      ['store', false],
      ['sugar', true],
    ],
  );

  // When all rows are identical (including ¥5 vs ¥5.00), preserve 单价 / 价格 instead of collapsing empty
  const allEqualRows = [
    {
      key: 'price',
      label: '单价',
      kind: 'price',
      valuesBySku: { 'sku-a': '¥5', 'sku-b': '¥5.00' },
    },
    {
      key: 'store',
      label: '自提门店',
      kind: 'store',
      valuesBySku: { 'sku-a': '北苑便利站', 'sku-b': '北苑便利站' },
    },
  ];
  const fallbackRows = filterCompareRowsDiffOnly(allEqualRows, ['sku-a', 'sku-b']);
  assert.equal(fallbackRows.length, 1);
  assert.equal(fallbackRows[0].key, 'price');
  assert.equal(fallbackRows[0].hasDiff, false);

  const labelFallback = filterCompareRowsDiffOnly(
    [
      { key: 'custom-p', label: '参考价格', valuesBySku: { a: '¥8.00', b: '¥8.00' } },
      { key: 'custom-s', label: '门店', valuesBySku: { a: '东苑', b: '东苑' } },
    ],
    ['a', 'b'],
  );
  assert.deepEqual(
    labelFallback.map((r) => r.label),
    ['参考价格'],
  );

  // Wave 3C P1: When all 3 SKUs share the exact same price (¥1.99) AND differ on 规格,
  // 单价 / 价格 MUST STILL be unconditionally retained in its original position alongside 规格!
  const samePriceDifferentSpec = filterCompareRowsDiffOnly(
    [
      {
        key: 'price',
        label: '单价',
        kind: 'price',
        valuesBySku: { 'sku-1': '¥1.99', 'sku-2': '¥1.99', 'sku-3': '¥1.99' },
      },
      {
        key: 'spec',
        label: '规格',
        kind: 'spec',
        valuesBySku: { 'sku-1': '250ml', 'sku-2': '330ml', 'sku-3': '500ml' },
      },
      {
        key: 'store',
        label: '自提门店',
        kind: 'store',
        valuesBySku: { 'sku-1': '青柠小卖部', 'sku-2': '青柠小卖部', 'sku-3': '青柠小卖部' },
      },
    ],
    ['sku-1', 'sku-2', 'sku-3'],
  );
  assert.deepEqual(
    samePriceDifferentSpec.map((r) => [r.key, r.hasDiff]),
    [
      ['price', false],
      ['spec', true],
    ],
  );

  const labelPriceRetained = filterCompareRowsDiffOnly(
    [
      {
        key: 'row-price',
        label: '价格',
        valuesBySku: { 'sku-1': '¥1.99', 'sku-2': '¥1.99', 'sku-3': '¥1.99' },
      },
      {
        key: 'row-spec',
        label: '规格',
        valuesBySku: { 'sku-1': '60g杯装', 'sku-2': '80g杯装', 'sku-3': '100g袋装' },
      },
    ],
    ['sku-1', 'sku-2', 'sku-3'],
  );
  assert.deepEqual(
    labelPriceRetained.map((r) => r.label),
    ['价格', '规格'],
  );
});

test('W2-6: readSidebarThreadPrefs, writeSidebarThreadPrefs, and groupConversationsWithPrefs isolate actors and round-trip rename/pin/hide', () => {
  const storage = createMemoryStorage();

  // Resilient when storage is unavailable (SSR / Node tests without localStorage)
  assert.deepEqual(readSidebarThreadPrefs('u1', null), {
    titles: {},
    pinnedIds: [],
    hiddenIds: [],
  });

  writeSidebarThreadPrefs(
    'actor-1',
    {
      titles: { 'c-1': '深夜乌龙茶组合', 'c-empty': '   ' },
      pinnedIds: ['c-2', 'c-1', 'c-2'],
      hiddenIds: ['c-3'],
    },
    storage,
  );
  writeSidebarThreadPrefs(
    'actor-2',
    {
      titles: { 'c-9': '早八咖啡' },
      pinnedIds: ['c-9'],
      hiddenIds: [],
    },
    storage,
  );

  assert.deepEqual(readSidebarThreadPrefs('actor-1', storage), {
    titles: { 'c-1': '深夜乌龙茶组合' },
    pinnedIds: ['c-2', 'c-1'],
    hiddenIds: ['c-3'],
  });
  assert.deepEqual(readSidebarThreadPrefs('actor-2', storage), {
    titles: { 'c-9': '早八咖啡' },
    pinnedIds: ['c-9'],
    hiddenIds: [],
  });

  // Hiding a pinned conversation removes it from pinnedIds automatically
  const updated = writeSidebarThreadPrefs(
    'actor-1',
    {
      titles: { 'c-1': '深夜乌龙茶组合' },
      pinnedIds: ['c-2', 'c-1'],
      hiddenIds: ['c-3', 'c-2'],
    },
    storage,
  );
  assert.deepEqual(updated.pinnedIds, ['c-1']);

  const now = new Date(2026, 11, 14, 15, 0, 0).getTime();
  const todayIso = new Date(2026, 11, 14, 10, 0, 0).toISOString();
  const oldIso = new Date(2026, 10, 2, 10, 0, 0).toISOString();
  const groups = groupConversationsWithPrefs(
    [
      { id: 'c-1', title: '原始标题1', lastActiveAt: oldIso },
      { id: 'c-2', title: '被隐藏置顶', lastActiveAt: todayIso },
      { id: 'c-3', title: '被隐藏', lastActiveAt: todayIso },
      { id: 'c-4', title: '今日普通对话', lastActiveAt: todayIso },
    ],
    updated,
    now,
  );
  assert.deepEqual(
    groups.map((g) => [g.key, g.label, g.items.map((i) => i.id)]),
    [
      ['pinned', '置顶', ['c-1']],
      ['today', '今天', ['c-4']],
    ],
  );
});

test('W2-6: formatConversationMarkdownExport strips GenUI tokens and directives cleanly into readable Markdown', () => {
  const md = formatConversationMarkdownExport('20元内无糖饮品', [
    {
      role: 'user',
      content: '20元内推荐无糖茶（预算20元以内）',
      displayContent: '20元内推荐无糖茶',
      time: '12:05',
    },
    {
      role: 'assistant',
      time: '12:06',
      blocks: [
        {
          kind: 'markdown',
          status: 'done',
          text: '为你核验了 [[sku:sku-tea|三得利无糖乌龙茶]]（¥5.50），自提规则见 [[cite:doc-1|北苑自提说明]]。',
        },
        {
          kind: 'ui',
          status: 'hydrated',
          component: 'proposal_cards',
          props: { items: [{ skuId: 'sku-tea' }] },
        },
        {
          kind: 'markdown',
          status: 'done',
          text: ':::ui[budget_meter]\n{"budgetMaxCent":2000}\n:::\n点击卡片可直接勾选加购。',
        },
      ],
    },
  ]);

  assert.ok(md.startsWith('# 20元内无糖饮品\n'));
  assert.ok(md.includes('## 用户 (12:05)\n\n20元内推荐无糖茶'));
  assert.ok(
    md.includes(
      '## 青柠 AI 导购 (12:06)\n\n为你核验了 三得利无糖乌龙茶（¥5.50），自提规则见 [北苑自提说明]。',
    ),
  );
  assert.ok(md.includes('点击卡片可直接勾选加购。'));
  assert.equal(md.includes('[[sku:'), false);
  assert.equal(md.includes('[[cite:'), false);
  assert.equal(md.includes(':::'), false);
  assert.equal(md.includes('budgetMaxCent'), false);
});

test('W2-4 & W2-1 & W2-5: computeLiveBudgetBreakdown, canvas width clamping (360..640), multi-select clarify & research chips', () => {
  // W2-4: live reactive budget calculation
  const items = [
    { skuId: 's1', title: '无糖乌龙茶', priceCent: 550, quantity: 1, available: 5 },
    { skuId: 's2', title: '鲜肉包', priceCent: 400, quantity: 1, available: 3 },
    { skuId: 's3', title: '燕麦奶', priceCent: 850, quantity: 1, available: 10 },
  ];
  const step1 = computeLiveBudgetBreakdown({
    items,
    selectedIds: ['s1', 's2'],
    itemQuantities: { s1: 2, s2: 1, s3: 4 },
    budgetMaxCent: 2000,
  });
  assert.equal(step1.usedCent, 550 * 2 + 400);
  assert.equal(step1.percent, 75);
  assert.equal(step1.progress.overBudget, false);
  assert.deepEqual(
    step1.items.map((i) => [i.skuId, i.quantity, i.subtotalCent]),
    [
      ['s1', 2, 1100],
      ['s2', 1, 400],
    ],
  );

  // Stock clamping & over-budget detection when user increments beyond stock or budget
  const step2 = computeLiveBudgetBreakdown({
    items,
    selectedIds: ['s1', 's2', 's3'],
    itemQuantities: { s1: 2, s2: 99, s3: 1 },
    budgetMaxCent: 2000,
  });
  assert.equal(step2.usedCent, 550 * 2 + 400 * 3 + 850);
  assert.equal(step2.percent, 100);
  assert.equal(step2.progress.overBudget, true);

  // W2-1: Canvas width clamping 360..min(640, 54vw) + localStorage persistence
  assert.equal(MIN_CANVAS_WIDTH_PX, 360);
  assert.equal(DEFAULT_CANVAS_WIDTH_PX, 448);
  assert.equal(MAX_CANVAS_WIDTH_PX, 640);
  assert.equal(clampCanvasWidth(200, 1440), 360);
  assert.equal(clampCanvasWidth(900, 1440), 640);
  assert.equal(clampCanvasWidth(600, 1000), 540);
  assert.equal(paneClampWidth(500, 1440), 500);

  const storage = createMemoryStorage();
  assert.equal(readStoredCanvasWidth(1440, storage), 448);
  assert.equal(persistCanvasWidth(512, 1440, storage), 512);
  assert.equal(storage.getItem(CANVAS_WIDTH_STORAGE_KEY), '512');
  assert.equal(readStoredCanvasWidth(1440, storage), 512);
  assert.equal(persistCanvasWidth(999, 1440, storage), 640);
  assert.equal(readStoredCanvasWidth(1440, storage), 640);

  // W2-5: Multi-select clarify preference toggle & zero hardcoded initial defaults in GenUiClarifyCard
  const groups = normalizeClarifyGroups(undefined);
  let sel = {};
  sel = toggleClarifySelection(sel, 'budget', '预算20元以内', false);
  sel = toggleClarifySelection(sel, 'taste', '优先无糖或低糖', true);
  sel = toggleClarifySelection(sel, 'taste', '优先同一家自提点现货', true);
  assert.equal(isClarifyOptionSelected(sel.taste, '优先无糖或低糖'), true);
  assert.equal(isClarifyOptionSelected(sel.taste, '优先同一家自提点现货'), true);
  assert.equal(countSelectedClarifyOptions(groups, sel), 3);
  assert.equal(
    buildClarifiedPrompt(sel),
    '预算20元以内，帮我推荐泡面、零食或饮品，优先无糖或低糖，优先同一家自提点现货',
  );
  // Clicking an active chip deselects only that chip
  sel = toggleClarifySelection(sel, 'taste', '优先无糖或低糖', true);
  assert.equal(isClarifyOptionSelected(sel.taste, '优先无糖或低糖'), false);
  assert.equal(isClarifyOptionSelected(sel.taste, '优先同一家自提点现货'), true);
  assert.equal(countSelectedClarifyOptions(groups, sel), 2);

  // W2-5: Shopping Research quick-refine chips when active proposal exists
  const researchChips = buildFollowUpChips({
    hasProposal: true,
    multiStore: true,
    budgetCent: 3000,
    isOrderInquiry: false,
    itemTitles: ['无糖乌龙茶', '燕麦粥'],
    variant: 'research',
  });
  assert.deepEqual(
    researchChips.map((c) => c.label),
    ['更省钱', '无糖低卡', '同店一次取', '加一款水果', 'PK 对比'],
  );

  // W2-2 & Wave 3C P0: Swap prompt formatting & spec/brand token sanitization
  assert.equal(
    buildSwapProposalPrompt('三得利无糖乌龙茶'),
    '保留其余搭配，把「三得利无糖乌龙茶」换成同价位其他校内现货',
  );
  assert.equal(
    buildSwapProposalPrompt('三得利无糖乌龙茶', '换更实惠'),
    '保留其余搭配，把「三得利无糖乌龙茶」换成性价比更高的同品类校内现货',
  );
  assert.equal(
    buildSwapProposalPrompt('乳酸菌饮品 100ml×5（晨枝）'),
    '保留其余搭配，把「乳酸菌饮品」换成同价位其他校内现货',
  );
  assert.equal(
    buildSwapProposalPrompt('原味杯面 60g杯装 (校园限定)'),
    '保留其余搭配，把「原味杯面」换成同价位其他校内现货',
  );
  assert.equal(
    buildSwapProposalPrompt('新鲜蓝莓 500g盒装'),
    '保留其余搭配，把「新鲜蓝莓」换成同价位其他校内现货',
  );
  assert.equal(
    buildSwapProposalPrompt('苏打水 500ml×6'),
    '保留其余搭配，把「苏打水」换成同价位其他校内现货',
  );
  assert.equal(
    buildSwapProposalPrompt('100ml×5（晨枝）'),
    '保留其余搭配，把「100ml×5（晨枝）」换成同价位其他校内现货',
  );

  // Wave 3C W3-5: Citation title fixture hex suffix hygiene
  assert.equal(formatDisplayCitationTitle('青柠自提售后规则8871be'), '青柠自提售后规则');
  assert.equal(formatDisplayCitationTitle('青柠自提售后规则a1b2c3d4'), '青柠自提售后规则');
  assert.equal(formatDisplayCitationTitle('校园自提规则2026'), '校园自提规则2026');
  assert.equal(formatDisplayCitationTitle('2026校园自提指南'), '2026校园自提指南');
  assert.equal(formatDisplayCitationTitle('校园自提规则20261214'), '校园自提规则20261214');
  assert.equal(formatDisplayCitationTitle(''), '');

  // Wave 3C W2-NOTE-02: Command palette retains compact quick commands when searching
  const queryCommands = buildPaletteQueryQuickCommands('清晨', [
    {
      id: 'new-chat',
      label: '新对话',
      hint: 'Ctrl+Shift+O',
      icon: 'plus',
      keywords: '新对话 new chat',
    },
    {
      id: 'open-bag',
      label: '打开自提袋',
      hint: '画布视图',
      icon: 'bag',
      keywords: '自提袋 bag',
    },
  ]);
  assert.deepEqual(
    queryCommands.map((c) => [c.id, c.label]),
    [
      ['ask-query', '按「清晨」直接提问'],
      ['new-chat', '新对话'],
    ],
  );
});

test('W2-2 & W2-6: Guide.vue non-blanking swap keeps proposal visible while thinking, and shortcuts/prefs work cleanly', async (t) => {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevLocation = globalThis.location;
  const prevLocalStorage = globalThis.localStorage;
  const prevVue = globalThis.Vue;
  const prevFetch = globalThis.fetch;

  const memStorage = createMemoryStorage();
  let focusCalls = 0;
  let capturedBody = null;
  let resolveStream = null;
  const streamReady = new Promise((r) => {
    resolveStream = r;
  });
  const mountedCallbacks = [];
  let registeredKeydown = null;

  globalThis.localStorage = memStorage;
  globalThis.window = {
    __CAMPUS_TEST_DEMO__: false,
    innerWidth: 1440,
    addEventListener() {},
    removeEventListener() {},
    scrollTo() {},
  };
  globalThis.document = {
    activeElement: null,
    body: { tagName: 'BODY' },
    documentElement: { dataset: {}, setAttribute() {}, removeAttribute() {} },
    addEventListener(type, fn) {
      if (type === 'keydown') registeredKeydown = fn;
    },
    removeEventListener() {},
  };
  globalThis.location = { protocol: 'http:', search: '', hash: '' };
  globalThis.Vue = {
    reactive: (v) => v,
    readonly: (v) => v,
    ref: (v) => ({ value: v }),
    computed: (fn) => ({
      get value() {
        return fn();
      },
    }),
    nextTick: (fn) => Promise.resolve().then(() => (typeof fn === 'function' ? fn() : undefined)),
    watch: () => {},
    onMounted: (fn) => {
      mountedCallbacks.push(fn);
    },
    onUnmounted: () => {},
    onBeforeUnmount: () => {},
  };

  const { resetCsrf } = await import('../src/services/api.js');
  const { replaceSession, store } = await import('../src/services/store.js');
  const { default: Guide } = await import('../src/pages/Guide.vue');

  t.after(() => {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.location = prevLocation;
    globalThis.localStorage = prevLocalStorage;
    globalThis.Vue = prevVue;
    globalThis.fetch = prevFetch;
    resetCsrf();
  });

  resetCsrf();
  replaceSession({ userId: 'u-wave2', username: 'wave2User' });

  const encoder = new TextEncoder();
  let pushChunk = null;
  let closeStream = null;
  const patchRequests = [];
  let renameShouldFail = false;

  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = String(init.method || 'GET').toUpperCase();
    if (u.endsWith('/auth/csrf')) {
      return new Response(
        JSON.stringify({ code: '0000', data: { headerName: 'X-CSRF-TOKEN', token: 'csrf-w2' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (u.endsWith('/auth/me')) {
      return new Response(JSON.stringify({ code: '0000', data: store.user }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (method === 'PATCH' && u.includes('/ai/conversations/')) {
      const parsed = JSON.parse(String(init.body || '{}'));
      patchRequests.push({ url: u, method, body: parsed, headers: init.headers || {} });
      if (renameShouldFail) {
        return new Response(JSON.stringify({ code: 'B0001', info: '旧版接口不可用' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const id = decodeURIComponent(u.split('/ai/conversations/')[1] || '');
      return new Response(
        JSON.stringify({
          code: '0000',
          data: {
            id,
            title: parsed.title,
            summary: parsed.title,
            createdAt: new Date().toISOString(),
            lastActiveAt: new Date().toISOString(),
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (u.includes('/ai/conversations?')) {
      return new Response(JSON.stringify({ code: '0000', data: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.endsWith('/ai/chat/stream')) {
      capturedBody = JSON.parse(String(init.body || '{}'));
      const body = new ReadableStream({
        start(controller) {
          pushChunk = (txt) => controller.enqueue(encoder.encode(txt));
          closeStream = () => controller.close();
          if (resolveStream) {
            const done = resolveStream;
            resolveStream = null;
            done();
          }
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
    }
    return new Response(JSON.stringify({ code: '0000', data: null }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const vm = Guide.setup();
  vm.composerRef.value = {
    focus() {
      focusCalls += 1;
    },
  };
  for (const fn of mountedCallbacks) fn();
  await new Promise((r) => setTimeout(r, 10));
  const initialFocusCount = focusCalls;
  assert.ok(initialFocusCount >= 1, 'desktop mount should auto-focus composer');
  assert.equal(typeof registeredKeydown, 'function');

  // Seed active conversation + proposal + edited Canvas quantities
  store.conversationId = 'conv-w2-1';
  vm.proposal.value = {
    id: 'prop-w2-1',
    status: 'PENDING',
    items: [
      { skuId: 'sku-keep', title: '无糖乌龙茶', priceCent: 550, quantity: 1, available: 10 },
      { skuId: 'sku-swap', title: '全麦面包', priceCent: 650, quantity: 1, available: 10 },
    ],
  };
  vm.selectedIds.value = ['sku-keep', 'sku-swap'];
  vm.itemQuantities.value = { 'sku-keep': 2, 'sku-swap': 1 };
  vm.openCanvasPane('proposal');

  // Trigger swap while proposal is active: Canvas items MUST NOT blank out while thinking!
  const swapPending = vm.swapProposalItem({ skuId: 'sku-swap', title: '全麦面包' });
  await streamReady;

  assert.equal(vm.thinking.value, true);
  assert.equal(vm.swappingSkuId.value, 'sku-swap');
  assert.equal(vm.proposal.value?.items?.length, 2, 'Canvas proposal must NOT blank out on swap');
  assert.deepEqual(vm.selectedIds.value, ['sku-keep', 'sku-swap']);
  assert.deepEqual(vm.itemQuantities.value, { 'sku-keep': 2, 'sku-swap': 1 });
  assert.equal(capturedBody.question, '保留其余搭配，把「全麦面包」换成同价位其他校内现货');
  assert.deepEqual(capturedBody.uiState, {
    selectedSkuIds: ['sku-keep', 'sku-swap'],
    itemQuantities: { 'sku-keep': 2, 'sku-swap': 1 },
    activeCanvasTab: 'proposal',
  });

  // Finish swap turn -> new proposal replaces old, swappingSkuId clears
  pushChunk(
    'event: completed\ndata: {"schemaVersion":2,"seq":1,"revision":1,"conversationId":"conv-w2-1","data":{"conversationId":"conv-w2-1","answer":"已为你替换。","proposal":{"id":"prop-w2-2","status":"PENDING","items":[{"skuId":"sku-keep","title":"无糖乌龙茶","priceCent":550,"quantity":2,"available":10},{"skuId":"sku-new","title":"苏打饼干","priceCent":600,"quantity":1,"available":8}]}}}\n\n',
  );
  closeStream();
  await swapPending;

  assert.equal(vm.thinking.value, false);
  assert.equal(vm.swappingSkuId.value, '');
  assert.equal(vm.proposal.value?.id, 'prop-w2-2');

  // Wave 3C P0: When a follow-up swap turn completes with 0 proposal items (warning/empty reply),
  // Canvas MUST preserve the prior valid proposal, selectedIds, and itemQuantities instead of blanking!
  vm.selectedIds.value = ['sku-keep', 'sku-new'];
  vm.itemQuantities.value = { 'sku-keep': 3, 'sku-new': 1 };
  const emptySwapReady = new Promise((r) => {
    resolveStream = r;
  });
  const emptySwapPending = vm.swapProposalItem({
    skuId: 'sku-new',
    title: '乳酸菌饮品 100ml×5（晨枝）',
  });
  await emptySwapReady;
  assert.equal(capturedBody.question, '保留其余搭配，把「乳酸菌饮品」换成同价位其他校内现货');
  pushChunk(
    'event: completed\ndata: {"schemaVersion":2,"seq":1,"revision":1,"conversationId":"conv-w2-1","data":{"conversationId":"conv-w2-1","answer":"暂未找到同价位替代款，已为你保留当前方案。","warning":"同价位现货不足","proposal":null}}\n\n',
  );
  closeStream();
  await emptySwapPending;

  assert.equal(vm.thinking.value, false);
  assert.equal(vm.swappingSkuId.value, '');
  assert.equal(
    vm.proposal.value?.id,
    'prop-w2-2',
    'Prior proposal must be preserved on empty swap',
  );
  assert.equal(vm.proposal.value?.items?.length, 2);
  assert.deepEqual(vm.selectedIds.value, ['sku-keep', 'sku-new']);
  assert.deepEqual(vm.itemQuantities.value, { 'sku-keep': 3, 'sku-new': 1 });

  // Sidebar prefs + Wave 3C W3-1 native PATCH rename wiring / pin / hide / undo
  vm.conversations.value = [
    { id: 'conv-w2-1', title: '原始标题', lastActiveAt: new Date().toISOString() },
  ];
  const renamePromise = vm.renameConversation('conv-w2-1', '宿舍乌龙茶方案');
  // Optimistic update MUST apply synchronously (< 16ms) before awaiting PATCH
  assert.equal(vm.activeSessionTitle.value, '宿舍乌龙茶方案');
  assert.equal(vm.conversations.value[0].title, '宿舍乌龙茶方案');
  await renamePromise;
  assert.equal(patchRequests.length, 1);
  assert.equal(patchRequests[0].url, '/api/v1/ai/conversations/conv-w2-1');
  assert.equal(patchRequests[0].method, 'PATCH');
  assert.deepEqual(patchRequests[0].body, { title: '宿舍乌龙茶方案' });
  assert.equal(patchRequests[0].headers['X-CSRF-TOKEN'], 'csrf-w2');

  // Graceful fallback when older server returns 404 on PATCH rename
  renameShouldFail = true;
  await vm.handleRenameConversation('conv-w2-1', '离线重命名兜底');
  assert.equal(vm.activeSessionTitle.value, '离线重命名兜底');
  renameShouldFail = false;

  vm.togglePinConversation('conv-w2-1');
  assert.deepEqual(vm.sidebarPrefs.value.pinnedIds, ['conv-w2-1']);
  vm.hideConversation('conv-w2-1');
  assert.deepEqual(vm.sidebarPrefs.value.hiddenIds, ['conv-w2-1']);
  vm.undoHideConversation('conv-w2-1');
  assert.deepEqual(vm.sidebarPrefs.value.hiddenIds, []);

  // Keyboard shortcuts: Ctrl+K opens palette, Esc closes palette -> canvas detail -> canvas pane -> drawer, '/' focuses composer, Ctrl+Shift+O starts new chat
  let prevented = 0;
  const makeKeyEvent = (key, extra = {}) => ({
    key,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    target: { tagName: 'BODY' },
    preventDefault() {
      prevented += 1;
    },
    ...extra,
  });

  vm.commandPaletteOpen.value = false;
  vm.openDetail({ skuId: 'sku-keep', title: '无糖乌龙茶', priceCent: 550 });
  vm.mobileDrawerOpen.value = true;
  assert.equal(vm.canvasOpen.value, true);
  assert.equal(vm.activeCanvasTab.value, 'detail');

  registeredKeydown(makeKeyEvent('k', { ctrlKey: true }));
  assert.equal(vm.commandPaletteOpen.value, true, 'Ctrl+K opens command palette');
  assert.equal(prevented, 1);

  registeredKeydown(makeKeyEvent('Escape'));
  assert.equal(vm.commandPaletteOpen.value, false, 'Esc #1 closes command palette');
  assert.equal(vm.activeCanvasTab.value, 'detail');

  registeredKeydown(makeKeyEvent('Escape'));
  assert.equal(vm.activeCanvasTab.value, 'proposal', 'Esc #2 backs out of Canvas detail');
  assert.equal(vm.canvasOpen.value, true);

  registeredKeydown(makeKeyEvent('Escape'));
  assert.equal(vm.canvasOpen.value, false, 'Esc #3 closes Canvas pane');
  assert.equal(vm.mobileDrawerOpen.value, true);

  registeredKeydown(makeKeyEvent('Escape'));
  assert.equal(vm.mobileDrawerOpen.value, false, 'Esc #4 closes mobile drawer');

  const beforeSlashFocus = focusCalls;
  registeredKeydown(makeKeyEvent('/'));
  assert.equal(focusCalls, beforeSlashFocus + 1, '/ focuses composer when idle');

  // '/' inside an input does NOT hijack focus
  registeredKeydown(makeKeyEvent('/', { target: { tagName: 'INPUT' } }));
  assert.equal(focusCalls, beforeSlashFocus + 1);

  // Ctrl+Shift+O starts new conversation and focuses composer
  registeredKeydown(makeKeyEvent('O', { ctrlKey: true, shiftKey: true }));
  assert.equal(store.conversationId, '');
  assert.equal(vm.proposal.value, null);
  assert.equal(vm.messages.value.length, 0);

  // Verify Canvas resize width update clamps cleanly
  vm.onCanvasWidthUpdate(999);
  assert.equal(vm.canvasWidthPx.value, 640);
  vm.onCanvasWidthUpdate(220);
  assert.equal(vm.canvasWidthPx.value, 360);
});

test('Wave 2 absolute invariants & structural requirements: zero v-html, zero #ff5000, adaptive sheet, resize handle, mobile de-crowding', () => {
  const srcFiles = walkFiles(FRONTEND_SRC_ROOT);
  const vHtmlViolations = [];
  for (const file of srcFiles) {
    const text = readFileSync(file, 'utf8');
    if (/\bv-html\b/.test(text)) vHtmlViolations.push(file);
  }
  assert.deepEqual(vHtmlViolations, [], 'ZERO v-html allowed anywhere in frontend/src/');

  const guideCss = readFileSync(join(FRONTEND_SRC_ROOT, 'styles', 'guide.css'), 'utf8');
  assert.equal(guideCss.toLowerCase().includes('#ff5000'), false, 'ZERO #ff5000 in guide.css');
  assert.equal(guideCss.includes('height: 78dvh;'), false, 'Mobile sheet must not hardcode 78dvh');
  assert.ok(guideCss.includes('min-height: 46dvh;'));
  assert.ok(guideCss.includes('max-height: 80dvh;'));
  assert.ok(guideCss.includes('flex: 1 1 160px;'));
  assert.ok(guideCss.includes('min-width: 140px;'));
  assert.ok(guideCss.includes('min-width: 126px;'));
  assert.ok(guideCss.includes('word-break: keep-all;'));
  assert.ok(guideCss.includes('overflow-wrap: anywhere;'));
  assert.ok(guideCss.includes('transition: width 220ms ease;'));
  assert.ok(guideCss.includes('.canvas-compare-scroll-frame.has-scroll-right::after'));
  assert.ok(guideCss.includes('.rec-card-media-wrap:has(.ai-product-media.is-placeholder)'));
  assert.ok(guideCss.includes('min-height: 98px;'));
  assert.ok(guideCss.includes('height: 98px;'));
  assert.ok(guideCss.includes('radial-gradient('));
  assert.ok(guideCss.includes('padding: 36px 52px 10px 12px;'));

  const canvasPaneSrc = readFileSync(
    join(FRONTEND_SRC_ROOT, 'components', 'GuideCanvasPane.vue'),
    'utf8',
  );
  assert.ok(canvasPaneSrc.includes('<Transition name="canvas-slide">'));
  assert.ok(canvasPaneSrc.includes('class="canvas-resize-handle"'));
  assert.ok(canvasPaneSrc.includes('role="separator"'));
  assert.ok(canvasPaneSrc.includes('aria-label="调整画布宽度"'));
  assert.ok(canvasPaneSrc.includes('正在寻找同价位替代款…'));
  assert.ok(canvasPaneSrc.includes('仅看差异项'));
  assert.ok(canvasPaneSrc.includes('选这款'));
  assert.ok(canvasPaneSrc.includes('当前已选合计'));

  const clarifyCardSrc = readFileSync(
    join(FRONTEND_SRC_ROOT, 'components', 'GenUiClarifyCard.vue'),
    'utf8',
  );
  assert.equal(
    clarifyCardSrc.includes("budget: '预算30元以内'"),
    false,
    'GenUiClarifyCard must not hardcode pre-selected initial preferences',
  );
  assert.ok(clarifyCardSrc.includes('直接按此推荐'));

  const historySrc = readFileSync(
    join(FRONTEND_SRC_ROOT, 'components', 'GuideHistory.vue'),
    'utf8',
  );
  assert.equal(
    historySrc.includes('v-if="open" class="ai-history-search"'),
    false,
    'Sidebar search must always render when sidebar is expanded',
  );
  assert.ok(historySrc.includes('重命名'));
  assert.ok(historySrc.includes('导出 Markdown'));
  assert.ok(historySrc.includes('隐藏对话'));

  const guideSrc = readFileSync(join(FRONTEND_SRC_ROOT, 'pages', 'Guide.vue'), 'utf8');
  assert.equal(
    guideSrc.includes('v-if="!isMobileViewport" class="guide-sidebar-account"'),
    false,
    'Mobile sidebar drawer must render sidebar footer account controls',
  );
  assert.equal(
    guideSrc.includes('guide-topbar-icon-btn'),
    false,
    'Mobile topbar must remove crowded home button',
  );
  assert.equal(
    guideSrc.includes('guide-topbar-account'),
    false,
    'Mobile topbar must remove crowded logout button',
  );
  assert.ok(guideSrc.includes('<GuideCommandPalette'));
});

test('FIN-P0-1 / FIN-P1-1 / FIN-P2-1: title always precedes summary after localStorage.clear(), and GenUiRichSegments cleans cite tooltip', async () => {
  // 1. resolveConversationDisplayTitle + groupConversationsWithPrefs: title precedes summary
  const storage = createMemoryStorage();
  storage.removeItem('campus_guide_sidebar_prefs:u-fin');
  const prefsAfterClear = readSidebarThreadPrefs('u-fin', storage);
  assert.deepEqual(prefsAfterClear, { titles: {}, pinnedIds: [], hiddenIds: [] });

  const now = new Date(2026, 11, 14, 15, 0, 0).getTime();
  const todayIso = new Date(2026, 11, 14, 11, 0, 0).toISOString();
  const groups = groupConversationsWithPrefs(
    [
      {
        id: 'conv-auto',
        title: '无糖饮品自提方案',
        summary: '再帮我换成20元以内的',
        lastActiveAt: todayIso,
      },
      {
        id: 'conv-renamed',
        title: 'MySQL持久化重命名标题',
        summary: '后续追问预算15元',
        lastActiveAt: todayIso,
      },
      {
        id: 'conv-legacy',
        title: '',
        summary: '仅首轮摘要兜底',
        lastActiveAt: todayIso,
      },
    ],
    prefsAfterClear,
    now,
  );
  assert.equal(groups.length, 1);
  assert.deepEqual(
    groups[0].items.map((item) => resolveConversationDisplayTitle(item, prefsAfterClear.titles)),
    ['无糖饮品自提方案', 'MySQL持久化重命名标题', '仅首轮摘要兜底'],
  );
  // Explicit local rename overrides even server title, while empty customTitle falls back to title before summary
  assert.equal(
    resolveConversationDisplayTitle(
      { id: 'conv-auto', title: '服务端标题', summary: '追问摘要' },
      { 'conv-auto': '本地自定义标题' },
    ),
    '本地自定义标题',
  );
  assert.equal(
    resolveConversationDisplayTitle(
      { id: 'conv-auto', title: '服务端标题', summary: '追问摘要' },
      {},
    ),
    '服务端标题',
  );

  // 2. Verify all 5 display sites in source never put summary ahead of title
  const historySrc = readFileSync(
    join(FRONTEND_SRC_ROOT, 'components', 'GuideHistory.vue'),
    'utf8',
  );
  const paletteSrc = readFileSync(
    join(FRONTEND_SRC_ROOT, 'components', 'GuideCommandPalette.vue'),
    'utf8',
  );
  const guideSrc = readFileSync(join(FRONTEND_SRC_ROOT, 'pages', 'Guide.vue'), 'utf8');
  for (const [label, src] of [
    ['GuideHistory.vue', historySrc],
    ['GuideCommandPalette.vue', paletteSrc],
    ['Guide.vue', guideSrc],
  ]) {
    assert.equal(
      /\bsummary\s*\|\|\s*[a-zA-Z0-9_?.]*title\b/.test(src),
      false,
      `${label} must not prioritize summary ahead of title`,
    );
  }

  // 3. FIN-P2-1: GenUiRichSegments.vue applies formatDisplayCitationTitle on .ai-inline-cite-chip :title
  assert.equal(formatDisplayCitationTitle('青柠自提售后规则8871be'), '青柠自提售后规则');
  const richSegmentsSrc = readFileSync(
    join(FRONTEND_SRC_ROOT, 'components', 'genui', 'GenUiRichSegments.vue'),
    'utf8',
  );
  assert.ok(richSegmentsSrc.includes('formatDisplayCitationTitle'));
  assert.ok(richSegmentsSrc.includes(':title="formatDisplayCitationTitle(seg.text)"'));
});

test('FIN-P2-2: Guide.vue waits for /turn/status IDLE after cancelTurn before posting immediate follow-up stream', async (t) => {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevLocation = globalThis.location;
  const prevLocalStorage = globalThis.localStorage;
  const prevVue = globalThis.Vue;
  const prevFetch = globalThis.fetch;

  globalThis.localStorage = createMemoryStorage();
  globalThis.window = {
    __CAMPUS_TEST_DEMO__: false,
    innerWidth: 1440,
    addEventListener() {},
    removeEventListener() {},
    scrollTo() {},
  };
  globalThis.document = {
    activeElement: null,
    body: { tagName: 'BODY' },
    documentElement: { dataset: {}, setAttribute() {}, removeAttribute() {} },
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.location = { protocol: 'http:', search: '', hash: '' };
  globalThis.Vue = {
    reactive: (v) => v,
    readonly: (v) => v,
    ref: (v) => ({ value: v }),
    computed: (fn) => ({
      get value() {
        return fn();
      },
    }),
    nextTick: (fn) => Promise.resolve().then(() => (typeof fn === 'function' ? fn() : undefined)),
    watch: () => {},
    onMounted: () => {},
    onUnmounted: () => {},
    onBeforeUnmount: () => {},
  };

  const { resetCsrf } = await import('../src/services/api.js');
  const { replaceSession, store } = await import('../src/services/store.js');
  const { default: Guide } = await import('../src/pages/Guide.vue');

  t.after(() => {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.location = prevLocation;
    globalThis.localStorage = prevLocalStorage;
    globalThis.Vue = prevVue;
    globalThis.fetch = prevFetch;
    resetCsrf();
  });

  resetCsrf();
  replaceSession({ userId: 'u-fin-race', username: 'finRaceUser' });

  const encoder = new TextEncoder();
  let streamCallCount = 0;
  let resolveFirstStreamOpen = null;
  const firstStreamOpened = new Promise((r) => {
    resolveFirstStreamOpen = r;
  });
  let pushFirstChunk = null;
  const eventLog = [];
  const statusSequence = ['CANCEL_REQUESTED', 'CANCEL_REQUESTED', 'IDLE'];

  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/auth/csrf')) {
      return new Response(
        JSON.stringify({ code: '0000', data: { headerName: 'X-CSRF-TOKEN', token: 'csrf-race' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (u.endsWith('/auth/me')) {
      return new Response(JSON.stringify({ code: '0000', data: store.user }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.endsWith('/turn/cancel')) {
      eventLog.push('cancel');
      return new Response(
        JSON.stringify({
          code: '0000',
          data: {
            conversationId: 'conv-race',
            status: 'CANCEL_REQUESTED',
            cancelRequestedAt: null,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (u.endsWith('/turn/status')) {
      const nextStatus = statusSequence.shift() || 'IDLE';
      eventLog.push(`status:${nextStatus}`);
      return new Response(
        JSON.stringify({
          code: '0000',
          data: { conversationId: 'conv-race', status: nextStatus, cancelRequestedAt: null },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (u.endsWith('/ai/chat/stream')) {
      streamCallCount += 1;
      const idx = streamCallCount;
      eventLog.push(`stream:${idx}`);
      if (idx === 1) {
        const body = new ReadableStream({
          start(controller) {
            pushFirstChunk = (txt) => controller.enqueue(encoder.encode(txt));
            init.signal?.addEventListener('abort', () => {
              controller.error(new DOMException('aborted', 'AbortError'));
            });
            resolveFirstStreamOpen();
          },
        });
        return new Response(body, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
        });
      }
      const sse =
        'event: started\ndata: {"schemaVersion":2,"seq":1,"revision":1,"conversationId":"conv-race"}\n\n' +
        'event: completed\ndata: {"schemaVersion":2,"seq":2,"revision":1,"conversationId":"conv-race","data":{"conversationId":"conv-race","answer":"已无缝接续推荐。"}}\n\n';
      return new Response(sse, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
    }
    return new Response(JSON.stringify({ code: '0000', data: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const vm = Guide.setup();
  const firstAsk = vm.ask('推荐夜宵');
  await firstStreamOpened;
  pushFirstChunk(
    'event: started\ndata: {"schemaVersion":2,"seq":1,"revision":1,"conversationId":"conv-race"}\n\n',
  );
  await new Promise((r) => setTimeout(r, 15));

  await vm.cancelTurn();
  await firstAsk;
  assert.equal(vm.thinking.value, false);
  assert.equal(store.conversationId, 'conv-race');

  // Verify activeSessionTitle / visibleConversationsForPalette prefer title over summary after localStorage clear
  vm.conversations.value = [
    {
      id: 'conv-race',
      title: '夜宵低糖方案',
      summary: '推荐夜宵',
      lastActiveAt: new Date().toISOString(),
    },
  ];
  assert.equal(vm.activeSessionTitle.value, '夜宵低糖方案');
  assert.equal(vm.visibleConversationsForPalette.value[0].displayTitle, '夜宵低糖方案');

  // Immediate follow-up ask on the SAME conversationId must poll /turn/status until IDLE before firing stream:2
  await vm.ask('换20元以内的');
  assert.deepEqual(eventLog, [
    'stream:1',
    'cancel',
    'status:CANCEL_REQUESTED',
    'status:CANCEL_REQUESTED',
    'status:IDLE',
    'stream:2',
  ]);
});
