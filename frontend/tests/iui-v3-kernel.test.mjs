import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as VueRuntime from 'vue';
import { compileScript, parse as parseSfc } from '@vue/compiler-sfc';
import ts from 'typescript';
import { registerSfcTestHooks } from './sfc-loader.mjs';

registerSfcTestHooks();

const FRONTEND_SRC_ROOT = fileURLToPath(new URL('../src', import.meta.url));

const {
  buildDefaultCornerBadgeBoxes,
  circleIntersectsRect,
  pointToSegmentDistance,
  rectsOverlap,
  segmentIntersectsRect,
  segmentsIntersect,
  solveQuadrantLabels,
} = await import('../src/genui/iui/renderer/quadrantLayout.ts');

const {
  acquireSharedSandboxClient,
  getSharedSandboxLifecycleStats,
  prewarmSharedSandboxClient,
  releaseSharedSandboxClient,
  resetSharedSandboxClientForTest,
  setSharedSandboxClientFactoryForTest,
} = await import('../src/genui/iui/sharedClient.ts');

function walkFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walkFiles(full));
    } else {
      out.push(full);
    }
  }
  return out;
}

async function loadSetupSfcModule(relPath, extraDeps = {}) {
  const absPath = join(FRONTEND_SRC_ROOT, relPath);
  const raw = readFileSync(absPath, 'utf8');
  const { descriptor } = parseSfc(raw, { filename: absPath });
  const compiled = compileScript(descriptor, {
    id: relPath.replace(/[^a-zA-Z0-9]/g, '_'),
    inlineTemplate: false,
  });
  const jsCode = ts.transpileModule(compiled.content, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: `${absPath}.ts`,
  }).outputText;

  const moduleObj = { exports: {} };
  const fn = new Function('require', 'module', 'exports', jsCode);
  const customRequire = (spec) => {
    if (spec === 'vue') return extraDeps.vue ?? VueRuntime;
    if (Object.prototype.hasOwnProperty.call(extraDeps, spec)) return extraDeps[spec];
    throw new Error(`Unexpected require in iui-v3-kernel test harness: ${spec}`);
  };
  fn(customRequire, moduleObj, moduleObj.exports);
  return {
    component: moduleObj.exports.default,
    template: descriptor.template?.content || '',
  };
}

function assertZeroQuadrantCollisions(placed, plotRect, cornerBoxes) {
  for (let i = 0; i < placed.length; i++) {
    const a = placed[i];
    assert.ok(
      a.box.left >= plotRect.left &&
        a.box.right <= plotRect.right &&
        a.box.top >= plotRect.top &&
        a.box.bottom <= plotRect.bottom,
      `Label "${a.label}" must remain strictly inside plotRect`,
    );

    for (const badge of cornerBoxes) {
      assert.equal(
        rectsOverlap(a.box, badge, 1),
        false,
        `Label "${a.label}" must not overlap corner quadrant badge`,
      );
      if (a.needsLeaderLine) {
        assert.equal(
          segmentIntersectsRect(a.leaderFromX, a.leaderFromY, a.leaderToX, a.leaderToY, badge, 0),
          false,
          `Leader line of "${a.label}" must not pierce corner quadrant badge`,
        );
      }
    }

    for (let j = 0; j < placed.length; j++) {
      const b = placed[j];
      assert.equal(
        circleIntersectsRect(b.pointX, b.pointY, b.radius, a.box, 0),
        false,
        `Label "${a.label}" must not cover scatter dot "${b.label}"`,
      );

      if (i < j) {
        assert.equal(
          rectsOverlap(a.box, b.box, 0),
          false,
          `Labels "${a.label}" and "${b.label}" must have ZERO bounding-box overlap`,
        );
      }

      if (i !== j && a.needsLeaderLine) {
        assert.equal(
          segmentIntersectsRect(a.leaderFromX, a.leaderFromY, a.leaderToX, a.leaderToY, b.box, 0),
          false,
          `Leader line of "${a.label}" must NEVER pierce label box of "${b.label}"`,
        );

        const dotDist = pointToSegmentDistance(
          b.pointX,
          b.pointY,
          a.leaderFromX,
          a.leaderFromY,
          a.leaderToX,
          a.leaderToY,
        );
        assert.ok(
          dotDist >= b.radius + 3.5,
          `Leader line of "${a.label}" passed too close (${dotDist.toFixed(2)}px) to dot "${b.label}"`,
        );

        if (i < j && b.needsLeaderLine) {
          assert.equal(
            segmentsIntersect(
              a.leaderFromX,
              a.leaderFromY,
              a.leaderToX,
              a.leaderToY,
              b.leaderFromX,
              b.leaderFromY,
              b.leaderToX,
              b.leaderToY,
            ),
            false,
            `Leader lines of "${a.label}" and "${b.label}" must not cross each other`,
          );
        }
      }
    }
  }
}

test('solveQuadrantLabels: zero label overlap, zero dot overlap, and zero leader-line crossing on dense clusters & identical (price, sugar) points', () => {
  const plotRect = { left: 48, top: 16, right: 572, bottom: 236 };
  const cornerBoxes = buildDefaultCornerBadgeBoxes(plotRect, 68, 21);

  // Case 1: Dense 7-item cluster near threshold intersection
  const denseCluster = [
    { id: 'sku-1', label: '东方树叶茉莉花茶', px: 250, py: 124, selected: true },
    { id: 'sku-2', label: '三得利无糖乌龙', px: 256, py: 128, selected: true },
    { id: 'sku-3', label: '元气森林白桃气泡', px: 244, py: 118, selected: true },
    { id: 'sku-4', label: '瑞幸冰美式标准杯', px: 264, py: 121, selected: false },
    { id: 'sku-5', label: '农夫山泉茶π青提', px: 252, py: 134, selected: false },
    { id: 'sku-6', label: '生椰拿铁少甜', px: 340, py: 96, selected: true },
    { id: 'sku-7', label: '清爽柠檬气泡水', px: 168, py: 172, selected: true },
  ];

  const solvedCluster = solveQuadrantLabels(denseCluster, plotRect, {
    xThresholdPx: 260,
    yThresholdPx: 126,
    cornerBadgeBoxes: cornerBoxes,
  });
  assert.equal(solvedCluster.length, denseCluster.length);
  assertZeroQuadrantCollisions(solvedCluster, plotRect, cornerBoxes);

  // Deterministic output verification
  const solvedClusterRepeat = solveQuadrantLabels(denseCluster, plotRect, {
    xThresholdPx: 260,
    yThresholdPx: 126,
    cornerBadgeBoxes: cornerBoxes,
  });
  assert.deepEqual(solvedCluster, solvedClusterRepeat);

  // Case 2: Identical (price, sugar) points -> deterministic ±6px horizontal jitter & 100% honest Y
  const identicalCoords = [
    { id: 'sku-a', label: '淳茶舍无糖乌龙', px: 280, py: 150, selected: true },
    { id: 'sku-b', label: '燃茶无糖醇香乌龙', px: 280, py: 150, selected: true },
    { id: 'sku-c', label: '青柑普洱无糖茶', px: 390, py: 150, selected: false },
    { id: 'sku-d', label: '金桂乌龙0糖版', px: 390, py: 150, selected: false },
  ];

  const solvedIdentical = solveQuadrantLabels(identicalCoords, plotRect, {
    xThresholdPx: 320,
    yThresholdPx: 130,
    cornerBadgeBoxes: cornerBoxes,
  });
  assert.equal(solvedIdentical.length, 4);
  assert.equal(solvedIdentical[0].jitterOffsetX, -6);
  assert.equal(solvedIdentical[1].jitterOffsetX, 6);
  assert.equal(solvedIdentical[0].pointY, 150, 'Y coordinate must remain 100% honest');
  assert.equal(solvedIdentical[1].pointY, 150, 'Y coordinate must remain 100% honest');
  assertZeroQuadrantCollisions(solvedIdentical, plotRect, cornerBoxes);

  // Case 3: Narrow 390px mobile plot (290px width) with 6 campus drinks & close bottom dots (¥12.00 vs ¥12.90 at y=0)
  const mobilePlot = { left: 32, top: 14, right: 322, bottom: 292 };
  const mobileCorners = buildDefaultCornerBadgeBoxes(mobilePlot, 56, 19);
  const mobileSixItems = [
    { id: 'jasmine', label: '冷泡茉莉雪芽绿茶', px: 112, py: 220, radius: 5.2, selected: true },
    { id: 'oolong', label: '无糖原叶乌龙茶', px: 198, py: 262, radius: 5.2, selected: true },
    { id: 'americano', label: '12h低·330ml', px: 207, py: 262, radius: 5.2, selected: true },
    { id: 'latte-m', label: '生椰燕麦·中杯', px: 224, py: 136, radius: 5.2, selected: true },
    { id: 'latte-l', label: '生椰燕麦·大杯', px: 260, py: 136, radius: 5.2, selected: true },
    { id: 'milk', label: '牧场低温鲜纯牛奶', px: 250, py: 262, radius: 5.2, selected: true },
  ];
  const solvedMobile = solveQuadrantLabels(mobileSixItems, mobilePlot, {
    xThresholdPx: 260,
    yThresholdPx: 152,
    cornerBadgeBoxes: mobileCorners,
    labelHeight: 18,
    labelPadX: 5,
    maxChars: 7,
  });
  assert.equal(solvedMobile.length, 6);
  assert.ok(
    Math.abs(solvedMobile[2].pointX - solvedMobile[1].pointX) >=
      solvedMobile[1].radius + solvedMobile[2].radius + 4,
    'Close bottom dots on 390px mobile must separate cleanly without touching',
  );
  assertZeroQuadrantCollisions(solvedMobile, mobilePlot, mobileCorners);
});

test('Strict CSP & Lucide icon kernel: IuiSvg uses iui-svg-clickable, zero inline style strings, and tree-shaken imports inside genui/iui', async () => {
  const { component } = await loadSetupSfcModule('genui/iui/renderer/primitives/IuiSvg.vue');

  const emitted = [];
  const state = component.setup(
    {
      id: 'svg-1',
      viewBox: '0 0 200 100',
      align: 'center',
      maxW: 380,
      ariaLabel: '测试矢量图',
      preserveAspectRatio: 'xMidYMid meet',
      node: {
        id: 'svg-node',
        component: 'Svg',
        props: {},
        children: [
          {
            id: 'rect-click',
            component: 'Rect',
            props: { x: 10, y: 10, width: 50, height: 30, fill: '#10a37f' },
            events: { onClick: 'evt-rect-click' },
          },
        ],
      },
    },
    {
      emit: (e, id, payload) => emitted.push([e, id, payload]),
      expose: () => {},
    },
  );

  assert.ok(state.wrapClasses.value.includes('is-centered'));
  assert.ok(state.wrapClasses.value.includes('iui-svg-maxw--sm'));
  const renderedNodes = state.svgContent();
  assert.equal(renderedNodes.length, 1);
  assert.equal(renderedNodes[0].props.class, 'iui-svg-clickable');
  assert.equal(renderedNodes[0].props.style, undefined);
  renderedNodes[0].props.onClick();
  assert.deepEqual(emitted, [['dispatch', 'evt-rect-click', 'rect-click']]);

  // Verify zero inline HTML style="..." strings, zero attrs.style, zero chart.js/auto across genui/iui/**
  const iuiRootDir = join(FRONTEND_SRC_ROOT, 'genui/iui');
  for (const absFile of walkFiles(iuiRootDir)) {
    const rel = relative(FRONTEND_SRC_ROOT, absFile).replace(/\\/g, '/');
    const src = readFileSync(absFile, 'utf8');
    assert.equal(
      /attrs\.style\s*=/.test(src),
      false,
      `${rel} must never assign inline style strings via attrs.style`,
    );
    assert.equal(
      /(?:^|\s)style\s*=\s*["']/.test(src),
      false,
      `${rel} must never contain static HTML style="..." string attributes`,
    );
    assert.equal(
      /:style\s*=\s*["']\s*['"`]/.test(src),
      false,
      `${rel} must never bind string literals to :style`,
    );
    assert.equal(
      /chart\.js\/auto/.test(src),
      false,
      `${rel} must never import non-tree-shaken chart.js/auto`,
    );
  }

  // Verify Lucide migration across all 7 IUI primitives & zero hand-drawn control SVGs
  const zeroInlineSvgPrimitives = [
    'genui/iui/renderer/primitives/IuiButton.vue',
    'genui/iui/renderer/primitives/IuiCheckbox.vue',
    'genui/iui/renderer/primitives/IuiMedia.vue',
    'genui/iui/renderer/primitives/IuiSelect.vue',
    'genui/iui/renderer/primitives/IuiStepper.vue',
    'genui/iui/renderer/primitives/IuiAlert.vue',
    'genui/iui/renderer/primitives/IuiBarChart.vue',
    'genui/iui/renderer/primitives/IuiLineChart.vue',
    'genui/iui/renderer/primitives/IuiDonutChart.vue',
  ];
  for (const rel of zeroInlineSvgPrimitives) {
    const src = readFileSync(join(FRONTEND_SRC_ROOT, rel), 'utf8');
    assert.equal(/<svg\b/i.test(src), false, `${rel} must contain zero inline <svg> tags`);
  }

  const timerSrc = readFileSync(
    join(FRONTEND_SRC_ROOT, 'genui/iui/renderer/primitives/IuiTimer.vue'),
    'utf8',
  );
  assert.equal(
    (timerSrc.match(/<svg\b/gi) || []).length,
    1,
    'IuiTimer.vue must keep only its 1 progress ring <svg> and use Lucide for all 4 control icons',
  );
  assert.match(timerSrc, /from 'lucide-vue-next'/);

  // Node 22 SSR safety check for Chart.js v4 primitives (no browser DOM / canvas)
  const useChartJsMod = await import('../src/genui/iui/renderer/useChartJs.ts');
  const quadrantMod = await import('../src/genui/iui/renderer/quadrantLayout.ts');
  const { component: LineChartComp } = await loadSetupSfcModule(
    'genui/iui/renderer/primitives/IuiLineChart.vue',
    {
      '../useChartJs.ts': useChartJsMod,
      '../quadrantLayout.ts': quadrantMod,
    },
  );
  const lineEmits = [];
  const lcState = LineChartComp.setup(
    {
      title: '价格与甜度分布',
      mode: 'quadrant',
      points: [
        { skuId: 's1', label: '无糖乌龙', price: 5.5, sweetness: 0, selected: true },
        { skuId: 's2', label: '茉莉清茶', price: 6.0, sweetness: 0, selected: true },
        { skuId: 's3', label: '冰美式', price: 9.9, sweetness: 0, selected: false },
      ],
      eventId: 'evt-q-pick',
    },
    {
      emit: (e, id, payload) => lineEmits.push([e, id, payload]),
      expose: () => {},
    },
  );
  assert.equal(lcState.isQuadrantMode.value, true);
  assert.equal(lcState.allSameY.value, true);
  assert.equal(lcState.effectiveSubtitle.value, '当前 3 款纵轴数值相同，横轴按数值分布');
  lcState.dispatchQuadrantPoint(lcState.normalizedQuadrantPoints.value[0]);
  assert.deepEqual(lineEmits, [['dispatch', 'evt-q-pick', 's1']]);
});

test('IntelligentUiBlock Truth Skeleton & prewarmSharedSandboxClient() lifecycle', async (t) => {
  resetSharedSandboxClientForTest();
  t.after(() => resetSharedSandboxClientForTest());

  let warmupCount = 0;
  let terminateCount = 0;
  setSharedSandboxClientFactoryForTest(() => ({
    warmup() {
      warmupCount += 1;
      return Promise.resolve();
    },
    async loadProgram(program) {
      return {
        protocolVersion: 'genui-proto/1.0.0',
        identity: program.identity,
        programVersion: 1,
        renderSequence: 1,
        tree: { id: 'root', component: 'Stack', props: {}, children: [] },
        activeEventIds: [],
        patches: [],
        reconcileStats: { patchedNodes: 0, replacedNodes: 0, totalNodes: 1 },
        executionMs: 1,
        stateKeys: [],
        warnings: [],
      };
    },
    async setAuthority() {
      return null;
    },
    async dispatchEvent() {
      throw new Error('not called');
    },
    async dispose() {},
    terminate() {
      terminateCount += 1;
    },
  }));

  // 1. Prewarm creates warm worker pool with 0 active refs and an idle recycle timer
  assert.equal(prewarmSharedSandboxClient(40), true);
  assert.equal(warmupCount, 1);
  assert.equal(getSharedSandboxLifecycleStats().hasClient, true);
  assert.equal(getSharedSandboxLifecycleStats().activeRefCount, 0);
  assert.equal(getSharedSandboxLifecycleStats().hasIdleRecycleTimer, true);

  // Acquiring cancels prewarm timer and reuses the already-warm client
  const acquired = acquireSharedSandboxClient();
  assert.ok(acquired);
  assert.equal(warmupCount, 1, 'must reuse warm client rather than creating a second one');
  assert.equal(getSharedSandboxLifecycleStats().activeRefCount, 1);
  assert.equal(getSharedSandboxLifecycleStats().hasIdleRecycleTimer, false);
  releaseSharedSandboxClient(25);
  await new Promise((r) => setTimeout(r, 55));
  assert.equal(terminateCount, 1);
  assert.equal(getSharedSandboxLifecycleStats().hasClient, false);

  // Prewarm idle expiration when user never triggers IUI
  assert.equal(prewarmSharedSandboxClient(25), true);
  assert.equal(warmupCount, 2);
  await new Promise((r) => setTimeout(r, 55));
  assert.equal(terminateCount, 2);
  assert.equal(getSharedSandboxLifecycleStats().hasClient, false);

  // 2. IntelligentUiBlock Truth Skeleton state on skeleton: true LockedDraftSnapshot frame
  const protocolMod = await import('@iui/protocol/index.ts');
  const sharedClientMod = await import('../src/genui/iui/sharedClient.ts');
  const unmountCbs = [];
  const { component, template } = await loadSetupSfcModule('genui/iui/IntelligentUiBlock.vue', {
    vue: {
      ...VueRuntime,
      provide: () => {},
      onBeforeUnmount: (cb) => unmountCbs.push(cb),
    },
    '@iui/protocol/index.ts': protocolMod,
    './sharedClient.ts': sharedClientMod,
    './renderer/GenUiNodeRenderer.vue': { default: {} },
    './renderer/context.ts': { IUI_AUTHORITY_KEY: Symbol('auth') },
    './intelligent-ui.css': {},
  });

  assert.match(template, /data-testid="iui-locked-skeleton"/);
  assert.match(template, /正在构建交互控件…/);

  const props = VueRuntime.reactive({
    block: {
      id: 'blk-iui-draft-1',
      props: {
        skeleton: true,
        streaming: true,
        commitReady: true,
        authority: {
          planTitle: '20元内低糖提神方案',
          items: [
            {
              skuId: 'sku-tea-1',
              title: '东方树叶无糖乌龙茶 500ml',
              storeName: '北苑便利店',
              specKey: '500ml/瓶',
              priceCent: 550,
              available: 18,
              tradable: true,
            },
          ],
          defaultSkuIds: ['sku-tea-1'],
          selectableSkuIds: ['sku-tea-1'],
          proposalQuantities: { 'sku-tea-1': 1 },
          budgetMaxCent: 2000,
          proposalId: 'prop-skel-1',
          proposalStatus: 'PENDING',
          commitReady: true,
        },
      },
    },
    activeOwner: true,
    activeProposalId: 'prop-skel-1',
    selectedIds: ['sku-tea-1'],
    itemQuantities: { 'sku-tea-1': 1 },
    streaming: true,
  });

  const setupState = component.setup(props, {
    emit: () => {},
    expose: () => {},
  });

  assert.equal(setupState.rootTree.value, null);
  assert.equal(setupState.runtimeError.value, null);
  assert.equal(setupState.effectiveAuthority.value.planTitle, '20元内低糖提神方案');
  assert.equal(setupState.effectiveAuthority.value.items.length, 1);
  assert.equal(setupState.effectiveAuthority.value.items[0].priceLabel, '¥5.50');
  assert.equal(setupState.activeBudgetCent.value, 2000);
  assert.equal(setupState.showActionBar.value, true);

  for (const cb of unmountCbs) cb();
});

test('Guide.vue: interleaved single-stream live blocks & role-based quick prompts/chips for student vs merchant vs platform admin', async (t) => {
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
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ code: '0000', data: null }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });

  const { replaceSession, store } = await import('../src/services/store.js');
  const { buildInterleavedLiveIuiBlocks, default: Guide } = await import('../src/pages/Guide.vue');

  t.after(() => {
    replaceSession(null);
    store.workspace = null;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.location = prevLocation;
    globalThis.Vue = prevVue;
    globalThis.fetch = prevFetch;
  });

  // 1. Interleaved single-stream live block builder: [blk-md-lead, blk-iui-*, blk-md-tail]
  const iuiBlk = {
    id: 'blk-iui-d1',
    index: 0,
    kind: 'ui',
    component: 'intelligent_ui',
    status: 'hydrated',
    props: { skeleton: true },
  };
  const duringSkeleton = buildInterleavedLiveIuiBlocks(iuiBlk, '已为您核验3款校内无糖茶饮：', null);
  assert.deepEqual(
    duringSkeleton.map((b) => b.id),
    ['blk-md-lead', 'blk-iui-d1'],
  );
  assert.equal(duringSkeleton[0].text, '已为您核验3款校内无糖茶饮：');

  const leadLen = '已为您核验3款校内无糖茶饮：'.length;
  const afterTailStreams = buildInterleavedLiveIuiBlocks(
    { ...iuiBlk, props: { streaming: false } },
    '已为您核验3款校内无糖茶饮：可拖动预算滑块实时筛选并一键加购。',
    leadLen,
  );
  assert.deepEqual(
    afterTailStreams.map((b) => b.id),
    ['blk-md-lead', 'blk-iui-d1', 'blk-md-tail'],
  );
  assert.equal(afterTailStreams[0].text, '已为您核验3款校内无糖茶饮：');
  assert.equal(afterTailStreams[2].text, '可拖动预算滑块实时筛选并一键加购。');

  // 2. Role switching: Student (default consumer) -> Merchant Manager -> Platform Admin
  replaceSession({ userId: 'u-stu', username: 'student01' });
  store.workspace = { platformAdmin: false, merchants: [] };
  const vm = Guide.setup();

  assert.equal(vm.isMerchantRole.value, false);
  assert.equal(vm.isPlatformAdminRole.value, false);
  assert.equal(vm.activePrompts.value[0].label, '30元内夜宵');
  assert.equal(vm.activeRoleToolbarChips.value.length, 0);
  assert.equal(vm.composerPlaceholder.value, '问问校内现货、预算搭单或取件进度…');

  // Switch workspace to Merchant Manager
  store.workspace = {
    platformAdmin: false,
    merchants: [{ merchantId: 'm-101', merchantName: '北苑轻食便利店' }],
  };
  assert.equal(vm.isMerchantRole.value, true);
  assert.equal(vm.isPlatformAdminRole.value, false);
  assert.deepEqual(
    vm.activePrompts.value.map((p) => p.label),
    ['本店在售商品巡检', '核对自提与售后规则', '校内同品类竞品比价', '低糖热销饮品盘点'],
  );
  assert.deepEqual(
    vm.activeRoleToolbarChips.value.map((c) => c.label),
    ['本店在售巡检', '公开售后规则', '同品类价格对比', '营业与自提说明'],
  );
  assert.equal(
    vm.composerPlaceholder.value,
    '以店长视角核对门店公开规则、巡检在售现货或比对同品类定价…',
  );

  // Clicking role chip while thinking populates input cleanly without interrupting stream
  vm.thinking.value = true;
  vm.triggerRoleQuickChip(vm.activeRoleToolbarChips.value[0]);
  assert.equal(vm.input.value, vm.activeRoleToolbarChips.value[0].query);
  vm.thinking.value = false;

  // Switch workspace to Platform Admin
  store.workspace = { platformAdmin: true, merchants: [] };
  assert.equal(vm.isPlatformAdminRole.value, true);
  assert.equal(vm.isMerchantRole.value, false);
  assert.equal(vm.activePrompts.value.length, 4);
  assert.equal(vm.activeRoleToolbarChips.value.length, 4);
  assert.equal(
    vm.composerPlaceholder.value,
    '以平台视角核查公开服务规则、巡检各门店在售商品或售后条款…',
  );
});

test('GuideRecommendations single-item badge zero truncation & zero <style scoped> / v-html guards across all modified Vue SFCs', () => {
  const recSrc = readFileSync(
    join(FRONTEND_SRC_ROOT, 'components/GuideRecommendations.vue'),
    'utf8',
  );
  assert.match(recSrc, /class="rec-tradeoff-inline is-single-badge"/);
  assert.match(recSrc, /items\.length === 1/);

  const guideCss = readFileSync(join(FRONTEND_SRC_ROOT, 'styles/guide.css'), 'utf8');
  assert.match(
    guideCss,
    /\.guide-chatgpt-shell \.rec-item\.is-single-item \.rec-card-media-wrap > \.rec-tradeoff-badge\s*\{\s*display:\s*none;/s,
  );
  assert.match(
    guideCss,
    /\.guide-chatgpt-shell \.rec-tradeoff-inline\.is-single-badge\s*\{[^}]*white-space:\s*nowrap;[^}]*max-width:\s*none;/s,
  );
  assert.match(
    guideCss,
    /\.rec-tradeoff-badge\s*\{[^}]*max-width:\s*calc\(100% - 38px\);[^}]*white-space:\s*nowrap;/s,
  );

  const guideSrc = readFileSync(join(FRONTEND_SRC_ROOT, 'pages/Guide.vue'), 'utf8');
  assert.match(guideSrc, /data-testid="guide-role-quick-chips"/);
  assert.match(guideSrc, /prewarmSharedSandboxClient/);

  const vueFilesToVerify = [
    ...walkFiles(join(FRONTEND_SRC_ROOT, 'genui/iui'))
      .filter((f) => f.endsWith('.vue'))
      .map((f) => relative(FRONTEND_SRC_ROOT, f).replace(/\\/g, '/')),
    'components/GuideRecommendations.vue',
    'components/GuideComposer.vue',
    'pages/Guide.vue',
  ];

  for (const rel of vueFilesToVerify) {
    const src = readFileSync(join(FRONTEND_SRC_ROOT, rel), 'utf8');
    assert.equal(
      /<style\b[^>]*\bscoped\b/i.test(src),
      false,
      `${rel} must NEVER use <style scoped>`,
    );
    assert.equal(/\bv-html\b/.test(src), false, `${rel} must NEVER use v-html`);
  }
});
