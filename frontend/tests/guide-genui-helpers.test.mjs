import test from 'node:test';
import assert from 'node:assert/strict';
import { registerSfcTestHooks } from './sfc-loader.mjs';

registerSfcTestHooks();

const {
  applyStructuredConstraints,
  buildClarifiedPrompt,
  buildConfirmProposalPayload,
  buildConstraintActionQuery,
  buildFollowUpChips,
  buildUiStatePayload,
  clampItemQuantity,
  computeBudgetProgress,
  detectPreferredProposalView,
  extractActiveProposalBlockItemMetaBySku,
  extractBudgetCentFromText,
  extractProposalBlockItemMetaBySku,
  formatExpiryHint,
  formatGuideTurnError,
  formatOrderStatusMeta,
  formatUnavailableReason,
  groupConversationsByDate,
  isGenericProposalReason,
  isOrderInquiryAnswer,
  isProposalExpired,
  mergeProposalItemsMeta,
  normalizeCanonicalStageKey,
  parseRichBlocks,
  parseRichInlineSegments,
  persistConfirmedProposalSnapshot,
  readConfirmedProposalSnapshots,
  reconcileProposalStatusInMessages,
  resolveEditorialCategoryTheme,
  resolveVerificationSteps,
  shouldShowClarifySelector,
  summarizeProposalStores,
  upsertCanonicalStageStep,
} = await import('../src/services/guide-helpers.ts');
const { computeStepChars, createStreamPacer } = await import('../src/services/stream-pacer.ts');

test('parseRichInlineSegments splits bold and price tokens without HTML', () => {
  const segs = parseRichInlineSegments('推荐 **生椰拿铁** 校内自提价 ¥13.90，性价比极高');
  assert.deepEqual(segs, [
    { kind: 'text', text: '推荐 ' },
    { kind: 'bold', text: '生椰拿铁' },
    { kind: 'text', text: ' 校内自提价 ' },
    { kind: 'price', text: '¥13.90' },
    { kind: 'text', text: '，性价比极高' },
  ]);
});

test('parseRichBlocks classifies bullets, knowledge citations, and strips boilerplate', () => {
  const blocks = parseRichBlocks(
    [
      '为你搭配如下：',
      '- **三得利乌龙茶** ¥5.50，解渴无糖',
      '《北苑门店自提规则》22:30 停止接单',
      '确认后只加入购物车，不直接扣款。',
    ].join('\n'),
  );
  assert.equal(blocks.length, 3);
  assert.equal(blocks[0].kind, 'paragraph');
  assert.equal(blocks[1].kind, 'bullet');
  assert.equal(blocks[1].marker, '•');
  assert.equal(blocks[2].kind, 'knowledge');
});

test('extractBudgetCentFromText and computeBudgetProgress compute exact remaining and over-budget states', () => {
  assert.equal(extractBudgetCentFromText('预算30元以内，帮我搭夜宵'), 3000);
  assert.equal(extractBudgetCentFromText('25.5元内买饮料和零食'), 2550);
  assert.equal(extractBudgetCentFromText('推荐一下牛奶'), null);

  const ok = computeBudgetProgress(2200, 3000);
  assert.equal(ok.active, true);
  assert.equal(ok.overBudget, false);
  assert.equal(ok.remainingCent, 800);
  assert.equal(ok.ratio, 73);

  const over = computeBudgetProgress(3400, 3000);
  assert.equal(over.active, true);
  assert.equal(over.overBudget, true);
  assert.equal(over.remainingCent, -400);
  assert.equal(over.ratio, 100);
});

test('summarizeProposalStores identifies single-store vs multi-store pickup combinations', () => {
  const resolver = (id) => ({ m1: '北苑便利站', m2: '图书馆咖啡吧' })[id] || '校内自提点';
  const multi = summarizeProposalStores(
    [
      { merchantId: 'm1', merchantName: '' },
      { merchantId: 'm2', merchantName: '图书馆咖啡吧' },
    ],
    resolver,
  );
  assert.equal(multi.storeCount, 2);
  assert.equal(multi.multiStore, true);
  assert.deepEqual(multi.storeNames.sort(), ['北苑便利站', '图书馆咖啡吧']);

  const single = summarizeProposalStores([{ merchantId: 'm1' }, { merchantId: 'm1' }], resolver);
  assert.equal(single.storeCount, 1);
  assert.equal(single.multiStore, false);
});

test('formatExpiryHint, formatUnavailableReason, and resolveVerificationSteps handle live states', () => {
  const now = Date.UTC(2026, 11, 9, 10, 0, 0);
  const future = new Date(now + 15 * 60 * 1000).toISOString();
  const past = new Date(now - 60 * 1000).toISOString();
  assert.equal(formatExpiryHint(future, now), '实时报价有效 · 约 15 分钟内可加购');
  assert.equal(formatExpiryHint(past, now), '报价已过期，建议重新咨询');
  assert.equal(formatUnavailableReason('MERCHANT_INACTIVE'), '门店暂歇');

  const recallSteps = resolveVerificationSteps('recall', true, false);
  assert.deepEqual(
    recallSteps.map((s) => s.state),
    ['active', 'pending', 'pending'],
  );
  const verifySteps = resolveVerificationSteps('verifying', true, false);
  assert.deepEqual(
    verifySteps.map((s) => s.state),
    ['done', 'active', 'pending'],
  );
  const genSteps = resolveVerificationSteps('generating', true, true);
  assert.deepEqual(
    genSteps.map((s) => s.state),
    ['done', 'done', 'active'],
  );
});

test('applyStructuredConstraints, isOrderInquiryAnswer, and buildFollowUpChips work cleanly', () => {
  assert.equal(
    applyStructuredConstraints('帮我买点熬夜零食', { budgetCent: 3000, sameStoreOnly: true }),
    '帮我买点熬夜零食（预算30元以内，优先同一家校内自提点现货）',
  );
  assert.equal(
    applyStructuredConstraints('预算20元以内买无糖茶', { budgetCent: 3000, sameStoreOnly: false }),
    '预算20元以内买无糖茶',
  );
  assert.equal(isOrderInquiryAnswer('帮我看看我的订单备好货了吗？', '暂无待自提订单'), true);
  assert.equal(isOrderInquiryAnswer('推荐零食', '为你推荐坚果和乌龙茶'), false);

  const proposalChips = buildFollowUpChips({
    hasProposal: true,
    multiStore: true,
    budgetCent: 3000,
    isOrderInquiry: false,
  });
  assert.equal(proposalChips.length, 3);
  assert.ok(proposalChips.some((c) => c.label.includes('25 元')));
  assert.ok(proposalChips.some((c) => c.label === '换成同店自提'));
});

test('GenUI intent planners select PK comparison view, clarify widget, and order status badges', () => {
  assert.equal(detectPreferredProposalView('对比一下这几款哪款更划算？', ''), 'compare');
  assert.equal(detectPreferredProposalView('预算30元以内买泡面和饮料', ''), 'cards');

  assert.equal(
    shouldShowClarifySelector({
      question: '随便推荐点什么',
      answer: '抱歉，当前没有可用商品，请补充品类或预算。',
      hasProposal: false,
      isOrderInquiry: false,
    }),
    true,
  );
  assert.equal(
    shouldShowClarifySelector({
      question: '帮我看看我的订单',
      answer: '当前暂无订单',
      hasProposal: false,
      isOrderInquiry: true,
    }),
    false,
  );

  assert.equal(
    buildClarifiedPrompt({
      budget: '预算20元以内',
      scene: '咖啡或无糖茶饮',
      taste: '优先无糖或低糖',
    }),
    '预算20元以内，帮我推荐咖啡或无糖茶饮，优先无糖或低糖',
  );

  assert.equal(formatOrderStatusMeta('READY_FOR_PICKUP').tone, 'ready');
  assert.equal(formatOrderStatusMeta('PAID').tone, 'progress');
});

test('createStreamPacer smoothly paces frames when rAF exists and flushes synchronously in Node', () => {
  assert.equal(computeStepChars(8, false), 2);
  assert.ok(computeStepChars(120, true, 24) >= 5);

  const updates = [];
  let completed = '';
  const pacer = createStreamPacer({
    onUpdate: (txt) => updates.push(txt),
    onComplete: (txt) => {
      completed = txt;
    },
  });
  pacer.pushTarget('你好，这是流式输出');
  assert.equal(pacer.getDisplayed(), '你好，这是流式输出');
  pacer.finish('你好，这是流式输出完成');
  assert.equal(completed, '你好，这是流式输出完成');
  assert.ok(updates.length >= 2);
});

test('buildConstraintActionQuery builds instant contextual or fresh shopping queries for constraint chips', () => {
  assert.equal(
    buildConstraintActionQuery({
      trigger: 'sameStore',
      sameStoreOnly: true,
      hasContext: true,
    }),
    '结合上一轮需求，请换成同一家校内自提点的现货重新推荐，方便一次取完',
  );
  assert.equal(
    buildConstraintActionQuery({
      trigger: 'budget',
      budgetCent: 2000,
      sameStoreOnly: true,
      hasContext: true,
    }),
    '结合上一轮需求，把预算控制在20元以内，并优先同一家校内自提点的现货重新推荐',
  );
  assert.equal(
    buildConstraintActionQuery({
      trigger: 'budget',
      budgetCent: 3000,
      sameStoreOnly: false,
      hasContext: false,
    }),
    '预算30元以内，帮我推荐高性价比的校内现货饮品或零食',
  );
  assert.equal(
    buildConstraintActionQuery({
      trigger: 'budget',
      budgetCent: 3000,
      sameStoreOnly: true,
      hasContext: false,
    }),
    '预算30元以内，帮我推荐泡面和无糖乌龙茶，要同店自提',
  );
});

test('buildFollowUpChips generates context-aware PK queries and safe cheaper-budget phrasing', () => {
  const withTitles = buildFollowUpChips({
    hasProposal: true,
    multiStore: false,
    budgetCent: 2000,
    isOrderInquiry: false,
    lastQuestion: '推荐宿舍纯牛奶和抽纸',
    itemTitles: ['低温鲜牛乳', '原生木浆抽纸'],
  });
  const pkWithTitles = withTitles.find((c) => c.label === 'PK 对比参数与价格');
  assert.ok(pkWithTitles);
  assert.equal(pkWithTitles.query.includes('低温鲜牛乳'), true);
  assert.equal(pkWithTitles.query.includes('原生木浆抽纸'), true);
  assert.equal(pkWithTitles.query.includes('泡面'), false);

  const cheaperKnown = withTitles.find((c) => c.label.includes('15 元'));
  assert.ok(cheaperKnown);
  assert.equal(cheaperKnown.query.includes('15元以内'), true);

  const noBudget = buildFollowUpChips({
    hasProposal: true,
    multiStore: false,
    budgetCent: null,
    isOrderInquiry: false,
    lastQuestion: '推荐几款提神咖啡',
  });
  const cheaperFallback = noBudget[0];
  assert.equal(cheaperFallback.query.includes('5 元左右'), false);
  assert.equal(cheaperFallback.query, '换一套更省钱的校内现货替代搭配，预算不变');
  const pkFromQuestion = noBudget.find((c) => c.label === 'PK 对比参数与价格');
  assert.ok(pkFromQuestion?.query.includes('推荐几款提神咖啡'));
});

test('formatGuideTurnError maps rate limits and conflict codes to warm student-friendly copy', () => {
  assert.equal(
    formatGuideTurnError({ status: 429, code: 'A0007', message: 'Too many requests' }),
    '当前咨询的同学较多，请稍等几秒后再试',
  );
  assert.equal(
    formatGuideTurnError({ code: 'G0002', message: 'CONCURRENT_TURN' }),
    '上一条问题仍在生成中，请稍候片刻或点击“停止”后再提问',
  );
  assert.equal(
    formatGuideTurnError({ code: 'G0003', message: 'ALREADY_CONFIRMED' }),
    '这份推荐已经确认加购过啦，可以直接去自提袋或购物车结算，或发起新提问',
  );
  assert.equal(formatGuideTurnError({ status: 401 }), '请先登录账号再使用 AI 导购');
  assert.equal(formatGuideTurnError({ status: 500, message: '导购流暂不可用' }), '导购流暂不可用');
  assert.equal(
    formatGuideTurnError({
      code: 'AI_STREAM_BUSY',
      serverMessage: '当前实时导购人数较多，请稍候几秒再试',
      message: '智能服务暂不可用，请稍后重试',
    }),
    '当前实时导购人数较多，请稍候几秒再试',
  );
  assert.equal(
    formatGuideTurnError({
      code: 'K0002',
      serverMessage: '门店规则资料正在刷新索引，请稍后再试',
      message: '智能服务暂不可用，请稍后重试',
    }),
    '门店规则资料正在刷新索引，请稍后再试',
  );
  // 原始英文/技术异常正文不得透传给学生，统一收敛为友好默认中文提示
  assert.equal(
    formatGuideTurnError({ status: 500, message: 'TypeError: Failed to fetch' }),
    '智能导购暂时开小差了，请稍后重试',
  );
  assert.equal(
    formatGuideTurnError({ message: 'SQL syntax error near SELECT * FROM sku' }),
    '智能导购暂时开小差了，请稍后重试',
  );
  assert.equal(
    formatGuideTurnError({
      message: 'NullPointerException at GuideService.ask(GuideService.java:42)',
    }),
    '智能导购暂时开小差了，请稍后重试',
  );
  assert.equal(
    formatGuideTurnError({ message: '服务异常 NullPointerException' }),
    '智能导购暂时开小差了，请稍后重试',
  );
  assert.equal(
    formatGuideTurnError({ status: 429, code: 'AI0006', retryAfter: 3 }),
    '当前导购请求较多，请约 3 秒后再试',
  );
  assert.equal(
    formatGuideTurnError({
      status: 503,
      code: '0003',
      message: 'Service Unavailable',
      traceId: '4bf92f3577b34da6',
    }),
    '智能服务暂不可用，普通购物不受影响，请稍后重试（参考编号：4bf92f35）',
  );
  assert.equal(
    formatGuideTurnError({ status: 409, code: 'C0002' }),
    '商品价格或版本已变化，请重新查看推荐后再试',
  );
  assert.equal(
    formatGuideTurnError({ status: 422, code: 'AI0004', message: 'Unsupported image' }),
    '请求条件不满足，请调整输入或商品选择后再试',
  );
});

test('isProposalExpired and reconcileProposalStatusInMessages scope updates strictly by proposalId', () => {
  const now = Date.UTC(2026, 11, 13, 12, 0, 0);
  assert.equal(
    isProposalExpired({ status: 'EXPIRED', expiresAt: '2026-12-13T13:00:00Z' }, now),
    true,
  );
  assert.equal(
    isProposalExpired({ status: 'PENDING', expiresAt: '2026-12-13T11:59:59Z' }, now),
    true,
  );
  assert.equal(isProposalExpired({ expiresAt: '2026-12-13T11:59:59Z' }, now), true);
  assert.equal(
    isProposalExpired({ status: 'PENDING', expiresAt: '2026-12-13T12:15:00Z' }, now),
    false,
  );
  // CONFIRMED / REJECTED 终态提案即使已过 expiresAt 也绝不误判为 EXPIRED
  assert.equal(
    isProposalExpired({ status: 'CONFIRMED', expiresAt: '2026-12-13T11:00:00Z' }, now),
    false,
  );
  assert.equal(
    isProposalExpired({ status: 'rejected', expiresAt: '2026-12-13T11:00:00Z' }, now),
    false,
  );

  const messages = [
    {
      id: 'm-1',
      role: 'assistant',
      blocks: [
        {
          id: 'blk-prop-1',
          kind: 'ui',
          component: 'proposal_cards',
          props: { proposalId: 'prop-turn-1', proposalStatus: 'CONFIRMED', items: [] },
        },
      ],
      proposalSnapshot: { proposalId: 'prop-turn-1', status: 'CONFIRMED' },
    },
    {
      id: 'm-2',
      role: 'assistant',
      blocks: [
        {
          id: 'blk-prop-2',
          kind: 'ui',
          component: 'proposal_cards',
          props: { proposalId: 'prop-turn-2', proposalStatus: 'PENDING', items: [] },
        },
      ],
      proposalSnapshot: { proposalId: 'prop-turn-2', status: 'PENDING' },
    },
  ];

  // 仅更新 prop-turn-2，绝不误改 prop-turn-1 的状态
  assert.equal(reconcileProposalStatusInMessages(messages, 'prop-turn-2', 'EXPIRED'), true);
  assert.equal(messages[0].blocks[0].props.proposalStatus, 'CONFIRMED');
  assert.equal(messages[0].proposalSnapshot.status, 'CONFIRMED');
  assert.equal(messages[1].blocks[0].props.proposalStatus, 'EXPIRED');
  assert.equal(messages[1].proposalSnapshot.status, 'EXPIRED');

  // 传入不存在的 proposalId 时返回 false 且零副作用
  assert.equal(reconcileProposalStatusInMessages(messages, 'prop-other', 'REJECTED'), false);
  assert.equal(messages[0].blocks[0].props.proposalStatus, 'CONFIRMED');
  assert.equal(messages[1].blocks[0].props.proposalStatus, 'EXPIRED');
});

test('parseRichBlocks strips leaked ::: directive fences defensively', () => {
  const blocks = parseRichBlocks(
    '为你推荐如下：\n:::proposal_cards\n{"items":[]}\n:::\n欢迎勾选加购。',
  );
  assert.deepEqual(
    blocks.map((b) => b.raw),
    ['为你推荐如下：', '欢迎勾选加购。'],
  );
});

test('parseRichInlineSegments parses [[sku:ID|Label]] and [[cite:ID|Label]] safely with zero HTML injection and plain fallback', () => {
  const segs = parseRichInlineSegments(
    '推荐 [[sku:sku-tea-1|三得利无糖乌龙茶]] ¥5.50，规则见 [[cite:doc-hours|北苑自提说明]]。',
  );
  assert.deepEqual(segs, [
    { kind: 'text', text: '推荐 ' },
    { kind: 'sku', text: '三得利无糖乌龙茶', entityId: 'sku-tea-1' },
    { kind: 'text', text: ' ' },
    { kind: 'price', text: '¥5.50' },
    { kind: 'text', text: '，规则见 ' },
    { kind: 'cite', text: '北苑自提说明', entityId: 'doc-hours' },
    { kind: 'text', text: '。' },
  ]);

  // 含尖括号的非法 entityId、空 ID 或未知标签绝不生成实体胶囊，保持纯文本渲染安全降级
  const unsafe = parseRichInlineSegments(
    '测试 [[sku:<script>alert(1)</script>|恶意标签]] 与 [[sku:|空ID]] 与 [[unknown:1|未知]]',
  );
  assert.equal(
    unsafe.some((s) => s.kind === 'sku' || s.kind === 'cite'),
    false,
  );
  assert.equal(
    unsafe.map((s) => s.text).join(''),
    '测试 [[sku:<script>alert(1)</script>|恶意标签]] 与 [[sku:|空ID]] 与 [[unknown:1|未知]]',
  );
});

test('buildUiStatePayload, clampItemQuantity, and buildConfirmProposalPayload sanitize Canvas edits strictly', () => {
  assert.equal(clampItemQuantity(0, 5), 1);
  assert.equal(clampItemQuantity(-3, 5), 1);
  assert.equal(clampItemQuantity(8, 5), 5);
  assert.equal(clampItemQuantity(150, null), 99);

  const uiState = buildUiStatePayload({
    selectedSkuIds: ['sku-1', 'sku-1', ' sku-2 ', ''],
    itemQuantities: { 'sku-1': 2, 'sku-2': 120, 'sku-unchecked': 4, 'sku-bad': 0, '': 3 },
    activeCanvasTab: 'proposal',
  });
  assert.deepEqual(uiState, {
    selectedSkuIds: ['sku-1', 'sku-2'],
    itemQuantities: { 'sku-1': 2, 'sku-2': 99 },
    activeCanvasTab: 'proposal',
  });

  // 未勾选任何商品时，itemQuantities 必须全部清空，绝不残留未勾选 SKU 键
  const emptySelectionUiState = buildUiStatePayload({
    selectedSkuIds: [],
    itemQuantities: { 'sku-1': 2, 'sku-2': 1 },
    activeCanvasTab: 'proposal',
  });
  assert.deepEqual(emptySelectionUiState, {
    selectedSkuIds: [],
    itemQuantities: {},
    activeCanvasTab: 'proposal',
  });

  const invalidTab = buildUiStatePayload({
    selectedSkuIds: ['sku-1'],
    itemQuantities: {},
    activeCanvasTab: 'hacked-tab',
  });
  assert.equal(invalidTab.activeCanvasTab, null);

  const confirmWithQty = buildConfirmProposalPayload(['sku-1', 'sku-2'], {
    'sku-1': 3,
    'sku-3': 5,
  });
  assert.deepEqual(confirmWithQty, {
    selectedSkuIds: ['sku-1', 'sku-2'],
    itemQuantities: { 'sku-1': 3 },
  });

  const confirmPlain = buildConfirmProposalPayload(['sku-1'], {});
  assert.deepEqual(confirmPlain, { selectedSkuIds: ['sku-1'] });
});

test('groupConversationsByDate and resolveEditorialCategoryTheme classify sidebar groups and product tiles deterministically', () => {
  const now = new Date(2026, 11, 13, 18, 0, 0).getTime();
  const todayIso = new Date(2026, 11, 13, 10, 0, 0).toISOString();
  const weekIso = new Date(2026, 11, 10, 12, 0, 0).toISOString();
  const oldIso = new Date(2026, 10, 1, 9, 0, 0).toISOString();

  const grouped = groupConversationsByDate(
    [
      { id: 'c1', lastActiveAt: todayIso },
      { id: 'c2', lastActiveAt: weekIso },
      { id: 'c3', lastActiveAt: oldIso },
      { id: 'c4' },
    ],
    now,
  );
  assert.deepEqual(
    grouped.map((g) => [g.label, g.items.map((i) => i.id)]),
    [
      ['今天', ['c1']],
      ['近7天', ['c2']],
      ['更早', ['c3', 'c4']],
    ],
  );

  assert.equal(resolveEditorialCategoryTheme('fruit', '鲜切草莓杯').tone, 'fruit');
  assert.equal(resolveEditorialCategoryTheme('', '书写顺滑中性笔').tone, 'stationery');
  assert.equal(resolveEditorialCategoryTheme('digital', '快充数据线').tone, 'digital');
  assert.equal(resolveEditorialCategoryTheme('', '原生木浆抽纸').tone, 'daily');
  const foodTile = resolveEditorialCategoryTheme('', '三得利无糖乌龙茶');
  assert.equal(foodTile.tone, 'food');
  assert.equal(foodTile.monogram, '三得');
});

test('reconcileProposalStatusInMessages and confirmed snapshot storage filter to exact confirmed SKUs, quantities, and totals across reload', () => {
  const originalItems = [
    { skuId: 'sku-oolong', title: '无糖乌龙茶', priceCent: 199, quantity: 1, available: 10 },
    { skuId: 'sku-soda', title: '无糖苏打水', priceCent: 199, quantity: 1, available: 10 },
    { skuId: 'sku-biscuit', title: '苏打饼干', priceCent: 250, quantity: 1, available: 10 },
  ];
  const makeFreshMessages = () => [
    {
      id: 'm-old',
      role: 'assistant',
      blocks: [
        {
          id: 'blk-old',
          kind: 'ui',
          component: 'proposal_cards',
          props: {
            proposalId: 'prop-old',
            proposalStatus: 'EXPIRED',
            items: [{ skuId: 'sku-other', title: '其他商品', priceCent: 500, quantity: 1 }],
          },
        },
      ],
    },
    {
      id: 'm-curr',
      role: 'assistant',
      blocks: [
        {
          id: 'blk-curr',
          kind: 'ui',
          component: 'proposal_cards',
          props: {
            proposalId: 'prop-confirm-1',
            proposalStatus: 'PENDING',
            items: originalItems.map((i) => ({ ...i })),
          },
        },
      ],
      proposalSnapshot: {
        proposalId: 'prop-confirm-1',
        status: 'PENDING',
        items: originalItems.map((i) => ({ ...i })),
      },
    },
  ];

  // 模拟取消勾选“苏打饼干”，并将“无糖乌龙茶”调为 ×2、“无糖苏打水”为 ×1
  const storeMap = new Map();
  const mockStorage = {
    getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null),
    setItem: (k, v) => storeMap.set(k, String(v)),
  };
  persistConfirmedProposalSnapshot(
    'student-1',
    'prop-confirm-1',
    {
      selectedSkuIds: ['sku-oolong', 'sku-soda'],
      itemQuantities: { 'sku-oolong': 2, 'sku-soda': 1, 'sku-biscuit': 4 },
      totalCent: 597,
    },
    mockStorage,
  );

  // 持久化存储必须过滤未勾选 SKU 键，且按用户隔离
  const restoredMap = readConfirmedProposalSnapshots('student-1', mockStorage);
  assert.deepEqual(restoredMap['prop-confirm-1'], {
    selectedSkuIds: ['sku-oolong', 'sku-soda'],
    itemQuantities: { 'sku-oolong': 2, 'sku-soda': 1 },
    totalCent: 597,
  });
  assert.deepEqual(readConfirmedProposalSnapshots('student-other', mockStorage), {});

  // 模拟确认成功与 page.reload() 后的消息对齐：仅保留 2 款 3 件，合计 ¥5.97，绝不含未勾选商品
  const reloadedMessages = makeFreshMessages();
  const ok = reconcileProposalStatusInMessages(
    reloadedMessages,
    'prop-confirm-1',
    'CONFIRMED',
    restoredMap['prop-confirm-1'],
  );
  assert.equal(ok, true);

  const blockProps = reloadedMessages[1].blocks[0].props;
  assert.equal(blockProps.proposalStatus, 'CONFIRMED');
  assert.equal(blockProps.itemCount, 2);
  assert.equal(blockProps.totalQty, 3);
  assert.equal(blockProps.totalCent, 597);
  assert.deepEqual(
    blockProps.items.map((i) => [i.skuId, i.quantity]),
    [
      ['sku-oolong', 2],
      ['sku-soda', 1],
    ],
  );

  const snap = reloadedMessages[1].proposalSnapshot;
  assert.equal(snap.status, 'CONFIRMED');
  assert.equal(snap.itemCount, 2);
  assert.equal(snap.totalQty, 3);
  assert.equal(snap.totalCent, 597);
  assert.deepEqual(
    snap.items.map((i) => [i.skuId, i.quantity]),
    [
      ['sku-oolong', 2],
      ['sku-soda', 1],
    ],
  );

  // 历史轮次提案绝不被误改
  assert.equal(reloadedMessages[0].blocks[0].props.proposalStatus, 'EXPIRED');
  assert.equal(reloadedMessages[0].blocks[0].props.items.length, 1);
});

test('upsertCanonicalStageStep deduplicates repeated or out-of-order stages and preserves canonical recall -> verifying -> generating order', () => {
  assert.equal(normalizeCanonicalStageKey('retrieval'), 'recall');
  assert.equal(normalizeCanonicalStageKey('revalidating'), 'verifying');
  assert.equal(normalizeCanonicalStageKey('answering'), 'generating');

  let steps = [];
  steps = upsertCanonicalStageStep(steps, {
    stage: 'recall',
    label: '正在检索商品与知识…',
    detail: '正在语义检索校内现货',
  });
  steps = upsertCanonicalStageStep(steps, {
    stage: 'recall',
    label: '正在检索商品与知识…',
    detail: '已召回 14 款校内现货',
    candidateCount: 14,
    merchantCount: 3,
  });
  // 模拟乱序先收到 generating，后收到两次 verifying
  steps = upsertCanonicalStageStep(steps, {
    stage: 'generating',
    label: '正在生成导购建议…',
    detail: '正在撰写搭配理由',
  });
  steps = upsertCanonicalStageStep(steps, {
    stage: 'verifying',
    label: '正在实时核验价格与库存…',
    detail: '正在核验 3 家营业门店报价',
    merchantCount: 3,
  });
  steps = upsertCanonicalStageStep(steps, {
    stage: 'revalidating',
    label: '正在实时核验价格与库存…',
    detail: '实时核验完成，共 3 款可加购',
    candidateCount: 3,
  });
  steps = upsertCanonicalStageStep(steps, {
    stage: 'answering',
    label: '正在生成导购建议…',
    detail: '已生成可加购方案',
  });

  assert.deepEqual(
    steps.map((s) => s.stage),
    ['recall', 'verifying', 'generating'],
  );
  assert.deepEqual(
    steps.map((s) => s.detail),
    ['已召回 14 款校内现货', '实时核验完成，共 3 款可加购', '已生成可加购方案'],
  );
  assert.equal(steps[0].candidateCount, 14);
  assert.equal(steps[1].candidateCount, 3);
  assert.equal(steps[1].merchantCount, 3);
});

test('extractActiveProposalBlockItemMetaBySku and mergeProposalItemsMeta preserve badges and richer metadata onto displayItems', () => {
  const messages = [
    {
      id: 'm-turn1',
      role: 'assistant',
      proposalSnapshot: { proposalId: 'prop-1', status: 'CONFIRMED', items: [] },
      blocks: [
        {
          id: 'blk-1',
          kind: 'ui',
          component: 'proposal_cards',
          status: 'hydrated',
          props: {
            proposalId: 'prop-1',
            items: [{ skuId: 'sku-old', badge: '旧轮次标签', reason: '旧轮次理由' }],
          },
        },
      ],
    },
    {
      id: 'm-turn2',
      role: 'assistant',
      proposalSnapshot: { proposalId: 'prop-2', status: 'PENDING', items: [] },
      blocks: [
        {
          id: 'blk-2',
          kind: 'ui',
          component: 'proposal_cards',
          status: 'hydrated',
          props: {
            proposalId: 'prop-2',
            items: [
              {
                skuId: 'sku-coffee',
                badge: '早餐饮品',
                categoryName: '现磨咖啡',
                merchantName: '图书馆咖啡吧',
                stockText: '现货 12 件',
                reason: '低糖提神，适合早八续航',
              },
              {
                skuId: 'sku-bread',
                reason: '与当前需求相关，数量、库存和预算已校验',
              },
            ],
            badgeBySku: {
              'sku-bread': '清爽主食',
            },
          },
        },
        {
          id: 'blk-cmp-2',
          kind: 'ui',
          component: 'compare_matrix',
          status: 'hydrated',
          props: {
            items: [
              {
                skuId: 'sku-bread',
                badge: '性价比优选',
                reason: '全麦饱腹不腻，配咖啡刚好',
                merchantName: '北苑烘焙站',
              },
            ],
            badgeBySku: {
              'sku-oat': '高钙补充',
            },
          },
        },
      ],
    },
  ];

  const metaBySku = extractActiveProposalBlockItemMetaBySku({
    messages,
    activeProposalId: 'prop-2',
    thinking: false,
  });

  assert.equal(metaBySku['sku-coffee']?.badge, '早餐饮品');
  assert.equal(metaBySku['sku-bread']?.badge, '清爽主食');
  assert.equal(metaBySku['sku-bread']?.reason, '全麦饱腹不腻，配咖啡刚好');
  assert.equal(metaBySku['sku-oat']?.badge, '高钙补充');
  assert.equal(metaBySku['sku-old'], undefined);

  // /proposals DTO 缺少 badge 且带有通用 fallback reason，合并后必须完整保留 badge 与具体卖点
  const proposalDtoItems = [
    {
      skuId: 'sku-coffee',
      title: '冰美式',
      reason: '与当前需求相关，数量、库存和预算已校验',
    },
    {
      skuId: 'sku-bread',
      title: '全麦三明治',
      reason: '数量、库存和预算已校验',
    },
    {
      skuId: 'sku-oat',
      title: '燕麦奶',
      reason: '自带具体推荐卖点',
    },
  ];

  const merged = mergeProposalItemsMeta(proposalDtoItems, metaBySku);
  assert.equal(isGenericProposalReason(proposalDtoItems[0].reason), true);
  assert.equal(merged[0].badge, '早餐饮品');
  assert.equal(merged[0].categoryName, '现磨咖啡');
  assert.equal(merged[0].merchantName, '图书馆咖啡吧');
  assert.equal(merged[0].stockText, '现货 12 件');
  assert.equal(merged[0].reason, '低糖提神，适合早八续航');
  assert.equal(merged[1].badge, '清爽主食');
  assert.equal(merged[1].merchantName, '北苑烘焙站');
  assert.equal(merged[1].reason, '全麦饱腹不腻，配咖啡刚好');
  assert.equal(merged[2].badge, '高钙补充');
  assert.equal(merged[2].reason, '自带具体推荐卖点');

  // 流式阶段尚未绑定 proposalId 时，回退读取 streamingBlocks
  const liveMeta = extractActiveProposalBlockItemMetaBySku({
    messages,
    activeProposalId: null,
    thinking: true,
    streamingBlocks: [
      {
        id: 'blk-live',
        kind: 'ui',
        component: 'proposal_cards',
        status: 'hydrated',
        props: { badgeBySku: { 'sku-live': '实时优选' } },
      },
    ],
  });
  assert.equal(liveMeta['sku-live']?.badge, '实时优选');
});
