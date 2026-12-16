import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { registerSfcTestHooks } from './sfc-loader.mjs';

registerSfcTestHooks();

const FRONTEND_ROOT = fileURLToPath(new URL('..', import.meta.url));
const FRONTEND_SRC_ROOT = fileURLToPath(new URL('../src', import.meta.url));
const BUILD_SCRIPT = fileURLToPath(new URL('../scripts/build.mjs', import.meta.url));

function buildIsolatedBundle(t) {
  const outDir = mkdtempSync(join(tmpdir(), 'campus-phase4b-gate-'));
  t.after(() => {
    rmSync(outDir, { recursive: true, force: true });
  });
  execFileSync(process.execPath, [BUILD_SCRIPT, `--out=${outDir}`], {
    cwd: FRONTEND_ROOT,
    stdio: 'pipe',
  });
  return outDir;
}

const { AI_STREAM_SCHEMA_VERSION, createAiStreamClient, normalizeAiStreamReset } =
  await import('../src/services/ai-stream-client.ts');
const { createTypedApiClient, resolveTypedApiPath } = await import('../src/api/typed-client.ts');

function walkFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
}

test('Phase 4B permanent gate: zero Vue pages/components instantiate raw createRealtimeClient and OpenAPI generated.ts exists', (t) => {
  const srcRoot = FRONTEND_SRC_ROOT;
  const vueFiles = walkFiles(srcRoot).filter((f) => f.endsWith('.vue'));
  assert.ok(vueFiles.length >= 25, 'expected SFC pages and components under frontend/src');

  const directViolations = [];
  for (const file of vueFiles) {
    const content = readFileSync(file, 'utf8');
    if (/\bcreateRealtimeClient\b/.test(content)) {
      directViolations.push(file);
    }
  }
  assert.deepEqual(
    directViolations,
    [],
    'ADR-04 / Phase 4B: 所有 Vue 组件与页面必须通过共享 realtimeHub 订阅，禁止直接创建重复 createRealtimeClient 连接',
  );

  const generatedTs = readFileSync(join(srcRoot, 'api', 'generated.ts'), 'utf8');
  assert.ok(generatedTs.startsWith('/* AUTO-GENERATED FROM docs/api/openapi.json'));
  assert.ok(generatedTs.includes('export interface ApiEndpoints'));

  for (const barrel of ['api/index.ts', 'shared/index.ts', 'features/index.ts']) {
    const barrelContent = readFileSync(join(srcRoot, barrel), 'utf8');
    assert.ok(barrelContent.includes('export '), `missing exports in ${barrel}`);
  }

  // 品牌统一与顶部导航去重门禁：禁止 TAOBAO CAMPUS 残余与顶部工具条重复主导航入口。
  const shellSrc = readFileSync(join(srcRoot, 'components', 'ConsumerShell.vue'), 'utf8');
  assert.ok(shellSrc.includes('LIME CAMPUS'), 'ConsumerShell must use unified LIME CAMPUS brand');
  assert.ok(
    !shellSrc.includes('TAOBAO CAMPUS'),
    'ConsumerShell must not contain legacy TAOBAO CAMPUS',
  );
  const utilRightBlock = shellSrc.split('class="bt-utility-right"')[1]?.split('</header>')[0] || '';
  assert.ok(
    !utilRightBlock.includes('href="#/orders"') && !utilRightBlock.includes('href="#/ai"'),
    'Top utility bar must not duplicate Orders / AI Guide main navigation links',
  );

  // 首屏即时零售门禁：压缩 AI 场景直达条与无省略门店条，商品目录优先进入首屏。
  const bannerSrc = readFileSync(join(srcRoot, 'components', 'HomeDiscoveryBanner.vue'), 'utf8');
  assert.ok(
    bannerSrc.includes('CAMPUS_AI_QUICK_PROMPTS') && bannerSrc.includes('campus-command-bar'),
  );
  const homeSrc = readFileSync(join(srcRoot, 'pages', 'Home.vue'), 'utf8');
  assert.ok(homeSrc.includes('is-soldout-card') && homeSrc.includes('已售罄'));
  const guideSrc = readFileSync(join(srcRoot, 'pages', 'Guide.vue'), 'utf8');
  assert.ok(
    guideSrc.includes('ask(incomingPrompt)') && !guideSrc.includes('send(incomingPrompt)'),
    'Guide.vue must auto-submit homepage handoff prompt via ask(), never undefined send()',
  );
  assert.ok(
    guideSrc.includes('if (!store.user)'),
    'Guide.vue must retain pending homepage prompt draft across guest login remount',
  );
  // 交付态构建产物安全门禁：dist/src 仅允许保留压缩样式模块，严禁残留 .vue/.ts/.js 原始源码。
  const buildOut = buildIsolatedBundle(t);
  const leakedStaticSources = walkFiles(join(buildOut, 'src')).filter((f) =>
    /\.(?:vue|ts|js|mjs|cjs)$/i.test(f),
  );
  assert.deepEqual(
    leakedStaticSources,
    [],
    'A3 安全门禁: 构建产物 dist/src 不得包含原始 .vue/.ts/.js 前端源码',
  );
  const builtThemes = readdirSync(join(buildOut, 'src', 'styles', 'themes')).sort();
  assert.deepEqual(builtThemes, [
    'admin-arco.css',
    'admin-meituan.css',
    'consumer-jd.css',
    'consumer-xiaohongshu.css',
    'consumer-youpin.css',
  ]);
});

test('AiStreamClient v2 enforces schemaVersion=2, monotonic revision, atomic reset with clearPreview, and drops stale deltas', async () => {
  const resets = [];
  const deltas = [];
  const previews = [];
  let completedPayload = null;

  const client = createAiStreamClient({
    request: async () => null,
    streamRequest: async (_path, { onEvent }) => {
      await onEvent('proposal_preview', {
        conversationId: 'conv-v2',
        revision: 1,
        items: [
          {
            skuId: 'sku-bad',
            title: '旧预览',
            specKey: '默认',
            priceCent: 999,
            quoteVersion: 1,
            quantity: 1,
            merchantId: 'm1',
            imageUrl: '',
          },
        ],
      });
      await onEvent('delta', { schemaVersion: 2, revision: 1, text: '未审草稿' });
      await onEvent('reset', {
        schemaVersion: 2,
        revision: 2,
        clearPreview: true,
        replacementText: '已复核安全回答',
        reason: 'SENSITIVE_DELTA_WINDOW',
      });
      // 陈旧 revision=1 的 delta 与 proposal_preview 必须被严格丢弃。
      await onEvent('delta', { schemaVersion: 2, revision: 1, text: '陈旧分片必须丢弃' });
      await onEvent('proposal_preview', {
        conversationId: 'conv-v2',
        revision: 1,
        items: [
          {
            skuId: 'sku-stale',
            title: '陈旧预览',
            specKey: '默认',
            priceCent: 999,
            quoteVersion: 1,
            quantity: 1,
            merchantId: 'm1',
            imageUrl: '',
          },
        ],
      });
      await onEvent('delta', { schemaVersion: 2, revision: 2, text: '（已校验库存）' });
      await onEvent('completed', {
        data: {
          conversationId: 'conv-v2',
          answer: '已复核安全回答（已校验库存）',
          mode: 'LLM',
          retrievalMode: 'REMOTE_EMBEDDING',
          warning: null,
          citations: [],
          proposal: null,
          latencyMs: 42,
        },
      });
    },
  });

  assert.equal(client.schemaVersion, AI_STREAM_SCHEMA_VERSION);
  const res = await client.streamTurn({
    question: '推荐无糖茶',
    onProposalPreview: (p) => previews.push(p),
    onDelta: (chunk, acc) => deltas.push([chunk, acc]),
    onReset: (evt) => resets.push(evt),
    onCompleted: (payload) => {
      completedPayload = payload;
    },
  });

  assert.equal(res.completed, true);
  assert.equal(previews.length, 1);
  assert.equal(resets.length, 1);
  assert.deepEqual(resets[0], {
    schemaVersion: 2,
    revision: 2,
    clearPreview: true,
    replacementText: '已复核安全回答',
    streamedText: '已复核安全回答',
    reason: 'SENSITIVE_DELTA_WINDOW',
  });
  assert.deepEqual(deltas, [
    ['未审草稿', '未审草稿'],
    ['（已校验库存）', '已复核安全回答（已校验库存）'],
  ]);
  assert.equal(completedPayload.answer, '已复核安全回答（已校验库存）');

  assert.equal(normalizeAiStreamReset({ reason: 'TEST' }).schemaVersion, 2);
  assert.equal(normalizeAiStreamReset({ reason: 'TEST' }).clearPreview, true);
});

test('Phase C3 permanent gate: lazy route code-splitting caps entry bundle and typedApi enforces OpenAPI paths', async (t) => {
  const buildOut = buildIsolatedBundle(t);
  const entryBundle = join(buildOut, 'ui.bundle.js');
  const entryBytes = statSync(entryBundle).size;
  assert.ok(
    entryBytes < 420 * 1024,
    `C3-A 拆包门禁: 首屏 ui.bundle.js 不得重新膨胀回 750KB 单体，当前=${entryBytes} bytes`,
  );
  const chunksDir = join(buildOut, 'chunks');
  const chunkFiles = readdirSync(chunksDir);
  assert.ok(chunkFiles.includes('Platform.js'), '后台 Platform 页必须拆分独立懒加载 chunk');
  assert.ok(chunkFiles.includes('MerchantOps.js'), '后台 MerchantOps 页必须拆分独立懒加载 chunk');
  assert.ok(chunkFiles.includes('Guide.js'), 'AI 导购页必须拆分独立懒加载 chunk');

  // C3-C: OpenAPI 强类型客户端路径参数编码、必填参数拒绝与传输透传验证。
  assert.equal(
    resolveTypedApiPath('/api/v1/products/{productId}/favorite', { productId: 'p/1 2' }),
    '/products/p%2F1%202/favorite',
  );
  assert.throws(
    () => resolveTypedApiPath('/api/v1/products/{productId}/favorite', { productId: '' }),
    /缺少必填路径参数/,
  );
  const captured = [];
  const client = createTypedApiClient(async (path, opts) => {
    captured.push({ path, opts });
    return { favorited: true };
  });
  const res = await client.post('/api/v1/products/{productId}/favorite', {
    params: { productId: 'prod-1' },
  });
  assert.deepEqual(res, { favorited: true });
  assert.deepEqual(captured, [{ path: '/products/prod-1/favorite', opts: { method: 'POST' } }]);

  // 路由懒加载竞态回归：首页 loadPublic() 会向 store.merchants 写入公开商户，进入 /merchant/** 时
  // 若 store.merchantId 仍为空，App.vue 必须在阻塞门禁内等待 /workspace，避免异步页面提前挂载并抢占 merchantEpoch。
  const appVueSource = readFileSync(
    fileURLToPath(new URL('../src/App.vue', import.meta.url)),
    'utf-8',
  );
  assert.match(
    appVueSource,
    /needsBlockingGate\s*=[\s\S]*store\.route\.startsWith\('\/merchant'\)\s*&&\s*\(!store\.merchants\.length\s*\|\|\s*!store\.merchantId\)/,
    'App.vue 进入 /merchant/** 且 merchantId 为空时必须阻塞挂载，防止与异步 Merchant chunk 竞态丢弃 /workspace',
  );
});
