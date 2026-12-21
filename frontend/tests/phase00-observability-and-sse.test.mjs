import assert from 'node:assert/strict';
import test from 'node:test';
import { createGuideConversationTransport } from '../src/services/guide-conversation.js';
import { registerSfcTestHooks } from './sfc-loader.mjs';

registerSfcTestHooks();

test('resolveGuideDegradedNotice distinguishes LOCAL_FALLBACK, GUARDRAIL_REWRITE, REAL_LLM_PARSE_FALLBACK, RULE_FAST_PATH, and LLM_UNCONFIGURED', async () => {
  const {
    DEFAULT_LOCAL_FALLBACK_NOTICE,
    DEFAULT_LOCAL_RETRIEVAL_NOTICE,
    resolveGuideDegradedNotice,
  } = await import('../src/services/product-attributes.ts');

  assert.equal(resolveGuideDegradedNotice('LOCAL_RETRIEVAL_DEMO', ''), DEFAULT_LOCAL_RETRIEVAL_NOTICE);
  assert.equal(resolveGuideDegradedNotice('LOCAL_FALLBACK', ''), DEFAULT_LOCAL_FALLBACK_NOTICE);
  assert.match(
    resolveGuideDegradedNotice('LOCAL_FALLBACK', '远程模型调用失败（UPSTREAM_HTTP_429），已降级为本地检索推荐'),
    /UPSTREAM_HTTP_429/,
  );
  // Rule fast-path with configured LLM must NOT falsely say "未接入大语言模型"
  assert.equal(
    resolveGuideDegradedNotice('LOCAL_RETRIEVAL_DEMO', '', { answerSource: 'RULE_FAST_PATH' }),
    '',
  );
  assert.match(
    resolveGuideDegradedNotice('LLM', '', { answerSource: 'GUARDRAIL_REWRITE' }),
    /服务端核验/,
  );
  assert.match(
    resolveGuideDegradedNotice('LLM', '', {
      answerSource: 'REAL_LLM_PARSE_FALLBACK',
      genUiParseStatus: 'FALLBACK_BLOCKS',
    }),
    /解析失败/,
  );
  assert.equal(
    resolveGuideDegradedNotice('LLM', '', { answerSource: 'REAL_LLM', genUiParseStatus: 'OK' }),
    '',
  );
});

test('guide-conversation drops stale-revision stage/preview/completed frames and captures block_delta text', async () => {
  const seenStages = [];
  const seenPreviews = [];
  let completedMeta = null;
  let completedPayload = null;

  const transport = createGuideConversationTransport({
    apiRequest: async () => ({}),
    streamRequest: async (_path, { onEvent }) => {
      await onEvent('stage', { schemaVersion: 2, revision: 1, data: { stage: 'verifying', detail: 'v1' } });
      await onEvent('block_start', {
        schemaVersion: 2,
        revision: 1,
        data: { blockId: 'blk-md-0', index: 0, kind: 'markdown', status: 'streaming' },
      });
      await onEvent('block_delta', {
        schemaVersion: 2,
        revision: 1,
        data: { blockId: 'blk-md-0', index: 0, kind: 'markdown', text: '第一段草稿' },
      });
      await onEvent('reset', {
        schemaVersion: 2,
        revision: 2,
        data: {
          reason: 'POST_VERIFICATION_RECONCILED',
          clearPreview: true,
          replacementText: '复核后的新回答',
          replacementBlocks: [{ id: 'blk-md-0', kind: 'markdown', text: '复核后的新回答', status: 'done' }],
        },
      });
      // Stale revision=1 frames MUST be ignored after revision=2 reset
      await onEvent('stage', { schemaVersion: 2, revision: 1, data: { stage: 'generating', detail: 'stale-v1' } });
      await onEvent('proposal_preview', {
        schemaVersion: 2,
        revision: 1,
        data: { items: [{ skuId: 'stale-sku', title: '旧品', specKey: '500ml', priceCent: 500, quantity: 1 }] },
      });
      await onEvent('completed', {
        schemaVersion: 2,
        revision: 1,
        data: { answer: 'stale completed', mode: 'LOCAL_FALLBACK' },
      });
      // Fresh revision=2 completed event MUST be accepted
      await onEvent('completed', {
        schemaVersion: 2,
        revision: 2,
        data: {
          answer: '复核后的新回答',
          mode: 'LLM',
          diagnostics: { answerSource: 'REAL_LLM', genUiParseStatus: 'OK', llmCalls: 1 },
        },
      });
    },
  });

  await transport.streamTurn({
    question: '推荐无糖乌龙茶',
    conversationId: 'conv-1',
    isCurrent: () => true,
    onStage: (_stage, _label, meta) => seenStages.push(meta.detail),
    onProposalPreview: (preview) => seenPreviews.push(preview),
    onCompleted: (payload, meta) => {
      completedPayload = payload;
      completedMeta = meta;
    },
  });

  assert.deepEqual(seenStages, ['v1']);
  assert.equal(seenPreviews.length, 0);
  assert.equal(completedPayload?.answer, '复核后的新回答');
  assert.equal(completedPayload?.diagnostics?.answerSource, 'REAL_LLM');
  assert.equal(completedMeta?.streamedText, '复核后的新回答');
});

test('guide-conversation populates streamedText from block_delta when no legacy delta event is emitted', async () => {
  let capturedStreamedText = '';
  const transport = createGuideConversationTransport({
    apiRequest: async () => ({}),
    streamRequest: async (_path, { onEvent }) => {
      await onEvent('block_start', {
        schemaVersion: 2,
        revision: 1,
        data: { blockId: 'blk-md-0', index: 0, kind: 'markdown', status: 'streaming' },
      });
      await onEvent('block_delta', {
        schemaVersion: 2,
        revision: 1,
        data: { blockId: 'blk-md-0', index: 0, kind: 'markdown', text: '纯块级流式内容' },
      });
      await onEvent('completed', {
        schemaVersion: 2,
        revision: 1,
        data: { answer: '纯块级流式内容', mode: 'LLM' },
      });
    },
  });

  await transport.streamTurn({
    question: '测试纯 block_delta',
    conversationId: 'conv-2',
    isCurrent: () => true,
    onCompleted: (_payload, meta) => {
      capturedStreamedText = meta.streamedText;
    },
  });

  assert.equal(capturedStreamedText, '纯块级流式内容');
});

test('GuideConversation passes message.traceMeta to friendlyWarning and Guide resets modeDiagnostics cleanly', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const convSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/GuideConversation.vue'),
    'utf8',
  );
  const guideSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/pages/Guide.vue'),
    'utf8',
  );

  // Every template invocation of friendlyWarning must pass 3rd argument message.traceMeta
  const tplStart = convSource.indexOf('<template>');
  const tplEnd = convSource.lastIndexOf('</template>');
  const templateSection = tplStart >= 0 && tplEnd > tplStart ? convSource.slice(tplStart, tplEnd) : '';
  const warningCalls = [...templateSection.matchAll(/friendlyWarning\(([^)]+)\)/g)].map((m) =>
    m[1].trim(),
  );
  assert.ok(warningCalls.length >= 2, 'expected template calls to friendlyWarning');
  for (const args of warningCalls) {
    assert.match(
      args,
      /message\.traceMeta\s*$/,
      `friendlyWarning call must pass message.traceMeta, got: ${args}`,
    );
  }

  // Guide.vue must reset modeDiagnostics on newConversation and on non-diagnostic snapshot reload
  assert.match(
    guideSource,
    /mode\.value = '';\s*modeWarning\.value = '';\s*modeDiagnostics\.value = null;/,
  );
  assert.match(
    guideSource,
    /if \(lastDiag\) \{[\s\S]*?modeDiagnostics\.value = lastDiag;[\s\S]*?\} else if \(!preservePriorOnEmpty \|\| snapshot\.messages\.length > 0\) \{[\s\S]*?modeDiagnostics\.value = null;/,
  );
  assert.match(
    guideSource,
    /liveHasPendingProposalUi\.value = replacementBlocks\.some\(/,
  );
});
