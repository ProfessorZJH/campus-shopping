import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GUIDE_STAGE_LABELS,
  createGuideConversationTransport,
  guideStageLabel,
  selectActiveConversationProposal,
} from '../src/services/guide-conversation.js';

test('stream transport normalizes conversation ids, progress, completion and cancellation', async () => {
  const events = [];
  const transport = createGuideConversationTransport({
    streamRequest: async (_path, options) => {
      await options.onEvent('started', { conversationId: 'conv-1' });
      await options.onEvent('progress', { conversationId: 'conv-1', data: { bytes: 42 } });
      await options.onEvent('completed', {
        conversationId: 'conv-1',
        data: { conversationId: 'conv-1', answer: '完成' },
      });
    },
  });
  const result = await transport.streamTurn({
    question: '问题',
    onConversationId: (id) => events.push(['id', id]),
    onProgress: (bytes) => events.push(['progress', bytes]),
    onCompleted: (answer) => events.push(['completed', answer.answer]),
  });
  assert.deepEqual(result, { conversationId: 'conv-1', completed: true, cancelled: false });
  assert.deepEqual(events, [
    ['id', 'conv-1'],
    ['id', 'conv-1'],
    ['progress', 42],
    ['id', 'conv-1'],
    ['completed', '完成'],
  ]);
});

test('stream transport marks a cancelled turn without synthesizing a network failure', async () => {
  let cancelled = 0;
  const transport = createGuideConversationTransport({
    streamRequest: async (_path, options) => {
      await options.onEvent('cancelled', { conversationId: 'conv-cancelled' });
    },
  });
  const result = await transport.streamTurn({
    question: '停止',
    onCancelled: () => cancelled++,
  });
  assert.equal(cancelled, 1);
  assert.deepEqual(result, {
    conversationId: 'conv-cancelled',
    completed: false,
    cancelled: true,
  });
});

test('snapshot validation rejects a stale or incomplete answer', async () => {
  const transport = createGuideConversationTransport({
    request: async (path) => {
      if (path.endsWith('/messages'))
        return [
          { role: 'user', content: '旧问题' },
          { role: 'assistant', content: '旧回答' },
        ];
      return [];
    },
  });
  assert.equal(await transport.loadSnapshot('conv-1', { expectedQuestion: '新问题' }), false);
  const snapshot = await transport.loadSnapshot('conv-1', { expectedQuestion: '旧问题' });
  assert.equal(snapshot.id, 'conv-1');
  assert.equal(snapshot.messages.at(-1).content, '旧回答');
});

test('disconnect recovery waits through cancellation and loads an idle snapshot', async () => {
  const statuses = ['CANCEL_REQUESTED', 'IDLE'];
  const calls = [];
  const transport = createGuideConversationTransport({
    request: async (path) => {
      calls.push(path);
      if (path.endsWith('/turn/status')) return { status: statuses.shift() };
      if (path.endsWith('/messages'))
        return [
          { role: 'user', content: '问题' },
          { role: 'assistant', content: '回答' },
        ];
      return [{ status: 'PENDING', id: 'proposal-1', items: [] }];
    },
    sleep: async () => {},
  });
  let cancelRequested = 0;
  const snapshot = await transport.recoverAfterDisconnect({
    id: 'conv-1',
    isCurrent: () => true,
    expectedQuestion: '问题',
    onCancelRequested: () => cancelRequested++,
  });
  assert.equal(cancelRequested, 1);
  assert.equal(snapshot.id, 'conv-1');
  assert.deepEqual(calls, [
    '/ai/conversations/conv-1/turn/status',
    '/ai/conversations/conv-1/turn/status',
    '/ai/conversations/conv-1/messages',
    '/ai/conversations/conv-1/proposals',
  ]);
});

test('snapshot validation accepts repeated assistant fallback text when message count advances', async () => {
  const repeated = '没有找到足够相关且可访问的资料或可售商品，请补充品类、用途或预算。';
  const transport = createGuideConversationTransport({
    request: async (path) => {
      if (path.endsWith('/messages'))
        return [
          { role: 'user', content: '第一问' },
          { role: 'assistant', content: repeated },
          { role: 'user', content: '第二问' },
          { role: 'assistant', content: repeated },
        ];
      return [];
    },
  });
  const snapshot = await transport.loadSnapshot('conv-2', {
    expectedQuestion: '第二问',
    knownLastMessage: { role: 'assistant', content: repeated },
    knownCount: 2,
  });
  assert.equal(snapshot.id, 'conv-2');
  assert.equal(snapshot.messages.length, 4);
});

test('stream transport emits stage labels, instant proposal_preview cards, and smooth deltas', async () => {
  const timeline = [];
  const transport = createGuideConversationTransport({
    streamRequest: async (_path, options) => {
      await options.onEvent('started', { conversationId: 'conv-preview' });
      await options.onEvent('stage', {
        conversationId: 'conv-preview',
        data: { stage: 'recall' },
      });
      await options.onEvent('stage', {
        conversationId: 'conv-preview',
        data: { stage: 'verifying' },
      });
      await options.onEvent('proposal_preview', {
        conversationId: 'conv-preview',
        data: {
          proposalId: 'prop-fast-1',
          items: [
            {
              skuId: 'sku-tea',
              productId: 'prod-tea',
              merchantId: 'm1',
              title: '无糖乌龙茶 500ml',
              specKey: '单瓶',
              imageUrl: '',
              priceCent: 450,
              quoteVersion: 2,
              quantity: 1,
              detailAvailable: true,
            },
          ],
          citations: [
            { documentId: 'doc-hours', title: '门店营业规则', snippet: '每日 22:30 闭店' },
          ],
        },
      });
      await options.onEvent('stage', {
        conversationId: 'conv-preview',
        data: { stage: 'generating' },
      });
      await options.onEvent('delta', {
        conversationId: 'conv-preview',
        data: { text: '推荐这瓶' },
      });
      await options.onEvent('delta', {
        conversationId: 'conv-preview',
        data: { text: '无糖乌龙茶。' },
      });
      await options.onEvent('completed', {
        conversationId: 'conv-preview',
        data: {
          conversationId: 'conv-preview',
          answer: '推荐这瓶无糖乌龙茶。',
        },
      });
    },
  });

  const result = await transport.streamTurn({
    question: '20元内无糖茶饮',
    onStage: (stage, label) => timeline.push(['stage', stage, label]),
    onProposalPreview: (preview) =>
      timeline.push([
        'preview',
        preview.proposalId,
        preview.items[0].skuId,
        preview.citations[0].title,
      ]),
    onDelta: (chunk, accumulated) => timeline.push(['delta', chunk, accumulated]),
    onCompleted: (answer, meta) =>
      timeline.push(['completed', answer.answer, meta.overridden, meta.preview?.proposalId]),
  });

  assert.deepEqual(result, { conversationId: 'conv-preview', completed: true, cancelled: false });
  assert.deepEqual(timeline, [
    ['stage', 'recall', GUIDE_STAGE_LABELS.recall],
    ['stage', 'verifying', GUIDE_STAGE_LABELS.verifying],
    ['preview', 'prop-fast-1', 'sku-tea', '门店营业规则'],
    ['stage', 'generating', GUIDE_STAGE_LABELS.generating],
    ['delta', '推荐这瓶', '推荐这瓶'],
    ['delta', '无糖乌龙茶。', '推荐这瓶无糖乌龙茶。'],
    ['completed', '推荐这瓶无糖乌龙茶。', false, 'prop-fast-1'],
  ]);
  assert.equal(guideStageLabel('UNKNOWN_STAGE'), '正在为你挑选商品…');
});

test('completed event reconciles guardrail override and falls back to streamed text when omitted', async () => {
  let completedOverride = null;
  let overrideMeta = null;
  const guardrailTransport = createGuideConversationTransport({
    streamRequest: async (_path, options) => {
      await options.onEvent('delta', { conversationId: 'conv-guard', data: { text: '草稿片段A' } });
      await options.onEvent('delta', { conversationId: 'conv-guard', data: { text: '草稿片段B' } });
      await options.onEvent('completed', {
        conversationId: 'conv-guard',
        data: {
          conversationId: 'conv-guard',
          answer: '抱歉，其中商品刚刚售罄，已为你重新核验门店库存。',
        },
      });
    },
  });

  await guardrailTransport.streamTurn({
    question: '测试护栏覆盖',
    onCompleted: (answer, meta) => {
      completedOverride = answer;
      overrideMeta = meta;
    },
  });
  assert.equal(completedOverride.answer, '抱歉，其中商品刚刚售罄，已为你重新核验门店库存。');
  assert.equal(overrideMeta.overridden, true);
  assert.equal(overrideMeta.streamedText, '草稿片段A草稿片段B');

  let fallbackAnswer = null;
  let fallbackMeta = null;
  const fallbackTransport = createGuideConversationTransport({
    streamRequest: async (_path, options) => {
      await options.onEvent('delta', { conversationId: 'conv-fb', data: { text: '流式累积全文' } });
      await options.onEvent('completed', {
        conversationId: 'conv-fb',
        data: { conversationId: 'conv-fb', answer: '' },
      });
    },
  });

  await fallbackTransport.streamTurn({
    question: '测试空完成回退',
    onCompleted: (answer, meta) => {
      fallbackAnswer = answer;
      fallbackMeta = meta;
    },
  });
  assert.equal(fallbackAnswer.answer, '流式累积全文');
  assert.equal(fallbackMeta.overridden, false);
});

test('selectActiveConversationProposal and loadSnapshot select chronologically latest proposal and never revive superseded Turn-1 PENDING', async () => {
  const messagesTurn1PendingTurn2Confirmed = [
    { id: 'u1', role: 'user', content: '第一轮推荐' },
    {
      id: 'a1',
      role: 'assistant',
      content: '第一轮方案',
      blocks: [
        {
          id: 'blk-p1',
          kind: 'ui',
          component: 'proposal_cards',
          status: 'hydrated',
          props: { proposalId: 'proposal-1', proposalStatus: 'PENDING', items: [] },
        },
      ],
    },
    { id: 'u2', role: 'user', content: '换成咖啡吧' },
    {
      id: 'a2',
      role: 'assistant',
      content: '第二轮方案',
      blocks: [
        {
          id: 'blk-p2',
          kind: 'ui',
          component: 'proposal_cards',
          status: 'hydrated',
          props: { proposalId: 'proposal-2', proposalStatus: 'CONFIRMED', items: [] },
        },
      ],
    },
  ];

  // 1) Turn 1 PENDING (旧) + Turn 2 CONFIRMED (新) -> 必须返回 Turn 2 CONFIRMED，绝不复活 Turn 1 PENDING
  const newestFirstList = [
    { id: 'proposal-2', status: 'CONFIRMED', items: [{ skuId: 'sku-2' }] },
    { id: 'proposal-1', status: 'PENDING', items: [{ skuId: 'sku-1' }] },
  ];
  const selectedConfirmed = selectActiveConversationProposal(
    newestFirstList,
    messagesTurn1PendingTurn2Confirmed,
  );
  assert.equal(selectedConfirmed?.id, 'proposal-2');
  assert.equal(selectedConfirmed?.status, 'CONFIRMED');

  // 即使 proposalList 顺序为旧在前、新在后，也应按 messages / createdAt 选中最新提案
  const oldestFirstWithTimes = [
    {
      id: 'proposal-1',
      status: 'PENDING',
      createdAt: '2026-12-13T10:00:00Z',
      items: [{ skuId: 'sku-1' }],
    },
    {
      id: 'proposal-2',
      status: 'CONFIRMED',
      createdAt: '2026-12-13T10:05:00Z',
      items: [{ skuId: 'sku-2' }],
    },
  ];
  assert.equal(selectActiveConversationProposal(oldestFirstWithTimes, [])?.id, 'proposal-2');

  // 2) Turn 1 PENDING + Turn 2 EXPIRED -> 返回 Turn 2 EXPIRED，不复活 Turn 1 PENDING
  const expiredTurn2 = selectActiveConversationProposal(
    [
      { id: 'proposal-2', status: 'EXPIRED', items: [{ skuId: 'sku-2' }] },
      { id: 'proposal-1', status: 'PENDING', items: [{ skuId: 'sku-1' }] },
    ],
    messagesTurn1PendingTurn2Confirmed,
  );
  assert.equal(expiredTurn2?.id, 'proposal-2');
  assert.equal(expiredTurn2?.status, 'EXPIRED');

  // 3) Turn 1 PENDING + Turn 2 PENDING -> 返回最新的 Turn 2 PENDING
  const pendingTurn2 = selectActiveConversationProposal(
    [
      { id: 'proposal-2', status: 'PENDING', items: [{ skuId: 'sku-2' }] },
      { id: 'proposal-1', status: 'PENDING', items: [{ skuId: 'sku-1' }] },
    ],
    messagesTurn1PendingTurn2Confirmed,
  );
  assert.equal(pendingTurn2?.id, 'proposal-2');
  assert.equal(pendingTurn2?.status, 'PENDING');

  // 4) 单轮 PENDING -> 返回 Turn 1 PENDING
  const singleTurnPending = selectActiveConversationProposal(
    [{ id: 'proposal-1', status: 'PENDING', items: [{ skuId: 'sku-1' }] }],
    messagesTurn1PendingTurn2Confirmed.slice(0, 2),
  );
  assert.equal(singleTurnPending?.id, 'proposal-1');
  assert.equal(singleTurnPending?.status, 'PENDING');

  // 5) 端到端验证 transport.loadSnapshot 重开会话时不再复活旧 PENDING
  const transport = createGuideConversationTransport({
    request: async (path) => {
      if (path.endsWith('/messages')) return messagesTurn1PendingTurn2Confirmed;
      if (path.endsWith('/proposals')) return newestFirstList;
      return [];
    },
  });
  const snapshot = await transport.loadSnapshot('conv-reload-1');
  assert.equal(snapshot.proposal?.id, 'proposal-2');
  assert.equal(snapshot.proposal?.status, 'CONFIRMED');
});

test('stream transport handles SSE event: error with code/info/traceId without triggering disconnect recovery', async () => {
  let recoveryCalled = 0;
  const transport = createGuideConversationTransport({
    request: async () => {
      recoveryCalled += 1;
      return { status: 'IDLE' };
    },
    streamRequest: async (_path, options) => {
      await options.onEvent('started', { conversationId: 'conv-err-1' });
      await options.onEvent('error', {
        schemaVersion: 2,
        seq: 4,
        revision: 1,
        conversationId: 'conv-err-1',
        code: 'AI0001',
        info: '智能服务暂不可用，普通购物不受影响',
        errorCode: 'AI0001',
        errorMessage: '智能服务暂不可用，普通购物不受影响',
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      });
    },
  });

  await assert.rejects(
    transport.streamTurn({
      question: '推荐咖啡',
      recoverOnStreamError: true,
    }),
    (err) => {
      assert.equal(err.code, 'AI0001');
      assert.equal(err.message, '智能服务暂不可用，普通购物不受影响');
      assert.equal(err.traceId, '4bf92f3577b34da6a3ce929d0e0e4736');
      assert.equal(err.conversationId, 'conv-err-1');
      return true;
    },
  );
  assert.equal(recoveryCalled, 0);
});
