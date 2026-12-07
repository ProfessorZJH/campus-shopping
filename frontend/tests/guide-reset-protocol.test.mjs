import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { resetCsrf, stream } from '../src/services/api.js';
import {
  createGuideConversationTransport,
  normalizeProposalPreview,
} from '../src/services/guide-conversation.js';

function extractVueModuleScript(sfcSource) {
  const regex = /<script(?![^>]*\bsetup\b)[^>]*>([\s\S]*?)<\/script>/i;
  const match = regex.exec(sfcSource);
  return match ? match[1] : '';
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.[a-z0-9]+$/i.test(specifier) &&
      context.parentURL
    ) {
      for (const ext of ['.ts', '.js', '.vue']) {
        const candidateUrl = new URL(specifier + ext, context.parentURL);
        if (candidateUrl.protocol === 'file:' && existsSync(fileURLToPath(candidateUrl))) {
          return { url: candidateUrl.href, shortCircuit: true };
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith('.ts')) {
      const filePath = fileURLToPath(url);
      const transpiled = ts.transpileModule(readFileSync(filePath, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
        fileName: filePath,
      });
      return { format: 'module', shortCircuit: true, source: transpiled.outputText };
    }
    if (url.endsWith('.vue')) {
      const filePath = fileURLToPath(url);
      const transpiled = ts.transpileModule(extractVueModuleScript(readFileSync(filePath, 'utf8')), {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
        fileName: filePath + '.ts',
      });
      const hasDefault = /\bexport\s+default\b/.test(transpiled.outputText);
      return {
        format: 'module',
        shortCircuit: true,
        source: hasDefault ? transpiled.outputText : `${transpiled.outputText}\nexport default {};\n`,
      };
    }
    return nextLoad(url, context);
  },
});

const encoder = new TextEncoder();

function sseResponse(chunks) {
  let index = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(encoder.encode(chunks[index++]));
      } else {
        controller.close();
      }
    },
  });
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  });
}

test('api.stream follows WHATWG SSE data space-stripping without trimming intentional spaces', async (t) => {
  const originalFetch = globalThis.fetch;
  resetCsrf();
  t.after(() => {
    globalThis.fetch = originalFetch;
    resetCsrf();
  });

  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/csrf')) {
      return new Response(
        JSON.stringify({ code: '0000', data: { headerName: 'X-CSRF-TOKEN', token: 'tok-sse-1' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return sseResponse([
      'event: delta\ndata: {"schemaVersion":2,"revision":1,"text":"  leading "}\n\n',
      'event: delta\ndata:{\ndata:  "schemaVersion": 2,\ndata:  "revision": 1,\ndata:  "text": " trailing  "\ndata:}\n\n',
      'event: delta\ndata:   {"schemaVersion":2,"revision":1,"text":"   three-spaces"}\n\n',
    ]);
  };

  const received = [];
  await stream('/ai/chat/stream', {
    body: { question: '测试空格保留' },
    onEvent: (name, payload) => received.push([name, payload.text]),
  });

  assert.deepEqual(received, [
    ['delta', '  leading '],
    ['delta', ' trailing  '],
    ['delta', '   three-spaces'],
  ]);
});

test('guide-conversation handles SSE v2 reset, clears preview, and drops stale revision frames', async () => {
  const timeline = [];
  const transport = createGuideConversationTransport({
    streamRequest: async (_path, options) => {
      await options.onEvent('started', {
        schemaVersion: 2,
        seq: 1,
        revision: 1,
        conversationId: 'conv-reset-1',
      });
      await options.onEvent('proposal_preview', {
        schemaVersion: 2,
        seq: 2,
        revision: 1,
        conversationId: 'conv-reset-1',
        data: {
          items: [{ skuId: 'sku-preview-1', title: '无糖乌龙茶', priceCent: 450, quantity: 1 }],
          preview: true,
          verificationStage: 'SNAPSHOT',
          commitReady: false,
        },
      });
      await options.onEvent('delta', {
        schemaVersion: 2,
        seq: 3,
        revision: 1,
        conversationId: 'conv-reset-1',
        data: { text: '未核验草稿前缀' },
      });
      await options.onEvent('reset', {
        schemaVersion: 2,
        seq: 4,
        revision: 2,
        conversationId: 'conv-reset-1',
        data: {
          reason: 'JAVA_STREAM_GUARD_ABORTED',
          clearPreview: true,
          replacementText: '安全核验后的正式回复。',
        },
      });
      // 迟到的旧 revision=1 增量、预览与旧 reset 均应被静默丢弃
      await options.onEvent('delta', {
        schemaVersion: 2,
        seq: 5,
        revision: 1,
        conversationId: 'conv-reset-1',
        data: { text: '迟到旧版本垃圾片段' },
      });
      await options.onEvent('proposal_preview', {
        schemaVersion: 2,
        seq: 6,
        revision: 1,
        conversationId: 'conv-reset-1',
        data: { items: [{ skuId: 'sku-stale' }] },
      });
      await options.onEvent('reset', {
        schemaVersion: 2,
        seq: 7,
        revision: 1,
        conversationId: 'conv-reset-1',
        data: { reason: 'STALE', clearPreview: false, replacementText: '不应回退到旧版本' },
      });
      // 新 revision=2 的后续安全增量可继续追加
      await options.onEvent('delta', {
        schemaVersion: 2,
        seq: 8,
        revision: 2,
        conversationId: 'conv-reset-1',
        data: { text: '确认后仅加入购物车。' },
      });
      await options.onEvent('completed', {
        schemaVersion: 2,
        seq: 9,
        revision: 2,
        conversationId: 'conv-reset-1',
        data: {
          conversationId: 'conv-reset-1',
          answer: '安全核验后的正式回复。确认后仅加入购物车。',
        },
      });
    },
  });

  let completedMeta = null;
  const result = await transport.streamTurn({
    question: '推荐茶饮',
    onProposalPreview: (preview) =>
      timeline.push(['preview', preview.items[0].skuId, preview.verificationStage, preview.commitReady]),
    onDelta: (chunk, acc) => timeline.push(['delta', chunk, acc]),
    onReset: (ev) =>
      timeline.push(['reset', ev.revision, ev.reason, ev.clearPreview, ev.streamedText]),
    onCompleted: (ans, meta) => {
      completedMeta = meta;
      timeline.push(['completed', ans.answer, meta.overridden]);
    },
  });

  assert.deepEqual(result, { conversationId: 'conv-reset-1', completed: true, cancelled: false });
  assert.equal(completedMeta.preview, null, 'clearPreview=true 必须清空 latestPreview');
  assert.equal(completedMeta.streamedText, '安全核验后的正式回复。确认后仅加入购物车。');
  assert.deepEqual(timeline, [
    ['preview', 'sku-preview-1', 'SNAPSHOT', false],
    ['delta', '未核验草稿前缀', '未核验草稿前缀'],
    ['reset', 2, 'JAVA_STREAM_GUARD_ABORTED', true, '安全核验后的正式回复。'],
    ['delta', '确认后仅加入购物车。', '安全核验后的正式回复。确认后仅加入购物车。'],
    ['completed', '安全核验后的正式回复。确认后仅加入购物车。', false],
  ]);
});

test('guide-conversation supports clearPreview=false and legacy delta(reset=true) fallback', async () => {
  const resets = [];
  let metaKeep = null;
  const keepPreviewTransport = createGuideConversationTransport({
    streamRequest: async (_path, options) => {
      await options.onEvent('proposal_preview', {
        conversationId: 'conv-keep',
        data: { items: [{ skuId: 'sku-1' }] },
      });
      await options.onEvent('reset', {
        revision: 2,
        conversationId: 'conv-keep',
        data: { reason: 'TEXT_ONLY_FIX', clearPreview: false, replacementText: '保留预览的安全文本' },
      });
      await options.onEvent('completed', {
        conversationId: 'conv-keep',
        data: { conversationId: 'conv-keep', answer: '保留预览的安全文本' },
      });
    },
  });
  await keepPreviewTransport.streamTurn({
    question: '测试保留预览',
    onReset: (ev) => resets.push(ev),
    onCompleted: (_ans, meta) => {
      metaKeep = meta;
    },
  });
  assert.equal(resets.length, 1);
  assert.equal(resets[0].clearPreview, false);
  assert.equal(metaKeep.preview?.items?.length, 1);

  const legacyResets = [];
  const legacyTransport = createGuideConversationTransport({
    streamRequest: async (_path, options) => {
      await options.onEvent('delta', { conversationId: 'conv-legacy', data: { text: '旧前缀' } });
      await options.onEvent('delta', {
        conversationId: 'conv-legacy',
        data: { text: '旧协议回滚文案', reset: true },
      });
      await options.onEvent('completed', {
        conversationId: 'conv-legacy',
        data: { conversationId: 'conv-legacy', answer: '旧协议回滚文案' },
      });
    },
  });
  await legacyTransport.streamTurn({
    question: '兼容旧 delta.reset',
    onReset: (ev) => legacyResets.push(ev),
    onCompleted: () => {},
  });
  assert.equal(legacyResets.length, 1);
  assert.equal(legacyResets[0].streamedText, '旧协议回滚文案');
  assert.equal(legacyResets[0].clearPreview, true);
  assert.equal(legacyResets[0].revision, 2);

  const normalized = normalizeProposalPreview({
    data: { items: [{ skuId: 'sku-snap' }], verificationStage: 'SNAPSHOT', commitReady: false },
  });
  assert.equal(normalized.verificationStage, 'SNAPSHOT');
  assert.equal(normalized.commitReady, false);
});

test('Guide page updates streamingText atomically and clears previewItems on reset without losing turn state', async (t) => {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevLocation = globalThis.location;
  const prevVue = globalThis.Vue;
  const prevFetch = globalThis.fetch;

  globalThis.window = {
    __CAMPUS_TEST_DEMO__: false,
    innerWidth: 1280,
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
    nextTick: async () => {},
    watch: () => {},
    onMounted: () => {},
    onUnmounted: () => {},
    onBeforeUnmount: () => {},
  };

  const { replaceSession, store } = await import('../src/services/store.js');
  const { default: Guide } = await import('../src/pages/Guide.js');

  t.after(() => {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.location = prevLocation;
    globalThis.Vue = prevVue;
    globalThis.fetch = prevFetch;
    resetCsrf();
  });

  resetCsrf();
  replaceSession({ userId: 'u-reset-guide', username: 'resetTester' });

  let pushChunk = null;
  let closeStream = null;
  const streamReady = new Promise((resolve) => {
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith('/auth/csrf')) {
        return new Response(
          JSON.stringify({ code: '0000', data: { headerName: 'X-CSRF-TOKEN', token: 'csrf-r1' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (u.endsWith('/auth/me')) {
        return new Response(JSON.stringify({ code: '0000', data: store.user }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u.includes('/ai/conversations?')) {
        return new Response(JSON.stringify({ code: '0000', data: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u.endsWith('/ai/chat/stream')) {
        const body = new ReadableStream({
          start(controller) {
            pushChunk = (text) => controller.enqueue(encoder.encode(text));
            closeStream = () => controller.close();
            resolve();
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
  });

  const vm = Guide.setup();
  const askPromise = vm.ask('推荐一款无糖茶');
  await streamReady;

  const flush = async () => {
    for (let i = 0; i < 8; i += 1) await new Promise((r) => setTimeout(r, 5));
  };

  pushChunk(
    'event: started\ndata: {"schemaVersion":2,"seq":1,"revision":1,"conversationId":"conv-ui-reset"}\n\n' +
      'event: proposal_preview\ndata: {"schemaVersion":2,"seq":2,"revision":1,"conversationId":"conv-ui-reset","data":{"items":[{"skuId":"sku-draft","title":"临时预览商品","priceCent":500,"quantity":1}],"preview":true,"verificationStage":"SNAPSHOT","commitReady":false}}\n\n' +
      'event: delta\ndata: {"schemaVersion":2,"seq":3,"revision":1,"conversationId":"conv-ui-reset","data":{"text":"草稿文本片段"}}\n\n',
  );
  await flush();
  assert.equal(vm.thinking.value, true);
  assert.equal(vm.streamingText.value, '草稿文本片段');
  assert.equal(vm.previewItems.value.length, 1);

  pushChunk(
    'event: reset\ndata: {"schemaVersion":2,"seq":4,"revision":2,"conversationId":"conv-ui-reset","data":{"reason":"JAVA_STREAM_GUARD_ABORTED","clearPreview":true,"replacementText":"安全替换后的完整文本"}}\n\n',
  );
  await flush();
  assert.equal(vm.thinking.value, true, 'reset 期间气泡保持挂载不闪烁');
  assert.equal(vm.streamingText.value, '安全替换后的完整文本');
  assert.deepEqual(vm.previewItems.value, [], 'clearPreview=true 必须立即清空预览卡片');

  pushChunk(
    'event: completed\ndata: {"schemaVersion":2,"seq":5,"revision":2,"conversationId":"conv-ui-reset","data":{"conversationId":"conv-ui-reset","answer":"安全替换后的完整文本"}}\n\n',
  );
  closeStream();
  await askPromise;

  assert.equal(vm.thinking.value, false);
  assert.equal(vm.messages.value.at(-1).content, '安全替换后的完整文本');
});
