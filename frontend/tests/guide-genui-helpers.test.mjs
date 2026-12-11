import test from 'node:test';
import assert from 'node:assert/strict';
import { registerSfcTestHooks } from './sfc-loader.mjs';

registerSfcTestHooks();

const {
  applyStructuredConstraints,
  buildClarifiedPrompt,
  buildConstraintActionQuery,
  buildFollowUpChips,
  computeBudgetProgress,
  detectPreferredProposalView,
  extractBudgetCentFromText,
  formatExpiryHint,
  formatOrderStatusMeta,
  formatUnavailableReason,
  isOrderInquiryAnswer,
  parseRichBlocks,
  parseRichInlineSegments,
  resolveVerificationSteps,
  shouldShowClarifySelector,
  summarizeProposalStores,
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
