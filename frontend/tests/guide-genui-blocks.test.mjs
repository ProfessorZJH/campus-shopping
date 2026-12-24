import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createGuideConversationTransport,
  failedEventError,
  normalizeMessageBlocks,
  normalizeStageEvent,
  normalizeUiState,
  reconcileStreamedAnswer,
  stripLeakedGenUiDirectives,
} from '../src/services/guide-conversation.js';
import { registerSfcTestHooks } from './sfc-loader.mjs';

registerSfcTestHooks();

test('guide-conversation streams interleaved blocks with skeleton -> hydrated transition and dropped block cleanup', async () => {
  const snapshots = [];
  const transport = createGuideConversationTransport({
    streamRequest: async (_path, options) => {
      await options.onEvent('started', {
        schemaVersion: 2,
        seq: 1,
        revision: 1,
        conversationId: 'conv-blocks-1',
      });
      await options.onEvent('block_start', {
        schemaVersion: 2,
        seq: 2,
        revision: 1,
        conversationId: 'conv-blocks-1',
        data: { blockId: 'blk-md-0', index: 0, kind: 'markdown', status: 'streaming' },
      });
      await options.onEvent('block_delta', {
        schemaVersion: 2,
        seq: 3,
        revision: 1,
        conversationId: 'conv-blocks-1',
        data: { blockId: 'blk-md-0', index: 0, kind: 'markdown', text: '先为你核验预算：' },
      });
      await options.onEvent('block_end', {
        schemaVersion: 2,
        seq: 4,
        revision: 1,
        conversationId: 'conv-blocks-1',
        data: { blockId: 'blk-md-0', index: 0, kind: 'markdown', status: 'done' },
      });
      // UI 骨架原地长出
      await options.onEvent('block_start', {
        schemaVersion: 2,
        seq: 5,
        revision: 1,
        conversationId: 'conv-blocks-1',
        data: {
          blockId: 'blk-ui-1',
          index: 1,
          kind: 'ui',
          component: 'budget_meter',
          status: 'skeleton',
        },
      });
      // Java 实时水合后平滑替换骨架
      await options.onEvent('ui_block', {
        schemaVersion: 2,
        seq: 6,
        revision: 1,
        conversationId: 'conv-blocks-1',
        data: {
          blockId: 'blk-ui-1',
          index: 1,
          kind: 'ui',
          component: 'budget_meter',
          status: 'hydrated',
          props: { budgetMaxCent: 3000, selectedCent: 1100, remainingCent: 1900, ratio: 37 },
        },
      });
      await options.onEvent('block_end', {
        schemaVersion: 2,
        seq: 7,
        revision: 1,
        conversationId: 'conv-blocks-1',
        data: {
          blockId: 'blk-ui-1',
          index: 1,
          kind: 'ui',
          component: 'budget_meter',
          status: 'done',
        },
      });
      // 幻觉骨架被服务端 dropped，必须从 blocks 中移除不留空壳
      await options.onEvent('block_start', {
        schemaVersion: 2,
        seq: 8,
        revision: 1,
        conversationId: 'conv-blocks-1',
        data: {
          blockId: 'blk-ui-ghost',
          index: 2,
          kind: 'ui',
          component: 'proposal_cards',
          status: 'skeleton',
        },
      });
      await options.onEvent('block_end', {
        schemaVersion: 2,
        seq: 9,
        revision: 1,
        conversationId: 'conv-blocks-1',
        data: {
          blockId: 'blk-ui-ghost',
          index: 2,
          kind: 'ui',
          component: 'proposal_cards',
          status: 'dropped',
        },
      });
      // 继续下方打字机吐字
      await options.onEvent('block_start', {
        schemaVersion: 2,
        seq: 10,
        revision: 1,
        conversationId: 'conv-blocks-1',
        data: { blockId: 'blk-md-3', index: 3, kind: 'markdown', status: 'streaming' },
      });
      await options.onEvent('block_delta', {
        schemaVersion: 2,
        seq: 11,
        revision: 1,
        conversationId: 'conv-blocks-1',
        data: { blockId: 'blk-md-3', index: 3, kind: 'markdown', text: '预算充足，可放心加购。' },
      });
      await options.onEvent('completed', {
        schemaVersion: 2,
        seq: 12,
        revision: 1,
        conversationId: 'conv-blocks-1',
        data: {
          conversationId: 'conv-blocks-1',
          answer: '先为你核验预算：\n\n预算充足，可放心加购。',
          blocks: [
            { id: 'blk-md-0', kind: 'markdown', text: '先为你核验预算：', status: 'done' },
            {
              id: 'blk-ui-1',
              kind: 'ui',
              component: 'budget_meter',
              status: 'hydrated',
              props: { budgetMaxCent: 3000, selectedCent: 1100, remainingCent: 1900, ratio: 37 },
            },
            { id: 'blk-md-3', kind: 'markdown', text: '预算充足，可放心加购。', status: 'done' },
          ],
        },
      });
    },
  });

  let completedBlocks = [];
  await transport.streamTurn({
    question: '预算30元推荐夜宵',
    onBlocksChange: (next) => snapshots.push(next),
    onCompleted: (_answer, meta) => {
      completedBlocks = meta.blocks;
    },
  });

  // 骨架曾出现过，随后原地水合，且 dropped 块最终被移除
  assert.ok(snapshots.some((s) => s.some((b) => b.id === 'blk-ui-1' && b.status === 'skeleton')));
  assert.ok(
    snapshots.some((s) =>
      s.some(
        (b) => b.id === 'blk-ui-1' && b.status === 'hydrated' && b.props?.budgetMaxCent === 3000,
      ),
    ),
  );
  const lastLive = snapshots.at(-1);
  assert.equal(
    lastLive.some((b) => b.id === 'blk-ui-ghost'),
    false,
  );
  assert.deepEqual(
    completedBlocks.map((b) => b.component || b.kind),
    ['markdown', 'budget_meter', 'markdown'],
  );
});

test('guide-conversation reset replaces blocks atomically and ignores stale revision block events', async () => {
  let latestBlocks = [];
  const transport = createGuideConversationTransport({
    streamRequest: async (_path, options) => {
      await options.onEvent('block_start', {
        schemaVersion: 2,
        revision: 1,
        data: { blockId: 'blk-old', index: 0, kind: 'markdown', status: 'streaming' },
      });
      await options.onEvent('block_delta', {
        schemaVersion: 2,
        revision: 1,
        data: { blockId: 'blk-old', index: 0, kind: 'markdown', text: '未核验草稿' },
      });
      await options.onEvent('reset', {
        schemaVersion: 2,
        revision: 2,
        data: {
          reason: 'FINAL_ANSWER_RECONCILED',
          clearPreview: true,
          replacementText: '安全核验后的正式回答。',
          replacementBlocks: [
            { id: 'blk-safe-0', kind: 'markdown', text: '安全核验后的正式回答。', status: 'done' },
          ],
        },
      });
      // 旧 revision=1 的块事件必须被丢弃
      await options.onEvent('ui_block', {
        schemaVersion: 2,
        revision: 1,
        data: {
          blockId: 'blk-stale',
          index: 1,
          kind: 'ui',
          component: 'proposal_cards',
          props: { items: [] },
        },
      });
      await options.onEvent('completed', {
        schemaVersion: 2,
        revision: 2,
        data: {
          conversationId: 'conv-reset-blk',
          answer: '安全核验后的正式回答。',
          blocks: [
            { id: 'blk-safe-0', kind: 'markdown', text: '安全核验后的正式回答。', status: 'done' },
          ],
        },
      });
    },
  });

  await transport.streamTurn({
    question: '测试回滚',
    onBlocksChange: (next) => {
      latestBlocks = next;
    },
  });

  assert.equal(latestBlocks.length, 1);
  assert.equal(latestBlocks[0].id, 'blk-safe-0');
  assert.equal(latestBlocks[0].text, '安全核验后的正式回答。');
});

test('normalizeMessageBlocks restores persisted blocks and falls back cleanly for legacy plain messages', () => {
  const restored = normalizeMessageBlocks(
    [
      { id: 'blk-md-0', kind: 'markdown', text: '简评', status: 'done' },
      {
        id: 'blk-ui-1',
        kind: 'ui',
        component: 'compare_matrix',
        status: 'hydrated',
        props: { items: [{ skuId: 'sku-1' }, { skuId: 'sku-2' }] },
      },
      { id: 'blk-dropped', kind: 'ui', component: 'proposal_cards', status: 'dropped' },
    ],
    'fallback',
  );
  assert.deepEqual(
    restored.map((b) => b.id),
    ['blk-md-0', 'blk-ui-1'],
  );

  const legacy = normalizeMessageBlocks(null, '历史纯文本回答');
  assert.equal(legacy.length, 1);
  assert.equal(legacy[0].kind, 'markdown');
  assert.equal(legacy[0].text, '历史纯文本回答');
});

test('controlled GenUI component registry strictly allows whitelisted components only', async () => {
  const { GENUI_COMPONENT_REGISTRY, resolveGenUiComponent } =
    await import('../src/components/genui/registry.ts');
  assert.deepEqual(Object.keys(GENUI_COMPONENT_REGISTRY).sort(), [
    'budget_meter',
    'citation_cards',
    'clarify_selector',
    'compare_matrix',
    'intelligent_ui',
    'omega_ui',
    'order_status',
    'proposal_cards',
  ]);
  assert.ok(resolveGenUiComponent({ id: 'b0', kind: 'markdown', text: 'hi', status: 'done' }));
  assert.ok(
    resolveGenUiComponent({
      id: 'b1',
      kind: 'ui',
      component: 'proposal_cards',
      status: 'skeleton',
    }),
  );
  assert.ok(
    resolveGenUiComponent({
      id: 'b2',
      kind: 'ui',
      component: 'compare_matrix',
      status: 'hydrated',
      props: {},
    }),
  );
  assert.equal(
    resolveGenUiComponent({
      id: 'b3',
      kind: 'ui',
      component: '<script>alert(1)</script>',
      status: 'hydrated',
      props: {},
    }),
    null,
  );
  assert.equal(
    resolveGenUiComponent({
      id: 'b4',
      kind: 'ui',
      component: 'proposal_cards',
      status: 'dropped',
    }),
    null,
  );
});

test('AiStreamClient exports recoverAfterDisconnect and recovers snapshots after SSE drops', async () => {
  const { createAiStreamClient } = await import('../src/services/ai-stream-client.ts');
  const statuses = ['PROCESSING', 'IDLE'];
  const client = createAiStreamClient({
    request: async (path) => {
      if (path.endsWith('/turn/status')) return { status: statuses.shift() || 'IDLE' };
      if (path.endsWith('/messages')) {
        return [
          { id: 'm1', role: 'user', content: '预算25元搭夜宵' },
          { id: 'm2', role: 'assistant', content: '已为你核验校内现货搭配。' },
        ];
      }
      if (path.endsWith('/proposals')) {
        return [
          { id: 'prop-rec-1', status: 'PENDING', items: [{ skuId: 'sku-1', title: '乌龙茶' }] },
        ];
      }
      return [];
    },
    sleep: async () => {},
  });

  assert.equal(typeof client.recoverAfterDisconnect, 'function');
  const recovered = await client.recoverAfterDisconnect({
    id: 'conv-recover-1',
    expectedQuestion: '预算25元搭夜宵',
    isCurrent: () => true,
  });
  assert.equal(recovered.id, 'conv-recover-1');
  assert.equal(recovered.proposal?.id, 'prop-rec-1');
  assert.equal(recovered.messages.length, 2);
});

test('stripLeakedGenUiDirectives strips bare, bracketed, and unclosed ::: directive JSON from markdown', () => {
  const leaked = [
    '先看这套夜宵方案：',
    ':::proposal_cards',
    '{"items":[{"skuId":"sku-1","priceCent":550}]}',
    ':::',
    '另外对比如下：',
    ':::ui[compare_matrix]',
    '{"dimensions":["实时单价","库存"]}',
    ':::',
    '预算充足，可以直接勾选加购。',
  ].join('\n');

  const cleaned = stripLeakedGenUiDirectives(leaked);
  assert.equal(cleaned.includes(':::'), false);
  assert.equal(cleaned.includes('sku-1'), false);
  assert.equal(cleaned.includes('先看这套夜宵方案：'), true);
  assert.equal(cleaned.includes('预算充足，可以直接勾选加购。'), true);

  const unclosed = '正在整理方案：\n:::ui[budget_meter]\n{"budgetMaxCent":3000';
  assert.equal(stripLeakedGenUiDirectives(unclosed), '正在整理方案：');

  const blocks = normalizeMessageBlocks(
    [{ id: 'b0', kind: 'markdown', text: leaked, status: 'done' }],
    leaked,
  );
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].text.includes(':::'), false);

  const reconciled = reconcileStreamedAnswer('', { answer: leaked });
  assert.equal(reconciled.answer.includes(':::'), false);
});

test('GenUiProposalCardsBlock never renders streaming preview on persisted history (!thinking) and hydrates active PENDING proposals', async () => {
  const { resolveProposalBlockState } =
    await import('../src/components/genui/GenUiProposalCardsBlock.vue');

  // 1) 历史已确认消息（!thinking, !activeOwner, commitReady: false）：绝不进入 streaming snapshot
  const historyState = resolveProposalBlockState({
    activeOwner: false,
    thinking: false,
    displayItemCount: 0,
    preview: false,
    proposalStatus: 'CONFIRMED',
    blockCommitReady: false,
    blockProposalStatus: 'CONFIRMED',
    blockTitle: '本轮方案记录',
  });
  assert.equal(historyState.isStreamingSnapshot, false);
  assert.equal(historyState.isInteractive, false);
  assert.equal(historyState.historyBadgeLabel, '已确认加购');

  // 2) 重开带 PENDING 提案的会话（!thinking, activeOwner: true, proposalStatus: PENDING, 即使 commitReady === false）：保持完全可交互
  const pendingReopenState = resolveProposalBlockState({
    activeOwner: true,
    thinking: false,
    displayItemCount: 2,
    preview: false,
    proposalStatus: 'PENDING',
    blockCommitReady: false,
    blockProposalStatus: 'PENDING',
  });
  assert.equal(pendingReopenState.isStreamingSnapshot, false);
  assert.equal(pendingReopenState.isInteractive, true);

  // 3) 仅在实时流式生成中（thinking: true）才渲染 streaming snapshot 预览态
  const liveStreamingState = resolveProposalBlockState({
    activeOwner: false,
    thinking: true,
    displayItemCount: 2,
    preview: false,
    proposalStatus: 'PENDING',
    blockCommitReady: false,
  });
  assert.equal(liveStreamingState.isStreamingSnapshot, true);
  assert.equal(liveStreamingState.isInteractive, false);

  // 4) 已过期提案即使外层 proposalStatus 仍残留 PENDING 且 activeOwner=true，也必须锁死为只读历史卡
  const expiredBlockState = resolveProposalBlockState({
    activeOwner: true,
    thinking: false,
    displayItemCount: 2,
    preview: false,
    proposalStatus: 'PENDING',
    blockCommitReady: true,
    blockProposalStatus: 'EXPIRED',
  });
  assert.equal(expiredBlockState.isInteractive, false);
  assert.equal(expiredBlockState.isStreamingSnapshot, false);
  assert.equal(expiredBlockState.historyBadgeLabel, '历史方案（已过期）');

  // 5) 报价时间戳已过期同样锁死为只读过期历史卡
  const expiredByTimeState = resolveProposalBlockState({
    activeOwner: true,
    thinking: false,
    displayItemCount: 2,
    preview: false,
    proposalStatus: 'PENDING',
    blockProposalStatus: 'PENDING',
    expiresAt: '2026-01-01T00:00:00Z',
    nowMs: Date.parse('2026-01-01T00:05:00Z'),
  });
  assert.equal(expiredByTimeState.isInteractive, false);
  assert.equal(expiredByTimeState.historyBadgeLabel, '历史方案（已过期）');

  // 6) CONFIRMED / REJECTED 终态块永远不得退回可交互态
  const confirmedBlockState = resolveProposalBlockState({
    activeOwner: true,
    thinking: false,
    displayItemCount: 2,
    preview: false,
    proposalStatus: 'PENDING',
    blockProposalStatus: 'CONFIRMED',
  });
  assert.equal(confirmedBlockState.isInteractive, false);
  assert.equal(confirmedBlockState.historyBadgeLabel, '已确认加购');

  const rejectedBlockState = resolveProposalBlockState({
    activeOwner: true,
    thinking: false,
    displayItemCount: 2,
    preview: false,
    proposalStatus: 'PENDING',
    blockProposalStatus: 'REJECTED',
  });
  assert.equal(rejectedBlockState.isInteractive, false);
  assert.equal(rejectedBlockState.historyBadgeLabel, '已收起方案');

  // 7) 多轮隔离：Turn 1（activeOwner=false）绝不继承 Turn 2 外层的 CONFIRMED 状态或未来 expiresAt
  const turn1DoesNotInheritConfirmed = resolveProposalBlockState({
    activeOwner: false,
    thinking: false,
    displayItemCount: 2,
    preview: false,
    proposalStatus: 'CONFIRMED',
    expiresAt: '2099-01-01T00:00:00Z',
    blockProposalStatus: 'PENDING',
    blockExpiresAt: '2026-01-01T00:00:00Z',
    blockCommitReady: true,
    hasCommittedId: true,
    nowMs: Date.parse('2026-01-02T00:00:00Z'),
  });
  assert.equal(turn1DoesNotInheritConfirmed.isInteractive, false);
  assert.equal(turn1DoesNotInheritConfirmed.isStreamingSnapshot, false);
  assert.equal(turn1DoesNotInheritConfirmed.historyBadgeLabel, '历史方案（已过期）');

  const turn1UnexpiredDoesNotInheritConfirmed = resolveProposalBlockState({
    activeOwner: false,
    thinking: false,
    displayItemCount: 2,
    preview: false,
    proposalStatus: 'CONFIRMED',
    expiresAt: '2099-01-01T00:00:00Z',
    blockProposalStatus: 'PENDING',
    blockExpiresAt: '2099-01-01T00:00:00Z',
    blockCommitReady: true,
    hasCommittedId: true,
    nowMs: Date.parse('2026-01-02T00:00:00Z'),
  });
  assert.equal(turn1UnexpiredDoesNotInheritConfirmed.isInteractive, false);
  assert.equal(turn1UnexpiredDoesNotInheritConfirmed.isStreamingSnapshot, false);
  assert.equal(turn1UnexpiredDoesNotInheritConfirmed.historyBadgeLabel, '本轮方案记录');

  // 8) 多轮流式思考期间（Turn 2 thinking=true）：Turn 1 已提交历史行绝不闪回 streaming snapshot 预览态
  const turn1CommittedDuringTurn2Thinking = resolveProposalBlockState({
    activeOwner: false,
    thinking: true,
    displayItemCount: 2,
    preview: false,
    proposalStatus: 'PENDING',
    blockProposalStatus: 'PENDING',
    blockCommitReady: true,
    hasCommittedId: true,
  });
  assert.equal(turn1CommittedDuringTurn2Thinking.isInteractive, false);
  assert.equal(turn1CommittedDuringTurn2Thinking.isStreamingSnapshot, false);

  const persistedHistoryRowDuringThinking = resolveProposalBlockState({
    activeOwner: false,
    thinking: true,
    liveStream: false,
    displayItemCount: 2,
    preview: false,
    proposalStatus: 'PENDING',
    blockProposalStatus: 'PENDING',
    blockCommitReady: false,
    hasCommittedId: false,
  });
  assert.equal(persistedHistoryRowDuringThinking.isInteractive, false);
  assert.equal(persistedHistoryRowDuringThinking.isStreamingSnapshot, false);

  // 9) 被新提案取代的 Turn 1 块（blockProposalId !== activeProposalId）绝不显示交互确认栏
  const supersededTurn1State = resolveProposalBlockState({
    activeOwner: true,
    activeProposalId: 'prop-turn-2',
    blockProposalId: 'prop-turn-1',
    thinking: false,
    displayItemCount: 2,
    preview: false,
    proposalStatus: 'PENDING',
    blockProposalStatus: 'PENDING',
    blockCommitReady: true,
    hasCommittedId: true,
  });
  assert.equal(supersededTurn1State.isInteractive, false);
  assert.equal(supersededTurn1State.isStreamingSnapshot, false);
});

test('failedEventError and streamTurn failed SSE events preserve backend errorMessage for AI_STREAM_BUSY and K0002', async () => {
  const busyErr = failedEventError({
    errorCode: 'AI_STREAM_BUSY',
    errorMessage: '当前实时导购人数较多，请稍候几秒再试',
  });
  assert.equal(busyErr.code, 'AI_STREAM_BUSY');
  assert.equal(busyErr.serverMessage, '当前实时导购人数较多，请稍候几秒再试');
  assert.equal(busyErr.message, '当前实时导购人数较多，请稍候几秒再试');

  const transport = createGuideConversationTransport({
    streamRequest: async (_path, options) => {
      await options.onEvent('failed', {
        conversationId: 'conv-err-k0002',
        data: {
          errorCode: 'K0002',
          errorMessage: '门店规则资料正在刷新索引，请稍后再试',
        },
      });
    },
  });

  await assert.rejects(
    () => transport.streamTurn({ question: '自提几点关门？' }),
    (err) => {
      assert.equal(err.code, 'K0002');
      assert.equal(err.serverMessage, '门店规则资料正在刷新索引，请稍后再试');
      assert.equal(err.message, '门店规则资料正在刷新索引，请稍后再试');
      return true;
    },
  );
});

test('GenUiCompareMatrixBlock renders hydrated dimensions, GenUiClarifyBlock guards empty groups/selection, and ProductImage flags fallback placeholder', async () => {
  const { buildCompareDimensionRows, resolveCompareDimensionValue } =
    await import('../src/components/genui/GenUiCompareMatrixBlock.vue');
  const { normalizeClarifyGroups, countSelectedClarifyOptions } =
    await import('../src/components/genui/GenUiClarifyBlock.vue');
  const { default: ProductImage } = await import('../src/components/ProductImage.vue');

  const compareItems = [
    {
      skuId: 'sku-a',
      title: '无糖乌龙茶',
      priceCent: 550,
      specKey: '500ml',
      attributes: { 含糖量: '0糖' },
    },
    {
      skuId: 'sku-b',
      title: '蜜桃乌龙',
      priceCent: 600,
      specKey: '500ml',
      attributes: { 含糖量: '低糖' },
    },
  ];
  const rows = buildCompareDimensionRows(compareItems, ['实时单价', '规格', '含糖量']);
  assert.deepEqual(
    rows.map((r) => r.label),
    ['实时单价', '规格', '实时库存', '自提门店', '含糖量'],
  );
  assert.equal(resolveCompareDimensionValue(compareItems[0], '含糖量', '含糖量'), '0糖');

  // 即使自定义 dimensions 仅包含 ["适配亮点"]，也必须始终保留 4 项权威核心对比行（单价/规格/实时库存/自提门店）在前
  const sparseCustomDimsRows = buildCompareDimensionRows(
    [
      {
        skuId: 'sku-a',
        title: '无糖乌龙茶',
        priceCent: 550,
        specKey: '500ml',
        reason: '零糖清爽解腻',
        attributes: { 口感: '清爽' },
      },
      {
        skuId: 'sku-b',
        title: '无糖苏打水',
        priceCent: 350,
        specKey: '330ml',
        reason: '气泡解渴低负担',
        attributes: {},
      },
    ],
    ['适配亮点', '适配亮点', '口感'],
  );
  assert.deepEqual(
    sparseCustomDimsRows.map((r) => r.label),
    ['单价', '规格', '实时库存', '自提门店', '适配亮点'],
  );
  assert.deepEqual(
    sparseCustomDimsRows.map((r) => r.kind),
    ['price', 'spec', 'stock', 'store', 'reason'],
  );

  // 显式空 groups 返回空数组以便组件隐藏；未传 groups 时回退默认偏好组
  assert.equal(normalizeClarifyGroups([]).length, 0);
  const defaultGroups = normalizeClarifyGroups(undefined);
  assert.ok(defaultGroups.length >= 2);
  assert.equal(countSelectedClarifyOptions(defaultGroups, {}), 0);
  assert.equal(countSelectedClarifyOptions(defaultGroups, { budget: '预算20元以内' }), 1);

  const imgState = ProductImage.setup({ src: 'https://broken.example/a.png', alt: '测试' });
  assert.equal(imgState.isPlaceholder.value, false);
  imgState.handleError();
  assert.equal(imgState.isPlaceholder.value, true);
  assert.equal(imgState.url.value, './images/product-placeholder.svg');
  assert.equal(imgState.useEditorialShell.value, false);

  const editorialImg = ProductImage.setup({
    src: '',
    alt: '鲜切果杯',
    categoryCode: 'fruit',
    title: '鲜切果杯',
    editorial: true,
  });
  assert.equal(editorialImg.isPlaceholder.value, true);
  assert.equal(editorialImg.url.value, './images/product-placeholder.svg');
  assert.equal(editorialImg.useEditorialShell.value, true);
  assert.equal(editorialImg.editorialTheme.value.tone, 'fruit');
});

test('AiStreamClient and guide-conversation forward bidirectional uiState and parse factual stage telemetry', async () => {
  const { createAiStreamClient } = await import('../src/services/ai-stream-client.ts');
  const capturedBodies = [];
  const stageEvents = [];

  const client = createAiStreamClient({
    streamRequest: async (_path, options) => {
      capturedBodies.push(options.body);
      await options.onEvent('started', { conversationId: 'conv-stage-1' });
      await options.onEvent('stage', {
        conversationId: 'conv-stage-1',
        data: {
          stage: 'recall',
          detail: '已召回 14 款校内现货，正在按口味与库存筛选',
          candidateCount: 14,
          merchantCount: 3,
        },
      });
      await options.onEvent('stage', {
        conversationId: 'conv-stage-1',
        data: {
          stage: 'verifying',
          detail: '正在核验 3 家营业门店实时报价',
          candidateCount: 4,
          merchantCount: 3,
        },
      });
      await options.onEvent('completed', {
        conversationId: 'conv-stage-1',
        data: {
          conversationId: 'conv-stage-1',
          answer: '已结合画布修改为你补齐搭配。',
        },
      });
    },
  });

  await client.streamTurn({
    question: '再加一款咸口零食，总价别超25元',
    conversationId: 'conv-stage-1',
    uiState: {
      selectedSkuIds: ['sku-tea', 'sku-tea', 'sku-noodle'],
      itemQuantities: { 'sku-tea': 2, 'sku-noodle': 1, 'sku-unchecked': 3, 'sku-zero': 0 },
      activeCanvasTab: 'proposal',
    },
    onStage: (stage, label, meta) => {
      stageEvents.push({ stage, label, meta });
    },
  });

  assert.equal(capturedBodies.length, 1);
  assert.deepEqual(capturedBodies[0], {
    question: '再加一款咸口零食，总价别超25元',
    conversationId: 'conv-stage-1',
    uiState: {
      selectedSkuIds: ['sku-tea', 'sku-noodle'],
      itemQuantities: { 'sku-tea': 2, 'sku-noodle': 1 },
      activeCanvasTab: 'proposal',
    },
  });

  assert.equal(stageEvents.length, 2);
  assert.equal(stageEvents[0].stage, 'recall');
  assert.equal(stageEvents[0].meta.detail, '已召回 14 款校内现货，正在按口味与库存筛选');
  assert.equal(stageEvents[0].meta.candidateCount, 14);
  assert.equal(stageEvents[0].meta.merchantCount, 3);
  assert.equal(stageEvents[1].meta.candidateCount, 4);

  // 未传 uiState 时不污染旧版请求体
  await client.streamTurn({ question: '普通提问' });
  assert.deepEqual(capturedBodies[1], { question: '普通提问', conversationId: null });

  assert.equal(normalizeUiState(null), null);
  assert.deepEqual(
    normalizeStageEvent({ stage: 'verifying', detail: '实时核价中', candidateCount: 5 }),
    {
      stage: 'verifying',
      label: '正在实时核验价格与库存…',
      detail: '实时核价中',
      candidateCount: 5,
      merchantCount: null,
    },
  );
});

test('GuideCanvasPane state helpers resolve tabs, clamp quantities, and compute live basket totals cleanly', async () => {
  const { resolveDefaultCanvasTab, computeCanvasProposalTotal, clampCanvasQuantity } =
    await import('../src/components/GuideCanvasPane.vue');

  assert.equal(
    resolveDefaultCanvasTab({
      hasProposal: true,
      hasCompare: true,
      hasInspectItem: true,
      preferredTab: 'detail',
    }),
    'detail',
  );
  assert.equal(
    resolveDefaultCanvasTab({
      hasProposal: false,
      hasCompare: true,
      hasInspectItem: false,
      preferredTab: 'proposal',
    }),
    'compare',
  );
  assert.equal(
    resolveDefaultCanvasTab({
      hasProposal: false,
      hasCompare: false,
      hasInspectItem: false,
      preferredTab: null,
    }),
    'bag',
  );

  assert.equal(clampCanvasQuantity(5, 3), 3);
  assert.equal(clampCanvasQuantity(0, 3), 1);

  const items = [
    { skuId: 'sku-a', priceCent: 550, quantity: 1, available: 10 },
    { skuId: 'sku-b', priceCent: 800, quantity: 1, available: 2 },
    { skuId: 'sku-c', priceCent: 1200, quantity: 1, available: 5 },
  ];
  // 仅计入已勾选 SKU，并按可用库存钳位画布内增减件数
  assert.equal(
    computeCanvasProposalTotal(items, ['sku-a', 'sku-b'], { 'sku-a': 2, 'sku-b': 5, 'sku-c': 3 }),
    550 * 2 + 800 * 2,
  );
});

test('GenUiProposalCardsBlock preserves badges and metadata from block items/badgeBySku even when interactive displayItems omit them', async () => {
  const { resolveProposalBlockItems, resolveProposalBlockState } =
    await import('../src/components/genui/GenUiProposalCardsBlock.vue');

  const block = {
    id: 'blk-prop-badges',
    kind: 'ui',
    component: 'proposal_cards',
    status: 'hydrated',
    commitReady: true,
    props: {
      proposalId: 'prop-badge-1',
      proposalStatus: 'PENDING',
      items: [
        {
          skuId: 'sku-a',
          title: '拿铁咖啡',
          specKey: '350ml',
          priceCent: 1200,
          badge: '早餐饮品',
          categoryName: '现磨饮品',
          merchantName: '图书馆咖啡吧',
          stockText: '现货 8 件',
          reason: '香浓提神，早八好搭档',
        },
        {
          skuId: 'sku-b',
          title: '全麦吐司',
          specKey: '2片装',
          priceCent: 800,
          reason: '低脂饱腹，搭配咖啡不腻',
        },
      ],
      badgeBySku: {
        'sku-b': '清爽主食',
      },
    },
  };

  const displayItemsWithoutBadges = [
    {
      skuId: 'sku-a',
      title: '拿铁咖啡',
      specKey: '350ml',
      priceCent: 1200,
      reason: '与当前需求相关，数量、库存和预算已校验',
    },
    {
      skuId: 'sku-b',
      title: '全麦吐司',
      specKey: '2片装',
      priceCent: 800,
      reason: '',
    },
  ];

  const renderState = resolveProposalBlockState({
    activeOwner: true,
    activeProposalId: 'prop-badge-1',
    blockProposalId: block.props.proposalId,
    thinking: false,
    liveStream: false,
    displayItemCount: displayItemsWithoutBadges.length,
    preview: false,
    proposalStatus: 'PENDING',
    blockCommitReady: block.commitReady,
    blockProposalStatus: block.props.proposalStatus,
    hasCommittedId: true,
  });
  assert.equal(renderState.isInteractive, true);

  const { effectiveItems } = resolveProposalBlockItems({
    block,
    isInteractive: renderState.isInteractive,
    displayItems: displayItemsWithoutBadges,
  });

  assert.equal(effectiveItems.length, 2);
  assert.equal(effectiveItems[0].badge, '早餐饮品');
  assert.equal(effectiveItems[0].categoryName, '现磨饮品');
  assert.equal(effectiveItems[0].merchantName, '图书馆咖啡吧');
  assert.equal(effectiveItems[0].stockText, '现货 8 件');
  assert.equal(effectiveItems[0].reason, '香浓提神，早八好搭档');
  assert.equal(effectiveItems[1].badge, '清爽主食');
  assert.equal(effectiveItems[1].reason, '低脂饱腹，搭配咖啡不腻');
});
