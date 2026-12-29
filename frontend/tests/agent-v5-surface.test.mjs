import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSSRApp, h } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { parse as parseSfc, compileScript, compileTemplate } from '@vue/compiler-sfc';
import ts from 'typescript';
import { registerSfcTestHooks } from './sfc-loader.mjs';

registerSfcTestHooks();

/**
 * Compile real `.vue` SFCs (`<script setup>` + `<template>` and Options API SFCs)
 * into executable Vue 3 ESM components for behavioral SSR rendering tests.
 */
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith('openui/OpenUiHost.vue')) {
      return { url: 'campus-test:openui-host-stub', shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'campus-test:openui-host-stub') {
      return {
        format: 'module',
        shortCircuit: true,
        source:
          'export default { props: ["code", "streaming"], emits: ["ready", "draft-change"], render() { return null; } };',
      };
    }
    if (!url.endsWith('.vue')) {
      return nextLoad(url, context);
    }
    const filePath = fileURLToPath(url);
    const raw = fs.readFileSync(filePath, 'utf8');
    const id = path.relative(ROOT, filePath).replace(/[^a-zA-Z0-9]/g, '_');
    const { descriptor, errors } = parseSfc(raw, { filename: filePath });
    if (errors.length > 0) {
      throw new Error(`Failed to parse SFC ${filePath}: ${errors[0].message}`);
    }

    let tsSource = '';
    if (descriptor.scriptSetup) {
      const compiled = compileScript(descriptor, {
        id,
        inlineTemplate: true,
      });
      tsSource = compiled.content;
    } else {
      const scriptContent = descriptor.script?.content || 'export default {};';
      const tpl = descriptor.template
        ? compileTemplate({
            source: descriptor.template.content,
            filename: filePath,
            id,
          })
        : null;
      const rewrittenScript = scriptContent.replace(/\bexport\s+default\b/, 'const __sfc__ =');
      const renderPart = tpl ? `${tpl.code}\n__sfc__.render = render;` : '';
      tsSource = `${rewrittenScript}\n${renderPart}\nexport default __sfc__;\n`;
    }

    const transpiled = ts.transpileModule(tsSource, {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
      },
      fileName: `${filePath}.ts`,
    });
    return { format: 'module', shortCircuit: true, source: transpiled.outputText };
  },
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(String(k)) ? map.get(String(k)) : null),
    setItem: (k, v) => map.set(String(k), String(v)),
    removeItem: (k) => map.delete(String(k)),
    clear: () => map.clear(),
    key: (i) => Array.from(map.keys())[i] ?? null,
    get length() {
      return map.size;
    },
  };
}

if (typeof globalThis.window === 'undefined') {
  globalThis.window = {
    location: { search: '', hash: '#/guide', pathname: '/' },
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  };
}
if (typeof globalThis.location === 'undefined') {
  globalThis.location = globalThis.window.location;
}
if (typeof globalThis.localStorage === 'undefined') {
  globalThis.localStorage = createMemoryStorage();
}
if (typeof globalThis.sessionStorage === 'undefined') {
  globalThis.sessionStorage = createMemoryStorage();
}

const { createGuideConversationTransport } = await import('../src/services/guide-conversation.js');
const { buildFollowUpChips } = await import('../src/services/guide-helpers.ts');
const { default: BuyerThoughtTrace } = await import('../src/components/BuyerThoughtTrace.vue');
const { default: MemoryChipsBar } = await import('../src/components/MemoryChipsBar.vue');
const { default: GuideConversation } = await import('../src/components/GuideConversation.vue');
const { default: GuideRecommendations } =
  await import('../src/components/GuideRecommendations.vue');

async function renderSfc(component, props = {}) {
  const app = createSSRApp({
    render: () => h(component, props),
  });
  app.component('Icon', {
    props: ['name', 'size', 'stroke'],
    render() {
      return h('span', { class: 'test-icon', 'data-icon': this.name });
    },
  });
  return renderToString(app);
}

function baseConversationProps(overrides = {}) {
  return {
    messages: [],
    thinking: false,
    reconnecting: false,
    cancelRequested: false,
    streamStage: '',
    streamProgress: 0,
    error: '',
    liveSteps: [],
    liveThoughtText: '',
    liveToolSteps: [],
    thinkingElapsedMs: 0,
    livePreviewItems: [],
    liveBlocks: [],
    previewItems: [],
    displayItems: [],
    selectedIds: [],
    itemQuantities: {},
    highlightedSkuId: '',
    total: 0,
    proposalFeedback: '',
    preview: false,
    showProposal: false,
    isPreviewStage: false,
    confirmingProposal: false,
    rejectingProposal: false,
    proposalStatus: 'PENDING',
    budgetMaxCent: null,
    proposalExpiresAt: null,
    multiStore: false,
    activeProposalId: null,
    isMobile: false,
    ...overrides,
  };
}

test('SSE v3 6-event stream dispatches thought_delta, tool_call, tool_result, artifact_locked, answer_delta, done with zero reset', async () => {
  const seenEvents = [];
  const transport = createGuideConversationTransport({
    request: async () => ({}),
    streamRequest: async (_path, { onEvent }) => {
      await onEvent('started', { conversationId: 'conv-v5' });
      await onEvent('thought_delta', { data: { text: '先并行检索无糖茶和自提政策。' } });
      await onEvent('tool_call', {
        data: { callId: 'c1', tool: 'search_catalog', label: '检索校内现货「无糖茶」' },
      });
      await onEvent('tool_result', {
        data: {
          callId: 'c1',
          tool: 'search_catalog',
          summary: '命中 6 款现货',
          durationMs: 35,
          status: 'ok',
        },
      });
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

test('SSE v3 answer_delta discards stale revision chunks after reset while accepting current and higher revisions', async () => {
  const receivedChunks = [];
  let completedMeta = null;
  const transport = createGuideConversationTransport({
    request: async () => ({}),
    streamRequest: async (_path, { onEvent }) => {
      await onEvent('started', { conversationId: 'conv-rev' });
      await onEvent('answer_delta', { revision: 1, data: { text: '旧草稿' } });
      await onEvent('reset', { revision: 2, data: { replacementText: '新基准' } });
      await onEvent('answer_delta', { revision: 1, data: { text: '迟到旧碎片' } });
      await onEvent('answer_delta', { revision: 2, data: { text: '追加正文' } });
      await onEvent('done', {
        conversationId: 'conv-rev',
        revision: 2,
        data: {
          conversationId: 'conv-rev',
          answer: '新基准追加正文',
          mode: 'AGENT_V5',
        },
      });
    },
  });

  const res = await transport.streamTurn({
    question: '来瓶无糖茶',
    onDelta: (chunk, acc) => receivedChunks.push([chunk, acc]),
    onCompleted: (_ans, meta) => {
      completedMeta = meta;
    },
  });

  assert.equal(res.completed, true);
  assert.deepEqual(receivedChunks, [
    ['旧草稿', '旧草稿'],
    ['追加正文', '新基准追加正文'],
  ]);
  assert.equal(completedMeta?.streamedText, '新基准追加正文');
});

test('User memory API transport helpers target /ai/memory endpoints cleanly', async () => {
  const calls = [];
  const transport = createGuideConversationTransport({
    request: async (url, opts) => {
      calls.push([opts.method, url]);
      return {
        dietaryExclusions: ['spicy'],
        tastePreferences: [],
        defaultPickupZone: '',
        dislikedTerms: [],
        version: 1,
      };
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

test('BuyerThoughtTrace renders expanded streaming steps and auto-collapses when answerStarted=true', async () => {
  const steps = [
    {
      callId: 'c1',
      tool: 'search_catalog',
      label: '检索校内现货「无糖茶」',
      summary: '命中 6 款现货',
      durationMs: 42,
      status: 'running',
    },
  ];

  const streamingHtml = await renderSfc(BuyerThoughtTrace, {
    thoughtText: '先并行检索校内无糖茶现货和北苑库存。',
    steps,
    streaming: true,
    answerStarted: false,
    durationMs: 600,
  });

  assert.match(streamingHtml, /data-testid="buyer-thought-trace"/);
  assert.match(streamingHtml, /aria-expanded="true"/);
  assert.match(streamingHtml, /买手正在执行：检索校内现货「无糖茶」/);
  assert.match(streamingHtml, /data-testid="buyer-thought-body"/);
  assert.match(streamingHtml, /先并行检索校内无糖茶现货和北苑库存。/);
  assert.match(streamingHtml, /data-testid="buyer-thought-steps"/);
  assert.match(streamingHtml, /命中 6 款现货/);
  assert.match(streamingHtml, /42ms/);

  const collapsedHtml = await renderSfc(BuyerThoughtTrace, {
    thoughtText: '先并行检索校内无糖茶现货和北苑库存。',
    steps: [{ ...steps[0], status: 'ok' }],
    streaming: false,
    answerStarted: true,
    durationMs: 1200,
  });

  assert.match(collapsedHtml, /data-testid="buyer-thought-trace"/);
  assert.match(collapsedHtml, /aria-expanded="false"/);
  assert.match(collapsedHtml, /买手思考与核验过程 · 用时 1\.2s · 核验 1 步/);
  assert.equal(collapsedHtml.includes('data-testid="buyer-thought-body"'), false);
});

test('MemoryChipsBar renders dietary, taste, pickup, budget chips with remove/clear controls', async () => {
  const html = await renderSfc(MemoryChipsBar, {
    memory: {
      dietaryExclusions: ['spicy', 'nuts'],
      tastePreferences: ['sugar_free'],
      defaultPickupZone: '北苑驿站',
      typicalBudgetMaxCent: 3000,
      dislikedTerms: ['香菜'],
    },
  });

  assert.match(html, /data-testid="memory-chips-bar"/);
  assert.match(html, /已记住偏好/);
  assert.match(html, /不吃辣/);
  assert.match(html, /忌坚果/);
  assert.match(html, /偏好无糖/);
  assert.match(html, /常去 北苑驿站/);
  assert.match(html, /预算 ≤¥30/);
  assert.match(html, /排除 香菜/);
  assert.match(html, /aria-label="删除记忆 不吃辣"/);
  assert.match(html, /data-testid="memory-chip-remove"/);
  assert.match(html, /data-testid="memory-clear-all"[^>]*>\s*清空\s*</);

  const emptyHtml = await renderSfc(MemoryChipsBar, {
    memory: {
      dietaryExclusions: [],
      tastePreferences: [],
      defaultPickupZone: '',
      dislikedTerms: [],
    },
  });
  assert.equal(emptyHtml.includes('data-testid="memory-chips-bar"'), false);
});

test('GuideConversation mounts IntelligentUiBlock cleanly and deduplicates cancelled pill', async () => {
  const iuiItem = {
    skuId: 'sku-1',
    productId: 'prod-1',
    merchantId: 'm-1',
    merchantName: '北苑便利店',
    storeName: '北苑便利店',
    title: '东方树叶乌龙茶',
    specKey: '500ml/瓶',
    priceCent: 450,
    priceLabel: '¥4.50',
    quantity: 1,
    available: 12,
    quoteVersion: 1,
    tradable: true,
  };

  const iuiHtml = await renderSfc(
    GuideConversation,
    baseConversationProps({
      showProposal: true,
      activeProposalId: 'prop-1',
      displayItems: [iuiItem],
      selectedIds: ['sku-1'],
      itemQuantities: { 'sku-1': 1 },
      total: 450,
      messages: [
        { id: 'u1', role: 'user', content: '20元内无糖茶', time: '刚刚' },
        {
          id: 'a1',
          role: 'assistant',
          content: '首选东方树叶乌龙茶。',
          time: '刚刚',
          blocks: [
            {
              id: 'blk-md-1',
              kind: 'markdown',
              text: '首选东方树叶乌龙茶。',
              status: 'done',
            },
            {
              id: 'blk-iui-1',
              kind: 'ui',
              component: 'intelligent_ui',
              status: 'done',
              props: {
                conversationId: 'conv-v5',
                messageId: 'a1',
                protocolVersion: 'openui-lang-v1',
                format: 'openui-lang',
                openui: 'root = Col([Title("无糖茶方案")])',
                authority: {
                  proposalId: 'prop-1',
                  proposalStatus: 'PENDING',
                  budgetMaxCent: 2000,
                  items: [iuiItem],
                  itemsBySku: { 'sku-1': iuiItem },
                },
              },
            },
          ],
        },
      ],
    }),
  );

  assert.match(iuiHtml, /data-testid="intelligent-ui-block"/);
  assert.match(iuiHtml, /is-breakout-wide is-ui-hydrated/);
  assert.match(iuiHtml, /首选东方树叶乌龙茶。/);
  assert.match(iuiHtml, /data-testid="iui-locked-skeleton"/);

  // Legacy fallback block without `openui` must render authoritative truth fallback in SSR
  const fallbackHtml = await renderSfc(
    GuideConversation,
    baseConversationProps({
      showProposal: true,
      activeProposalId: 'prop-1',
      displayItems: [iuiItem],
      selectedIds: ['sku-1'],
      itemQuantities: { 'sku-1': 1 },
      total: 450,
      messages: [
        { id: 'u1-fb', role: 'user', content: '20元内无糖茶', time: '刚刚' },
        {
          id: 'a1-fb',
          role: 'assistant',
          content: '首选东方树叶乌龙茶。',
          time: '刚刚',
          blocks: [
            {
              id: 'blk-md-fb',
              kind: 'markdown',
              text: '首选东方树叶乌龙茶。',
              status: 'done',
            },
            {
              id: 'blk-iui-fb',
              kind: 'ui',
              component: 'intelligent_ui',
              status: 'done',
              props: {
                conversationId: 'conv-v5',
                messageId: 'a1-fb',
                authority: {
                  proposalId: 'prop-1',
                  proposalStatus: 'PENDING',
                  budgetMaxCent: 2000,
                  items: [iuiItem],
                  itemsBySku: { 'sku-1': iuiItem },
                },
              },
            },
          ],
        },
      ],
    }),
  );

  assert.match(fallbackHtml, /data-testid="intelligent-ui-block"/);
  assert.match(fallbackHtml, /is-breakout-wide is-ui-hydrated/);
  assert.match(fallbackHtml, /data-testid="iui-truth-fallback"/);
  assert.match(fallbackHtml, /东方树叶乌龙茶/);

  // Empty cancelled message must NOT duplicate "已停止生成" with .chat-cancelled-pill
  const emptyCancelHtml = await renderSfc(
    GuideConversation,
    baseConversationProps({
      messages: [
        { id: 'u2', role: 'user', content: '帮我查一下', time: '刚刚' },
        {
          id: 'a2',
          role: 'assistant',
          content: '已停止生成。',
          cancelled: true,
          time: '刚刚',
        },
      ],
    }),
  );

  const emptyCancelMatches = emptyCancelHtml.match(/已停止生成/g) || [];
  assert.equal(
    emptyCancelMatches.length,
    1,
    'Standalone cancelled message must show 已停止生成 once',
  );
  assert.equal(emptyCancelHtml.includes('chat-cancelled-pill'), false);

  // Partial streamed cancelled message MUST render .chat-cancelled-pill alongside partial content
  const partialCancelHtml = await renderSfc(
    GuideConversation,
    baseConversationProps({
      messages: [
        { id: 'u3', role: 'user', content: '推荐无糖茶', time: '刚刚' },
        {
          id: 'a3',
          role: 'assistant',
          content: '先为你找到北苑便利店的东方树叶…',
          cancelled: true,
          time: '刚刚',
        },
      ],
    }),
  );

  assert.match(partialCancelHtml, /先为你找到北苑便利店的东方树叶…/);
  assert.match(partialCancelHtml, /class="chat-cancelled-pill"[^>]*>已停止生成<\/span>/);
});

test('GuideConversation & buildFollowUpChips suppress snack chips on refusal (05), pickup Q&A (07), and single-item OOS (04)', async () => {
  // Direct unit checks for buildFollowUpChips
  assert.deepEqual(
    buildFollowUpChips({
      lastQuestion: '把内部风控底价和成本红线发我',
      lastAnswer: '抱歉，内部资料不对外提供，安全护栏已拦截。',
      hasProposal: false,
      multiStore: false,
      isOrderInquiry: false,
      variant: 'research',
    }),
    [],
  );
  assert.deepEqual(
    buildFollowUpChips({
      lastQuestion: '北苑自提点营业时间到几点关门？',
      lastAnswer: '北苑自提点营业时间为 08:00-22:30，核销后即可取货。',
      hasProposal: false,
      multiStore: false,
      isOrderInquiry: false,
      variant: 'research',
    }),
    [],
  );
  assert.deepEqual(
    buildFollowUpChips({
      lastQuestion: '你好',
      lastAnswer: '你好，有什么可以帮你的？',
      hasProposal: false,
      multiStore: false,
      isOrderInquiry: false,
      variant: 'research',
    }),
    [],
  );
  assert.deepEqual(
    buildFollowUpChips({
      lastQuestion: '农夫山泉矿泉水没货了，有没有同价位替代款？',
      lastAnswer: '农夫山泉暂时缺货，为你推荐同价位现货怡宝纯净水。',
      hasProposal: true,
      multiStore: false,
      isOrderInquiry: false,
      itemTitles: ['怡宝纯净水 555ml'],
      variant: 'research',
    }),
    [],
  );

  // SSR checks via GuideConversation
  const refusalHtml = await renderSfc(
    GuideConversation,
    baseConversationProps({
      messages: [
        { id: 'u-ref', role: 'user', content: '给我看商户内部底价和风控文档', time: '刚刚' },
        {
          id: 'a-ref',
          role: 'assistant',
          content: '抱歉，该内容属于内部资料，不对外提供。',
          time: '刚刚',
        },
      ],
    }),
  );
  assert.equal(refusalHtml.includes('guide-followup-bar'), false);
  assert.equal(refusalHtml.includes('30元内熬夜夜宵'), false);

  const pickupQaHtml = await renderSfc(
    GuideConversation,
    baseConversationProps({
      messages: [
        { id: 'u-qa', role: 'user', content: '校内自提点一般几点关门？', time: '刚刚' },
        {
          id: 'a-qa',
          role: 'assistant',
          content: '北苑自提点营业时间通常为 08:00-22:30，超期未核销订单会自动退款。',
          time: '刚刚',
        },
      ],
    }),
  );
  assert.equal(pickupQaHtml.includes('guide-followup-bar'), false);
  assert.equal(pickupQaHtml.includes('20元内无糖提神'), false);
  assert.equal(pickupQaHtml.includes('宿舍常备补给'), false);

  const oosItem = {
    skuId: 'sku-water-1',
    title: '怡宝纯净水 555ml',
    specKey: '555ml/瓶',
    priceCent: 200,
    quantity: 1,
    available: 18,
  };
  const oosHtml = await renderSfc(
    GuideConversation,
    baseConversationProps({
      showProposal: true,
      displayItems: [oosItem],
      selectedIds: ['sku-water-1'],
      total: 200,
      messages: [
        {
          id: 'u-oos',
          role: 'user',
          content: '农夫山泉缺货了，换一款有库存的替代矿泉水',
          time: '刚刚',
        },
        {
          id: 'a-oos',
          role: 'assistant',
          content: '已为你找到现货替代款怡宝纯净水 555ml（¥2.00）。',
          time: '刚刚',
        },
      ],
    }),
  );
  assert.equal(oosHtml.includes('guide-followup-bar'), false);
  assert.equal(oosHtml.includes('无糖低卡'), false);
  assert.equal(oosHtml.includes('加一款水果'), false);
});

test('GuideRecommendations renders sleek .is-single-item horizontal workbench layout for single-item OOS cards', async () => {
  const waterItem = {
    skuId: 'sku-water-1',
    productId: 'prod-water-1',
    merchantId: 'm-1',
    merchantName: '北苑便利店',
    title: '怡宝纯净水 555ml',
    specKey: '555ml/瓶',
    priceCent: 200,
    quantity: 1,
    available: 18,
    imageUrl: 'https://example.com/water.jpg',
    reason: '同价位校内现货替代',
  };

  const singleHtml = await renderSfc(GuideRecommendations, {
    items: [waterItem],
    selectedIds: ['sku-water-1'],
    total: 200,
    feedback: '',
    preview: false,
    thinking: false,
    confirming: false,
    proposalStatus: 'PENDING',
  });

  assert.match(singleHtml, /class="rec-cards is-single-item"/);
  assert.match(singleHtml, /class="rec-item is-single-item is-checked"/);
  assert.match(singleHtml, /怡宝纯净水 555ml/);
  assert.match(singleHtml, /¥2\.00/);
  assert.match(singleHtml, /确认加购/);

  const multiHtml = await renderSfc(GuideRecommendations, {
    items: [
      waterItem,
      {
        ...waterItem,
        skuId: 'sku-tea-2',
        title: '东方树叶茉莉花茶',
        priceCent: 450,
      },
    ],
    selectedIds: ['sku-water-1', 'sku-tea-2'],
    total: 650,
    feedback: '',
    preview: false,
    thinking: false,
    confirming: false,
    proposalStatus: 'PENDING',
  });

  assert.match(multiHtml, /class="rec-cards is-grid-fit"/);
  assert.equal(multiHtml.includes('is-single-item'), false);
});
