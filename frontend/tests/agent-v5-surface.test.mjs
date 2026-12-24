import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGuideConversationTransport } from '../src/services/guide-conversation.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('SSE v3 6-event stream dispatches thought_delta, tool_call, tool_result, artifact_locked, answer_delta, done with zero reset', async () => {
  const seenEvents = [];
  const transport = createGuideConversationTransport({
    request: async () => ({}),
    streamRequest: async (_path, { onEvent }) => {
      await onEvent('started', { conversationId: 'conv-v5' });
      await onEvent('thought_delta', { data: { text: '先并行检索无糖茶和自提政策。' } });
      await onEvent('tool_call', { data: { callId: 'c1', tool: 'search_catalog', label: '检索校内现货「无糖茶」' } });
      await onEvent('tool_result', { data: { callId: 'c1', tool: 'search_catalog', summary: '命中 6 款现货', durationMs: 35, status: 'ok' } });
      await onEvent('artifact_locked', {
        data: {
          draftId: 'drf_1',
          artifactType: 'recommendation',
          payload: { items: [{ skuId: 'sku-1', title: '东方树叶', priceCent: 450, quantity: 1 }] },
        },
      });
      await onEvent('answer_delta', { data: { text: '首选 [#1] 东方树叶（¥4.50）。' } });
      await onEvent('done', {
        conversationId: 'conv-v5',
        data: {
          conversationId: 'conv-v5',
          answer: '首选 [#1] 东方树叶（¥4.50）。',
          mode: 'AGENT_V5',
          retrievalMode: 'AGENT_V5_TOOL_LOOP',
          citations: [],
          latencyMs: 180,
        },
      });
    },
  });

  let resetCalled = false;
  const res = await transport.streamTurn({
    question: '20元以内无糖茶',
    onThoughtDelta: (chunk, acc) => seenEvents.push(['thought_delta', chunk, acc]),
    onToolCall: (ev) => seenEvents.push(['tool_call', ev.callId, ev.tool]),
    onToolResult: (ev) => seenEvents.push(['tool_result', ev.callId, ev.status]),
    onArtifactLocked: (ev) => seenEvents.push(['artifact_locked', ev.draftId, ev.artifactType]),
    onDelta: (chunk) => seenEvents.push(['answer_delta', chunk]),
    onReset: () => {
      resetCalled = true;
    },
    onCompleted: (ans) => seenEvents.push(['done', ans.mode]),
  });

  assert.equal(res.completed, true);
  assert.equal(resetCalled, false);
  assert.deepEqual(
    seenEvents.map((e) => e[0]),
    ['thought_delta', 'tool_call', 'tool_result', 'artifact_locked', 'answer_delta', 'done'],
  );
});

test('User memory API transport helpers target /ai/memory endpoints cleanly', async () => {
  const calls = [];
  const transport = createGuideConversationTransport({
    request: async (url, opts) => {
      calls.push([opts.method, url]);
      return { dietaryExclusions: ['spicy'], tastePreferences: [], defaultPickupZone: '', dislikedTerms: [], version: 1 };
    },
    streamRequest: async () => {},
  });

  await transport.loadUserMemory();
  await transport.deleteUserMemoryItem('dietaryExclusions', 'spicy');
  await transport.clearUserMemory();

  assert.deepEqual(calls, [
    ['GET', '/ai/memory'],
    ['DELETE', '/ai/memory/items?field=dietaryExclusions&value=spicy'],
    ['DELETE', '/ai/memory'],
  ]);
});

test('BuyerThoughtTrace, MemoryChipsBar, GuideConversation and Guide wire Agent v5 surface while preserving Intelligent UI', () => {
  const thoughtSrc = fs.readFileSync(path.join(ROOT, 'src/components/BuyerThoughtTrace.vue'), 'utf8');
  const memorySrc = fs.readFileSync(path.join(ROOT, 'src/components/MemoryChipsBar.vue'), 'utf8');
  const convSrc = fs.readFileSync(path.join(ROOT, 'src/components/GuideConversation.vue'), 'utf8');
  const guideSrc = fs.readFileSync(path.join(ROOT, 'src/pages/Guide.vue'), 'utf8');
  const iuiPath = path.join(ROOT, 'src/genui/iui/IntelligentUiBlock.vue');

  assert.ok(thoughtSrc.includes('buyer-thought-trace'));
  assert.ok(thoughtSrc.includes('answerStarted'));
  assert.ok(memorySrc.includes('memory-chips-bar'));
  assert.ok(convSrc.includes('<BuyerThoughtTrace'));
  assert.ok(guideSrc.includes('<MemoryChipsBar'));
  assert.ok(guideSrc.includes('onThoughtDelta'));
  assert.ok(guideSrc.includes('onArtifactLocked'));
  assert.ok(fs.existsSync(iuiPath), 'IntelligentUiBlock.vue must remain preserved');
});
