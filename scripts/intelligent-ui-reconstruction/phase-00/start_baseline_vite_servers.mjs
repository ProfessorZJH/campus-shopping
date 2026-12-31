/**
 * Production-Bundle 3-Baseline Browser Harness Server for Phase 00 (Baselines A, B, C).
 *
 * Builds the ACTUAL unmodified `IntelligentUiBlock.vue` + runtime/CSS of each fixed baseline
 * using Vite's production `build()` API into `os.tmpdir()/campus-phase00-dist-<slug>` (zero
 * edits inside any baseline git worktree!) and serves each production bundle over HTTP:
 *   - Baseline A (e8d8f772): http://127.0.0.1:15191/__phase00.html (QuickJS-NG WASM Worker + 34 Iui*.vue)
 *   - Baseline B (780e390a): http://127.0.0.1:15192/__phase00.html (main OpenUI Lang + Campus* micro-tools)
 *   - Baseline C (db568d0a): http://127.0.0.1:15193/__phase00.html (PR #171 OpenUI 0.0.7 atomic primitives)
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
function getArg(flag, fallback = '') {
  const idx = args.indexOf(flag);
  return idx !== -1 && idx + 1 < args.length ? args[idx + 1] : fallback;
}

const baselineADir = getArg('--baseline-a');
const baselineBDir = getArg('--baseline-b');
const baselineCDir = getArg('--baseline-c');
const portA = Number(getArg('--port-a', '0'));
const portB = Number(getArg('--port-b', '0'));
const portC = Number(getArg('--port-c', '0'));
const forceRebuild = args.includes('--rebuild');

if (!baselineADir || !baselineBDir || !baselineCDir) {
  console.error('Usage: node --import tsx start_baseline_vite_servers.mjs --baseline-a <dir> --baseline-b <dir> --baseline-c <dir>');
  process.exit(1);
}

const importFrom = (filePath) => import(pathToFileURL(filePath).href);

const { build } = await importFrom(
  path.join(baselineCDir, 'frontend/node_modules/vite/dist/node/index.js'),
);
const vuePluginMod = await importFrom(
  path.join(baselineCDir, 'frontend/node_modules/@vitejs/plugin-vue/dist/index.mjs'),
);
const vuePlugin = vuePluginMod.default || vuePluginMod;

const genuiCompiler = await importFrom(path.join(baselineADir, 'genui-engine/compiler/index.ts'));
const genuiProtocol = await importFrom(path.join(baselineADir, 'genui-engine/protocol/index.ts'));

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function buildHarnessEntryJs(slug, feRoot) {
  const isBaselineA = slug === 'baseline-a';
  const iuiPath = path.join(feRoot, 'src/genui/iui/IntelligentUiBlock.vue').replace(/\\/g, '/');
  return `
import { createApp, defineComponent, h, nextTick, reactive } from 'vue';
import IntelligentUiBlock from '${iuiPath}';

const state = reactive({
  taskId: '',
  leadMd: '',
  tailMd: '',
  streaming: false,
  blocks: [],
  authority: null,
  displayItems: [],
  selectedIds: [],
  itemQuantities: {},
  totalCent: 0,
  budgetMaxCent: null,
  proposalStatus: 'PENDING',
  historicalCollapsed: false,
  confirmCount: 0,
  lastDraftPayload: null,
  lastActionPrompt: '',
});

const perf = {
  t0_submit_ms: null,
  t6_first_payload_ms: null,
  t7_first_visible_ui_ms: null,
  t8_first_meaningful_ui_ms: null,
  t10_last_payload_ms: null,
  t11_final_stable_ms: null,
  readyEvents: 0,
  longTasksCount: 0,
  longTasksTotalMs: 0,
  frameIntervalsMs: [],
  rafRunning: false,
  lastRafTs: 0,
};

if (typeof PerformanceObserver !== 'undefined') {
  try {
    const obs = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        perf.longTasksCount += 1;
        perf.longTasksTotalMs += entry.duration;
      }
    });
    obs.observe({ entryTypes: ['longtask'] });
  } catch {}
}

function startRafSampler() {
  if (perf.rafRunning) return;
  perf.rafRunning = true;
  perf.lastRafTs = 0;
  const tick = (ts) => {
    if (!perf.rafRunning) return;
    if (perf.lastRafTs > 0) {
      perf.frameIntervalsMs.push(Number((ts - perf.lastRafTs).toFixed(2)));
    }
    perf.lastRafTs = ts;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

function stopRafSampler() {
  perf.rafRunning = false;
}

function checkVisibleAndMeaningful() {
  const openUiEl = document.querySelector('[data-testid="openui-renderer"]');
  const legacyNodes = Array.from(
    document.querySelectorAll(
      '.iui-canvas-flow > :not(.iui-streaming-pill):not(.iui-truth-skeleton):not(.iui-loading-shimmer):not([data-testid="openui-renderer"])',
    ),
  );
  const targets = openUiEl ? [openUiEl, ...legacyNodes] : legacyNodes;
  for (const c of targets) {
    const rect = c.getBoundingClientRect();
    const textLen = (c.textContent || '').trim().length;
    const controls = c.querySelectorAll('button, input, select, textarea, [role="slider"], [role="tab"], svg, table').length;
    const hasDom = c.getAttribute('data-testid') === 'openui-renderer' ? c.childElementCount > 0 : true;
    if (perf.t7_first_visible_ui_ms === null && hasDom && rect.height > 4 && (textLen > 0 || controls > 0)) {
      perf.t7_first_visible_ui_ms = performance.now();
    }
    if (perf.t8_first_meaningful_ui_ms === null && hasDom && rect.height > 16 && (textLen >= 3 || controls >= 1)) {
      perf.t8_first_meaningful_ui_ms = performance.now();
    }
  }
}

const App = defineComponent({
  name: 'Phase00HarnessRoot',
  setup() {
    return () =>
      h('main', { id: 'phase00-shell', 'data-baseline': '${slug}', 'data-task': state.taskId }, [
        state.leadMd
          ? h('section', { class: 'p00-prose p00-lead', 'data-testid': 'lead-prose' }, state.leadMd)
          : null,
        ...state.blocks.map((blk, idx) =>
          h('div', { key: blk.key, class: 'p00-widget-wrap', 'data-widget-index': idx, 'data-block-key': blk.key }, [
            h(IntelligentUiBlock, {
              block: {
                id: blk.id,
                type: 'intelligent_ui',
                props: {
                  ...(blk.openui !== undefined ? { openui: blk.openui } : {}),
                  ...(blk.program !== undefined ? { program: blk.program } : {}),
                  authority: state.authority,
                  streaming: state.streaming,
                  messageId: 'msg-' + state.taskId,
                  conversationId: 'conv-phase00',
                },
              },
              streaming: state.streaming,
              liveStream: state.streaming,
              activeOwner: true,
              activeProposalId: state.authority?.proposalId ?? 'drf_phase00',
              displayItems: state.displayItems,
              selectedIds: state.selectedIds,
              itemQuantities: state.itemQuantities,
              knownItems: state.displayItems,
              total: state.totalCent / 100,
              proposalStatus: state.proposalStatus,
              budgetMaxCent: state.budgetMaxCent,
              historicalCollapsed: state.historicalCollapsed,
              onReady: () => {
                perf.readyEvents += 1;
                checkVisibleAndMeaningful();
              },
              onConfirm: () => {
                state.confirmCount += 1;
              },
              onUpdateQuantity: (skuId, qty) => {
                state.itemQuantities = { ...state.itemQuantities, [skuId]: qty };
                let sum = 0;
                for (const item of state.displayItems) {
                  const q = Number(state.itemQuantities[item.skuId] ?? 0);
                  sum += q * Number(item.priceCent ?? 0);
                }
                state.totalCent = sum;
              },
              onDraftChange: (payload) => {
                state.lastDraftPayload = payload;
                if (Array.isArray(payload?.items)) {
                  const qNext = { ...state.itemQuantities };
                  for (const row of payload.items) {
                    if (row?.skuId) qNext[row.skuId] = Number(row.quantity ?? 0);
                  }
                  state.itemQuantities = qNext;
                  let sum = 0;
                  for (const item of state.displayItems) {
                    const q = Number(qNext[item.skuId] ?? 0);
                    sum += q * Number(item.priceCent ?? 0);
                  }
                  state.totalCent = sum;
                }
              },
              onSendPrompt: (prompt) => {
                state.lastActionPrompt = String(prompt || '');
              },
            }),
          ]),
        ),
        state.tailMd
          ? h('section', { class: 'p00-prose p00-tail', 'data-testid': 'tail-prose' }, state.tailMd)
          : null,
      ]);
  },
});

createApp(App).mount('#app');

let compilerSessionId = '';

window.__phase00 = {
  ready: true,
  async resetTask(cfg) {
    stopRafSampler();
    document.documentElement.setAttribute('data-color-mode', cfg.theme || 'light');
    if (cfg.theme === 'dark') document.documentElement.classList.add('dark');
    else document.documentElement.classList.remove('dark');

    state.taskId = cfg.taskId;
    state.leadMd = '';
    state.tailMd = '';
    state.streaming = true;
    state.blocks = [];
    state.authority = cfg.authority || {
      itemsBySku: {},
      items: [],
      citationsByDocId: {},
      defaultSkuIds: [],
      selectableSkuIds: [],
      proposalQuantities: {},
      budgetMaxCent: cfg.budgetMaxCent ?? 12000,
      headcount: null,
      proposalId: 'drf_' + cfg.taskId,
      proposalRevision: 1,
      proposalStatus: 'PENDING',
      expiresAt: null,
      commitReady: true,
      sameStoreUnavailable: false,
    };
    state.displayItems = cfg.displayItems || [];
    state.selectedIds = state.displayItems.map((i) => i.skuId);
    const qMap = {};
    let sum = 0;
    for (const it of state.displayItems) {
      const q = Number(it.quantity ?? 1);
      qMap[it.skuId] = q;
      sum += q * Number(it.priceCent ?? 0);
    }
    state.itemQuantities = qMap;
    state.totalCent = sum;
    state.budgetMaxCent = cfg.budgetMaxCent ?? 12000;
    state.proposalStatus = 'PENDING';
    state.historicalCollapsed = false;
    state.confirmCount = 0;
    state.lastDraftPayload = null;
    state.lastActionPrompt = '';

    perf.t0_submit_ms = performance.now();
    perf.t6_first_payload_ms = null;
    perf.t7_first_visible_ui_ms = null;
    perf.t8_first_meaningful_ui_ms = null;
    perf.t10_last_payload_ms = null;
    perf.t11_final_stable_ms = null;
    perf.readyEvents = 0;
    perf.longTasksCount = 0;
    perf.longTasksTotalMs = 0;
    perf.frameIntervalsMs = [];
    compilerSessionId = 'sess-' + cfg.taskId + '-' + Date.now();
    startRafSampler();
    await nextTick();
  },

  async pushProse(kind, delta) {
    if (kind === 'lead') state.leadMd += delta;
    else state.tailMd += delta;
    await nextTick();
  },

  async pushOpenUiFrame(code, blockIdx = 0) {
    if (perf.t6_first_payload_ms === null) perf.t6_first_payload_ms = performance.now();
    while (state.blocks.length <= blockIdx) {
      const idx = state.blocks.length;
      state.blocks.push({
        key: 'blk-iui-drf_' + state.taskId + '_' + idx,
        id: 'blk-iui-drf_' + state.taskId + '_' + idx,
        openui: '',
      });
    }
    state.blocks[blockIdx].openui = code;
    await nextTick();
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    checkVisibleAndMeaningful();
  },

  async pushBaselineAChunk(chunk, isFinal = false, blockIdx = 0) {
    if (${isBaselineA ? 'true' : 'false'}) {
      const resp = await fetch('/__phase00/compile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: compilerSessionId + '-' + blockIdx,
          taskId: state.taskId,
          blockIdx,
          chunk,
          isFinal,
        }),
      });
      const data = await resp.json();
      if (perf.t6_first_payload_ms === null) perf.t6_first_payload_ms = performance.now();
      while (state.blocks.length <= blockIdx) {
        const idx = state.blocks.length;
        state.blocks.push({
          key: 'blk-iui-drf_' + state.taskId + '_' + idx,
          id: 'blk-iui-drf_' + state.taskId + '_' + idx,
          program: null,
        });
      }
      state.blocks[blockIdx].program = data.program;
      await nextTick();
      await new Promise((r) => setTimeout(r, 45));
      await new Promise((r) => requestAnimationFrame(() => r(null)));
      checkVisibleAndMeaningful();
      return data;
    }
    return null;
  },

  async finalizeStream(opts = {}) {
    perf.t10_last_payload_ms = performance.now();
    if (opts.finalOpenUi !== undefined && state.blocks[0]) {
      state.blocks[0].openui = opts.finalOpenUi;
    }
    state.streaming = false;
    if (opts.simulateGuideDoneRemount && state.blocks.length > 0) {
      state.blocks = state.blocks.map((b, i) => ({
        ...b,
        key: 'art-' + (i + 1),
        id: 'art-' + (i + 1),
      }));
    }
    await nextTick();
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(null))));
    checkVisibleAndMeaningful();
    perf.t11_final_stable_ms = performance.now();
  },

  async setHistoricalCollapsed(flag) {
    state.historicalCollapsed = flag;
    await nextTick();
    await new Promise((r) => requestAnimationFrame(() => r(null)));
  },

  async updateLiveAuthority(patchItemsBySku) {
    const nextMap = { ...(state.authority?.itemsBySku || {}) };
    for (const [k, v] of Object.entries(patchItemsBySku)) {
      nextMap[k] = { ...(nextMap[k] || {}), ...v };
    }
    const nextItems = Object.values(nextMap);
    const hasOos = nextItems.some((it) => Number(it.stock ?? it.available ?? 1) <= 0);
    state.authority = {
      ...state.authority,
      itemsBySku: nextMap,
      items: nextItems,
      commitReady: !hasOos,
    };
    state.displayItems = state.displayItems.map((it) =>
      patchItemsBySku[it.skuId] ? { ...it, ...patchItemsBySku[it.skuId] } : it,
    );
    await nextTick();
    await new Promise((r) => setTimeout(r, 40));
  },

  collectMetrics() {
    stopRafSampler();
    checkVisibleAndMeaningful();
    const sortedFrames = [...perf.frameIntervalsMs].sort((a, b) => a - b);
    const p50 = sortedFrames.length ? sortedFrames[Math.floor(sortedFrames.length * 0.5)] : null;
    const p95 = sortedFrames.length ? sortedFrames[Math.floor(sortedFrames.length * 0.95)] : null;
    const maxFrame = sortedFrames.length ? sortedFrames[sortedFrames.length - 1] : null;
    const dropped = sortedFrames.filter((ms) => ms > 25.0).length;
    const mem = performance.memory;
    const wraps = Array.from(document.querySelectorAll('.p00-widget-wrap'));
    const widgetControls = wraps.reduce(
      (acc, w) => acc + w.querySelectorAll('button, input, select, textarea, [role="slider"], [role="tab"]').length,
      0,
    );
    return {
      t0_submit_ms: perf.t0_submit_ms,
      firstVisibleUiMs:
        perf.t7_first_visible_ui_ms !== null && perf.t0_submit_ms !== null
          ? Number((perf.t7_first_visible_ui_ms - perf.t0_submit_ms).toFixed(2))
          : null,
      firstMeaningfulUiMs:
        perf.t8_first_meaningful_ui_ms !== null && perf.t0_submit_ms !== null
          ? Number((perf.t8_first_meaningful_ui_ms - perf.t0_submit_ms).toFixed(2))
          : null,
      eventToPaintApproxMs:
        perf.t7_first_visible_ui_ms !== null && perf.t6_first_payload_ms !== null
          ? Number((perf.t7_first_visible_ui_ms - perf.t6_first_payload_ms).toFixed(2))
          : null,
      totalStreamToStableMs:
        perf.t11_final_stable_ms !== null && perf.t0_submit_ms !== null
          ? Number((perf.t11_final_stable_ms - perf.t0_submit_ms).toFixed(2))
          : null,
      readyEvents: perf.readyEvents,
      domNodeCount: document.querySelectorAll('*').length,
      widgetRootCount: wraps.length,
      interactiveControlCount: widgetControls,
      jsHeapUsedBytes: mem ? mem.usedJSHeapSize : null,
      longTasksCount: perf.longTasksCount,
      longTasksTotalMs: Number(perf.longTasksTotalMs.toFixed(2)),
      frameSampleCount: sortedFrames.length,
      frameIntervalP50Ms: p50,
      frameIntervalP95Ms: p95,
      frameIntervalMaxMs: maxFrame,
      droppedFrameRatio: sortedFrames.length ? Number((dropped / sortedFrames.length).toFixed(4)) : 0,
      horizontalOverflowPx: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
      stateSnapshot: {
        totalCent: state.totalCent,
        itemQuantities: state.itemQuantities,
        confirmCount: state.confirmCount,
        lastDraftPayload: state.lastDraftPayload,
        lastActionPrompt: state.lastActionPrompt,
      },
    };
  },
};
`;
}

async function buildBundleIfNeeded(slug, worktreeDir) {
  const distDir = path.join(os.tmpdir(), `campus-phase00-prod-dist-${slug}`);
  const marker = path.join(distDir, '__phase00_built_v2.json');
  if (!forceRebuild && fs.existsSync(marker) && fs.existsSync(path.join(distDir, 'harness.js'))) {
    return distDir;
  }

  const feRoot = path.join(worktreeDir, 'frontend');
  const plugins = [
    {
      name: `virtual-phase00-entry-${slug}`,
      enforce: 'pre',
      resolveId(id) {
        if (id === 'virtual:phase00-harness-entry') return '\0virtual:phase00-harness-entry';
        const norm = String(id).replace(/\\/g, '/');
        if (slug === 'baseline-a' && norm.endsWith('openui/OpenUiHost.vue')) {
          return '\0virtual:baseline-a-unused-openui-host';
        }
        return null;
      },
      load(id) {
        if (id === '\0virtual:phase00-harness-entry') return buildHarnessEntryJs(slug, feRoot);
        if (id === '\0virtual:baseline-a-unused-openui-host') {
          return 'export default { name: "UnusedOpenUiHostStub", render() { return null; } };';
        }
        return null;
      },
    },
  ];
  if (slug !== 'baseline-a') {
    const staticCssMod = await importFrom(
      path.join(feRoot, 'scripts/openuiStaticCssPlugin.mjs'),
    );
    plugins.push(staticCssMod.openuiStaticCssPlugin());
  }
  plugins.push(vuePlugin());

  const aliases =
    slug === 'baseline-a'
      ? [
          { find: '@iui/protocol', replacement: path.join(worktreeDir, 'genui-engine/protocol') },
          { find: '@iui/runtime', replacement: path.join(worktreeDir, 'genui-engine/runtime') },
          {
            find: /^quickjs-emscripten-core$/,
            replacement: path.join(
              worktreeDir,
              'genui-engine/node_modules/quickjs-emscripten-core/dist/index.mjs',
            ),
          },
          {
            find: /^@jitl\/quickjs-ng-wasmfile-release-sync$/,
            replacement: path.join(
              worktreeDir,
              'genui-engine/node_modules/@jitl/quickjs-ng-wasmfile-release-sync/dist/index.mjs',
            ),
          },
        ]
      : [];

  await fsp.rm(distDir, { recursive: true, force: true });
  await build({
    configFile: false,
    root: feRoot,
    logLevel: 'error',
    plugins,
    resolve: { alias: aliases },
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    worker: { format: 'es' },
    build: {
      outDir: distDir,
      emptyOutDir: true,
      minify: 'esbuild',
      cssCodeSplit: false,
      rollupOptions: {
        input: 'virtual:phase00-harness-entry',
        output: {
          format: 'es',
          entryFileNames: 'harness.js',
          chunkFileNames: 'chunks/[name]-[hash].js',
          assetFileNames: 'assets/[name][extname]',
        },
      },
    },
  });

  await fsp.cp(path.join(feRoot, 'src/styles'), path.join(distDir, 'src/styles'), {
    recursive: true,
  });
  if (fs.existsSync(path.join(feRoot, 'public'))) {
    await fsp.cp(path.join(feRoot, 'public'), distDir, { recursive: true, force: false });
  }

  const assetsDir = path.join(distDir, 'assets');
  const cssLinks = ['/src/styles/app.css'];
  if (fs.existsSync(assetsDir)) {
    for (const f of fs.readdirSync(assetsDir)) {
      if (f.endsWith('.css')) cssLinks.push(`/assets/${f}`);
    }
  }
  const html = `<!doctype html>
<html lang="zh-CN" data-color-mode="light" data-skin="aurora">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Phase 00 Production Bundle Harness — ${slug}</title>
  ${cssLinks.map((href) => `<link rel="stylesheet" href="${href}" />`).join('\n  ')}
  <style>
    html, body { margin: 0; padding: 0; font-family: system-ui, -apple-system, sans-serif; }
    html[data-color-mode="dark"] body { background: #111418; color: #e8edf2; }
    html[data-color-mode="light"] body { background: #f7f8fa; color: #16191d; }
    #phase00-shell { max-width: 920px; margin: 0 auto; padding: 16px; box-sizing: border-box; }
    .p00-prose { line-height: 1.65; margin: 8px 0; white-space: pre-wrap; word-break: break-word; }
    .p00-widget-wrap { margin: 12px 0; }
  </style>
</head>
<body>
  <div id="app"></div>
  <script type="module" src="/harness.js"></script>
</body>
</html>`;
  await fsp.writeFile(path.join(distDir, '__phase00.html'), html, 'utf8');
  await fsp.writeFile(marker, JSON.stringify({ slug, builtAt: new Date().toISOString() }), 'utf8');
  return distDir;
}

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

function startStaticAndCompileServer(slug, distDir, port) {
  const compilerSessions = new Map();
  const srv = http.createServer(async (req, res) => {
    try {
      const urlPath = (req.url || '/').split('?')[0];
      if (slug === 'baseline-a' && req.method === 'POST' && urlPath === '/__phase00/compile') {
        const body = await readJsonBody(req);
        const sid = String(body.sessionId || 'default');
        let sess = compilerSessions.get(sid);
        if (!sess) {
          const identity = genuiProtocol.createStateIdentity({
            conversationId: 'conv-phase00',
            messageId: 'msg-' + String(body.taskId || 'task'),
            instanceId: 'iui-' + String((body.blockIdx ?? 0) + 1),
          });
          sess = new genuiCompiler.IncrementalCompilerSession(identity, {
            maxSourceBytes: 512 * 1024,
            compileTimeoutMs: 5000,
          });
          compilerSessions.set(sid, sess);
        }
        const out = sess.pushChunk(String(body.chunk || ''), Boolean(body.isFinal));
        if (body.isFinal) compilerSessions.delete(sid);
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            program: out.program,
            diagnostics: out.diagnostics,
            preservedLastValid: out.preservedLastValid,
          }),
        );
        return;
      }

      const rel = urlPath === '/' ? '__phase00.html' : urlPath.replace(/^\/+/, '');
      const safePath = path.resolve(distDir, rel);
      if (!safePath.startsWith(path.resolve(distDir))) {
        res.statusCode = 403;
        res.end('Forbidden');
        return;
      }
      if (!fs.existsSync(safePath) || fs.statSync(safePath).isDirectory()) {
        if (rel === 'placeholder-product.svg') {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'image/svg+xml');
          res.end('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="#e6ecf2"/><circle cx="32" cy="28" r="10" fill="#9fb3c8"/><rect x="18" y="42" width="28" height="8" rx="4" fill="#9fb3c8"/></svg>');
          return;
        }
        res.statusCode = 404;
        res.end('Not found');
        return;
      }
      const ext = path.extname(safePath).toLowerCase();
      res.statusCode = 200;
      res.setHeader('Content-Type', MIME_BY_EXT[ext] || 'application/octet-stream');
      fs.createReadStream(safePath).pipe(res);
    } catch (err) {
      res.statusCode = 500;
      res.end(String(err?.message || err));
    }
  });
  return new Promise((resolve) => {
    srv.listen(port, '127.0.0.1', () => resolve(srv));
  });
}

const distA = await buildBundleIfNeeded('baseline-a', baselineADir);
const distB = await buildBundleIfNeeded('baseline-b', baselineBDir);
const distC = await buildBundleIfNeeded('baseline-c', baselineCDir);

if (args.includes('--build-only')) {
  console.log(JSON.stringify({ built: true, distA, distB, distC }));
  process.exit(0);
}

const sA = await startStaticAndCompileServer('baseline-a', distA, portA);
const sB = await startStaticAndCompileServer('baseline-b', distB, portB);
const sC = await startStaticAndCompileServer('baseline-c', distC, portC);

const actualPortA = sA.address().port;
const actualPortB = sB.address().port;
const actualPortC = sC.address().port;

console.log(
  JSON.stringify({
    ready: true,
    mode: 'production-vite-bundle',
    servers: {
      'baseline-a': `http://127.0.0.1:${actualPortA}/__phase00.html`,
      'baseline-b': `http://127.0.0.1:${actualPortB}/__phase00.html`,
      'baseline-c': `http://127.0.0.1:${actualPortC}/__phase00.html`,
    },
  }),
);

process.on('SIGINT', () => {
  sA.close();
  sB.close();
  sC.close();
  process.exit(0);
});
process.on('SIGTERM', () => {
  sA.close();
  sB.close();
  sC.close();
  process.exit(0);
});
