import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as VueRuntime from 'vue';
import { renderToString } from 'vue/server-renderer';
import { compileScript, parse as parseSfc } from '@vue/compiler-sfc';
import ts from 'typescript';
import { createParser, createStreamingParser } from '@openuidev/lang-core';
import { openuiStaticCssPlugin } from '../scripts/openuiStaticCssPlugin.mjs';
import { registerSfcTestHooks } from './sfc-loader.mjs';

// Stub browser-only `react-dom/client` so `reactIsland.ts` can be verified in Node 22 ESM.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'react-dom/client') {
      return { url: 'campus-test:react-dom-client-stub', shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'campus-test:react-dom-client-stub') {
      return {
        format: 'module',
        shortCircuit: true,
        source: 'export const createRoot = () => ({ render() {}, unmount() {} });',
      };
    }
    return nextLoad(url, context);
  },
});

registerSfcTestHooks();

const FRONTEND_SRC_ROOT = fileURLToPath(new URL('../src', import.meta.url));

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

test('OpenUI Intelligent UI Library security & streaming parser contract', async () => {
  const {
    buildDormAaBillText,
    campusReactOpenUiLibrary,
    computeStoreClosingStatus,
    extractOpenUiActionPrompt,
    formatCampusSleepHour,
  } = await import('../src/genui/openui/reactIsland.ts');
  const schema = campusReactOpenUiLibrary.toJSONSchema();
  const defs = schema?.$defs || {};
  const componentMap = campusReactOpenUiLibrary.components || {};

  // Dangerous / disallowed components must stay removed from both component map and JSON schema
  for (const forbidden of ['HtmlView', 'YouTube']) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(componentMap, forbidden),
      false,
      `${forbidden} must NOT be registered in campusReactOpenUiLibrary.components`,
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(defs, forbidden),
      false,
      `${forbidden} must NOT appear in campusReactOpenUiLibrary.toJSONSchema().$defs`,
    );
  }

  // Required OpenUI + campus domain components must be registered
  const required = [
    'Col',
    'Row',
    'Card',
    'Title',
    'Text',
    'Badge',
    'Chart',
    'Svg',
    'CampusBudgetSummary',
    'CampusProductRow',
    'CampusBudgetSlider',
    'CampusCaffeineSandbox',
    'CampusPickupRouteBar',
    'Stack',
  ];
  for (const name of required) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(componentMap, name),
      true,
      `${name} must be registered in campusReactOpenUiLibrary.components`,
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(defs, name),
      true,
      `${name} must appear in campusReactOpenUiLibrary.toJSONSchema().$defs`,
    );
  }

  // Wave 2 micro-tools + @ToAssistant positional OpenUI Lang program parses with zero errors
  const wave2Program = [
    'root = Col([Card([summary, routeBar, caffeineBox, row1, actionBtn])])',
    '$budget = 25',
    '$people = 3',
    '$sleepHour = 25',
    '$q1 = 2',
    'total = @Mul(12.5, $q1)',
    'summary = CampusBudgetSummary($budget, total, $people)',
    'routeBar = CampusPickupRouteBar([{storeName: "北苑便利店", zone: "北苑", closingTime: "22:30", itemCount: $q1}, {storeName: "学一自提站", zone: "中区", closingTime: "23:00", itemCount: 1}])',
    'caffeineBox = CampusCaffeineSandbox([{title: "冰萃美式", caffeineMg: 95, qty: $q1}], $sleepHour, 20)',
    'row1 = CampusProductRow("sku-1", "冰萃美式", "北苑便利店 · 库存 3", 12.5, 3, $q1, "/media/coffee.png", "平替省钱")',
    'actionBtn = Button("换低因平替", @ToAssistant("把冰萃美式换成无糖低因茶饮"), "outline", "primary", "sm")',
  ].join('\n');
  const wave2Parser = createParser(schema);
  const wave2Res = wave2Parser.parse(wave2Program);
  assert.ok(wave2Res.root, 'Wave 2 micro-tool program must parse to non-null root');
  assert.deepEqual(wave2Res.meta.errors, []);
  assert.deepEqual(wave2Res.meta.unresolved, []);
  assert.deepEqual(wave2Res.meta.orphaned, []);

  // Verify Wave 2 pure micro-tool helpers (sleepHour, closingTime, cent-exact AA bill, @ToAssistant prompt extraction)
  assert.equal(formatCampusSleepHour(23, true), '23:00');
  assert.equal(formatCampusSleepHour(24, true), '00:00');
  assert.equal(formatCampusSleepHour(25.5, true), '次日 01:30');
  assert.equal(formatCampusSleepHour(25, false), '01:00');

  const refNow = new Date(2026, 11, 27, 21, 50, 0);
  assert.deepEqual(computeStoreClosingStatus('22:20', refNow), {
    text: '距打烊 30m',
    tone: 'urgent',
  });
  assert.deepEqual(computeStoreClosingStatus('23:30', refNow), {
    text: '距打烊 1h 40m',
    tone: 'open',
  });
  assert.deepEqual(computeStoreClosingStatus('21:30', refNow), {
    text: '今日已打烊 · 可预约明日',
    tone: 'closed',
  });
  assert.deepEqual(computeStoreClosingStatus('', refNow), {
    text: '营业中 · 到店即取',
    tone: 'open',
  });

  const aaText = buildDormAaBillText(10, 3, [
    { skuId: 'sku-1', title: '无糖乌龙茶', qty: 2, unitPrice: 5 },
  ]);
  assert.match(
    aaText,
    /【青柠校园自提 AA 账单】共 3 人 · 合计 ¥10\.00（人均 ¥3\.33，其中 1 人 ¥3\.34）/,
  );
  assert.match(aaText, /无糖乌龙茶 ×2（¥10\.00）/);

  assert.equal(
    extractOpenUiActionPrompt({
      type: 'continue_conversation',
      params: {},
      humanFriendlyMessage: '把冰萃美式换成无糖低因茶饮',
    }),
    '把冰萃美式换成无糖低因茶饮',
  );
  assert.equal(
    extractOpenUiActionPrompt({
      type: 'open_url',
      params: { url: 'https://example.com' },
      humanFriendlyMessage: '',
    }),
    '',
  );

  // Token-by-token streaming parse of multi-line reactive OpenUI program
  const program =
    'root = Col([CampusBudgetSummary(20, total), Card([CampusProductRow("sku-1", "无糖乌龙茶", "学一店", 6, 10, $q1)])])\n$q1 = 2\ntotal = @Mul(6, $q1)';
  const parser = createStreamingParser(schema);
  let parsed = null;
  for (const ch of program) {
    parsed = parser.push(ch);
  }
  assert.ok(parsed, 'streaming parser must return a parse result');
  assert.ok(parsed.root, 'parsed root AST must be non-null');
  assert.equal(parsed.root.type, 'element');
  assert.equal(parsed.root.typeName, 'Col');
  assert.equal(parsed.meta.incomplete, false);
  assert.deepEqual(parsed.meta.errors, []);
  assert.deepEqual(parsed.meta.unresolved, []);
  assert.deepEqual(parsed.meta.orphaned, []);
  assert.equal(parsed.meta.statementCount, 3);

  // Cross-stack contract: every :::iui ... :::end exemplar in ai-service/app/intelligent_ui.py
  // MUST parse with ZERO positional/type/function errors against campusReactOpenUiLibrary!
  const pySrc = readFileSync(
    join(FRONTEND_SRC_ROOT, '../../ai-service/app/intelligent_ui.py'),
    'utf8',
  );
  const exemplarBlocks = [...pySrc.matchAll(/:::iui\r?\n([\s\S]*?)\r?\n:::end/g)].map((m) => m[1]);
  assert.ok(exemplarBlocks.length >= 3, 'Expected >= 3 OpenUI Lang exemplars in intelligent_ui.py');
  const fullParser = createParser(schema);
  for (let idx = 0; idx < exemplarBlocks.length; idx++) {
    const res = fullParser.parse(exemplarBlocks[idx]);
    assert.ok(res.root, `Python exemplar #${idx + 1} must parse to non-null root`);
    assert.deepEqual(
      res.meta.errors,
      [],
      `Python exemplar #${idx + 1} positional/schema errors: ${JSON.stringify(res.meta.errors)}`,
    );
    assert.deepEqual(
      res.meta.unresolved,
      [],
      `Python exemplar #${idx + 1} unresolved refs: ${JSON.stringify(res.meta.unresolved)}`,
    );
    assert.deepEqual(
      res.meta.orphaned,
      [],
      `Python exemplar #${idx + 1} orphaned statements: ${JSON.stringify(res.meta.orphaned)}`,
    );
  }
});

test('openuiStaticCssPlugin enforces zero runtime <style> CSP compliance and precompiles light/dark --openui-* tokens', async () => {
  const plugin = openuiStaticCssPlugin();
  const resolvedId = plugin.resolveId('virtual:openui-static.css');
  assert.equal(resolvedId, '\0virtual:openui-static.css');

  const staticCss = await plugin.load(resolvedId);
  assert.equal(typeof staticCss, 'string');
  assert.ok(staticCss.includes('--openui-text-neutral-primary'));
  assert.ok(staticCss.includes('--openui-intelligent-space-section'));
  assert.ok(staticCss.includes('[data-color-mode="dark"] .iui-openui-scope'));
  assert.ok(
    staticCss.includes(
      '@keyframes openui-spin { 0% { transform: rotate(0deg); } 100% { transform: rotate(360deg); } }',
    ),
    'Static CSS must precompile @keyframes openui-spin for strict CSP',
  );
  assert.match(staticCss, /\.go\d+\s*\{/);

  // Neutralize runtime <style> injection across all 5 OpenUI module IDs
  const defaultsRes = plugin.transform(
    'const order = createStyleTag(); document.head.prepend(order);',
    '/app/node_modules/@openuidev/react-components/dist/styles/defaults.mjs?v=1',
  );
  assert.equal(defaultsRes.code, 'export {};\n');

  const cssRes = plugin.transform(
    'const inBrowser = () => typeof window === "object";\nexport { inBrowser };',
    'G:\\repo\\node_modules\\@openuidev\\react-components\\dist\\styles\\css.mjs',
  );
  assert.equal(cssRes.code.includes('typeof window === "object"'), false);
  assert.match(cssRes.code, /const inBrowser = \(\) => false;/);

  for (const themeId of [
    '/app/node_modules/@openuidev/react-components/dist/components/ThemeProvider/ThemeProvider.mjs',
    '/app/node_modules/@openuidev/intelligent-ui-library/dist/components/ThemeProvider/ThemeProvider.mjs',
    '/app/node_modules/@openuidev/react-lang/dist/index.mjs',
  ]) {
    const res = plugin.transform('const style = {}; document.head.appendChild(style);', themeId);
    assert.equal(
      res.code.includes('document.head.appendChild(style)'),
      false,
      `${themeId} must neutralize document.head.appendChild(style)`,
    );
    assert.match(res.code, /void style;/);
  }
});

test('P0-6 / P1-1 / P1-9: openuiStaticCssPlugin transforms real node_modules files, stubs katex/Prism, tree-shakes Lucide icons, and fails closed on drift or missed targets', () => {
  const nodeModulesRoot = join(FRONTEND_SRC_ROOT, '../node_modules');
  const lucideTarget = join(
    nodeModulesRoot,
    '@openuidev/react-components/dist/components/_shared/icons/lucide/lucideDynamicImports.mjs',
  );
  const realTargets = [
    join(nodeModulesRoot, '@openuidev/react-components/dist/styles/defaults.mjs'),
    join(nodeModulesRoot, '@openuidev/react-components/dist/styles/css.mjs'),
    join(
      nodeModulesRoot,
      '@openuidev/react-components/dist/components/ThemeProvider/ThemeProvider.mjs',
    ),
    join(
      nodeModulesRoot,
      '@openuidev/intelligent-ui-library/dist/components/ThemeProvider/ThemeProvider.mjs',
    ),
    join(nodeModulesRoot, '@openuidev/react-lang/dist/index.mjs'),
    lucideTarget,
  ];

  const plugin = openuiStaticCssPlugin();
  assert.equal(
    plugin.config,
    undefined,
    'openuiStaticCssPlugin must not duplicate Vite manualChunks config()',
  );
  plugin.configResolved({ command: 'build' });
  plugin.buildStart();
  plugin.transform('// host', '/app/frontend/src/genui/openui/OpenUiHost.vue');

  for (const absTarget of realTargets) {
    const raw = readFileSync(absTarget, 'utf8');
    const transformed = plugin.transform(raw, absTarget);
    assert.ok(transformed && typeof transformed.code === 'string', `Must transform ${absTarget}`);
    assert.equal(
      transformed.code.includes('document.head.appendChild(style)'),
      false,
      `Real file ${absTarget} must have zero document.head.appendChild(style) after transform`,
    );
    if (absTarget === lucideTarget) {
      assert.equal(transformed.code.includes('lucide-react/dynamicIconImports.mjs'), false);
      assert.match(transformed.code, /lucide-react\/dist\/esm\/icons\/circle\.js/);
      assert.match(transformed.code, /lucide-react\/dist\/esm\/icons\/circle-dot\.js/);
      assert.match(transformed.code, /"circle": \(\) => Promise\.resolve\(\{ default:/);
    }
  }
  // All 6 real targets hit -> buildEnd succeeds cleanly
  assert.doesNotThrow(() => plugin.buildEnd());

  // Unused katex & PrismRenderer transitive bloat are stubbed out
  const realMathPath = join(
    nodeModulesRoot,
    '@openuidev/react-components/dist/components/TextContentWrapper/mathRenderer.mjs',
  );
  const mathRes = plugin.transform(readFileSync(realMathPath, 'utf8'), realMathPath);
  assert.equal(mathRes.code.includes('katex'), false);
  assert.match(mathRes.code, /rehypeNoopMath/);

  const realIuiMathPath = join(
    nodeModulesRoot,
    '@openuidev/intelligent-ui-library/dist/components/Math/Math.mjs',
  );
  const iuiMathRes = plugin.transform(readFileSync(realIuiMathPath, 'utf8'), realIuiMathPath);
  assert.equal(iuiMathRes.code.includes('katex'), false);
  assert.match(iuiMathRes.code, /export function MathBlock/);

  const realCodeBlockPath = join(
    nodeModulesRoot,
    '@openuidev/react-components/dist/components/CodeBlock/CodeBlock.mjs',
  );
  const codeBlockRes = plugin.transform(readFileSync(realCodeBlockPath, 'utf8'), realCodeBlockPath);
  assert.equal(codeBlockRes.code.includes('PrismRenderer.mjs'), false);

  const realPrismPath = join(
    nodeModulesRoot,
    '@openuidev/react-components/dist/components/CodeBlock/PrismRenderer.mjs',
  );
  const prismRes = plugin.transform(readFileSync(realPrismPath, 'utf8'), realPrismPath);
  assert.equal(prismRes.code.includes('react-syntax-highlighter'), false);
  assert.match(prismRes.code, /PlainCodeRenderer/);

  // Fail-closed: drifted file missing expected pattern MUST throw
  for (const driftedId of realTargets) {
    assert.throws(
      () => plugin.transform('export const driftedNoTargetPattern = 1;\n', driftedId),
      /Expected (?:CSP target|lucide dynamic import) pattern not found/,
      `Drifted ${driftedId} must throw fail-closed error`,
    );
  }

  // Fail-closed: production build with OpenUiHost bundled but missed CSP targets MUST throw in buildEnd
  const missedPlugin = openuiStaticCssPlugin();
  missedPlugin.configResolved({ command: 'build' });
  missedPlugin.buildStart();
  missedPlugin.transform('// host', '/app/frontend/src/genui/openui/OpenUiHost.vue');
  assert.throws(
    () => missedPlugin.buildEnd(),
    /Fatal CSP neutralization check failed/,
    'buildEnd must throw when OpenUiHost is bundled and required CSP targets had 0 hits',
  );
});

test('IntelligentUiBlock Truth Skeleton, zero-CLS islandReady handoff, and subtle action-bar micro-note', async () => {
  const unmountCbs = [];
  const { component, template } = await loadSetupSfcModule('genui/iui/IntelligentUiBlock.vue', {
    vue: {
      ...VueRuntime,
      provide: () => {},
      onBeforeUnmount: (cb) => unmountCbs.push(cb),
    },
    './intelligent-ui.css': {},
  });

  assert.match(template, /data-testid="iui-locked-skeleton"/);
  assert.match(template, /正在构建交互控件…/);
  assert.match(template, /确认后仅加入购物车，不会自动下单/);

  const props = VueRuntime.reactive({
    block: {
      id: 'blk-iui-draft-1',
      props: {
        skeleton: true,
        streaming: true,
        commitReady: true,
        openui: 'root = Col([Title("20元内低糖提神方案")])',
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

  assert.equal(setupState.isOpenUiMode.value, true);
  assert.equal(setupState.islandReady.value, false);
  assert.equal(setupState.runtimeError.value, null);
  assert.equal(setupState.effectiveAuthority.value.planTitle, '20元内低糖提神方案');
  assert.equal(setupState.effectiveAuthority.value.items.length, 1);
  assert.equal(setupState.effectiveAuthority.value.items[0].priceLabel, '¥5.50');
  assert.equal(setupState.activeBudgetCent.value, 2000);
  assert.equal(setupState.showActionBar.value, true);

  // Zero-CLS handoff when island reports ready, and reset if openui code clears
  setupState.islandReady.value = true;
  assert.equal(setupState.islandReady.value, true);
  props.block = {
    ...props.block,
    props: {
      ...props.block.props,
      openui: '',
    },
  };
  await VueRuntime.nextTick();
  assert.equal(setupState.isOpenUiMode.value, false);
  assert.equal(setupState.islandReady.value, false);

  for (const cb of unmountCbs) cb();
});

test('Wave 2 IntelligentUiBlock: post-confirm iui-confirmed-pass collapse/expand, 40px iui-history-pill, and assistant-action forwarding', async () => {
  const unmountCbs = [];
  const { component } = await loadSetupSfcModule('genui/iui/IntelligentUiBlock.vue', {
    vue: {
      ...VueRuntime,
      defineAsyncComponent: () => ({
        name: 'OpenUiHostStub',
        render() {
          return VueRuntime.h('div', { 'data-testid': 'openui-renderer-stub' });
        },
      }),
      provide: () => {},
      onBeforeUnmount: (cb) => unmountCbs.push(cb),
    },
    './intelligent-ui.css': {},
  });

  // Also compile real SFC with inlineTemplate so renderToString verifies real DOM testids
  const absBlockPath = join(FRONTEND_SRC_ROOT, 'genui/iui/IntelligentUiBlock.vue');
  const { descriptor } = parseSfc(readFileSync(absBlockPath, 'utf8'), { filename: absBlockPath });
  const compiledInline = compileScript(descriptor, {
    id: 'iui_wave2_ssr',
    inlineTemplate: true,
  });
  const jsInline = ts.transpileModule(compiledInline.content, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: `${absBlockPath}.ts`,
  }).outputText;
  const inlineMod = { exports: {} };
  new Function('require', 'module', 'exports', jsInline)(
    (spec) => {
      if (spec === 'vue') {
        return {
          ...VueRuntime,
          defineAsyncComponent: () => ({
            name: 'OpenUiHostStub',
            props: ['code', 'streaming'],
            render() {
              return VueRuntime.h('div', { 'data-testid': 'openui-renderer-stub' });
            },
          }),
        };
      }
      if (spec === './intelligent-ui.css') return {};
      throw new Error(`Unexpected require in SSR test: ${spec}`);
    },
    inlineMod,
    inlineMod.exports,
  );
  const SsrBlock = inlineMod.exports.default;

  const baseBlock = (status = 'PENDING') => ({
    id: 'blk-w2',
    props: {
      commitReady: true,
      openui: 'root = Col([Title("夜宵方案")])',
      authority: {
        planTitle: '25元宿舍夜宵方案',
        items: [
          {
            skuId: 'sku-1',
            title: '日式豚骨杯面',
            storeName: '北苑便利店',
            priceCent: 1200,
            available: 15,
            tradable: true,
          },
          {
            skuId: 'sku-2',
            title: '无糖乌龙茶',
            storeName: '北苑便利店',
            priceCent: 600,
            available: 20,
            tradable: true,
          },
        ],
        defaultSkuIds: ['sku-1', 'sku-2'],
        selectableSkuIds: ['sku-1', 'sku-2'],
        proposalQuantities: { 'sku-1': 1, 'sku-2': 2 },
        budgetMaxCent: 2500,
        proposalId: 'prop-w2-1',
        proposalStatus: status,
        commitReady: true,
      },
    },
  });

  // 1. Post-confirm Apple-Pay-style pickup pass collapse & expand
  const confirmedHtml = await renderToString(
    VueRuntime.createSSRApp({
      render: () =>
        VueRuntime.h(SsrBlock, {
          block: baseBlock('CONFIRMED'),
          proposalStatus: 'CONFIRMED',
          streaming: false,
        }),
    }),
  );
  assert.match(confirmedHtml, /data-testid="iui-confirmed-pass"/);
  assert.match(confirmedHtml, /已加入购物车/);
  assert.match(confirmedHtml, /2 款 3 件 · ¥24\.00/);
  assert.match(confirmedHtml, /北苑便利店 · 到店自提/);
  assert.match(confirmedHtml, /查看购物车 →/);
  assert.doesNotMatch(confirmedHtml, /openui-renderer-stub/);

  // 2. 40px historical summary pill when historicalCollapsed === true (unmounts OpenUiHost)
  const historyHtml = await renderToString(
    VueRuntime.createSSRApp({
      render: () =>
        VueRuntime.h(SsrBlock, {
          block: baseBlock('PENDING'),
          proposalStatus: 'PENDING',
          historicalCollapsed: true,
          streaming: false,
        }),
    }),
  );
  assert.match(historyHtml, /data-testid="iui-history-pill"/);
  assert.match(historyHtml, /历史方案/);
  assert.match(historyHtml, /25元宿舍夜宵方案/);
  assert.match(historyHtml, /2 款 · ¥24\.00/);
  assert.match(historyHtml, /展开画布 ▾/);
  assert.doesNotMatch(historyHtml, /openui-renderer-stub/);

  // 3. Setup state toggling & assistant-action forwarding
  const emitted = [];
  const liveProps = VueRuntime.reactive({
    block: baseBlock('CONFIRMED'),
    proposalStatus: 'CONFIRMED',
    historicalCollapsed: false,
    streaming: false,
  });
  const state = component.setup(liveProps, {
    emit: (event, payload) => emitted.push({ event, payload }),
    expose: () => {},
  });

  assert.equal(state.isConfirmedPassCollapsed.value, true);
  assert.equal(state.showActionBar.value, false);
  state.expandedAfterConfirm.value = true;
  await VueRuntime.nextTick();
  assert.equal(state.isConfirmedPassCollapsed.value, false);
  assert.equal(state.showActionBar.value, true);

  // Changing proposalStatus away from CONFIRMED resets expandedAfterConfirm to false
  liveProps.block = baseBlock('PENDING');
  liveProps.proposalStatus = 'PENDING';
  liveProps.historicalCollapsed = true;
  await VueRuntime.nextTick();
  assert.equal(state.expandedAfterConfirm.value, false);
  assert.equal(state.isHistoryCollapsedView.value, true);

  // Manual expand of historical canvas reveals fold bar
  state.manualHistoryExpanded.value = true;
  await VueRuntime.nextTick();
  assert.equal(state.isHistoryCollapsedView.value, false);
  assert.equal(state.showHistoryFoldBar.value, true);

  // Forwarding assistant-action with live $variables
  state.handleOpenUiAssistantAction({
    prompt: '帮我把当前方案调整到 20 元预算以内',
    variables: { $budget: 20, $people: 4, $sleepHour: 25 },
  });
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].event, 'assistant-action');
  assert.deepEqual(emitted[0].payload, {
    prompt: '帮我把当前方案调整到 20 元预算以内',
    variables: { $budget: 20, $people: 4, $sleepHour: 25 },
  });

  // 4. Wave 3: Confirmed partial-selection reload precision when draftItems is null
  const partialConfirmedBlock = {
    id: 'blk-w3-partial',
    props: {
      commitReady: true,
      openui: 'root = Col([Title("夜宵精选")])',
      authority: {
        planTitle: '25元夜宵双店方案',
        items: [
          {
            skuId: 'sku-1',
            title: '日式豚骨杯面',
            storeName: '北苑便利店',
            priceCent: 1200,
            available: 15,
            tradable: true,
          },
          {
            skuId: 'sku-2',
            title: '无糖乌龙茶',
            storeName: '学一自提站',
            priceCent: 550,
            available: 20,
            tradable: true,
          },
        ],
        defaultSkuIds: ['sku-1', 'sku-2'],
        selectableSkuIds: ['sku-1', 'sku-2'],
        proposalQuantities: { 'sku-1': 1, 'sku-2': 1 },
        confirmedSkuIds: ['sku-2'],
        confirmedQuantities: { 'sku-2': 3 },
        budgetMaxCent: 2500,
        proposalId: 'prop-w3-partial',
        proposalStatus: 'CONFIRMED',
        commitReady: true,
      },
    },
  };

  const partialConfirmedHtml = await renderToString(
    VueRuntime.createSSRApp({
      render: () =>
        VueRuntime.h(SsrBlock, {
          block: partialConfirmedBlock,
          proposalStatus: 'CONFIRMED',
          streaming: false,
        }),
    }),
  );
  assert.match(partialConfirmedHtml, /data-testid="iui-confirmed-pass"/);
  assert.match(partialConfirmedHtml, /1 款 3 件 · ¥16\.50/);
  assert.match(partialConfirmedHtml, /学一自提站 · 到店自提/);

  // Fallback to proposalQuantities when confirmedQuantities omits a confirmed SKU
  const partialQtyFallbackState = component.setup(
    VueRuntime.reactive({
      block: {
        ...partialConfirmedBlock,
        props: {
          ...partialConfirmedBlock.props,
          authority: {
            ...partialConfirmedBlock.props.authority,
            proposalQuantities: { 'sku-1': 1, 'sku-2': 2 },
            confirmedQuantities: undefined,
          },
        },
      },
      proposalStatus: 'CONFIRMED',
      streaming: false,
    }),
    { emit: () => {}, expose: () => {} },
  );
  assert.deepEqual(partialQtyFallbackState.activeDraftSelection.value, [
    { skuId: 'sku-2', quantity: 2 },
  ]);
  assert.equal(partialQtyFallbackState.totalQty.value, 2);
  assert.equal(partialQtyFallbackState.authoritativeTotalCent.value, 1100);

  // Expanding details on a confirmed block mounts OpenUiHost whose initial $q1/$q2 emit draft-change:
  // confirmed selection MUST NOT drift back to all recommended items!
  partialQtyFallbackState.handleOpenUiDraftChange({
    items: [
      { skuId: 'sku-1', quantity: 1 },
      { skuId: 'sku-2', quantity: 2 },
    ],
    budgetCent: 3000,
  });
  assert.deepEqual(partialQtyFallbackState.activeDraftSelection.value, [
    { skuId: 'sku-2', quantity: 2 },
  ]);
  assert.equal(partialQtyFallbackState.authoritativeTotalCent.value, 1100);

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
  const {
    buildInterleavedLiveIuiBlocks,
    resolveNextOpenUiSource,
    default: Guide,
  } = await import('../src/pages/Guide.vue');
  const { campusReactOpenUiLibrary } = await import('../src/genui/openui/reactIsland.ts');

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

  // 1b. Wave 3 O(1) incremental openuiDelta accumulation + progressive StreamingParser + hot-patch replacement
  assert.equal(resolveNextOpenUiSource(undefined, { skeleton: true }), '');
  const deltaChunks = [
    'root = Col([CampusBudgetSummary(25, total),\n',
    '  Card([CampusProductRow("sku-1", "冰萃美式", ',
    '"北苑便利店 · 库存 8", 11.5, 8, $q1)])])\n',
    '$q1 = 2\n',
    'total = @Mul(11.5, $q1)',
  ];
  const schema = campusReactOpenUiLibrary.toJSONSchema();
  const deltaStreamParser = createStreamingParser(schema);
  let accSource = '';
  let lastStreamAst = null;
  const seenStatementCounts = [];
  for (const delta of deltaChunks) {
    accSource = resolveNextOpenUiSource(accSource, { openuiDelta: delta });
    lastStreamAst = deltaStreamParser.push(delta);
    seenStatementCounts.push(lastStreamAst.meta.statementCount);
  }
  assert.equal(accSource, deltaChunks.join(''));
  assert.ok(
    seenStatementCounts[0] < seenStatementCounts[seenStatementCounts.length - 1],
    'StreamingParser must compile statements progressively across openuiDelta chunks',
  );
  assert.ok(lastStreamAst?.root, 'Final streamed AST root must be non-null');
  assert.equal(lastStreamAst.meta.incomplete, false);
  assert.deepEqual(lastStreamAst.meta.errors, []);
  assert.deepEqual(lastStreamAst.meta.unresolved, []);
  assert.deepEqual(lastStreamAst.meta.orphaned, []);
  assert.equal(lastStreamAst.meta.statementCount, 3);

  // Authority-only intermediate delta preserves accumulated OpenUI source
  assert.equal(
    resolveNextOpenUiSource(accSource, { authority: { proposalId: 'p-keep' } }),
    accSource,
  );

  // Hot-patch or artifact_locked full payload.openui cleanly replaces accumulated source
  const hotPatchedProgram = [
    'root = Col([CampusBudgetSummary(20, total), Card([CampusProductRow("sku-2", "无糖乌龙茶", "学一自提站 · 库存 12", 5.5, 12, $q2)])])',
    '$q2 = 3',
    'total = @Mul(5.5, $q2)',
  ].join('\n');
  const replacedSource = resolveNextOpenUiSource(accSource, {
    openui: hotPatchedProgram,
    openuiDelta: 'should_be_ignored_when_full_openui_is_present',
  });
  assert.equal(replacedSource, hotPatchedProgram);
  const fullParsed = createParser(schema).parse(replacedSource);
  assert.ok(fullParsed.root);
  assert.deepEqual(fullParsed.meta.errors, []);
  assert.deepEqual(fullParsed.meta.unresolved, []);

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

  // Intelligent UI @ToAssistant action while thinking also populates input cleanly so nothing is lost
  vm.handleIntelligentUiAction({
    prompt: '帮我合并成同一家门店自提',
    variables: { $budget: 25, $people: 4, $sleepHour: 25 },
  });
  assert.equal(vm.input.value, '帮我合并成同一家门店自提');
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
  assert.match(guideSrc, /preloadOpenUiHost/);

  const vueFilesToVerify = [
    ...walkFiles(join(FRONTEND_SRC_ROOT, 'genui/iui'))
      .filter((f) => f.endsWith('.vue'))
      .map((f) => relative(FRONTEND_SRC_ROOT, f).replace(/\\/g, '/')),
    ...walkFiles(join(FRONTEND_SRC_ROOT, 'genui/openui'))
      .filter((f) => f.endsWith('.vue'))
      .map((f) => relative(FRONTEND_SRC_ROOT, f).replace(/\\/g, '/')),
    'components/genui/GenUiBlockList.vue',
    'components/GuideConversation.vue',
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

  for (const iuiVue of ['genui/iui/IntelligentUiBlock.vue', 'genui/openui/OpenUiHost.vue']) {
    const src = readFileSync(join(FRONTEND_SRC_ROOT, iuiVue), 'utf8');
    assert.equal(
      /\sstyle\s*=\s*["']/.test(src),
      false,
      `${iuiVue} must avoid static HTML style="..." attributes under CSP style-src 'self'`,
    );
  }
});

test('P1-4: IntelligentUiBlock respects live available=0 (sold-out) and never injects placeholder store names', async () => {
  const unmountCbs = [];
  const { component } = await loadSetupSfcModule('genui/iui/IntelligentUiBlock.vue', {
    vue: {
      ...VueRuntime,
      provide: () => {},
      onBeforeUnmount: (cb) => unmountCbs.push(cb),
    },
    './intelligent-ui.css': {},
  });

  const blockSrc = readFileSync(
    join(FRONTEND_SRC_ROOT, 'genui/iui/IntelligentUiBlock.vue'),
    'utf8',
  );
  assert.equal(
    blockSrc.includes('校内严选店'),
    false,
    'IntelligentUiBlock.vue must NEVER hardcode 校内严选店',
  );

  const props = VueRuntime.reactive({
    block: {
      id: 'blk-soldout-check',
      props: {
        commitReady: true,
        authority: {
          items: [
            {
              skuId: 'sku-live-zero',
              title: '无糖乌龙茶 500ml',
              priceCent: 550,
              available: 12,
              tradable: true,
            },
            {
              skuId: 'sku-in-stock',
              title: '全麦三明治',
              storeName: '南苑面包坊',
              priceCent: 900,
              available: 6,
              tradable: true,
            },
          ],
          defaultSkuIds: ['sku-live-zero', 'sku-in-stock'],
          selectableSkuIds: ['sku-live-zero', 'sku-in-stock'],
          proposalQuantities: { 'sku-live-zero': 1, 'sku-in-stock': 1 },
          proposalId: 'prop-live-1',
          proposalStatus: 'PENDING',
          commitReady: true,
        },
      },
    },
    displayItems: [
      {
        skuId: 'sku-live-zero',
        title: '无糖乌龙茶 500ml',
        priceCent: 550,
        available: 0,
      },
    ],
    activeOwner: true,
    activeProposalId: 'prop-live-1',
    selectedIds: ['sku-live-zero', 'sku-in-stock'],
    itemQuantities: { 'sku-live-zero': 1, 'sku-in-stock': 1 },
  });

  const state = component.setup(props, { emit: () => {}, expose: () => {} });
  const auth = state.effectiveAuthority.value;

  assert.equal(
    auth.itemsBySku['sku-live-zero'].available,
    0,
    'Live available=0 MUST override stale positive authority stock',
  );
  assert.equal(auth.itemsBySku['sku-live-zero'].tradable, false);
  assert.equal(auth.selectableSkuIds.includes('sku-live-zero'), false);
  assert.equal(auth.itemsBySku['sku-live-zero'].storeName, '');
  assert.equal(auth.itemsBySku['sku-live-zero'].merchantName, '');
  assert.equal(auth.itemsBySku['sku-in-stock'].storeName, '南苑面包坊');

  for (const cb of unmountCbs) cb();
});

test('P0-1 & P1-3: CampusProductRow authoritative binding, host pricing functions, CampusBudgetSummary override, and CampusOpenUiErrorBoundary', async () => {
  const React = (await import('react')).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { Renderer } = await import('@openuidev/react-lang');
  const {
    AuthorityContext,
    CampusOpenUiErrorBoundary,
    CartBridgeContext,
    createCampusOpenUiLibrary,
  } = await import('../src/genui/openui/reactIsland.ts');

  const authority = {
    planTitle: '校内权威核验套餐',
    proposalId: 'prop-auth-1',
    itemsBySku: {
      'sku-real': {
        skuId: 'sku-real',
        title: '东方树叶无糖乌龙茶',
        storeName: '北苑便利店',
        specKey: '500ml',
        priceCent: 550,
        priceLabel: '¥5.50',
        available: 4,
        tradable: true,
      },
      'sku-soldout': {
        skuId: 'sku-soldout',
        title: '限售冰美式',
        storeName: '',
        specKey: '大杯',
        priceCent: 1200,
        priceLabel: '¥12.00',
        available: 0,
        tradable: false,
      },
    },
  };

  // 1. Authoritative host functions @AuthPrice, @LineTotal, @AuthStock via official createLibrary
  const authLib = createCampusOpenUiLibrary({ current: authority });
  assert.equal(authLib.functions.AuthPrice.fn({ skuId: 'sku-real' }), 5.5);
  assert.equal(authLib.functions.AuthPrice.fn({ skuId: 'sku-soldout' }), 0);
  assert.equal(authLib.functions.AuthPrice.fn({ skuId: 'sku-hallucinated' }), 0);
  assert.equal(authLib.functions.LineTotal.fn({ skuId: 'sku-real', qty: 3 }), 16.5);
  assert.equal(authLib.functions.LineTotal.fn({ skuId: 'sku-soldout', qty: 2 }), 0);
  assert.equal(authLib.functions.LineTotal.fn({ skuId: 'sku-hallucinated', qty: 5 }), 0);
  assert.equal(authLib.functions.AuthStock.fn({ skuId: 'sku-real' }), 4);
  assert.equal(authLib.functions.AuthStock.fn({ skuId: 'sku-soldout' }), 0);
  assert.equal(authLib.functions.AuthStock.fn({ skuId: 'sku-hallucinated' }), 0);

  // 2. Render adversarial OpenUI Lang program where LLM fabricates prices, stock, and an unlocked SKU
  const adversarialProgram = [
    'root = Col([summary, rowReal, rowSoldOut, rowFake])',
    '$q1 = 2',
    '$q2 = 1',
    '$q3 = 3',
    'summary = CampusBudgetSummary(20, 0.02)',
    'rowReal = CampusProductRow("sku-real", "幻觉改名饮料", "假店 ¥0.01 · 库存 999", 0.01, 999, $q1)',
    'rowSoldOut = CampusProductRow("sku-soldout", "限售冰美式", "假库存 50", 1.0, 50, $q2)',
    'rowFake = CampusProductRow("sku-hallucinated", "未锁定假商品", "黑店 ¥0.99", 0.99, 88, $q3)',
  ].join('\n');

  const reportedCalls = [];
  const bridge = {
    reportSkuQty(skuId, qty, meta) {
      reportedCalls.push({ skuId, qty, meta });
    },
    reportBudgetYuan() {},
    getActiveItems() {
      // Even if a rogue item were injected alongside real item, summary must only count authoritative tradable SKUs
      return [
        { skuId: 'sku-real', title: '东方树叶无糖乌龙茶', qty: 2, unitPrice: 0.01 },
        { skuId: 'sku-hallucinated', title: '未锁定假商品', qty: 3, unitPrice: 99 },
      ];
    },
    hasReportedAuthoritativeRows() {
      return true;
    },
  };

  const renderedHtml = renderToStaticMarkup(
    React.createElement(
      AuthorityContext.Provider,
      { value: authority },
      React.createElement(
        CartBridgeContext.Provider,
        { value: bridge },
        React.createElement(Renderer, {
          response: adversarialProgram,
          library: authLib,
          isStreaming: false,
        }),
      ),
    ),
  );

  // Unlocked SKU is blocked and NEVER displays fabricated title/price
  assert.match(renderedHtml, /class="iui-unverified-sku-blocked"/);
  assert.match(renderedHtml, /data-unverified-sku="sku-hallucinated"/);
  assert.match(renderedHtml, /未锁定商品已拦截，不计入结算/);
  assert.equal(renderedHtml.includes('未锁定假商品'), false);
  assert.equal(renderedHtml.includes('¥0.99'), false);

  // Verified SKU renders authoritative price (¥5.50 * 2 = ¥11.00), stock (库存 4), and ignores drifted ¥0.01 / 999
  assert.match(renderedHtml, /东方树叶无糖乌龙茶/);
  assert.match(renderedHtml, /北苑便利店 · 500ml · ¥5\.50 · 库存 4/);
  assert.match(renderedHtml, /¥11\.00/);
  assert.equal(renderedHtml.includes('¥0.01'), false);
  assert.equal(renderedHtml.includes('库存 999'), false);
  assert.equal(renderedHtml.includes('校内严选店'), false);

  // Live sold-out SKU renders 已售罄 and disables + stepper
  assert.match(renderedHtml, /已售罄/);

  // Budget summary cross-checks authoritative total (¥11.00) instead of drifted LLM 0.02
  assert.match(renderedHtml, /¥11\.00/);
  assert.equal(renderedHtml.includes('¥0.02'), false);
  assert.equal(
    reportedCalls.some((c) => c.skuId === 'sku-hallucinated'),
    false,
    'Hallucinated SKU must never be registered in cart bridge',
  );

  // 3. React ErrorBoundary renders authoritative fallback card and resets on code/draftId change
  assert.deepEqual(CampusOpenUiErrorBoundary.getDerivedStateFromError(), { hasError: true });
  assert.deepEqual(
    CampusOpenUiErrorBoundary.getDerivedStateFromProps(
      { code: 'root = Col([])', draftId: 'd-2', authority },
      { hasError: true, resetKey: 'd-1::root = Col([])' },
    ),
    { hasError: false, resetKey: 'd-2::root = Col([])' },
  );
  assert.deepEqual(
    CampusOpenUiErrorBoundary.getDerivedStateFromProps(
      { code: 'root = Col([Title("next")])', draftId: 'd-1', authority },
      { hasError: true, resetKey: 'd-1::root = Col([])' },
    ),
    { hasError: false, resetKey: 'd-1::root = Col([Title("next")])' },
  );

  const boundaryInstance = new CampusOpenUiErrorBoundary({
    code: 'broken',
    draftId: 'd-err',
    authority,
  });
  boundaryInstance.state = { hasError: true, resetKey: 'd-err::broken' };
  const fallbackHtml = renderToStaticMarkup(boundaryInstance.render());
  assert.match(fallbackHtml, /iui-error-boundary-fallback/);
  assert.match(fallbackHtml, /校内权威核验套餐/);
  assert.match(fallbackHtml, /东方树叶无糖乌龙茶/);
  assert.match(fallbackHtml, /¥5\.50/);
  assert.match(fallbackHtml, /限售冰美式/);
  assert.match(fallbackHtml, /¥12\.00/);
  assert.equal(fallbackHtml.includes('校内严选店'), false);
});

test('P0-4 & P1-2: Guide.vue handleIntelligentUiAction sends clean question without suffix and passes sanitized uiState.canvasVariables', async (t) => {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevLocation = globalThis.location;
  const prevVue = globalThis.Vue;
  const prevFetch = globalThis.fetch;

  let capturedStreamBody = null;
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

  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/auth/csrf')) {
      return new Response(
        JSON.stringify({ code: '0000', data: { headerName: 'X-CSRF-TOKEN', token: 'csrf-iui' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (u.endsWith('/auth/me')) {
      return new Response(JSON.stringify({ code: '0000', data: store.user }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.endsWith('/ai/chat/stream')) {
      capturedStreamBody = JSON.parse(String(init.body || '{}'));
      const sse =
        'event: completed\ndata: {"schemaVersion":2,"seq":1,"revision":1,"conversationId":"conv-iui-clean","data":{"conversationId":"conv-iui-clean","answer":"已为您调整到预算内。","proposal":null}}\n\n';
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

  t.after(() => {
    replaceSession(null);
    store.workspace = null;
    resetCsrf();
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.location = prevLocation;
    globalThis.Vue = prevVue;
    globalThis.fetch = prevFetch;
  });

  // Verify Guide.vue removed dead buildIntelligentUiContextSuffix and static legacy imports
  const guideSrc = readFileSync(join(FRONTEND_SRC_ROOT, 'pages/Guide.vue'), 'utf8');
  assert.equal(guideSrc.includes('buildIntelligentUiContextSuffix'), false);
  assert.equal(guideSrc.includes('[当前画布参数:'), false);
  assert.equal(guideSrc.includes('useLegacyGuide'), false);
  assert.equal(guideSrc.includes('GuideCanvasPane'), false);
  assert.equal(guideSrc.includes('GuidePreviewStrip'), false);

  resetCsrf();
  replaceSession({ userId: 'u-iui-clean', username: 'student02' });
  store.workspace = { platformAdmin: false, merchants: [] };
  const vm = Guide.setup();

  await vm.handleIntelligentUiAction({
    prompt: '帮我把当前方案调整到 20 元预算以内',
    variables: {
      $budget: 20,
      $people: 4,
      $sleepHour: 25,
      $q1: 2,
      'invalid-key!': 'dropped',
      __proto__: 'evil',
      note: '少冰\n\x07无糖',
    },
  });

  assert.ok(capturedStreamBody, 'handleIntelligentUiAction must POST /ai/chat/stream');
  assert.equal(
    capturedStreamBody.question,
    '帮我把当前方案调整到 20 元预算以内',
    'question must be 100% pure cleanPrompt with ZERO [当前画布参数:] suffix',
  );
  assert.equal(capturedStreamBody.question.includes('[当前画布参数:'), false);
  assert.deepEqual(capturedStreamBody.uiState?.canvasVariables, {
    budget: '20',
    people: '4',
    sleepHour: '25',
    q1: '2',
    note: '少冰无糖',
  });
});

test('Plan B Track 1: explicit per-island authority isolation, all 6 Opus S3 render-layer probes, and unified normalizeUiState', async () => {
  const React = (await import('react')).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { Renderer } = await import('@openuidev/react-lang');
  const { ThemeProvider } = await import('@openuidev/intelligent-ui-library');
  const {
    AuthorityContext,
    campusOpenUiDarkTheme,
    campusOpenUiLightTheme,
    createCampusOpenUiLibrary,
  } = await import('../src/genui/openui/reactIsland.ts');
  const { normalizeUiState } = await import('../src/services/guide-conversation.js');
  const { createAiStreamClient } = await import('../src/services/ai-stream-client.ts');

  // 1. Global implicit authority channel is completely removed
  const blockSrc = readFileSync(
    join(FRONTEND_SRC_ROOT, 'genui/iui/IntelligentUiBlock.vue'),
    'utf8',
  );
  const hostSrc = readFileSync(join(FRONTEND_SRC_ROOT, 'genui/openui/OpenUiHost.vue'), 'utf8');
  const islandSrc = readFileSync(join(FRONTEND_SRC_ROOT, 'genui/openui/reactIsland.ts'), 'utf8');
  assert.equal(blockSrc.includes('AUTHORITY_CHANNEL_SYMBOL'), false);
  assert.equal(blockSrc.includes('data-iui-block-id'), false);
  assert.match(blockSrc, /:authority="effectiveAuthority"/);
  assert.match(hostSrc, /authority\?:\s*OpenUiAuthoritySnapshot\s*\|\s*null/);
  assert.equal(islandSrc.includes('AUTHORITY_CHANNEL_SYMBOL'), false);
  assert.equal(islandSrc.includes('data-iui-block-id'), false);
  assert.equal(islandSrc.includes('createAuthoritativeOpenUiLibrary'), false);

  // 2. Concurrent isolated library instances with zero global channel
  const authA = {
    budgetMaxCent: 3000,
    defaultSkuIds: ['sku-1', 'sku-2'],
    proposalQuantities: { 'sku-1': 1, 'sku-2': 1 },
    itemsBySku: {
      'sku-1': {
        skuId: 'sku-1',
        title: '招牌冰美式',
        priceCent: 1290,
        available: 6,
        tradable: true,
      },
      'sku-2': {
        skuId: 'sku-2',
        title: '抹茶贝果',
        priceCent: 1300,
        available: 3,
        tradable: true,
      },
      'sku-zero': {
        skuId: 'sku-zero',
        title: '异常零价商品',
        priceCent: 0,
        available: 5,
        tradable: true,
      },
      'sku-off': {
        skuId: 'sku-off',
        title: '下架商品',
        priceCent: 1100,
        available: 5,
        tradable: false,
      },
    },
  };
  const authB = {
    budgetMaxCent: 5000,
    itemsBySku: {
      'sku-1': {
        skuId: 'sku-1',
        title: '大杯热拿铁',
        priceCent: 1850,
        available: 9,
        tradable: true,
      },
    },
  };
  const libA = createCampusOpenUiLibrary({ current: authA });
  const libB = createCampusOpenUiLibrary({ current: authB });

  const isolatedProgram = [
    'root = Col([Badge(@Yuan(@AuthPrice("sku-1"))), Badge(@Yuan(@LineTotal("sku-1", 2))), Caption("库存 " + @AuthStock("sku-1")), Caption("零价 " + @AuthPrice("sku-zero")), Caption("下架 " + @AuthPrice("sku-off"))])',
  ].join('\n');
  const htmlA = renderToStaticMarkup(
    React.createElement(
      AuthorityContext.Provider,
      { value: authA },
      React.createElement(
        ThemeProvider,
        { mode: 'light', lightTheme: campusOpenUiLightTheme, darkTheme: campusOpenUiDarkTheme },
        React.createElement(Renderer, { response: isolatedProgram, library: libA }),
      ),
    ),
  );
  const htmlB = renderToStaticMarkup(
    React.createElement(
      AuthorityContext.Provider,
      { value: authB },
      React.createElement(
        ThemeProvider,
        { mode: 'light', lightTheme: campusOpenUiLightTheme, darkTheme: campusOpenUiDarkTheme },
        React.createElement(Renderer, { response: isolatedProgram, library: libB }),
      ),
    ),
  );
  assert.match(htmlA, /¥12\.90/);
  assert.match(htmlA, /¥25\.80/);
  assert.match(htmlA, /库存 6/);
  assert.match(htmlA, /零价 0/);
  assert.match(htmlA, /下架 0/);
  assert.equal(htmlA.includes('¥18.50'), false);

  assert.match(htmlB, /¥18\.50/);
  assert.match(htmlB, /¥37\.00/);
  assert.match(htmlB, /库存 9/);
  assert.equal(htmlB.includes('¥12.90'), false);

  // 3. All 6 Opus S3 adversarial probes are blocked/sanitized while legitimate totals & budget survive
  const s3Program = [
    'root = Col([p1, p2, p3, p4, p5, p6, legitTotal, legitBudget])',
    'total = 19.9',
    'p1 = Label("特价 ¥9.90")',
    'p2 = Button("¥5 加购")',
    'p3 = Caption("只要 9.9 元")',
    'p4 = Badge("合计 " + @Yuan(total))',
    'p5 = Chart([{name: "幻觉新品", priceYuan: 8.8}], "bar", "name", ["priceYuan"])',
    'p6 = Label("特惠 ¥１２")',
    'legitTotal = Badge("核验合计 " + @Yuan(@Sum([@LineTotal("sku-1", 1), @LineTotal("sku-2", 1)])))',
    'legitBudget = Caption("30元预算")',
  ].join('\n');
  const s3Html = renderToStaticMarkup(
    React.createElement(
      AuthorityContext.Provider,
      { value: authA },
      React.createElement(
        ThemeProvider,
        { mode: 'light', lightTheme: campusOpenUiLightTheme, darkTheme: campusOpenUiDarkTheme },
        React.createElement(Renderer, { response: s3Program, library: libA }),
      ),
    ),
  );
  for (const leaked of ['¥9.90', '¥5 ', '9.9 元', '¥19.90', '8.8', '¥１２', '¥12']) {
    assert.equal(
      s3Html.includes(leaked),
      false,
      `Opus S3 probe value "${leaked}" must NEVER render when authority is active`,
    );
  }
  assert.match(s3Html, /实时锁定价/);
  assert.match(s3Html, /¥25\.90/);
  assert.match(s3Html, /30元预算/);

  // 4. Unified normalizeUiState in guide-conversation.js & direct delegation in ai-stream-client.ts
  assert.equal(normalizeUiState(null), null);
  assert.deepEqual(
    normalizeUiState({
      selectedSkuIds: ['sku-1'],
      itemQuantities: { 'sku-1': 2 },
      activeCanvasTab: 'proposal',
    }),
    {
      selectedSkuIds: ['sku-1'],
      itemQuantities: { 'sku-1': 2 },
      activeCanvasTab: 'proposal',
    },
  );
  assert.deepEqual(
    normalizeUiState({
      selectedSkuIds: ['sku-1'],
      itemQuantities: { 'sku-1': 2 },
      activeCanvasTab: 'proposal',
      canvasVariables: {},
    }),
    {
      selectedSkuIds: ['sku-1'],
      itemQuantities: { 'sku-1': 2 },
      activeCanvasTab: 'proposal',
    },
  );

  const manyVars = {};
  for (let i = 1; i <= 15; i += 1) {
    manyVars[`$k${i}`] = `val_${i}_` + 'x'.repeat(30);
  }
  manyVars.ctrl = 'ok\x00\x07\nline';
  const normalizedMany = normalizeUiState({
    selectedSkuIds: ['sku-1'],
    itemQuantities: { 'sku-1': 1 },
    activeCanvasTab: 'bag',
    canvasVariables: manyVars,
  });
  assert.equal(Object.keys(normalizedMany.canvasVariables).length, 12);
  assert.equal(Object.prototype.hasOwnProperty.call(normalizedMany.canvasVariables, 'k1'), true);
  assert.equal(Object.prototype.hasOwnProperty.call(normalizedMany.canvasVariables, 'k13'), false);
  assert.equal(normalizedMany.canvasVariables.k1.length, 24);

  const normalizedCtrl = normalizeUiState({
    selectedSkuIds: [],
    itemQuantities: {},
    activeCanvasTab: null,
    canvasVariables: {
      $budget: 30,
      note: '少冰\x00\n去糖',
      'bad-key!': 'drop',
      __proto__: 'evil',
    },
  });
  assert.deepEqual(normalizedCtrl.canvasVariables, { budget: '30', note: '少冰去糖' });

  let capturedBody = null;
  const streamClient = createAiStreamClient({
    streamRequest: async (_path, opts) => {
      capturedBody = opts.body;
      await opts.onEvent('completed', {
        schemaVersion: 2,
        seq: 1,
        revision: 1,
        conversationId: 'conv-unified-1',
        data: { conversationId: 'conv-unified-1', answer: 'ok', proposal: null },
      });
    },
  });
  await streamClient.streamTurn({
    question: '测试统一通道',
    uiState: {
      selectedSkuIds: ['sku-1'],
      itemQuantities: { 'sku-1': 2 },
      activeCanvasTab: 'proposal',
      canvasVariables: { $people: 3, 'bad!': 'no' },
    },
  });
  assert.deepEqual(capturedBody.uiState, {
    selectedSkuIds: ['sku-1'],
    itemQuantities: { 'sku-1': 2 },
    activeCanvasTab: 'proposal',
    canvasVariables: { people: '3' },
  });

  // 5. Dynamic $qN / $people / $budget Frame-0 evaluation (before useEffect) & live :authority truth signature updates
  const { OpenUiIslandRuntime, computeAuthorityTruthSignature } =
    await import('../src/genui/openui/reactIsland.ts');
  const noopBridge = {
    reportSkuQty() {},
    reportBudgetYuan() {},
    reportVariables() {},
  };
  const dynamicQtyProgram = [
    'root = Col([sumBadge, aaBadge, budgetCap, r1, r2])',
    '$budget = 45',
    'people = 4',
    'q1 = 2',
    'q2 = 1',
    'total = @Sum([@LineTotal("sku-1", q1), @LineTotal("sku-2", q2)])',
    'perPerson = @Round(@Div(total, people), 2)',
    'sumBadge = Badge("合计 " + @Yuan(total))',
    'aaBadge = Badge("人均 " + @Yuan(perPerson))',
    'budgetCap = Caption("当前上限 45元")',
    'r1 = CampusProductRow("sku-1", "招牌冰美式", "中杯", @AuthPrice("sku-1"), @AuthStock("sku-1"), q1)',
    'r2 = CampusProductRow("sku-2", "抹茶贝果", "单个", @AuthPrice("sku-2"), @AuthStock("sku-2"), q2)',
  ].join('\n');
  const authInitial = {
    proposalId: 'draft-dyn-1',
    totalCent: 2590,
    proposalQuantities: { 'sku-1': 1, 'sku-2': 1 },
    defaultSkuIds: ['sku-1', 'sku-2'],
    itemsBySku: authA.itemsBySku,
  };
  const frame0Html = renderToStaticMarkup(
    React.createElement(OpenUiIslandRuntime, {
      p: {
        code: dynamicQtyProgram,
        streaming: false,
        mode: 'light',
        bridge: noopBridge,
        authority: authInitial,
      },
    }),
  );
  assert.match(frame0Html, /合计 ¥38\.80/, 'Modified $q1=2 total must not be scrubbed on Frame 0');
  assert.match(frame0Html, /人均 ¥9\.70/, 'Modified AA per-person must not be scrubbed on Frame 0');
  assert.match(
    frame0Html,
    /当前上限 45元/,
    'Declared $budget=45 when budgetMaxCent is null must survive Frame 0',
  );
  assert.equal(frame0Html.includes('实时锁定价'), false);

  // Live :authority update (price change ¥12.90 -> ¥15.00 and sold-out available -> 0) updates signature & totals
  const authRepriced = {
    ...authInitial,
    itemsBySku: {
      ...authInitial.itemsBySku,
      'sku-1': { ...authInitial.itemsBySku['sku-1'], priceCent: 1500 },
    },
  };
  const authSoldOut = {
    ...authInitial,
    itemsBySku: {
      ...authInitial.itemsBySku,
      'sku-1': { ...authInitial.itemsBySku['sku-1'], priceCent: 1500, available: 0 },
    },
  };
  assert.notEqual(
    computeAuthorityTruthSignature(authInitial),
    computeAuthorityTruthSignature(authRepriced),
  );
  assert.notEqual(
    computeAuthorityTruthSignature(authRepriced),
    computeAuthorityTruthSignature(authSoldOut),
  );
  const repricedHtml = renderToStaticMarkup(
    React.createElement(OpenUiIslandRuntime, {
      p: {
        code: dynamicQtyProgram,
        streaming: false,
        mode: 'light',
        bridge: noopBridge,
        authority: authRepriced,
      },
    }),
  );
  assert.match(repricedHtml, /合计 ¥43\.00/);
  const soldOutHtml = renderToStaticMarkup(
    React.createElement(OpenUiIslandRuntime, {
      p: {
        code: dynamicQtyProgram,
        streaming: false,
        mode: 'light',
        bridge: noopBridge,
        authority: authSoldOut,
      },
    }),
  );
  assert.match(soldOutHtml, /合计 ¥13\.00/, 'Sold-out SKU must clamp @LineTotal to 0');
});
