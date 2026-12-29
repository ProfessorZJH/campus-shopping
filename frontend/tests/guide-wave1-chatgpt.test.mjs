import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { registerSfcTestHooks } from './sfc-loader.mjs';

registerSfcTestHooks();

const FRONTEND_SRC_ROOT = fileURLToPath(new URL('../src', import.meta.url));

const {
  buildCancelledAssistantMessage,
  buildImageSearchFollowupPrompt,
  COMPOSER_IMAGE_MAX_BYTES,
  extractCopyableMarkdown,
  parseRichBlocks,
  parseRichInlineSegments,
  readImageFileAsDataUrl,
  shouldShowProactiveProductSkeleton,
  shouldUseCompactCompareStrip,
  stripGenUiMarkupForCopy,
  summarizeCompareMatrixStrip,
  validateComposerImageFile,
} = await import('../src/services/guide-helpers.ts');
const { createBlockStreamPacer } = await import('../src/services/stream-pacer.ts');

function walkFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
}

test('W1-6: parseRichBlocks and parseRichInlineSegments parse full safe Markdown AST with zero HTML execution', () => {
  const md = [
    '## 夜宵搭配方案',
    '### 核心亮点',
    '#### 补充说明',
    '> 优先校内现货，**22:30** 前可凭 `PICK-88` 自提',
    '> 全部为 *0糖清爽* 组合，¥19.50 拿下',
    '---',
    '1. 首选 [[sku:sku-tea|三得利无糖乌龙茶]] ¥5.50，解腻清爽 [[cite:doc-1|北苑自提规则]]',
    '- 搭配 *香脆海苔* 2*3*4 规格不误判斜体，详见 `SKU-SEAWEED`',
    '',
    '| 商品 | 单价 | 推荐理由 |',
    '| :--- | ---: | :---: |',
    '| [[sku:sku-tea|无糖乌龙茶]] | ¥5.50 | **解腻** `0糖` |',
    '| 鲜肉包 | ¥4.00 | *热食充饥* |',
    '',
    '```json',
    '  {"budgetMaxCent": 3000, "sameStore": true}',
    '```',
  ].join('\n');

  const blocks = parseRichBlocks(md);
  assert.deepEqual(
    blocks.map((b) => b.kind),
    ['heading', 'heading', 'heading', 'blockquote', 'hr', 'bullet', 'bullet', 'table', 'code'],
  );

  // Headings
  assert.equal(blocks[0].level, 2);
  assert.equal(blocks[0].raw, '夜宵搭配方案');
  assert.equal(blocks[1].level, 3);
  assert.equal(blocks[2].level, 4);

  // Multi-line blockquote
  assert.equal(blocks[3].lines?.length, 2);
  assert.ok(blocks[3].lines[0].some((s) => s.kind === 'bold' && s.text === '22:30'));
  assert.ok(blocks[3].lines[0].some((s) => s.kind === 'code' && s.text === 'PICK-88'));
  assert.ok(blocks[3].lines[1].some((s) => s.kind === 'italic' && s.text === '0糖清爽'));
  assert.ok(blocks[3].lines[1].some((s) => s.kind === 'price' && s.text === '¥19.50'));

  // Ordered vs unordered list
  assert.equal(blocks[5].ordered, true);
  assert.equal(blocks[5].marker, '1.');
  assert.ok(blocks[5].segments.some((s) => s.kind === 'sku' && s.entityId === 'sku-tea'));
  assert.ok(blocks[5].segments.some((s) => s.kind === 'cite' && s.entityId === 'doc-1'));

  assert.equal(blocks[6].ordered, false);
  assert.equal(blocks[6].marker, '•');
  assert.ok(blocks[6].segments.some((s) => s.kind === 'italic' && s.text === '香脆海苔'));
  assert.ok(blocks[6].segments.some((s) => s.kind === 'text' && s.text.includes('2*3*4')));
  assert.ok(blocks[6].segments.some((s) => s.kind === 'code' && s.text === 'SKU-SEAWEED'));

  // Markdown table with alignments & rich inline segments inside cells
  const table = blocks[7];
  assert.deepEqual(table.alignments, ['left', 'right', 'center']);
  assert.equal(table.headers?.length, 3);
  assert.equal(table.rows?.length, 2);
  assert.equal(table.rows[0][0][0].kind, 'sku');
  assert.equal(table.rows[0][1][0].kind, 'price');
  assert.ok(table.rows[0][2].some((s) => s.kind === 'bold' && s.text === '解腻'));
  assert.ok(table.rows[0][2].some((s) => s.kind === 'code' && s.text === '0糖'));
  assert.ok(table.rows[1][2].some((s) => s.kind === 'italic' && s.text === '热食充饥'));

  // Fenced code block preserves indentation
  const codeBlock = blocks[8];
  assert.equal(codeBlock.language, 'json');
  assert.equal(codeBlock.code, '  {"budgetMaxCent": 3000, "sameStore": true}');

  // XSS payloads remain strictly plain text tokens (zero HTML rendering)
  const xssInput =
    '<script>alert(1)</script> <img src=x onerror=alert(1)> [[sku:<script>|恶意标签]]';
  const xssSegs = parseRichInlineSegments(xssInput);
  assert.equal(
    xssSegs.every((s) => s.kind === 'text'),
    true,
    'HTML tags and angle-bracket SKU payloads must remain inert plain text',
  );
  assert.equal(xssSegs.map((s) => s.text).join(''), xssInput);
});

test('W1-4: stripGenUiMarkupForCopy and extractCopyableMarkdown produce clean Markdown without GenUI noise', () => {
  const raw = [
    '为你推荐 [[sku:sku-1|无糖乌龙茶]]（¥5.50），详见 [[cite:doc-9|北苑门店自提规则]]。',
    ':::ui[proposal_cards]',
    '{"items":[{"skuId":"sku-1"}]}',
    ':::',
    '',
    '',
    '欢迎直接加购。',
  ].join('\n');

  const cleaned = stripGenUiMarkupForCopy(raw);
  assert.equal(
    cleaned,
    '为你推荐 无糖乌龙茶（¥5.50），详见 [北苑门店自提规则]。\n\n欢迎直接加购。',
  );
  assert.equal(cleaned.includes('[[sku:'), false);
  assert.equal(cleaned.includes('[[cite:'), false);
  assert.equal(cleaned.includes(':::'), false);

  const fromBlocks = extractCopyableMarkdown({
    content: 'fallback',
    blocks: [
      { kind: 'markdown', status: 'done', text: '第一段 [[sku:s1|冰美式]]' },
      { kind: 'ui', status: 'hydrated', component: 'proposal_cards' },
      { kind: 'markdown', status: 'done', text: '第二段 [[cite:c1|营业说明]]' },
    ],
  });
  assert.equal(fromBlocks, '第一段 冰美式\n\n第二段 [营业说明]');
});

test('W1-5: shouldShowProactiveProductSkeleton distinguishes shopping queries from order/policy/chat queries', () => {
  // Shopping & mixed queries -> true
  assert.equal(shouldShowProactiveProductSkeleton('预算30元以内，帮我推荐泡面和无糖乌龙茶'), true);
  assert.equal(
    shouldShowProactiveProductSkeleton(
      '预算20元以内推荐无糖乌龙茶或美式咖啡，顺便问自提几点关门？',
    ),
    true,
  );
  assert.equal(shouldShowProactiveProductSkeleton('帮我横向对比几款热门零食哪款划算'), true);
  assert.equal(shouldShowProactiveProductSkeleton('宿舍熬夜解馋来点什么'), true);

  // Order status, policy-only, greeting, empty -> false
  assert.equal(shouldShowProactiveProductSkeleton('帮我看看我的订单备好货了吗？'), false);
  assert.equal(shouldShowProactiveProductSkeleton('查订单进度和取件码是多少'), false);
  assert.equal(shouldShowProactiveProductSkeleton('北苑门店自提几点关门？'), false);
  assert.equal(shouldShowProactiveProductSkeleton('校内自提退货售后规则是什么？'), false);
  assert.equal(shouldShowProactiveProductSkeleton('营业时间到几点'), false);
  assert.equal(shouldShowProactiveProductSkeleton('你好！'), false);
  assert.equal(shouldShowProactiveProductSkeleton('   '), false);
});

test('W1-5: shouldUseCompactCompareStrip deduplicates stacked card+matrix while preserving standalone compare_matrix', () => {
  const compareBlock = {
    id: 'blk-cmp-1',
    kind: 'ui',
    component: 'compare_matrix',
    status: 'hydrated',
    props: {
      winnerSkuId: 'sku-b',
      items: [
        { skuId: 'sku-a', title: '无糖乌龙茶', priceCent: 550, badge: '低价优选' },
        { skuId: 'sku-b', title: '冰美式咖啡', priceCent: 990, badge: '综合优选' },
        { skuId: 'sku-c', title: '低脂燕麦粥', priceCent: 680 },
      ],
    },
  };
  const proposalBlock = {
    id: 'blk-prop-1',
    kind: 'ui',
    component: 'proposal_cards',
    status: 'hydrated',
    props: { items: [{ skuId: 'sku-a' }, { skuId: 'sku-b' }] },
  };

  // Both present -> compact strip enabled
  assert.equal(shouldUseCompactCompareStrip([compareBlock, proposalBlock]), true);

  // Standalone compare_matrix (without proposal_cards) -> keep full inline table!
  assert.equal(
    shouldUseCompactCompareStrip([{ id: 'md-0', kind: 'markdown', status: 'done' }, compareBlock]),
    false,
  );

  // Dropped proposal_cards does not trigger compact strip
  assert.equal(
    shouldUseCompactCompareStrip([compareBlock, { ...proposalBlock, status: 'dropped' }]),
    false,
  );

  const summary = summarizeCompareMatrixStrip(compareBlock);
  assert.ok(summary);
  assert.equal(summary.count, 3);
  assert.equal(summary.winnerTitle, '冰美式咖啡');
  assert.equal(summary.priceRangeText, '¥5.50–¥9.90');
  assert.equal(
    summary.summaryText,
    '已参数对比 3 款商品 · 综合优选：冰美式咖啡 · 价格区间 ¥5.50–¥9.90',
  );

  const samePriceSummary = summarizeCompareMatrixStrip({
    props: {
      items: [
        { skuId: 's1', title: '原味豆浆', priceCent: 500 },
        { skuId: 's2', title: '黑豆豆浆', priceCent: 500 },
      ],
    },
  });
  assert.equal(samePriceSummary?.priceRangeText, '¥5');
});

test('W1-3: buildCancelledAssistantMessage preserves partial text/hydrated blocks and strips skeletons', () => {
  const withPartial = buildCancelledAssistantMessage({
    id: 'cancel-1',
    streamedText: '已为你核验两款无糖茶：',
    streamedBlocks: [
      { id: 'md-0', kind: 'markdown', text: '已为你核验两款无糖茶：', status: 'streaming' },
      { id: 'ui-sk', kind: 'ui', component: 'proposal_cards', status: 'skeleton' },
      {
        id: 'ui-bm',
        kind: 'ui',
        component: 'budget_meter',
        status: 'hydrated',
        props: { budgetMaxCent: 2000 },
      },
      { id: 'ui-drop', kind: 'ui', component: 'compare_matrix', status: 'dropped' },
    ],
    questionText: '20元内买无糖茶',
    time: '23:30',
  });
  assert.equal(withPartial.cancelled, true);
  assert.equal(withPartial.streamingReveal, false);
  assert.equal(withPartial.content, '已为你核验两款无糖茶：');
  assert.deepEqual(
    withPartial.blocks.map((b) => b.id),
    ['md-0', 'ui-bm'],
  );
  assert.equal(withPartial.blocks[0].status, 'done');

  const emptyCancel = buildCancelledAssistantMessage({
    id: 'cancel-empty',
    streamedText: '   ',
    streamedBlocks: [{ id: 'ui-sk', kind: 'ui', component: 'proposal_cards', status: 'skeleton' }],
    questionText: '推荐零食',
    time: '23:31',
  });
  assert.equal(emptyCancel.cancelled, true);
  assert.equal(emptyCancel.content, '已停止生成。');
  assert.deepEqual(emptyCancel.blocks, []);
});

test('W1-7: validateComposerImageFile, readImageFileAsDataUrl, and buildImageSearchFollowupPrompt validate MIME/size and build prompts', async (t) => {
  assert.equal(validateComposerImageFile(null).valid, false);
  assert.equal(validateComposerImageFile({ type: 'image/jpeg', size: 120_000 }).valid, true);
  assert.equal(
    validateComposerImageFile({ type: 'image/png', size: COMPOSER_IMAGE_MAX_BYTES }).valid,
    true,
  );
  assert.equal(validateComposerImageFile({ type: 'image/webp', size: 1024 }).valid, true);
  assert.equal(validateComposerImageFile({ type: 'image/gif', size: 1024 }).valid, true);
  assert.equal(validateComposerImageFile({ type: '', name: 'snack.JPG', size: 2048 }).valid, true);

  const tooBig = validateComposerImageFile({
    type: 'image/png',
    size: COMPOSER_IMAGE_MAX_BYTES + 1,
  });
  assert.equal(tooBig.valid, false);
  assert.ok(tooBig.error.includes('2MB'));

  const zeroSize = validateComposerImageFile({ type: 'image/png', size: 0 });
  assert.equal(zeroSize.valid, false);

  const badMime = validateComposerImageFile({ type: 'application/pdf', size: 1024 });
  assert.equal(badMime.valid, false);
  assert.ok(badMime.error.includes('JPG'));

  const svgMime = validateComposerImageFile({ type: 'image/svg+xml', size: 512 });
  assert.equal(svgMime.valid, false);

  // readImageFileAsDataUrl with mocked FileReader
  const prevFileReader = globalThis.FileReader;
  t.after(() => {
    globalThis.FileReader = prevFileReader;
  });
  globalThis.FileReader = class FakeFileReader {
    readAsDataURL() {
      this.result = 'data:image/png;base64,iVBORw0KGgo=';
      this.onload?.();
    }
  };
  const parsed = await readImageFileAsDataUrl({
    name: 'oolong.png',
    type: 'image/png',
    size: 128,
  });
  assert.equal(parsed.dataUrl, 'data:image/png;base64,iVBORw0KGgo=');
  assert.equal(parsed.base64, 'iVBORw0KGgo=');
  assert.equal(parsed.filename, 'oolong.png');
  assert.equal(parsed.contentType, 'image/png');

  // Prompt composition
  assert.equal(
    buildImageSearchFollowupPrompt(
      { recognizedName: '三得利无糖乌龙茶', keywords: ['乌龙茶', '无糖', '三得利无糖乌龙茶'] },
      '20元内找这款替代',
    ),
    '20元内找这款替代（图片识别商品：三得利无糖乌龙茶，关键词：乌龙茶、无糖）',
  );
  assert.equal(
    buildImageSearchFollowupPrompt({ recognizedName: '生椰拿铁', keywords: ['冰饮'] }, ''),
    '帮我找校内现货「生椰拿铁」（冰饮）并推荐高性价比搭配',
  );
});

test('W1-1: createBlockStreamPacer smoothly paces markdown blocks across rAF frames and passes UI blocks immediately', (t) => {
  const prevWindow = globalThis.window;
  const rafQueue = [];
  let nextRafId = 1;
  globalThis.window = {
    requestAnimationFrame(cb) {
      const id = nextRafId++;
      rafQueue.push({ id, cb });
      return id;
    },
    cancelAnimationFrame(id) {
      const idx = rafQueue.findIndex((item) => item.id === id);
      if (idx >= 0) rafQueue.splice(idx, 1);
    },
  };
  t.after(() => {
    globalThis.window = prevWindow;
  });

  const frames = [];
  let completedBlocks = null;
  const pacer = createBlockStreamPacer({
    maxFinishFrames: 6,
    onUpdate: (blocks) => frames.push(blocks),
    onComplete: (blocks) => {
      completedBlocks = blocks;
    },
  });

  pacer.pushBlocks([
    {
      id: 'blk-md-0',
      kind: 'markdown',
      text: '为你核验了三家校内自提点的无糖乌龙茶现货与价格。',
      status: 'streaming',
    },
    { id: 'blk-ui-1', kind: 'ui', component: 'proposal_cards', status: 'skeleton' },
  ]);

  // Initial push renders UI skeleton immediately while markdown starts progressively
  assert.equal(frames[0].length, 2);
  assert.equal(frames[0][1].status, 'skeleton');
  assert.equal(frames[0][0].text.length, 0);
  assert.equal(pacer.isActive(), true);

  // Advance 2 frames -> partial text revealed progressively (not all at once)
  for (let i = 0; i < 2 && rafQueue.length > 0; i += 1) {
    rafQueue.shift().cb();
  }
  const midSnap = pacer.getDisplayedBlocks();
  assert.ok(midSnap[0].text.length > 0);
  assert.ok(midSnap[0].text.length < '为你核验了三家校内自提点的无糖乌龙茶现货与价格。'.length);
  assert.equal(midSnap[0].status, 'streaming');

  // Seed a finish pacer from midSnap (even if server renames blk-md-0 -> blk-final-0!) -> zero blank reset
  const finishPacer = createBlockStreamPacer({
    maxFinishFrames: 6,
    onUpdate: () => {},
    onComplete: (blocks) => {
      completedBlocks = blocks;
    },
  });
  finishPacer.seedDisplayed(midSnap);
  finishPacer.finish([
    {
      id: 'blk-final-0',
      kind: 'markdown',
      text: '为你核验了三家校内自提点的无糖乌龙茶现货与价格。',
      status: 'done',
    },
    {
      id: 'blk-ui-1',
      kind: 'ui',
      component: 'proposal_cards',
      status: 'hydrated',
      props: { items: [{ skuId: 'sku-1' }] },
    },
  ]);
  assert.equal(
    finishPacer.getDisplayedBlocks()[0].text.length,
    midSnap[0].text.length,
    'finish handoff must start from exact already-revealed prefix without snapping to 0',
  );
  assert.equal(finishPacer.getDisplayedBlocks()[1].status, 'hydrated');

  let guard = 0;
  while (rafQueue.length > 0 && guard < 30) {
    rafQueue.shift().cb();
    guard += 1;
  }
  assert.ok(completedBlocks);
  assert.equal(completedBlocks[0].text, '为你核验了三家校内自提点的无糖乌龙茶现货与价格。');
  assert.equal(completedBlocks[0].status, 'done');

  // Reset flushes immediately
  pacer.reset([{ id: 'blk-r0', kind: 'markdown', text: '重置后的安全文本', status: 'done' }]);
  assert.equal(pacer.getDisplayedBlocks()[0].text, '重置后的安全文本');
  assert.equal(pacer.isActive(), false);
});

test('W1-3/W1-4/W1-7: Guide.vue non-destructive cancelTurn preserves user message & draft, and image attachment chains image-search -> ask', async (t) => {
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

  const { resetCsrf } = await import('../src/services/api.js');
  const { replaceSession, store } = await import('../src/services/store.js');
  const { default: Guide } = await import('../src/pages/Guide.vue');

  t.after(() => {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.location = prevLocation;
    globalThis.Vue = prevVue;
    globalThis.fetch = prevFetch;
    resetCsrf();
  });

  resetCsrf();
  replaceSession({ userId: 'u-wave1', username: 'wave1User' });

  const encoder = new TextEncoder();
  let pushChunk = null;
  let cancelApiCalled = false;
  let imageSearchBody = null;
  const streamQuestions = [];
  let streamOpenResolve = null;
  const streamOpened = new Promise((r) => {
    streamOpenResolve = r;
  });

  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/auth/csrf')) {
      return new Response(
        JSON.stringify({ code: '0000', data: { headerName: 'X-CSRF-TOKEN', token: 'csrf-w1' } }),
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
    if (u.endsWith('/turn/cancel')) {
      cancelApiCalled = true;
      return new Response(JSON.stringify({ code: '0000', data: { status: 'CANCEL_REQUESTED' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.endsWith('/ai/image-search')) {
      imageSearchBody = JSON.parse(String(init.body || '{}'));
      return new Response(
        JSON.stringify({
          code: '0000',
          data: {
            mode: 'VISION_LLM',
            recognizedName: '东方树叶茉莉花茶',
            keywords: ['无糖茶', '500ml'],
            products: [],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (u.endsWith('/ai/chat/stream')) {
      const parsedBody = JSON.parse(String(init.body || '{}'));
      streamQuestions.push(parsedBody.question);
      if (streamQuestions.length === 1) {
        // First call: stall after emitting partial delta so grace timer aborts cleanly
        const body = new ReadableStream({
          start(controller) {
            pushChunk = (txt) => controller.enqueue(encoder.encode(txt));
            init.signal?.addEventListener('abort', () => {
              controller.error(new DOMException('aborted', 'AbortError'));
            });
            streamOpenResolve();
          },
        });
        return new Response(body, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
        });
      }
      const sse =
        'event: started\ndata: {"schemaVersion":2,"seq":1,"revision":1,"conversationId":"conv-w1"}\n\n' +
        'event: completed\ndata: {"schemaVersion":2,"seq":2,"revision":1,"conversationId":"conv-w1","data":{"conversationId":"conv-w1","answer":"已为你找到同款现货。"}}\n\n';
      return new Response(sse, {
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
  const askPending = vm.ask('预算20元推荐无糖茶');
  await streamOpened;

  pushChunk(
    'event: started\ndata: {"schemaVersion":2,"seq":1,"revision":1,"conversationId":"conv-w1"}\n\n' +
      'event: block_start\ndata: {"schemaVersion":2,"seq":2,"revision":1,"conversationId":"conv-w1","data":{"blockId":"md-0","index":0,"kind":"markdown","status":"streaming"}}\n\n' +
      'event: block_delta\ndata: {"schemaVersion":2,"seq":3,"revision":1,"conversationId":"conv-w1","data":{"blockId":"md-0","index":0,"kind":"markdown","text":"已筛选出部分校内无糖茶"}}\n\n',
  );
  for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 5));

  // User starts typing next follow-up while AI is still generating (non-blocking composer)
  vm.input.value = '下一句追问草稿';
  await vm.cancelTurn();
  await askPending;

  assert.equal(cancelApiCalled, true);
  assert.equal(vm.thinking.value, false);
  assert.equal(
    vm.input.value,
    '下一句追问草稿',
    'cancelTurn must NOT overwrite user composer draft',
  );
  assert.equal(
    vm.messages.value.length,
    2,
    'user prompt + partial cancelled assistant message kept',
  );
  assert.equal(vm.messages.value[0].role, 'user');
  assert.equal(vm.messages.value[0].content, '预算20元推荐无糖茶');
  assert.equal(vm.messages.value[1].role, 'assistant');
  assert.equal(vm.messages.value[1].cancelled, true);
  assert.equal(vm.messages.value[1].content, '已筛选出部分校内无糖茶');

  // W1-4: Regenerate re-submits preceding user prompt non-destructively
  await vm.regenerateTurn(1);
  assert.equal(streamQuestions.at(-1), '预算20元推荐无糖茶');
  assert.equal(vm.messages.value.length, 4);

  // W1-7: Attach image + submit calls /ai/image-search and chains into ask() with thumbnail badge
  vm.onAttachImage({
    dataUrl: 'data:image/png;base64,AAAA',
    base64: 'AAAA',
    filename: 'tea.png',
    contentType: 'image/png',
  });
  vm.input.value = '20元内找同款';
  await vm.handleComposerSubmit();

  assert.ok(imageSearchBody);
  assert.equal(imageSearchBody.base64, 'AAAA');
  assert.equal(imageSearchBody.hint, '20元内找同款');
  assert.equal(vm.attachedImage.value, null);
  assert.ok(streamQuestions.at(-1).includes('东方树叶茉莉花茶'));
  const imgUserMsg = vm.messages.value.find((m) => m.role === 'user' && m.attachment?.dataUrl);
  assert.ok(imgUserMsg);
  assert.equal(imgUserMsg.attachment.recognizedName, '东方树叶茉莉花茶');
});

test('Wave 1 absolute invariants: zero v-html, zero #ff5000, prose 16px/1.74, and mobile inline citation bugfix', () => {
  const srcFiles = walkFiles(FRONTEND_SRC_ROOT);
  const vHtmlViolations = [];
  for (const file of srcFiles) {
    const text = readFileSync(file, 'utf8');
    if (/\bv-html\b/.test(text)) vHtmlViolations.push(file);
  }
  assert.deepEqual(vHtmlViolations, [], 'ZERO v-html allowed anywhere in frontend/src/');

  const guideCss = readFileSync(join(FRONTEND_SRC_ROOT, 'styles', 'guide.css'), 'utf8');
  assert.equal(guideCss.toLowerCase().includes('#ff5000'), false, 'ZERO #ff5000 in guide.css');
  assert.ok(guideCss.includes('.chat-prose'), 'guide.css must style .chat-prose');
  assert.ok(guideCss.includes('font-size: 16px;'), '.chat-prose lifted to 16px');
  assert.ok(guideCss.includes('line-height: 1.74;'), '.chat-prose lifted to line-height 1.74');
  assert.ok(guideCss.includes('@keyframes aiDotPulse'), 'ChatGPT pulsing dot animation present');
  assert.ok(guideCss.includes('@keyframes genuiReveal'), 'GenUI reveal entrance animation present');

  // Verify mobile <= 768px rule no longer bloats .ai-inline-cite-chip or .ai-inline-sku-chip into 36px boxes
  const mobileBlock = guideCss.split('@media (max-width: 768px)')[1] || '';
  assert.ok(mobileBlock.length > 0);
  const firstTouchRule = mobileBlock.split('min-height: 36px;')[0] || '';
  assert.equal(
    firstTouchRule.includes('.ai-inline-sku-chip'),
    false,
    '.ai-inline-sku-chip must be excluded from 36px mobile block-button rule',
  );
  const squareTouchRule =
    mobileBlock.split('width: 36px;')[0]?.split('min-width: 36px;').at(-1) || '';
  assert.equal(
    squareTouchRule.includes('.ai-inline-cite-chip'),
    false,
    '.ai-inline-cite-chip must be excluded from 36x36px mobile square-button rule',
  );
  assert.ok(
    mobileBlock.includes('.guide-chatgpt-shell .ai-inline-cite-chip') &&
      mobileBlock.includes('height: 18px;'),
    'mobile inline citation pill must remain compact (~18px)',
  );
});

test('W1-8: createBlockStreamPacer normalizes 144Hz speed, preserves progress on reconcile, and reveals UI sequentially', (t) => {
  const prevWindow = globalThis.window;
  const rafQueue = [];
  let nextRafId = 1;
  globalThis.window = {
    requestAnimationFrame(cb) {
      const id = nextRafId++;
      rafQueue.push({ id, cb });
      return id;
    },
    cancelAnimationFrame(id) {
      const idx = rafQueue.findIndex((item) => item.id === id);
      if (idx >= 0) rafQueue.splice(idx, 1);
    },
  };
  t.after(() => {
    globalThis.window = prevWindow;
  });

  const snapshots = [];
  let doneBlocks = null;
  const pacer = createBlockStreamPacer({
    maxFinishMs: 1800,
    sequentialUiReveal: true,
    uiRevealStaggerMs: 120,
    onUpdate: (blocks) => snapshots.push(blocks),
    onComplete: (blocks) => {
      doneBlocks = blocks;
    },
  });

  const mdText = '已为你核验南门与学一门店的提神饮品现货，预算三十元以内推荐两款性价比最高的组合。';
  pacer.pushBlocks([
    { id: 'blk-md-0', kind: 'markdown', text: mdText, status: 'streaming' },
    {
      id: 'blk-ui-1',
      kind: 'ui',
      component: 'proposal_cards',
      status: 'hydrated',
      props: { items: [{ skuId: 'sku-1' }] },
    },
    {
      id: 'blk-ui-2',
      kind: 'ui',
      component: 'compare_matrix',
      status: 'hydrated',
      props: { items: [{ skuId: 'sku-1' }] },
    },
  ]);

  // Sequential mode hides hydrated UI blocks until preceding markdown finishes typing
  assert.equal(snapshots[0].length, 1);
  assert.equal(snapshots[0][0].kind, 'markdown');
  assert.equal(snapshots[0][0].text.length, 0);

  // Simulate 20 frames on a 144Hz monitor (~7ms per frame = ~140ms total):
  // must reveal progressively (~8-14 chars), NOT snap/finish the entire 42-char paragraph!
  let now = 1000;
  for (let i = 0; i < 20 && rafQueue.length > 0; i += 1) {
    now += 7;
    rafQueue.shift().cb(now);
  }
  const mid144 = pacer.getDisplayedBlocks();
  assert.equal(mid144.length, 1, 'hydrated UI blocks still wait for markdown to finish typing');
  assert.ok(mid144[0].text.length >= 4 && mid144[0].text.length < mdText.length);

  // Reconcile (e.g. BLOCKS_RECONCILED) must preserve already-typed progress instead of snapping to 100%
  const beforeReconcileLen = mid144[0].text.length;
  pacer.reconcile([
    { id: 'blk-final-0', kind: 'markdown', text: mdText + '确认后仅加入购物车。', status: 'done' },
    {
      id: 'blk-ui-1',
      kind: 'ui',
      component: 'proposal_cards',
      status: 'hydrated',
      props: { items: [{ skuId: 'sku-1' }] },
    },
    {
      id: 'blk-ui-2',
      kind: 'ui',
      component: 'compare_matrix',
      status: 'hydrated',
      props: { items: [{ skuId: 'sku-1' }] },
    },
  ]);
  const afterReconcile = pacer.getDisplayedBlocks();
  assert.equal(
    afterReconcile[0].text.length,
    beforeReconcileLen,
    'reconcile must keep typing smoothly from already-revealed prefix without snapping to 100%',
  );
  assert.equal(pacer.isActive(), true);

  // Drive finish until completion at 60Hz (~16.67ms/frame) and verify sequential UI stagger
  pacer.finish([
    { id: 'blk-final-0', kind: 'markdown', text: mdText + '确认后仅加入购物车。', status: 'done' },
    {
      id: 'blk-ui-1',
      kind: 'ui',
      component: 'proposal_cards',
      status: 'hydrated',
      props: { items: [{ skuId: 'sku-1' }] },
    },
    {
      id: 'blk-ui-2',
      kind: 'ui',
      component: 'compare_matrix',
      status: 'hydrated',
      props: { items: [{ skuId: 'sku-1' }] },
    },
  ]);
  let sawOneUiOnly = false;
  let guard = 0;
  while (rafQueue.length > 0 && guard < 300) {
    now += 16.67;
    rafQueue.shift().cb(now);
    const cur = pacer.getDisplayedBlocks();
    if (cur.length === 2 && cur[1].id === 'blk-ui-1') sawOneUiOnly = true;
    guard += 1;
  }
  assert.equal(sawOneUiOnly, true, 'UI blocks must stagger in one by one after markdown completes');
  assert.ok(doneBlocks && doneBlocks.length === 3);
  assert.equal(doneBlocks[0].text, mdText + '确认后仅加入购物车。');
  assert.equal(doneBlocks[0].status, 'done');
});

test('W1-9: createBlockStreamPacer mounts live streaming intelligent_ui immediately without waiting for lead typewriter', (t) => {
  const prevWindow = globalThis.window;
  const rafQueue = [];
  let nextRafId = 1;
  globalThis.window = {
    requestAnimationFrame(cb) {
      const id = nextRafId++;
      rafQueue.push({ id, cb });
      return id;
    },
    cancelAnimationFrame(id) {
      const idx = rafQueue.findIndex((item) => item.id === id);
      if (idx >= 0) rafQueue.splice(idx, 1);
    },
  };
  t.after(() => {
    globalThis.window = prevWindow;
  });

  const snapshots = [];
  const pacer = createBlockStreamPacer({
    maxFinishMs: 1800,
    sequentialUiReveal: true,
    uiRevealStaggerMs: 140,
    onUpdate: (blocks) => snapshots.push(blocks),
  });

  pacer.pushBlocks([
    {
      id: 'blk-md-lead',
      kind: 'markdown',
      text: '已按预算筛选校内现货组合，可在下方实时调节件数与预算。',
      status: 'streaming',
    },
    {
      id: 'blk-iui-live',
      kind: 'ui',
      component: 'intelligent_ui',
      status: 'hydrated',
      props: { openui: 'root = Col([mainCard])\n', streaming: true },
    },
    {
      id: 'blk-md-tail',
      kind: 'markdown',
      text: '收尾说明等待画布流结束后再出现。',
      status: 'streaming',
    },
  ]);

  // Frame 0: intelligent_ui mounts IMMEDIATELY alongside lead markdown, while tail markdown waits
  const first = snapshots[snapshots.length - 1];
  assert.equal(first.length, 2);
  assert.equal(first[0].id, 'blk-md-lead');
  assert.equal(first[1].id, 'blk-iui-live');
});
